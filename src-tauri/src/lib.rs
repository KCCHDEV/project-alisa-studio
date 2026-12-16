use alisa_core::bridge::PingResult;
use alisa_core::config::ProjectSettings;
use alisa_core::plugins::{InstalledPlugin, PluginsView};
use alisa_core::runtime::{self, RuntimeReport, SandboxStatus};
use alisa_core::service::{CoreService, CoreStatus, ProjectView};
use alisa_core::terminal::{TerminalEvent, TerminalManager, TerminalRequest, TerminalSessionInfo, TerminalSnapshot, TerminalStatus};
use std::net::TcpStream;
use std::path::PathBuf;
use std::process::{Child, Command};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{Emitter, Manager, State, UserAttentionType, Window};

#[derive(Clone)]
struct ServerProcess(Arc<Mutex<Option<Child>>>);

/// The Rust core: Claude Code bridge, per-project integrations, runtimes.
struct Core(Arc<CoreService>);

/// Integrated-terminal shells. Their events go to the webview as
/// `alisa://terminal`, in the same shape the old WebSocket protocol used.
struct Terminals(Arc<TerminalManager>);

const TERMINAL_EVENT: &str = "alisa://terminal";

fn is_port_open(port: u16) -> bool {
    TcpStream::connect_timeout(
        &std::net::SocketAddr::from(([127, 0, 0, 1], port)),
        Duration::from_millis(300),
    ).is_ok()
}

/// The folder shared with the Bun backend.
///
/// Packaged builds hand Tauri's app-data folder to the backend. In development
/// the backend is started by `scripts/desktop-dev.ts`, which picks its own
/// folder, so the same rule is mirrored here.
fn config_dir(app: &tauri::App) -> PathBuf {
    if let Some(dir) = std::env::var_os("ALISA_CONFIG_DIR").filter(|dir| !dir.is_empty()) {
        return PathBuf::from(dir);
    }
    if cfg!(debug_assertions) {
        // Same as Node's `process.env.X || fallback`: an empty value counts as unset.
        let var = |name: &str| std::env::var_os(name).filter(|value| !value.is_empty()).map(PathBuf::from);
        let home = var(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).unwrap_or_default();
        if cfg!(windows) {
            let local = var("LOCALAPPDATA").unwrap_or_else(|| home.join("AppData").join("Local"));
            return local.join("com.project.alisa");
        }
        if cfg!(target_os = "macos") {
            return home.join("Library").join("Application Support").join("com.project.alisa");
        }
        let data = var("XDG_DATA_HOME").unwrap_or_else(|| home.join(".local").join("share"));
        return data.join("com.project.alisa");
    }
    app.path().app_data_dir().unwrap_or_else(|_| PathBuf::from("."))
}

/// Flash the taskbar button of a window that is in the background.
///
/// On Windows, tao's `request_user_attention` asks `GetActiveWindow()` on the UI
/// thread, which still names this window after another app took the
/// foreground, so it returns without flashing. `FlashWindowEx` is called here
/// instead: "needs you" flashes until the window is back in front, "finished"
/// flashes a few times and leaves the button highlighted.
#[cfg(windows)]
fn flash_taskbar(window: &tauri::WebviewWindow, kind: UserAttentionType) {
    use std::ffi::c_void;
    #[repr(C)]
    struct FlashWindowInfo {
        size: u32,
        hwnd: *mut c_void,
        flags: u32,
        count: u32,
        timeout: u32,
    }
    #[link(name = "user32")]
    extern "system" {
        fn FlashWindowEx(info: *const FlashWindowInfo) -> i32;
        fn GetForegroundWindow() -> *mut c_void;
    }
    const FLASHW_TRAY: u32 = 0x2;
    const FLASHW_TIMERNOFG: u32 = 0xC;
    let Ok(hwnd) = window.hwnd() else { return };
    let hwnd = hwnd.0 as *mut c_void;
    let (flags, count) = match kind {
        UserAttentionType::Critical => (FLASHW_TRAY | FLASHW_TIMERNOFG, 0),
        UserAttentionType::Informational => (FLASHW_TRAY, 3),
    };
    let info = FlashWindowInfo { size: std::mem::size_of::<FlashWindowInfo>() as u32, hwnd, flags, count, timeout: 0 };
    // SAFETY: plain user32 calls on this app's own top-level window handle,
    // with a correctly sized FLASHWINFO that lives for the call.
    unsafe {
        if GetForegroundWindow() != hwnd {
            FlashWindowEx(&info);
        }
    }
}

