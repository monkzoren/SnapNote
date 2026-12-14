//! Screen capture: grab every monitor, show a frozen-frame selection overlay on
//! each one, then crop the chosen region.
//!
//! Frames stay in Rust memory and travel to the webviews as raw RGBA over
//! Tauri's binary IPC, so nothing is PNG-encoded on the hot path.

use image::RgbaImage;
use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{
    ipc::Response, AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, State,
    WebviewUrl, WebviewWindowBuilder,
};

use crate::library;
use crate::settings::{self, SettingsState};

pub struct Frame {
    pub x: i32,
    pub y: i32,
    pub scale: f32,
    pub img: RgbaImage,
}

#[derive(Clone, Serialize)]
pub struct WinRect {
    pub x: i32,
    pub y: i32,
    pub w: u32,
    pub h: u32,
    pub title: String,
    pub app: String,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Target {
    pub note_id: String,
    pub append: bool,
}

#[derive(Default)]
pub struct Inner {
    pub frames: Vec<Frame>,
    pub windows: Vec<WinRect>,
    pub mode: String,
    pub target: Option<Target>,
    pub main_was_visible: bool,
    pub result: Option<RgbaImage>,
    pub busy: bool,
    pub busy_since: Option<std::time::Instant>,
    pub generation: u64,
}

#[derive(Default)]
pub struct CaptureState(pub Mutex<Inner>);

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CaptureDone {
    note_id: String,
    image_id: String,
    width: u32,
    height: u32,
    append: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    app: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    window_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    device: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlayInfo {
    width: u32,
    height: u32,
    scale: f32,
    mode: String,
    generation: u64,
    /// Window rectangles relative to this monitor, in physical pixels, topmost first.
    windows: Vec<WinRect>,
}

#[derive(Deserialize)]
pub struct Region {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
}

fn grab_monitors() -> Result<Vec<Frame>, String> {
    let count = xcap::Monitor::all().map_err(|e| e.to_string())?.len();
    // Capture all monitors in parallel; each capture is a blocking OS call.
    // Monitor handles are not Send on every OS, so each thread looks up its own.
    let handles: Vec<_> = (0..count)
        .map(|i| {
            std::thread::spawn(move || -> Result<Frame, String> {
                let m = xcap::Monitor::all()
                    .map_err(|e| e.to_string())?
                    .into_iter()
                    .nth(i)
                    .ok_or("monitor disappeared")?;
                let img = m.capture_image().map_err(|e| e.to_string())?;
                Ok(Frame {
                    x: m.x().unwrap_or(0),
                    y: m.y().unwrap_or(0),
                    scale: m.scale_factor().unwrap_or(1.0),
                    img,
                })
            })
        })
        .collect();
    let mut frames = Vec::new();
    for h in handles {
        match h.join() {
            Ok(Ok(f)) => frames.push(f),
            Ok(Err(e)) => eprintln!("monitor capture failed: {e}"),
            Err(_) => eprintln!("monitor capture panicked"),
        }
    }
    if frames.is_empty() {
        return Err("No monitor could be captured".into());
    }
    Ok(frames)
}

fn list_windows() -> Vec<WinRect> {
    let Ok(all) = xcap::Window::all() else {
        return vec![];
    };
    all.into_iter()
        .filter_map(|w| {
            if w.is_minimized().unwrap_or(true) {
                return None;
            }
            let title = w.title().unwrap_or_default().trim().to_string();
            let app = w.app_name().unwrap_or_default().trim().to_string();
            if (title.is_empty() && app.is_empty())
                || title == "SnapNote"
                || title == "SnapNote Overlay"
                || app == "SnapNote"
            {
                return None;
            }
            let (ww, wh) = (w.width().ok()?, w.height().ok()?);
            if ww < 40 || wh < 40 {
                return None;
            }
            Some(WinRect { x: w.x().ok()?, y: w.y().ok()?, w: ww, h: wh, title, app })
        })
        .collect()
}

fn non_empty(s: &str) -> Option<String> {
    let t = s.trim();
    if t.is_empty() { None } else { Some(t.to_string()) }
}

/// Find the topmost window that best corresponds to a virtual-desktop rectangle.
fn match_window(windows: &[WinRect], vx: f64, vy: f64, vw: f64, vh: f64) -> (Option<String>, Option<String>) {
    let area = (vw * vh).max(1.0);
    let cx = vx + vw * 0.5;
    let cy = vy + vh * 0.5;
    let overlap = |w: &WinRect| -> f64 {
        let ix0 = vx.max(w.x as f64);
        let iy0 = vy.max(w.y as f64);
        let ix1 = (vx + vw).min(w.x as f64 + w.w as f64);
        let iy1 = (vy + vh).min(w.y as f64 + w.h as f64);
        (ix1 - ix0).max(0.0) * (iy1 - iy0).max(0.0)
    };
    // Prefer the topmost window containing the selection center with meaningful overlap.
    for w in windows {
        let (wx, wy, ww, wh) = (w.x as f64, w.y as f64, w.w as f64, w.h as f64);
        if cx >= wx && cy >= wy && cx < wx + ww && cy < wy + wh && overlap(w) >= area * 0.15 {
            return (non_empty(&w.app), non_empty(&w.title));
        }
    }
    // Fallback: largest overlapping window (>= 20% of selection area).
    if let Some((w, ov)) = windows
        .iter()
        .map(|w| (w, overlap(w)))
        .max_by(|a, b| a.1.partial_cmp(&b.1).unwrap_or(std::cmp::Ordering::Equal))
    {
        if ov >= area * 0.20 {
            return (non_empty(&w.app), non_empty(&w.title));
        }
    }
    (None, None)
}

fn overlay_label(i: usize) -> String {
    format!("overlay-{i}")
}

fn hide_overlays(app: &AppHandle) {
    for (label, w) in app.webview_windows() {
        if label.starts_with("overlay-") {
            let _ = w.hide();
        }
    }
}

fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

/// Begin a capture. `mode` is one of rect | window | free | full.
#[tauri::command]
pub async fn start_capture(
    app: AppHandle,
    state: State<'_, CaptureState>,
    mode: String,
    delay_ms: u64,
    target: Target,
) -> Result<(), String> {
    {
        let mut s = state.0.lock().unwrap();
        // A capture in flight blocks new ones, unless it has been stuck for a while.
        let stale = s.busy_since.map(|t| t.elapsed() > Duration::from_secs(60)).unwrap_or(true);
        if s.busy && !stale {
            return Ok(());
        }
        s.busy = true;
        s.busy_since = Some(std::time::Instant::now());
    }
    let main = app.get_webview_window("main");
    let was_visible = main.as_ref().and_then(|w| w.is_visible().ok()).unwrap_or(false);
    if let Some(w) = &main {
        let _ = w.hide();
    }
    // Give the compositor a moment to actually remove our window from screen.
    let settle = if was_visible { 180 } else { 30 };
    tokio_sleep(settle + delay_ms).await;

    let cursor = app.cursor_position().ok();
    let frames = match tauri::async_runtime::spawn_blocking(grab_monitors).await {
        Ok(Ok(f)) => f,
        other => {
            state.0.lock().unwrap().busy = false;
            if was_visible {
                show_main(&app);
            }
            return Err(match other {
                Ok(Err(e)) => format!("Screen capture failed: {e}"),
                _ => "Screen capture failed".into(),
            });
        }
    };
    let windows = tauri::async_runtime::spawn_blocking(list_windows).await.unwrap_or_default();

    if mode == "full" {
        // Monitor under the cursor, no overlay.
        let idx = cursor
            .and_then(|c| {
                frames.iter().position(|f| {
                    let (fx, fy) = (f.x as f64, f.y as f64);
                    c.x >= fx
                        && c.y >= fy
                        && c.x < fx + f.img.width() as f64
                        && c.y < fy + f.img.height() as f64
                })
            })
            .unwrap_or(0);
        let f = frames.into_iter().nth(idx).unwrap();
        let (app_name, win_title) =
            match_window(&windows, f.x as f64, f.y as f64, f.img.width() as f64, f.img.height() as f64);
        {
            let mut s = state.0.lock().unwrap();
            s.target = Some(target);
            s.main_was_visible = was_visible;
        }
        return deliver(&app, &state, f.img, app_name, win_title);
    }

    let geoms: Vec<(i32, i32, u32, u32)> =
        frames.iter().map(|f| (f.x, f.y, f.img.width(), f.img.height())).collect();
    let generation;
    {
        let mut s = state.0.lock().unwrap();
        s.frames = frames;
        s.windows = windows;
        s.mode = mode;
        s.target = Some(target);
        s.main_was_visible = was_visible;
        s.generation += 1;
        generation = s.generation;
    }

    // Close overlays for monitors that no longer exist.
    for (label, w) in app.webview_windows() {
        if let Some(n) = label.strip_prefix("overlay-").and_then(|n| n.parse::<usize>().ok()) {
            if n >= geoms.len() {
                let _ = w.destroy();
            }
        }
    }

    for (i, (x, y, w, h)) in geoms.into_iter().enumerate() {
        let label = overlay_label(i);
        let win = match app.get_webview_window(&label) {
            Some(win) => {
                let _ = win.emit_to(&label, "overlay-arm", generation);
                win
            }
            None => build_overlay(&app, i)?,
        };
        let _ = win.set_position(PhysicalPosition::new(x, y));
        let _ = win.set_size(PhysicalSize::new(w, h));
    }
    Ok(())
}

fn build_overlay(app: &AppHandle, i: usize) -> Result<tauri::WebviewWindow, String> {
    WebviewWindowBuilder::new(app, overlay_label(i), WebviewUrl::App(format!("index.html?overlay={i}").into()))
        .title("SnapNote Overlay")
        .decorations(false)
        .resizable(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .shadow(false)
        .visible(false)
        .focused(true)
        .build()
        .map_err(|e| e.to_string())
}

/// Create the (hidden) overlay windows ahead of time so even the first
/// capture after launch shows its overlay instantly.
pub fn prewarm_overlays(app: &AppHandle) {
    let n = xcap::Monitor::all().map(|m| m.len()).unwrap_or(1);
    for i in 0..n {
        if app.get_webview_window(&overlay_label(i)).is_none() {
            let _ = build_overlay(app, i);
        }
    }
}

async fn tokio_sleep(ms: u64) {
    if ms == 0 {
        return;
    }
    let _ = tauri::async_runtime::spawn_blocking(move || std::thread::sleep(Duration::from_millis(ms))).await;
}

/// Called by an overlay once it has painted its frame; reveals it.
#[tauri::command]
pub fn overlay_ready(app: AppHandle, state: State<'_, CaptureState>, index: usize, generation: u64) {
    let s = state.0.lock().unwrap();
    if s.generation != generation || s.frames.is_empty() {
        return;
    }
    let f = &s.frames[index.min(s.frames.len() - 1)];
    let (x, y, w, h) = (f.x, f.y, f.img.width(), f.img.height());
    drop(s);
    if let Some(win) = app.get_webview_window(&overlay_label(index)) {
        let _ = win.set_position(PhysicalPosition::new(x, y));
        let _ = win.set_size(PhysicalSize::new(w, h));
        let _ = win.show();
        let _ = win.set_always_on_top(true);
        let _ = win.set_focus();
    }
}

#[tauri::command]
pub fn overlay_info(state: State<'_, CaptureState>, index: usize) -> Result<OverlayInfo, String> {
    let s = state.0.lock().unwrap();
    let f = s.frames.get(index).ok_or("no frame")?;
    let (fx, fy, fw, fh) = (f.x, f.y, f.img.width() as i32, f.img.height() as i32);
    let windows = s
        .windows
        .iter()
        .filter(|w| {
            w.x < fx + fw && w.y < fy + fh && w.x + w.w as i32 > fx && w.y + w.h as i32 > fy
        })
        .map(|w| WinRect { x: w.x - fx, y: w.y - fy, w: w.w, h: w.h, title: w.title.clone(), app: w.app.clone() })
        .collect();
    Ok(OverlayInfo {
        width: f.img.width(),
        height: f.img.height(),
        scale: f.scale,
        mode: s.mode.clone(),
        generation: s.generation,
        windows,
    })
}

fn raw_image(img: &RgbaImage) -> Response {
    let mut out = Vec::with_capacity(8 + img.as_raw().len());
    out.extend_from_slice(&img.width().to_le_bytes());
    out.extend_from_slice(&img.height().to_le_bytes());
    out.extend_from_slice(img.as_raw());
    Response::new(out)
}

#[tauri::command]
pub fn overlay_frame(state: State<'_, CaptureState>, index: usize) -> Result<Response, String> {
    let s = state.0.lock().unwrap();
    let f = s.frames.get(index).ok_or("no frame")?;
    Ok(raw_image(&f.img))
}

#[tauri::command]
pub fn set_capture_mode(app: AppHandle, state: State<'_, CaptureState>, mode: String) {
    let mut s = state.0.lock().unwrap();
    if mode == "window" && s.windows.is_empty() {
        s.windows = list_windows();
    }
    s.mode = mode.clone();
    drop(s);
    let _ = app.emit("overlay-mode", mode);
}

#[tauri::command]
pub fn cancel_capture(app: AppHandle, state: State<'_, CaptureState>) {
    hide_overlays(&app);
    let mut s = state.0.lock().unwrap();
    let was_visible = s.main_was_visible;
    s.frames.clear();
    s.windows.clear();
    s.busy = false;
    drop(s);
    if was_visible {
        show_main(&app);
    }
}

/// Crop the selection (physical pixels relative to monitor `index`). An optional
/// free-form polygon masks everything outside it to transparent.
#[tauri::command]
pub fn finish_capture(
    app: AppHandle,
    state: State<'_, CaptureState>,
    index: usize,
    region: Region,
    path: Option<Vec<[f64; 2]>>,
) -> Result<(), String> {
    hide_overlays(&app);
    let (img, app_name, win_title) = {
        let mut s = state.0.lock().unwrap();
        let frames = std::mem::take(&mut s.frames);
        let windows = std::mem::take(&mut s.windows);
        let f = frames.into_iter().nth(index).ok_or("no frame")?;
        let (fw, fh) = (f.img.width() as f64, f.img.height() as f64);
        let x0 = region.x.clamp(0.0, fw).floor();
        let y0 = region.y.clamp(0.0, fh).floor();
        let x1 = (region.x + region.w).clamp(0.0, fw).ceil();
        let y1 = (region.y + region.h).clamp(0.0, fh).ceil();
        let (w, h) = ((x1 - x0).max(1.0) as u32, (y1 - y0).max(1.0) as u32);
        let (app_name, win_title) =
            match_window(&windows, f.x as f64 + x0, f.y as f64 + y0, w as f64, h as f64);
        let mut out = image::imageops::crop_imm(&f.img, x0 as u32, y0 as u32, w, h).to_image();
        if let Some(poly) = path.filter(|p| p.len() > 2) {
            let pts: Vec<(f64, f64)> = poly.iter().map(|p| (p[0] - x0, p[1] - y0)).collect();
            mask_polygon(&mut out, &pts);
        }
        (out, app_name, win_title)
    };
    deliver(&app, &state, img, app_name, win_title)
}

/// Even-odd scanline fill: pixels outside the polygon become transparent.
fn mask_polygon(img: &mut RgbaImage, pts: &[(f64, f64)]) {
    let (w, h) = (img.width() as usize, img.height() as usize);
    let n = pts.len();
    let mut xs: Vec<f64> = Vec::with_capacity(16);
    let raw: &mut [u8] = img.as_mut();
    for y in 0..h {
        let cy = y as f64 + 0.5;
        xs.clear();
        for i in 0..n {
            let (ax, ay) = pts[i];
            let (bx, by) = pts[(i + 1) % n];
            if (ay <= cy && by > cy) || (by <= cy && ay > cy) {
                xs.push(ax + (cy - ay) / (by - ay) * (bx - ax));
            }
        }
        xs.sort_by(|a, b| a.partial_cmp(b).unwrap());
        let row = &mut raw[y * w * 4..(y + 1) * w * 4];
        let mut inside_spans = xs.chunks(2).filter(|c| c.len() == 2).peekable();
        let mut x = 0usize;
        while x < w {
            let cx = x as f64 + 0.5;
            let inside = loop {
                match inside_spans.peek() {
                    Some(c) if cx > c[1] => {
                        inside_spans.next();
                    }
                    Some(c) => break cx >= c[0],
                    None => break false,
                }
            };
            if !inside {
                row[x * 4 + 3] = 0;
            }
            x += 1;
        }
    }
}

fn deliver(
    app: &AppHandle,
    state: &State<'_, CaptureState>,
    img: RgbaImage,
    app_name: Option<String>,
    window_title: Option<String>,
) -> Result<(), String> {
    let (target, was_visible) = {
        let s = state.0.lock().unwrap();
        (s.target.clone(), s.main_was_visible)
    };
    let target = target.ok_or("no capture target")?;
    let image_id = format!("img-{}", library::now_ms());
    let (w, h) = (img.width(), img.height());

    // Persist the original pixels in the background (PNG, fast compression).
    let lib_dir = library::library_dir(app);
    let note_dir = lib_dir.join("notes").join(&target.note_id);
    let path = note_dir.join(format!("{image_id}.png"));
    let (auto_copy, open_editor, device) = {
        let st = app.state::<SettingsState>();
        let s = st.0.lock().unwrap();
        (s.auto_copy, s.open_editor, settings::effective_device_name(&s))
    };
    let for_disk = img.clone();
    std::thread::spawn(move || {
        let _ = std::fs::create_dir_all(&note_dir);
        if let Err(e) = library::write_png(&path, &for_disk) {
            eprintln!("failed to write capture: {e}");
        }
    });
    if auto_copy {
        let for_clip = img.clone();
        std::thread::spawn(move || {
            let _ = crate::clip::set_image_rgba(for_clip.width(), for_clip.height(), for_clip.into_raw());
        });
    }

    {
        let mut s = state.0.lock().unwrap();
        s.result = Some(img);
        s.busy = false;
    }
    if open_editor || was_visible {
        show_main(app);
    }
    let _ = app.emit_to(
        "main",
        "capture-done",
        CaptureDone {
            note_id: target.note_id,
            image_id,
            width: w,
            height: h,
            append: target.append,
            app: app_name,
            window_title,
            device: Some(device),
        },
    );
    Ok(())
}

/// Hands the last captured image to the editor as raw RGBA (width, height, pixels).
#[tauri::command]
pub fn take_capture(state: State<'_, CaptureState>) -> Result<Response, String> {
    let mut s = state.0.lock().unwrap();
    let img = s.result.take().ok_or("no capture")?;
    Ok(raw_image(&img))
}
