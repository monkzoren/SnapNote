mod capture;
mod clip;
mod library;
mod settings;
#[cfg(windows)]
mod winkey;

use std::sync::Mutex;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, PhysicalSize, WindowEvent};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

use settings::{Settings, SettingsState};

const GHOST_SHORTCUT: &str = "CommandOrControl+Shift+G";

#[derive(Clone, Copy)]
struct WinGeom {
    x: i32,
    y: i32,
    w: u32,
    h: u32,
    maximized: bool,
}

#[derive(Default)]
struct RefWindowState {
    saved_normal: Option<WinGeom>,
    saved_ref: Option<WinGeom>,
    in_ref: bool,
    ghost: bool,
}

struct RefState(Mutex<RefWindowState>);

fn exit_ghost_mode(app: &AppHandle) {
    let was_ghost = {
        let state = app.state::<RefState>();
        let mut st = state.0.lock().unwrap();
        let g = st.ghost;
        st.ghost = false;
        g
    };
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.set_ignore_cursor_events(false);
    }
    if was_ghost {
        let _ = sync_global_shortcuts(app);
        let _ = app.emit_to("main", "ghost-mode-changed", false);
    }
}

fn show_main(app: &AppHandle) {
    exit_ghost_mode(app);
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

fn sync_global_shortcuts(app: &AppHandle) -> Result<(), String> {
    let hotkey = app.state::<SettingsState>().0.lock().unwrap().hotkey.clone();
    let ghost = app.state::<RefState>().0.lock().unwrap().ghost;
    let gs = app.global_shortcut();
    let _ = gs.unregister_all();
    let mut err: Option<String> = None;
    if !hotkey.trim().is_empty() {
        if let Err(e) = gs.register(hotkey.as_str()) {
            err = Some(format!("Could not register {hotkey}: {e}"));
        }
    }
    if ghost {
        let _ = gs.register(GHOST_SHORTCUT);
    }
    if let Some(e) = err {
        Err(e)
    } else {
        Ok(())
    }
}

#[cfg(windows)]
fn apply_window_opacity(w: &tauri::WebviewWindow, opacity: f64) {
    use windows::Win32::Foundation::{COLORREF, HWND};
    use windows::Win32::UI::WindowsAndMessaging::{
        GetWindowLongW, SetLayeredWindowAttributes, SetWindowLongW, GWL_EXSTYLE, LWA_ALPHA, WS_EX_LAYERED,
    };
    if let Ok(raw) = w.hwnd() {
        let hwnd = HWND(raw.0 as *mut _);
        unsafe {
            let style = GetWindowLongW(hwnd, GWL_EXSTYLE);
            if (style as u32 & WS_EX_LAYERED.0) == 0 {
                SetWindowLongW(hwnd, GWL_EXSTYLE, style | WS_EX_LAYERED.0 as i32);
            }
            let alpha = (opacity.clamp(0.15, 1.0) * 255.0).round() as u8;
            let _ = SetLayeredWindowAttributes(hwnd, COLORREF(0), alpha, LWA_ALPHA);
        }
    }
}

#[cfg(not(windows))]
fn apply_window_opacity(_w: &tauri::WebviewWindow, _opacity: f64) {}

#[tauri::command]
fn set_ref_mode(app: AppHandle, state: tauri::State<'_, RefState>, enabled: bool, always_on_top: bool) -> Result<(), String> {
    let w = app.get_webview_window("main").ok_or("main window missing")?;
    let mut st = state.0.lock().unwrap();
    if enabled {
        if !st.in_ref {
            let maximized = w.is_maximized().unwrap_or(false);
            if let (Ok(pos), Ok(size)) = (w.outer_position(), w.outer_size()) {
                st.saved_normal = Some(WinGeom { x: pos.x, y: pos.y, w: size.width, h: size.height, maximized });
            }
            if maximized {
                let _ = w.unmaximize();
            }
            let _ = w.set_min_size(Some(LogicalSize::new(220.0, 160.0)));
            if let Some(g) = st.saved_ref {
                let _ = w.set_size(PhysicalSize::new(g.w, g.h));
                let _ = w.set_position(PhysicalPosition::new(g.x, g.y));
            } else {
                // First time entering ReferenceSnap: compact PureRef-like floating size.
                let _ = w.set_size(LogicalSize::new(620.0, 460.0));
            }
            st.in_ref = true;
        }
        let _ = w.set_always_on_top(always_on_top);
    } else if st.in_ref {
        if let (Ok(pos), Ok(size)) = (w.outer_position(), w.outer_size()) {
            st.saved_ref = Some(WinGeom { x: pos.x, y: pos.y, w: size.width, h: size.height, maximized: false });
        }
        let saved = st.saved_normal;
        let was_ghost = st.ghost;
        st.in_ref = false;
        st.ghost = false;
        drop(st);
        let _ = w.set_ignore_cursor_events(false);
        apply_window_opacity(&w, 1.0);
        let _ = w.set_always_on_top(false);
        let _ = w.set_min_size(Some(LogicalSize::new(760.0, 480.0)));
        if let Some(g) = saved {
            let _ = w.set_size(PhysicalSize::new(g.w, g.h));
            let _ = w.set_position(PhysicalPosition::new(g.x, g.y));
            if g.maximized {
                let _ = w.maximize();
            }
        }
        if was_ghost {
            let _ = sync_global_shortcuts(&app);
            let _ = app.emit_to("main", "ghost-mode-changed", false);
        }
    }
    Ok(())
}

#[tauri::command]
fn set_always_on_top(app: AppHandle, on: bool) -> Result<(), String> {
    if let Some(w) = app.get_webview_window("main") {
        w.set_always_on_top(on).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn set_window_opacity(app: AppHandle, opacity: f64) -> Result<(), String> {
    if let Some(w) = app.get_webview_window("main") {
        apply_window_opacity(&w, opacity);
    }
    Ok(())
}

#[tauri::command]
fn set_ghost_mode(app: AppHandle, state: tauri::State<'_, RefState>, on: bool) -> Result<(), String> {
    if let Some(w) = app.get_webview_window("main") {
        w.set_ignore_cursor_events(on).map_err(|e| e.to_string())?;
    }
    {
        let mut st = state.0.lock().unwrap();
        st.ghost = on;
    }
    let _ = sync_global_shortcuts(&app);
    Ok(())
}

#[tauri::command]
fn move_window_by(app: AppHandle, dx: f64, dy: f64) -> Result<(), String> {
    if let Some(w) = app.get_webview_window("main") {
        let scale = w.scale_factor().unwrap_or(1.0);
        if let Ok(pos) = w.outer_position() {
            let nx = pos.x + (dx * scale).round() as i32;
            let ny = pos.y + (dy * scale).round() as i32;
            let _ = w.set_position(PhysicalPosition::new(nx, ny));
        }
    }
    Ok(())
}

#[tauri::command]
fn get_settings(state: tauri::State<'_, SettingsState>) -> Settings {
    state.0.lock().unwrap().clone()
}

/// Saves settings; returns an error message if the hotkey could not be bound
/// (settings are still saved).
#[tauri::command]
fn set_settings(app: AppHandle, state: tauri::State<'_, SettingsState>, settings: Settings) -> Result<(), String> {
    let start_with_os = settings.start_with_os;
    let hotkey_changed = {
        let mut s = state.0.lock().unwrap();
        let changed = s.hotkey != settings.hotkey;
        let lib = s.library_dir.clone();
        *s = settings;
        s.library_dir = lib; // only changed through set_library_dir
        #[cfg(windows)]
        winkey::set_enabled(s.win_shift_s);
        settings::save(&app, &s)?;
        changed
    };
    apply_autostart(&app, start_with_os);
    if hotkey_changed {
        sync_global_shortcuts(&app)?;
    }
    Ok(())
}

#[tauri::command]
fn close_main(app: AppHandle) {
    let to_tray = app.state::<SettingsState>().0.lock().unwrap().close_to_tray;
    if to_tray {
        if let Some(w) = app.get_webview_window("main") {
            let _ = w.hide();
        }
    } else {
        app.exit(0);
    }
}

/// Started by the OS at login (--hidden): stay in the tray, don't show the window.
static LAUNCHED_HIDDEN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

#[tauri::command]
fn launched_hidden() -> bool {
    LAUNCHED_HIDDEN.load(std::sync::atomic::Ordering::Relaxed)
}

fn apply_autostart(app: &AppHandle, on: bool) {
    use tauri_plugin_autostart::ManagerExt;
    let al = app.autolaunch();
    let current = al.is_enabled().unwrap_or(false);
    let res = if on && !current { al.enable() } else if !on && current { al.disable() } else { Ok(()) };
    if let Err(e) = res {
        eprintln!("autostart: {e}");
    }
}

/// Opens this project's GitHub release page (update fallback when an update can't be installed in-app).
#[tauri::command]
fn open_release_page(app: AppHandle, url: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    if !url.starts_with("https://github.com/monkzoren/SnapNote/") {
        return Err("unexpected URL".into());
    }
    app.opener().open_url(url, None::<&str>).map_err(|e| e.to_string())
}

/// Front-end errors end up in the terminal / log for diagnostics.
#[tauri::command]
fn js_log(level: String, msg: String) {
    eprintln!("[webview {level}] {msg}");
}

#[tauri::command]
fn quit(app: AppHandle) {
    app.exit(0);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    if std::env::args().any(|a| a == "--hidden") {
        LAUNCHED_HIDDEN.store(true, std::sync::atomic::Ordering::Relaxed);
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| show_main(app)))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--hidden"]),
        ))
        .plugin(tauri_plugin_opener::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state == ShortcutState::Pressed {
                        let is_ghost = app.state::<RefState>().0.lock().unwrap().ghost;
                        if is_ghost {
                            if let Ok(gs) = GHOST_SHORTCUT.parse::<Shortcut>() {
                                if shortcut == &gs {
                                    exit_ghost_mode(app);
                                    return;
                                }
                            }
                        }
                        let _ = app.emit_to("main", "hotkey-capture", ());
                    }
                })
                .build(),
        )
        .manage(capture::CaptureState::default())
        .manage(library::ExportState::default())
        .manage(RefState(Mutex::new(RefWindowState::default())))
        .setup(|app| {
            let handle = app.handle().clone();
            let s = settings::load(&handle);
            let start_with_os = s.start_with_os;
            #[cfg(windows)]
            winkey::install(handle.clone(), s.win_shift_s);
            app.manage(SettingsState(Mutex::new(s)));

            let dir = library::library_dir(&handle);
            let _ = std::fs::create_dir_all(dir.join("notes"));
            let _ = app.asset_protocol_scope().allow_directory(&dir, true);
            app.manage(library::LibraryState(Mutex::new(library::load_index(&dir))));

            apply_autostart(&handle, start_with_os);
            if let Err(e) = sync_global_shortcuts(&handle) {
                eprintln!("{e}");
            }

            // Tray: SnapNote keeps running so the capture hotkey always works.
            let snip = MenuItem::with_id(app, "snip", "New snip", true, None::<&str>)?;
            let open = MenuItem::with_id(app, "open", "Open SnapNote", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&snip, &open, &quit])?;
            let mut tray = TrayIconBuilder::with_id("main")
                .tooltip("SnapNote")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, e| match e.id().as_ref() {
                    "snip" => {
                        let _ = app.emit_to("main", "hotkey-capture", ());
                    }
                    "open" => show_main(app),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, e| {
                    if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = e {
                        show_main(tray.app_handle());
                    }
                });
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            tray.build(app)?;

            // Pre-create capture overlays once the main UI has had time to load.
            let h2 = handle.clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(1500));
                capture::prewarm_overlays(&h2);
            });

            // Safety net: the UI shows the window after its first paint; if that
            // never happens (script error), still show it rather than stay invisible.
            let h = handle.clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(4000));
                if let Some(w) = h.get_webview_window("main") {
                    if !w.is_visible().unwrap_or(true) && !launched_hidden() {
                        let _ = w.show();
                    }
                }
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    let to_tray = window.app_handle().state::<SettingsState>().0.lock().unwrap().close_to_tray;
                    if to_tray {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_settings,
            set_settings,
            set_ref_mode,
            set_always_on_top,
            set_window_opacity,
            set_ghost_mode,
            move_window_by,
            close_main,
            js_log,
            open_release_page,
            launched_hidden,
            quit,
            capture::start_capture,
            capture::overlay_info,
            capture::overlay_frame,
            capture::overlay_ready,
            capture::set_capture_mode,
            capture::cancel_capture,
            capture::finish_capture,
            capture::take_capture,
            clip::clipboard_image,
            clip::clipboard_text,
            library::library_info,
            library::list_notes,
            library::load_note,
            library::save_note,
            library::write_note_file,
            library::delete_note,
            library::reveal_note,
            library::set_library_dir,
            library::pick_folder,
            library::save_as_dialog,
            library::write_export,
        ])
        .run(tauri::generate_context!())
        .expect("error while running SnapNote");
}