#[cfg(not(windows))]
fn flash_taskbar(window: &tauri::WebviewWindow, kind: UserAttentionType) {
    let _ = window.request_user_attention(Some(kind));
}

#[tauri::command]
fn minimize_window(window: Window) {
    let _ = window.minimize();
}

#[tauri::command]
fn toggle_maximize_window(window: Window) {
    if let Ok(is_max) = window.is_maximized() {
        if is_max {
            let _ = window.unmaximize();
        } else {
            let _ = window.maximize();
        }
    }
}

#[tauri::command]
fn close_window(window: Window) {
    let _ = window.close();
}

#[tauri::command]
fn is_server_running() -> bool {
    is_port_open(3101)
}

#[tauri::command]
async fn open_folder_dialog() -> Result<Option<String>, String> {
    let folder = rfd::AsyncFileDialog::new()
        .set_title("Select Project Workspace Folder")
        .pick_folder()
        .await;

    Ok(folder.map(|f| f.path().to_string_lossy().to_string()))
}

#[tauri::command]
fn core_status(core: State<'_, Core>) -> CoreStatus {
    core.0.status()
}

#[tauri::command]
fn integrations_get(core: State<'_, Core>, project: String) -> ProjectView {
    core.0.project(&project)
}

#[tauri::command]
fn integrations_save(core: State<'_, Core>, settings: ProjectSettings) -> Result<ProjectView, String> {
    core.0.save_project(settings)
}

#[tauri::command]
async fn bridge_ping(core: State<'_, Core>, project: String) -> Result<PingResult, String> {
    let service = core.0.clone();
    Ok(service.ping(&project).await)
}

#[tauri::command]
async fn runtime_detect() -> Result<RuntimeReport, String> {
    Ok(runtime::detect().await)
}

#[tauri::command]
async fn sandbox_action(core: State<'_, Core>, project: String, action: String) -> Result<SandboxStatus, String> {
    let settings = core.0.store().project(&project);
    let engine = runtime::engine_for(settings.runtime.kind)
        .ok_or("Choose Docker or Podman as this project's runtime first")?;
    let mut status = match action.as_str() {
        "status" => runtime::sandbox_status(&engine, &project).await,
        "start" => runtime::sandbox_start(&engine, &project, &settings.runtime).await?,
        "stop" => runtime::sandbox_stop(&engine, &project).await?,
        "remove" => runtime::sandbox_remove(&engine, &project).await?,
        other => return Err(format!("Unknown sandbox action: {other}")),
    };
    status.engine = runtime::engine_name(settings.runtime.kind).unwrap_or_default().to_string();
    Ok(status)
}

#[tauri::command]
async fn terminal_start(core: State<'_, Core>, terminals: State<'_, Terminals>, request: TerminalRequest) -> Result<TerminalSessionInfo, String> {
    let service = core.0.clone();
    let spec = service.terminal_spec(&request).await?;
    terminals.0.start(spec)
}

#[tauri::command]
fn terminal_input(terminals: State<'_, Terminals>, session_id: String, data: String) -> Result<(), String> {
    terminals.0.write(&session_id, &data)
}

#[tauri::command]
fn terminal_resize(terminals: State<'_, Terminals>, session_id: String, cols: u16, rows: u16) -> Result<(), String> {
    terminals.0.resize(&session_id, cols, rows)
}

