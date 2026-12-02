use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::{AppHandle, Manager};

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    /// Where notes live. Point it at a Google Drive / Dropbox / OneDrive folder to sync.
    pub library_dir: Option<String>,
    /// Global capture shortcut, e.g. "Alt+Shift+S".
    pub hotkey: String,
    /// Copy every fresh capture to the clipboard straight away (like Snipping Tool).
    pub auto_copy: bool,
    /// Closing the window keeps SnapNote in the tray so the hotkey stays live.
    pub close_to_tray: bool,
    /// Windows: Win+Shift+S and Print Screen open SnapNote instead of Snipping Tool.
    pub win_shift_s: bool,
    /// Launch at login, quietly into the tray.
    pub start_with_os: bool,
    /// Show the editor after a capture started from the tray / hotkey.
    /// Off = Snipping Tool style: copy + save to history only.
    pub open_editor: bool,
    pub default_mode: String,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            library_dir: None,
            hotkey: "Alt+Shift+S".into(),
            auto_copy: true,
            close_to_tray: true,
            win_shift_s: true,
            start_with_os: true,
            open_editor: true,
            default_mode: "rect".into(),
        }
    }
}

pub struct SettingsState(pub Mutex<Settings>);

fn settings_path(app: &AppHandle) -> PathBuf {
    app.path()
        .app_config_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("snapnote"))
        .join("settings.json")
}

pub fn load(app: &AppHandle) -> Settings {
    std::fs::read_to_string(settings_path(app))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

pub fn save(app: &AppHandle, s: &Settings) -> Result<(), String> {
    let p = settings_path(app);
    if let Some(dir) = p.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    std::fs::write(&p, serde_json::to_vec_pretty(s).unwrap()).map_err(|e| e.to_string())
}
