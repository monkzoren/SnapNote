//! Take over Win+Shift+S and Print Screen on Windows.
//!
//! Windows reserves Win+Shift+S for its own Snipping Tool, so it can't be
//! registered as a normal global shortcut. Instead a low-level keyboard hook
//! sees the key before the shell does, swallows it and starts a SnapNote
//! capture. Nothing is changed on the system: quit SnapNote (or untick the
//! setting) and Win+Shift+S opens Snipping Tool again.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use tauri::{AppHandle, Emitter};
use windows::Win32::Foundation::{HINSTANCE, LPARAM, LRESULT, WPARAM};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYBD_EVENT_FLAGS,
    KEYEVENTF_KEYUP, VIRTUAL_KEY, VK_CONTROL, VK_LWIN, VK_MENU, VK_RWIN, VK_SHIFT,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, GetMessageW, SetWindowsHookExW, HC_ACTION, KBDLLHOOKSTRUCT, LLKHF_INJECTED, MSG,
    WH_KEYBOARD_LL, WM_KEYDOWN, WM_KEYUP, WM_SYSKEYDOWN, WM_SYSKEYUP,
};

static APP: OnceLock<AppHandle> = OnceLock::new();
static ENABLED: AtomicBool = AtomicBool::new(false);
/// S is held down after we swallowed it (ignore auto-repeat, swallow its key-up).
static S_HELD: AtomicBool = AtomicBool::new(false);

const VK_S: u32 = 0x53;
const VK_SNAPSHOT: u32 = 0x2C; // Print Screen
/// An unassigned virtual key, used so releasing Win doesn't open the Start menu.
const VK_DUMMY: u16 = 0xE8;

pub fn set_enabled(on: bool) {
    ENABLED.store(on, Ordering::Relaxed);
}

fn pressed(vk: VIRTUAL_KEY) -> bool {
    unsafe { (GetAsyncKeyState(vk.0 as i32) as u16) & 0x8000 != 0 }
}

fn suppress_start_menu() {
    let key = |flags: KEYBD_EVENT_FLAGS| INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT { wVk: VIRTUAL_KEY(VK_DUMMY), wScan: 0, dwFlags: flags, time: 0, dwExtraInfo: 0 },
        },
    };
    let inputs = [key(KEYBD_EVENT_FLAGS(0)), key(KEYEVENTF_KEYUP)];
    unsafe {
        SendInput(&inputs, std::mem::size_of::<INPUT>() as i32);
    }
}

fn trigger() {
    if let Some(app) = APP.get() {
        // Keep the hook fast: Windows drops hooks that take too long.
        let app = app.clone();
        std::thread::spawn(move || {
            let _ = app.emit_to("main", "hotkey-capture", ());
        });
    }
}

unsafe extern "system" fn hook(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code == HC_ACTION as i32 && ENABLED.load(Ordering::Relaxed) {
        let kb = unsafe { &*(lparam.0 as *const KBDLLHOOKSTRUCT) };
        let injected = kb.flags.0 & LLKHF_INJECTED.0 != 0;
        let msg = wparam.0 as u32;
        let is_down = msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN;
        // Plain Print Screen (Alt/Ctrl+Print Screen keep their Windows meaning).
        if kb.vkCode == VK_SNAPSHOT && !injected && !pressed(VK_CONTROL) && !pressed(VK_MENU) {
            if is_down {
                trigger();
            }
            return LRESULT(1);
        }
        if kb.vkCode == VK_S && !injected {
            if is_down {
                if S_HELD.load(Ordering::Relaxed) {
                    return LRESULT(1); // auto-repeat of a swallowed press
                }
                let win = pressed(VK_LWIN) || pressed(VK_RWIN);
                if win && pressed(VK_SHIFT) && !pressed(VK_CONTROL) && !pressed(VK_MENU) {
                    S_HELD.store(true, Ordering::Relaxed);
                    suppress_start_menu();
                    trigger();
                    return LRESULT(1);
                }
            } else if (msg == WM_KEYUP || msg == WM_SYSKEYUP) && S_HELD.swap(false, Ordering::Relaxed) {
                return LRESULT(1);
            }
        }
    }
    unsafe { CallNextHookEx(None, code, wparam, lparam) }
}

/// Installs the hook on its own thread (it needs a message loop).
pub fn install(app: AppHandle, enabled: bool) {
    set_enabled(enabled);
    if APP.set(app).is_err() {
        return;
    }
    std::thread::spawn(|| unsafe {
        let hmod = GetModuleHandleW(None).ok().map(|h| HINSTANCE(h.0));
        if let Err(e) = SetWindowsHookExW(WH_KEYBOARD_LL, Some(hook), hmod, 0) {
            eprintln!("Win+Shift+S hook unavailable: {e}");
            return;
        }
        let mut msg = MSG::default();
        while GetMessageW(&mut msg, None, 0, 0).as_bool() {}
    });
}
