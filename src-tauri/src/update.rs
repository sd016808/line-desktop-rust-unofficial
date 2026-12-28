//! Updates from the project's GitHub releases. The new installer is fetched in the background and
//! must carry this project's signature; it runs only when the user says so.

use std::sync::Mutex;
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::sidecar::Sidecar;

/// Finding out whether there is an update, not downloading it.
const CHECK_LIMIT: Duration = Duration::from_secs(30);

/// An update that has been downloaded and whose signature is right.
#[derive(Default)]
pub struct Ready(Mutex<Option<(Update, Vec<u8>)>>);

#[derive(Serialize)]
pub struct NewVersion {
    version: String,
}

/// Looks for a newer version and downloads it. Null when this is the newest one.
#[tauri::command]
pub async fn update_fetch(app: AppHandle, ready: State<'_, Ready>) -> Result<Option<NewVersion>, String> {
    let handle = app.clone();
    let found = app
        .updater_builder()
        .timeout(CHECK_LIMIT)
        // The app ends as soon as the installer starts. The installer replaces the sidecar's file
        // too, which works only once the sidecar has stopped.
        .on_before_exit(move || handle.state::<Sidecar>().shut_down())
        .build()
        .map_err(|e| e.to_string())?
        .check()
        .await
        .map_err(|e| e.to_string())?;
    let Some(mut update) = found else {
        return Ok(None);
    };
    let answer = NewVersion { version: update.version.clone() };
    if ready.0.lock().unwrap().as_ref().is_some_and(|(have, _)| have.version == update.version) {
        return Ok(Some(answer));
    }
    update.timeout = Some(Duration::from_secs(1800));
    let installer = update.download(|_, _| {}, || {}).await.map_err(|e| e.to_string())?;
    *ready.0.lock().unwrap() = Some((update, installer));
    Ok(Some(answer))
}

/// Runs the installer that `update_fetch` got; it closes this app and opens the new version.
#[tauri::command]
pub async fn update_install(ready: State<'_, Ready>) -> Result<(), String> {
    let (update, installer) = ready.0.lock().unwrap().take().ok_or("還沒有下載好的更新")?;
    update.install(&installer).map_err(|e| {
        let reason = e.to_string();
        *ready.0.lock().unwrap() = Some((update, installer));
        reason
    })
}
