mod capture;
mod clip;
mod library;
mod settings;
#[cfg(windows)]
mod winkey;

use std::sync::Mutex;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, WindowEvent};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

use settings::{Settings, SettingsState};

fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

fn register_hotkey(app: &AppHandle, hotkey: &str) -> Result<(), String> {
    let gs = app.global_shortcut();
    let _ = gs.unregister_all();
    if hotkey.trim().is_empty() {
        return Ok(());
    }
    gs.register(hotkey).map_err(|e| format!("Could not register {hotkey}: {e}"))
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
        changed.then(|| s.hotkey.clone())
    };
    apply_autostart(&app, start_with_os);
    if let Some(h) = hotkey_changed {
        register_hotkey(&app, &h)?;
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
                .with_handler(|app, _shortcut, event| {
                    if event.state == ShortcutState::Pressed {
                        let _ = app.emit_to("main", "hotkey-capture", ());
                    }
                })
                .build(),
        )
        .manage(capture::CaptureState::default())
        .manage(library::ExportState::default())
        .setup(|app| {
            let handle = app.handle().clone();
            let s = settings::load(&handle);
            let hotkey = s.hotkey.clone();
            let start_with_os = s.start_with_os;
            #[cfg(windows)]
            winkey::install(handle.clone(), s.win_shift_s);
            app.manage(SettingsState(Mutex::new(s)));

            let dir = library::library_dir(&handle);
            let _ = std::fs::create_dir_all(dir.join("notes"));
            let _ = app.asset_protocol_scope().allow_directory(&dir, true);
            app.manage(library::LibraryState(Mutex::new(library::load_index(&dir))));

            apply_autostart(&handle, start_with_os);
            if let Err(e) = register_hotkey(&handle, &hotkey) {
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