#[tauri::command]
fn terminal_stop(terminals: State<'_, Terminals>, session_id: String, reason: Option<String>) -> bool {
    terminals.0.stop(&session_id, reason.as_deref().filter(|reason| !reason.trim().is_empty()).unwrap_or("Stopped by user"))
}

/// Coding agents that a terminal tab can start: whether each is on PATH, how
/// to install it here, and its launch options.
#[tauri::command]
async fn terminal_agents() -> Vec<alisa_core::agents::AgentView> {
    tauri::async_runtime::spawn_blocking(alisa_core::agents::views).await.unwrap_or_default()
}

#[tauri::command]
fn terminal_list(terminals: State<'_, Terminals>) -> Vec<TerminalSnapshot> {
    terminals.0.list()
}

// -- Skills and plugins ------------------------------------------------------

#[tauri::command]
async fn plugins_list(core: State<'_, Core>, project: String) -> Result<PluginsView, String> {
    let core = core.0.clone();
    // Looking at the project's files and PATH can take a moment.
    tauri::async_runtime::spawn_blocking(move || core.plugins_view(&project)).await.map_err(|error| error.to_string())
}

#[tauri::command]
async fn plugins_install(core: State<'_, Core>, source: String) -> Result<InstalledPlugin, String> {
    core.0.plugins_install(&source).await
}

#[tauri::command]
async fn plugins_update(core: State<'_, Core>, name: String) -> Result<InstalledPlugin, String> {
    core.0.plugins_update(&name).await
}

#[tauri::command]
fn plugins_remove(core: State<'_, Core>, name: String) -> Result<(), String> {
    core.0.plugins_remove(&name)
}

/// `allow_code` is the user's confirmation that a plugin with hooks or servers may run.
#[tauri::command]
async fn plugins_enable(core: State<'_, Core>, project: String, name: String, enabled: bool, allow_code: Option<bool>) -> Result<PluginsView, String> {
    let core = core.0.clone();
    tauri::async_runtime::spawn_blocking(move || core.plugins_enable(&project, &name, enabled, allow_code.unwrap_or(false))).await.map_err(|error| error.to_string())?
}

#[tauri::command]
fn plugins_read_file(core: State<'_, Core>, name: String, path: String) -> Result<String, String> {
    core.0.plugins_read_file(&name, &path)
}

/// Install the plugins that come with Alisa again (after a failed first try).
#[tauri::command]
async fn plugins_install_bundled(core: State<'_, Core>, project: String) -> Result<PluginsView, String> {
    let service = core.0.clone();
    Ok(service.plugins_install_bundled(&project).await)
}

// -- One gateway for every agent ---------------------------------------------

#[tauri::command]
fn agents_routing_get(core: State<'_, Core>) -> alisa_core::service::AgentsView {
    core.0.agents_view()
}

#[tauri::command]
fn agents_routing_save(core: State<'_, Core>, routing: alisa_core::config::AgentRouting) -> Result<alisa_core::service::AgentsView, String> {
    core.0.save_agents(routing)
}

/// Token usage of the project's Claude Code turns; days follow the UI's zone.
#[tauri::command]
fn usage_get(core: State<'_, Core>, project: String, utc_offset_minutes: Option<i32>) -> alisa_core::usage::UsageView {
    core.0.usage_view(&project, utc_offset_minutes.unwrap_or(0))
}

#[tauri::command]
fn usage_clear(core: State<'_, Core>, project: String) -> Result<(), String> {
    core.0.usage_clear(&project)
}

#[tauri::command]
fn launch_claude_code(core: State<'_, Core>, project: String) -> Result<String, String> {
    let (env, unset) = core.0.claude_env(&project)?;
    let routed = !env.is_empty();
    let args = core.0.agent_launch_args(&project, "claude");
    let plugins = args.len() / 2;
    let message = alisa_core::launcher::launch_claude_code(&project, &env, &unset, &args, core.0.config_dir())?;
    let message = if routed { format!("{message} · routed through Alisa") } else { format!("{message} · using your normal Claude account") };
    Ok(match plugins {
        0 => message,
        1 => format!("{message} · 1 plugin"),
        count => format!("{message} · {count} plugins"),
    })
}

