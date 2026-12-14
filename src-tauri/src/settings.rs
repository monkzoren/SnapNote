use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Manager};

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    /// Where notes live. Point it at a Google Drive / Dropbox / OneDrive folder to sync.
    pub library_dir: Option<String>,
    /// Optional friendly machine name recorded on captures (defaults to OS hostname).
    pub device_name: Option<String>,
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
            device_name: None,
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

/// Best-effort OS machine name, cached once per process.
pub fn detected_device_name() -> String {
    static NAME: OnceLock<String> = OnceLock::new();
    NAME.get_or_init(|| {
        let env_name = std::env::var("COMPUTERNAME")
            .or_else(|_| std::env::var("HOSTNAME"))
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        if let Some(n) = env_name {
            return clean_hostname(&n);
        }
        if let Ok(s) = std::fs::read_to_string("/etc/hostname") {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                return clean_hostname(trimmed);
            }
        }
        if let Ok(out) = std::process::Command::new("hostname").output() {
            if out.status.success() {
                let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
                if !s.is_empty() {
                    return clean_hostname(&s);
                }
            }
        }
        if cfg!(target_os = "macos") {
            "This Mac".into()
        } else if cfg!(target_os = "windows") {
            "This PC".into()
        } else {
            "Desktop".into()
        }
    })
    .clone()
}

fn clean_hostname(raw: &str) -> String {
    raw.trim()
        .strip_suffix(".local")
        .unwrap_or(raw.trim())
        .to_string()
}

pub fn effective_device_name(s: &Settings) -> String {
    s.device_name
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string)
        .unwrap_or_else(detected_device_name)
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
