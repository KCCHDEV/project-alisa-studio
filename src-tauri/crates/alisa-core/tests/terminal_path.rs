//! A command on the app's own PATH is both shown as installed and found by
//! the shell in a real terminal (on Windows a PTY's environment otherwise
//! comes from the registry). Its own test binary, because it changes PATH.

use alisa_core::service::CoreService;
use alisa_core::terminal::{expand_env_vars, on_path, search_path, TerminalEvent, TerminalManager, TerminalRequest};
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[test]
fn environment_names_expand_like_windows_does() {
    std::env::set_var("ALISA_PATH_TEST_ROOT", r"C:\Root");
    assert_eq!(expand_env_vars(r"%ALISA_PATH_TEST_ROOT%\bin;x"), r"C:\Root\bin;x");
    assert_eq!(expand_env_vars("%ALISA_NO_SUCH_VARIABLE%;50%;%"), "%ALISA_NO_SUCH_VARIABLE%;50%;%");
    assert_eq!(expand_env_vars("plain"), "plain");
}

#[tokio::test]
async fn commands_on_the_app_path_run_in_terminals() {
    let root = std::env::temp_dir().join(format!("alisa-path-{}", uuid::Uuid::new_v4().simple()));
    let bin = root.join("only-in-app-path");
    let project = root.join("project");
    std::fs::create_dir_all(&bin).unwrap();
    std::fs::create_dir_all(&project).unwrap();
    #[cfg(windows)]
    std::fs::write(bin.join("alisa-path-probe.cmd"), "@echo off\r\necho PROBE_%1_RAN\r\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let probe = bin.join("alisa-path-probe");
        std::fs::write(&probe, "#!/bin/sh\necho PROBE_$1_RAN\n").unwrap();
        std::fs::set_permissions(&probe, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let before = std::env::var_os("PATH").unwrap_or_default();
    let mut dirs = vec![bin.clone()];
    dirs.extend(std::env::split_paths(&before));
    std::env::set_var("PATH", std::env::join_paths(dirs).unwrap());

    assert!(on_path("alisa-path-probe"));
    let searched: Vec<_> = std::env::split_paths(&search_path().unwrap()).collect();
    assert_eq!(searched.first(), Some(&bin), "the app's PATH comes first");
    // Windows merges two lists; elsewhere PATH is passed on as it is.
    if cfg!(windows) {
        let lowered: Vec<String> = searched.iter().map(|dir| dir.to_string_lossy().trim_end_matches(['\\', '/']).to_lowercase()).collect();
        let mut unique = lowered.clone();
        unique.sort();
        unique.dedup();
        assert_eq!(unique.len(), lowered.len(), "no folder is listed twice");
    }

    let config = root.join("config");
    let service = CoreService::new(&config);
    let events: Arc<Mutex<Vec<TerminalEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = events.clone();
    let manager = TerminalManager::with_limits(Arc::new(move |event| sink.lock().unwrap().push(event)), 4, Duration::from_secs(600));
    let request = TerminalRequest { project: project.to_string_lossy().into_owned(), target: "local".into(), pty: true, cols: Some(100), rows: Some(30), ..Default::default() };
    let info = manager.start(service.terminal_spec(&request).await.unwrap()).unwrap();
    manager.write(&info.id, "alisa-path-probe OK\r").unwrap();
    let mut seen = String::new();
    for _ in 0..400 {
        seen = events
            .lock()
            .unwrap()
            .iter()
            .filter_map(|event| match event {
                TerminalEvent::Output { session_id, data, .. } if *session_id == info.id => Some(data.clone()),
                _ => None,
            })
            .collect();
        if seen.contains("PROBE_OK_RAN") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    manager.stop(&info.id, "done");
    std::env::set_var("PATH", before);
    assert!(seen.contains("PROBE_OK_RAN"), "the shell did not find the command: {seen}");
    tokio::time::sleep(Duration::from_millis(500)).await;
    std::fs::remove_dir_all(root).ok();
}
