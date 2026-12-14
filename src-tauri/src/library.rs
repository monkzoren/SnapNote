//! The note library on disk:
//!
//! ```text
//! <library>/index.json            light-weight list used by history + gallery
//! <library>/notes/<id>/note.json  full document (layers, crop, ...)
//! <library>/notes/<id>/img-*.png  original screenshots (never modified)
//! <library>/notes/<id>/thumb.jpg  gallery thumbnail
//! ```
//!
//! The library folder can live inside a Google Drive / Dropbox / OneDrive sync
//! folder, which gives cloud storage with no accounts or tokens in SnapNote.

use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::ipc::{InvokeBody, Request};
use tauri::{AppHandle, Manager, State};

use crate::settings::{self, SettingsState};

fn is_false(b: &bool) -> bool {
    !*b
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub id: String,
    pub title: String,
    pub created: u64,
    pub updated: u64,
    pub width: u32,
    pub height: u32,
    pub kind: String,
    #[serde(default)]
    pub markers: u32,
    /// Annotation text, used for search.
    #[serde(default)]
    pub text: String,
    /// Source application name captured from the active window.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app: Option<String>,
    /// Source window title captured from the active window.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window_title: Option<String>,
    /// Machine / device name where this note was captured.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device: Option<String>,
    /// Starred / pinned in the gallery.
    #[serde(default, skip_serializing_if = "is_false")]
    pub pinned: bool,
    /// User-assigned tags / collections.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
}

#[derive(Default)]
pub struct LibraryState(pub Mutex<Vec<Entry>>);

pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

pub fn default_dir(app: &AppHandle) -> PathBuf {
    app.path()
        .picture_dir()
        .or_else(|_| app.path().document_dir())
        .or_else(|_| app.path().app_data_dir())
        .unwrap_or_else(|_| std::env::temp_dir())
        .join("SnapNote")
}

pub fn library_dir(app: &AppHandle) -> PathBuf {
    let s = app.state::<SettingsState>();
    let s = s.0.lock().unwrap();
    s.library_dir.as_ref().map(PathBuf::from).unwrap_or_else(|| default_dir(app))
}

fn valid_id(id: &str) -> Result<(), String> {
    if id.is_empty() || id.len() > 64 || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Err("invalid id".into());
    }
    Ok(())
}

fn valid_name(name: &str) -> Result<(), String> {
    if name.is_empty()
        || name.len() > 96
        || name.starts_with('.')
        || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
    {
        return Err("invalid file name".into());
    }
    Ok(())
}

/// Atomic-ish write that copes with cloud-sync folders; retries briefly because
/// sync clients often lock a file for a moment while uploading it.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let mut last = None;
    for attempt in 0..4 {
        match write_once(path, bytes) {
            Ok(()) => return Ok(()),
            Err(e) => last = Some(e),
        }
        std::thread::sleep(std::time::Duration::from_millis(150 * (attempt + 1)));
    }
    Err(last.unwrap())
}

fn write_once(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::sync::atomic::{AtomicU64, Ordering};
    static N: AtomicU64 = AtomicU64::new(0);
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    // Unique temp name so concurrent writes of the same file never collide.
    let name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    let tmp = path.with_file_name(format!(".{name}.{}.{}.tmp", std::process::id(), N.fetch_add(1, Ordering::Relaxed)));
    {
        let mut f = fs::File::create(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all().ok();
    }
    if fs::rename(&tmp, path).is_ok() {
        return Ok(());
    }
    // Some sync drives (Google Drive for desktop, some network shares) refuse to
    // replace an existing file by renaming. Fall back step by step.
    let _ = fs::remove_file(path);
    if fs::rename(&tmp, path).is_ok() {
        return Ok(());
    }
    let res = fs::write(path, bytes);
    let _ = fs::remove_file(&tmp);
    res
}

pub fn write_png(path: &Path, img: &image::RgbaImage) -> Result<(), String> {
    let mut buf = Vec::with_capacity(img.as_raw().len() / 3);
    {
        let mut enc = png::Encoder::new(&mut buf, img.width(), img.height());
        enc.set_color(png::ColorType::Rgba);
        enc.set_depth(png::BitDepth::Eight);
        enc.set_compression(png::Compression::Fast);
        let mut w = enc.write_header().map_err(|e| e.to_string())?;
        w.write_image_data(img.as_raw()).map_err(|e| e.to_string())?;
    }
    write_atomic(path, &buf).map_err(|e| e.to_string())
}

fn index_path(dir: &Path) -> PathBuf {
    dir.join("index.json")
}

/// Load the index; rebuild it from note folders if missing or unreadable
/// (e.g. a fresh machine pointed at a synced library).
pub fn load_index(dir: &Path) -> Vec<Entry> {
    if let Some(v) = fs::read(index_path(dir)).ok().and_then(|b| serde_json::from_slice::<Vec<Entry>>(&b).ok()) {
        return v;
    }
    rebuild_index(dir)
}

fn rebuild_index(dir: &Path) -> Vec<Entry> {
    let mut out = Vec::new();
    if let Ok(rd) = fs::read_dir(dir.join("notes")) {
        for e in rd.flatten() {
            let p = e.path().join("note.json");
            if let Some(meta) = fs::read(&p)
                .ok()
                .and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).ok())
                .and_then(|v| v.get("meta").cloned())
                .and_then(|m| serde_json::from_value::<Entry>(m).ok())
            {
                out.push(meta);
            }
        }
    }
    out.sort_by(|a, b| b.created.cmp(&a.created));
    out
}

