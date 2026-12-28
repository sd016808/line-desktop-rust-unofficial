mod sidecar;
mod stream;
mod update;
mod video;

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use serde_json::Value;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::webview::{PermissionKind, PermissionResponse};
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, WindowEvent};

use sidecar::Sidecar;

const TRAY_ID: &str = "main";
const APP_TITLE: &str = "Line Desktop Rust（非官方）";

/// Whether closing the window keeps the app running in the notification area, like LINE's own
/// desktop app, so new messages still raise notifications. The UI sets it from its settings.
struct CloseToTray(AtomicBool);

#[tauri::command]
fn set_close_to_tray(enabled: bool, setting: State<'_, CloseToTray>) {
    setting.0.store(enabled, Ordering::Relaxed);
}

/// Shows the unread count in the tray icon's tooltip.
#[tauri::command]
fn set_tray_unread(app: AppHandle, count: u32) {
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let tooltip = if count > 0 {
            format!("{APP_TITLE}：{count} 則未讀")
        } else {
            APP_TITLE.to_string()
        };
        let _ = tray.set_tooltip(Some(tooltip));
    }
}

fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// Puts the window on top of the others for an incoming call. Unlike show_main_window it leaves
/// the keyboard where it is: what the user is typing elsewhere must not end up in a chat.
#[tauri::command]
fn raise_window(app: AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        #[cfg(windows)]
        if let Ok(handle) = window.hwnd() {
            quietly::raise(handle);
        }
        #[cfg(not(windows))]
        {
            let _ = window.unminimize();
            let _ = window.show();
        }
    }
}

/// Showing the window through Tauri always takes the keyboard as well, so this asks Windows itself.
/// Tauri then goes on thinking that the window is hidden, and would not hide it a second time.
#[cfg(windows)]
mod quietly {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{
        HWND_NOTOPMOST, HWND_TOPMOST, IsIconic, SW_HIDE, SW_SHOWNA, SW_SHOWNOACTIVATE,
        SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SetWindowPos, ShowWindow,
    };

    pub fn raise(window: HWND) {
        unsafe {
            // The first also brings a minimized window back; the second keeps it maximized.
            let how = if IsIconic(window).as_bool() { SW_SHOWNOACTIVATE } else { SW_SHOWNA };
            let _ = ShowWindow(window, how);
            for place in [HWND_TOPMOST, HWND_NOTOPMOST] {
                let flags = SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE;
                let _ = SetWindowPos(window, Some(place), 0, 0, 0, 0, flags);
            }
        }
    }

    pub fn hide(window: HWND) {
        unsafe {
            let _ = ShowWindow(window, SW_HIDE);
        }
    }
}

fn build_tray(app: &tauri::App) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "開啟 Line Desktop Rust", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "結束", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &quit])?;
    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip(APP_TITLE)
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open" => show_main_window(app),
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    Ok(())
}

/// Forwards one request from the UI to the LINE sidecar and returns its result.
#[tauri::command]
async fn line_request(
    app: AppHandle,
    sidecar: State<'_, Sidecar>,
    method: String,
    params: Option<Value>,
) -> Result<Value, String> {
    let timeout = match method.as_str() {
        // 200 MB over a slow line. Giving up here would call a file unsent that still arrives.
        "messages.sendFile" => Duration::from_secs(3600),
        // Downloading a large video can take minutes.
        "media.get" | "media.save" | "albums.file" | "albums.save"
        | "notes.create" => Duration::from_secs(900),
        "chats.list" | "messages.list" | "stickers.owned" => Duration::from_secs(90),
        _ => Duration::from_secs(45),
    };
    sidecar
        .request(&app, &method, params.unwrap_or(Value::Null), timeout)
        .await
}

/// Passes something on to the sidecar that needs no answer, such as the sound of a call. Not
/// async, because Tauri then runs these one after the other, in the order the UI sent them.
#[tauri::command]
fn line_notify(app: AppHandle, sidecar: State<'_, Sidecar>, method: String, params: Option<Value>) {
    sidecar.notify(&app, &method, params.unwrap_or(Value::Null));
}

/// Stops the sidecar if it is running and starts a fresh one.
#[tauri::command]
fn line_restart(app: AppHandle, sidecar: State<'_, Sidecar>) -> Result<(), String> {
    sidecar.restart(&app)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        // One copy at a time: a second copy would open a second LINE connection with the same
        // login. Starting it again just brings the open (or hidden) window to the front.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main_window(app);
        }))
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        // Calls need the microphone. The window only ever shows this app's own pages, so there is
        // no need for the browser's question; Windows' own privacy setting still applies.
        .on_permission_request(|_webview, kind| match kind {
            PermissionKind::Microphone => PermissionResponse::Allow,
            _ => PermissionResponse::Default,
        })
        .register_asynchronous_uri_scheme_protocol(stream::SCHEME, stream::answer)
        .manage(Sidecar::default())
        .manage(update::Ready::default())
        .manage(video::Running::default())
        .manage(CloseToTray(AtomicBool::new(true)))
        .setup(|app| {
            video::clean_up(app.handle());
            if let Err(err) = build_tray(app) {
                eprintln!("[tray] failed to create the tray icon: {err}");
            }
            if let Err(err) = app.state::<Sidecar>().start(app.handle()) {
                eprintln!("[sidecar] failed to start: {err}");
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let app = window.app_handle();
                let to_tray = window.label() == "main"
                    && app.state::<CloseToTray>().0.load(Ordering::Relaxed)
                    && app.tray_by_id(TRAY_ID).is_some();
                if to_tray {
                    api.prevent_close();
                    let _ = window.hide();
                    #[cfg(windows)]
                    if let Ok(handle) = window.hwnd() {
                        quietly::hide(handle);
                    }
                    let _ = window.emit("hidden-to-tray", ());
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            line_request,
            line_notify,
            line_restart,
            raise_window,
            set_close_to_tray,
            set_tray_unread,
            update::update_fetch,
            update::update_install,
            video::video_info,
            video::video_shrink,
            video::video_cancel,
            video::video_forget
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|app, event| {
        if let RunEvent::Exit = event {
            app.state::<Sidecar>().shut_down();
        }
    });
}
