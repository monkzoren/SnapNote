//! Clipboard access. Images arrive as raw RGBA (no PNG round-trip); text can be
//! written as rich HTML with a plain-text fallback so numbered lists survive a
//! paste into Word, Docs, Slack, Teams, Jira, ...

use std::borrow::Cow;
use std::sync::{Mutex, OnceLock};
use tauri::ipc::{InvokeBody, Request};

/// One long-lived clipboard handle. On Linux the clipboard contents are served
/// by this handle, so dropping it after each copy would empty the clipboard.
fn with_clipboard<T>(f: impl FnOnce(&mut arboard::Clipboard) -> Result<T, arboard::Error>) -> Result<T, String> {
    static CB: OnceLock<Mutex<Option<arboard::Clipboard>>> = OnceLock::new();
    let mut guard = CB.get_or_init(|| Mutex::new(None)).lock().unwrap();
    if guard.is_none() {
        *guard = Some(arboard::Clipboard::new().map_err(|e| e.to_string())?);
    }
    let res = f(guard.as_mut().unwrap());
    if res.is_err() {
        *guard = None; // recreate next time
    }
    res.map_err(|e| e.to_string())
}

pub fn set_image_rgba(width: u32, height: u32, bytes: Vec<u8>) -> Result<(), String> {
    with_clipboard(|cb| cb.set_image(arboard::ImageData {
        width: width as usize,
        height: height as usize,
        bytes: Cow::Owned(bytes),
    }))
}

fn header_u32(req: &Request<'_>, name: &str) -> Result<u32, String> {
    req.headers()
        .get(name)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse().ok())
        .ok_or_else(|| format!("missing header {name}"))
}

/// Body: raw RGBA. Headers: x-width, x-height.
#[tauri::command]
pub async fn clipboard_image(request: Request<'_>) -> Result<(), String> {
    let w = header_u32(&request, "x-width")?;
    let h = header_u32(&request, "x-height")?;
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("expected raw body".into());
    };
    if bytes.len() != (w as usize) * (h as usize) * 4 {
        return Err("size mismatch".into());
    }
    let bytes = bytes.clone();
    tauri::async_runtime::spawn_blocking(move || set_image_rgba(w, h, bytes))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn clipboard_text(text: String, html: Option<String>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        with_clipboard(|cb| match html {
            Some(h) => cb.set_html(h, Some(text)),
            None => cb.set_text(text),
        })
    })
    .await
    .map_err(|e| e.to_string())?
}