fn persist_index(dir: PathBuf, entries: Vec<Entry>) {
    std::thread::spawn(move || {
        if let Ok(bytes) = serde_json::to_vec(&entries) {
            let _ = write_atomic(&index_path(&dir), &bytes);
        }
    });
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudFolder {
    name: String,
    path: String,
}

/// Localized names Google Drive for desktop gives the "My Drive" folder.
const GOOGLE_MY_DRIVE_NAMES: &[&str] = &[
    "My Drive",
    "Min disk",       // Swedish, Norwegian
    "Mit drev",       // Danish
    "Oma Drive",      // Finnish
    "Meine Ablage",   // German
    "Mon Drive",      // French
    "Mi unidad",      // Spanish
    "Il mio Drive",   // Italian
    "Meu Drive",      // Portuguese
    "Mijn Drive",     // Dutch
    "Mój dysk",       // Polish
    "Můj disk",       // Czech
    "Saját meghajtó", // Hungarian
    "Drive'ım",       // Turkish
    "Мой диск",       // Russian
    "マイドライブ",   // Japanese
    "내 드라이브",    // Korean
    "我的云端硬盘",   // Chinese (Simplified)
    "我的雲端硬碟",   // Chinese (Traditional)
];

/// "My Drive" folders inside a Google Drive root. Known localized names are
/// matched first; if none match but the root carries Google Drive's own marker
/// folder, every visible sub-folder is offered (covers languages not listed).
fn google_my_drive_dirs(root: &Path) -> Vec<PathBuf> {
    let known: Vec<PathBuf> = GOOGLE_MY_DRIVE_NAMES
        .iter()
        .map(|n| root.join(n))
        .filter(|p| p.is_dir())
        .collect();
    if !known.is_empty() || !root.join(".shortcut-targets-by-id").is_dir() {
        return known;
    }
    fs::read_dir(root)
        .map(|rd| {
            rd.flatten()
                .filter(|e| !e.file_name().to_string_lossy().starts_with('.'))
                .map(|e| e.path())
                .filter(|p| p.is_dir())
                .collect()
        })
        .unwrap_or_default()
}

/// Find local sync folders of common cloud drives.
fn detect_cloud_folders(app: &AppHandle) -> Vec<CloudFolder> {
    let mut found = Vec::new();
    let home = app.path().home_dir().unwrap_or_default();
    let mut push = |name: &str, p: PathBuf| {
        if p.is_dir() && !found.iter().any(|f: &CloudFolder| f.path == p.to_string_lossy()) {
            found.push(CloudFolder { name: name.into(), path: p.to_string_lossy().into() });
        }
    };
    // Google Drive for desktop: a virtual drive (G: by default, but the user can
    // pick any letter) whose "My Drive" folder is named in the UI language.
    for letter in 'D'..='Z' {
        let root = PathBuf::from(format!("{letter}:\\"));
        for p in google_my_drive_dirs(&root) {
            push("Google Drive", p);
        }
    }
    for p in google_my_drive_dirs(&home.join("Google Drive")) {
        push("Google Drive", p);
    }
    for name in GOOGLE_MY_DRIVE_NAMES {
        push("Google Drive", home.join(name));
    }
    // Dropbox
    push("Dropbox", home.join("Dropbox"));
    // OneDrive (Windows sets these env vars)
    for var in ["OneDrive", "OneDriveConsumer", "OneDriveCommercial"] {
        if let Ok(p) = std::env::var(var) {
            push("OneDrive", PathBuf::from(p));
        }
    }
    push("OneDrive", home.join("OneDrive"));
    push("iCloud Drive", home.join("iCloudDrive"));
    // macOS File Provider locations
    if let Ok(rd) = fs::read_dir(home.join("Library").join("CloudStorage")) {
        for e in rd.flatten() {
            let n = e.file_name().to_string_lossy().to_string();
            if n.starts_with("GoogleDrive") {
                for p in google_my_drive_dirs(&e.path()) {
                    push("Google Drive", p);
                }
            } else if n.starts_with("Dropbox") {
                push("Dropbox", e.path());
            } else if n.starts_with("OneDrive") {
                push("OneDrive", e.path());
            }
        }
    }
    push(
        "iCloud Drive",
        home.join("Library").join("Mobile Documents").join("com~apple~CloudDocs"),
    );
    found
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryInfo {
    dir: String,
    default_dir: String,
    cloud: Vec<CloudFolder>,
    settings: settings::Settings,
    device_name: String,
    detected_device_name: String,
}

#[tauri::command]
pub fn library_info(app: AppHandle) -> LibraryInfo {
    let s = app.state::<SettingsState>().0.lock().unwrap().clone();
    let device_name = settings::effective_device_name(&s);
    LibraryInfo {
        dir: library_dir(&app).to_string_lossy().into(),
        default_dir: default_dir(&app).to_string_lossy().into(),
        cloud: detect_cloud_folders(&app),
        settings: s,
        device_name,
        detected_device_name: settings::detected_device_name(),
    }
}

#[tauri::command]
pub fn list_notes(state: State<'_, LibraryState>) -> Vec<Entry> {
    state.0.lock().unwrap().clone()
}

#[tauri::command]
pub async fn load_note(app: AppHandle, id: String) -> Result<String, String> {
    valid_id(&id)?;
    let p = library_dir(&app).join("notes").join(&id).join("note.json");
    fs::read_to_string(p).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn save_note(
    app: AppHandle,
    state: State<'_, LibraryState>,
    id: String,
    json: String,
    meta: Entry,
) -> Result<(), String> {
    valid_id(&id)?;
    let dir = library_dir(&app);
    write_atomic(&dir.join("notes").join(&id).join("note.json"), json.as_bytes()).map_err(|e| e.to_string())?;
    let snapshot = {
        let mut idx = state.0.lock().unwrap();
        match idx.iter_mut().find(|e| e.id == id) {
            Some(e) => *e = meta,
            None => {
                idx.insert(0, meta);
            }
        }
        idx.sort_by(|a, b| b.created.cmp(&a.created));
        idx.clone()
    };
    persist_index(dir, snapshot);
    Ok(())
}

/// Body: raw bytes. Headers: x-note, x-name.
#[tauri::command]
pub async fn write_note_file(app: AppHandle, request: Request<'_>) -> Result<(), String> {
    let h = |k: &str| request.headers().get(k).and_then(|v| v.to_str().ok()).map(str::to_string);
    let note = h("x-note").ok_or("missing x-note")?;
    let name = h("x-name").ok_or("missing x-name")?;
    valid_id(&note)?;
    valid_name(&name)?;
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("expected raw body".into());
    };
    let p = library_dir(&app).join("notes").join(note).join(name);
    let bytes = bytes.clone();
    tauri::async_runtime::spawn_blocking(move || write_atomic(&p, &bytes))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn delete_note(app: AppHandle, state: State<'_, LibraryState>, id: String) -> Result<(), String> {
    valid_id(&id)?;
    let dir = library_dir(&app);
    let _ = fs::remove_dir_all(dir.join("notes").join(&id));
    let snapshot = {
        let mut idx = state.0.lock().unwrap();
        idx.retain(|e| e.id != id);
        idx.clone()
    };
    persist_index(dir, snapshot);
    Ok(())
}

#[tauri::command]
pub fn reveal_note(app: AppHandle, id: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    valid_id(&id)?;
    let p = library_dir(&app).join("notes").join(&id).join("note.json");
    app.opener().reveal_item_in_dir(p).map_err(|e| e.to_string())
}

fn copy_dir(src: &Path, dst: &Path) -> std::io::Result<()> {
    fs::create_dir_all(dst)?;
    for e in fs::read_dir(src)? {
        let e = e?;
        let to = dst.join(e.file_name());
        if e.file_type()?.is_dir() {
            copy_dir(&e.path(), &to)?;
        } else if !to.exists() {
            fs::copy(e.path(), &to)?;
        }
    }
    Ok(())
}

/// Switch library folder; optionally copy existing notes over (merging).
#[tauri::command]
pub async fn set_library_dir(
    app: AppHandle,
    state: State<'_, LibraryState>,
    path: String,
    migrate: bool,
) -> Result<Vec<Entry>, String> {
    let old = library_dir(&app);
    let mut new = PathBuf::from(&path);
    // Keep things tidy inside a cloud drive root.
    if new.file_name().map(|n| n != "SnapNote").unwrap_or(true) {
        new = new.join("SnapNote");
    }
    fs::create_dir_all(new.join("notes")).map_err(|e| e.to_string())?;
    if migrate && old != new && old.join("notes").is_dir() {
        let (o, n) = (old.clone(), new.clone());
        tauri::async_runtime::spawn_blocking(move || copy_dir(&o.join("notes"), &n.join("notes")))
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| format!("Copying notes failed: {e}"))?;
    }
    {
        let st = app.state::<SettingsState>();
        let mut s = st.0.lock().unwrap();
        s.library_dir = Some(new.to_string_lossy().into());
        settings::save(&app, &s)?;
    }
    let _ = app.asset_protocol_scope().allow_directory(&new, true);
    let entries = tauri::async_runtime::spawn_blocking({
        let n = new.clone();
        move || rebuild_index(&n)
    })
    .await
    .map_err(|e| e.to_string())?;
    *state.0.lock().unwrap() = entries.clone();
    persist_index(new, entries.clone());
    Ok(entries)
}

#[tauri::command]
pub async fn pick_folder(app: AppHandle) -> Option<String> {
    use tauri_plugin_dialog::DialogExt;
    app.dialog().file().blocking_pick_folder().map(|p| p.to_string())
}

/// Paths the user picked in a Save dialog; only those may be written by `write_export`.
#[derive(Default)]
pub struct ExportState(pub Mutex<Vec<PathBuf>>);

#[tauri::command]
pub async fn save_as_dialog(
    app: AppHandle,
    state: State<'_, ExportState>,
    default_name: String,
    kind: String,
) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let mut d = app.dialog().file().set_file_name(&default_name);
    d = match kind.as_str() {
        "video" => d.add_filter("MP4 video", &["mp4"]).add_filter("WebM video", &["webm"]),
        "video-webm" => d.add_filter("WebM video", &["webm"]),
        _ => d.add_filter("PNG image", &["png"]).add_filter("JPEG image", &["jpg", "jpeg"]),
    };
    let Some(fp) = d.blocking_save_file() else {
        return Ok(None);
    };
    let p = fp.into_path().map_err(|e| e.to_string())?;
    state.0.lock().unwrap().push(p.clone());
    Ok(Some(p.to_string_lossy().into()))
}

/// Body: raw file bytes. Header: x-path (must come from `save_as_dialog`).
#[tauri::command]
pub async fn write_export(state: State<'_, ExportState>, request: Request<'_>) -> Result<(), String> {
    let path = request
        .headers()
        .get("x-path")
        .and_then(|v| v.to_str().ok())
        .map(|s| PathBuf::from(percent_decode(s)))
        .ok_or("missing x-path")?;
    {
        let mut allowed = state.0.lock().unwrap();
        let pos = allowed.iter().position(|p| *p == path).ok_or("path not approved")?;
        allowed.remove(pos);
    }
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("expected raw body".into());
    };
    let bytes = bytes.clone();
    tauri::async_runtime::spawn_blocking(move || fs::write(&path, &bytes))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

/// Header values must be ASCII, so the front end percent-encodes paths.
fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into()
}