mod updates;

fn stop_services(app: &tauri::AppHandle) {
    if let Some(terminals) = app.try_state::<Terminals>() {
        terminals.0.dispose_all();
    }
    if let Some(core) = app.try_state::<Core>() {
        core.0.stop();
    }
    if let Some(state) = app.try_state::<ServerProcess>() {
        if let Ok(mut lock) = state.0.lock() {
            if let Some(mut child) = lock.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let server_handle = Arc::new(Mutex::new(None));
    let server_handle_for_setup = server_handle.clone();

    tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(updates::Pending::default())
        .manage(ServerProcess(server_handle))
        .invoke_handler(tauri::generate_handler![
            updates::check_update,
            updates::download_update,
            updates::install_update,
            minimize_window,
            toggle_maximize_window,
            close_window,
            is_server_running,
            open_folder_dialog,
            core_status,
            integrations_get,
            integrations_save,
            bridge_ping,
            runtime_detect,
            sandbox_action,
            launch_claude_code,
            terminal_start,
            terminal_input,
            terminal_resize,
            terminal_stop,
            terminal_list,
            terminal_agents,
            plugins_list,
            plugins_install,
            plugins_update,
            plugins_remove,
            plugins_enable,
            plugins_read_file,
            plugins_install_bundled,
            agents_routing_get,
            agents_routing_save,
            usage_get,
            usage_clear,
        ])
        .setup(move |app| {
            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }

            let data_dir = config_dir(app);
            std::fs::create_dir_all(&data_dir)?;

            // The Rust core starts first so the hand-off file exists before the
            // backend spawns anything for a project.
            let core = CoreService::new(&data_dir);
            app.manage(Core(core.clone()));
            let emitter = app.handle().clone();
            app.manage(Terminals(TerminalManager::new(Arc::new(move |event| {
                // An agent that finished or waits on the user flashes the taskbar
                // when Alisa is in the background.
                if let TerminalEvent::Status { status, agent: Some(_), .. } = &event {
                    if let Some(window) = emitter.get_webview_window("main").filter(|window| !window.is_focused().unwrap_or(true)) {
                        let kind = match status {
                            TerminalStatus::Attention => Some(UserAttentionType::Critical),
                            TerminalStatus::Idle => Some(UserAttentionType::Informational),
                            TerminalStatus::Working => None,
                        };
                        if let Some(kind) = kind {
                            flash_taskbar(&window, kind);
                        }
                    }
                }
                let _ = emitter.emit(TERMINAL_EVENT, event);
            }))));
            tauri::async_runtime::spawn(async move {
                match core.start(0).await {
                    Ok(url) => log::info!("Claude Code bridge listening on {url}"),
                    Err(error) => log::error!("{error}"),
                }
                // Superpowers, Caveman and Ponytail: installed on first start,
                // on in every project.
                core.install_bundled();
            });

            // Development uses beforeDevCommand; packaged builds own their backend.
            if !cfg!(debug_assertions) {
                if is_port_open(3101) {
                    return Err("Port 3101 is occupied. Close the other Alisa backend before starting.".into());
                }
                let resource_dir = app.path().resource_dir()?;
                let name = if cfg!(windows) { "alisa-server.exe" } else { "alisa-server" };
                let mut cmd = Command::new(resource_dir.join("binaries").join(name));
                cmd.current_dir(&data_dir)
                    .env("ALISA_CONFIG_DIR", &data_dir)
                    .env("ALISA_RESOURCES_DIR", &resource_dir);
                #[cfg(windows)]
                {
                    use std::os::windows::process::CommandExt;
                    cmd.creation_flags(0x08000000);
                }
                let child = cmd.spawn()?;
                *server_handle_for_setup.lock().map_err(|_| "Backend process lock failed")? = Some(child);
            }

            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                stop_services(window.app_handle());
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
