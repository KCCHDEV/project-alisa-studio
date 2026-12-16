use super::stop_services;
use std::time::Duration;
use tauri::{async_runtime::Mutex, AppHandle, State};
use tauri_plugin_updater::{Update, UpdaterExt};

#[derive(Default)]
pub struct Pending(Mutex<Option<(Update, Option<Vec<u8>>)>>);

#[tauri::command]
pub async fn check_update(
    app: AppHandle,
    state: State<'_, Pending>,
) -> Result<Option<serde_json::Value>, String> {
    let mut pending = state.0.try_lock().map_err(|_| "An update is in progress")?;
    *pending = None;
    let handle = app.clone();
    let updater = app
        .updater_builder()
        .timeout(Duration::from_secs(20))
        .on_before_exit(move || {
            stop_services(&handle);
            handle.cleanup_before_exit();
        })
        .build()
        .map_err(|e| e.to_string())?;
    let Some(mut update) = updater.check().await.map_err(|e| e.to_string())? else {
        return Ok(None);
    };
    if update.download_url.scheme() != "https"
        || update.download_url.host_str() != Some("github.com")
        || !update
            .download_url
            .path()
            .starts_with("/KCCHDEV/project-alisa-studio/releases/download/")
    {
        return Err("The package is outside the Alisa release repository".into());
    }
    update.timeout = Some(Duration::from_secs(600));
    let info = serde_json::json!({"version": update.version, "notes": update.body});
    *pending = Some((update, None));
    Ok(Some(info))
}

#[tauri::command]
pub async fn download_update(
    state: State<'_, Pending>,
    version: String,
    progress: tauri::ipc::Channel<(u64, Option<u64>)>,
) -> Result<(), String> {
    let mut pending = state.0.try_lock().map_err(|_| "An update is in progress")?;
    let (update, bytes) = pending
        .as_mut()
        .filter(|(u, _)| u.version == version)
        .ok_or("Check for updates again")?;
    let mut received = 0;
    let mut last = 0;
    // The plugin verifies the signature before returning any installable bytes.
    *bytes = Some(
        update
            .download(
                |chunk, total| {
                    received += chunk as u64;
                    if received - last >= 256 * 1024 || Some(received) == total {
                        let _ = progress.send((received, total));
                        last = received;
                    }
                },
                || {},
            )
            .await
            .map_err(|e| e.to_string())?,
    );
    Ok(())
}

#[tauri::command]
pub async fn install_update(
    app: AppHandle,
    state: State<'_, Pending>,
    version: String,
) -> Result<(), String> {
    if cfg!(debug_assertions) {
        return Err("Install updates from a packaged build".into());
    }
    let mut pending = state.0.try_lock().map_err(|_| "An update is in progress")?;
    let (update, Some(bytes)) = pending
        .as_ref()
        .filter(|(u, _)| u.version == version)
        .ok_or("Check for updates again")?
    else {
        return Err("Download the update first".into());
    };
    update.install(bytes).map_err(|e| e.to_string())?;
    *pending = None;
    stop_services(&app);
    app.restart()
}
