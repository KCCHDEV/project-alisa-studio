//! Sandbox lifecycle and sandbox terminals against `examples/fake_engine.rs`,
//! a stand-in for the docker CLI, so this runs on machines without Docker.
//!
//! This is its own test binary because it points `ALISA_DOCKER_PATH` (process
//! wide) at the fake engine.

use alisa_core::config::{RuntimeKind, RuntimeSettings};
use alisa_core::runtime;
use alisa_core::service::CoreService;
use alisa_core::terminal::{TerminalEvent, TerminalManager, TerminalRequest};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

fn fake_engine() -> PathBuf {
    // `cargo test` builds examples into target/<profile>/examples; the test
    // binary itself sits somewhere below target/<profile> (the layout differs
    // between Cargo versions), so search its parent folders.
    let exe = std::env::current_exe().unwrap();
    let name = if cfg!(windows) { "fake_engine.exe" } else { "fake_engine" };
    exe.ancestors()
        .map(|dir| dir.join("examples").join(name))
        .find(|candidate| candidate.is_file())
        .unwrap_or_else(|| panic!("fake engine not found above {}; run `cargo test -p alisa-core` (it builds examples)", exe.display()))
}

fn temp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("alisa-sbx-{name}-{}", uuid::Uuid::new_v4().simple()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[tokio::test]
async fn sandbox_lifecycle_and_shell_through_the_engine_cli() {
    let engine = fake_engine();
    let state = temp_dir("state").join("engine.json");
    std::env::set_var("ALISA_FAKE_ENGINE_STATE", &state);
    std::env::set_var("ALISA_DOCKER_PATH", &engine);
    let engine = engine.to_string_lossy().into_owned();

    // Detection reports the engine through the override.
    let report = runtime::detect().await;
    assert!(report.docker.installed && report.docker.daemon_running, "{:?}", report.docker);
    assert_eq!(report.docker.name, "docker");
    assert_eq!(report.docker.server_version.as_deref(), Some("99.0.0-fake"));

    let config_dir = temp_dir("config");
    let project = temp_dir("project");
    let project_path = project.to_string_lossy().into_owned();
    let service = CoreService::new(&config_dir);
    let mut settings = service.store().project(&project_path);
    settings.runtime = RuntimeSettings { kind: RuntimeKind::Docker, network: false, memory: "1g".into(), agent_commands: true, ..Default::default() };
    service.save_project(settings.clone()).unwrap();

    // Not created yet.
    let status = runtime::sandbox_status(&engine, &project_path).await;
    assert!(!status.exists && !status.running && status.error.is_none(), "{status:?}");

    // Create: the run arguments carry the mount, limits and no network.
    let status = runtime::sandbox_start(&engine, &project_path, &settings.runtime).await.unwrap();
    assert!(status.exists && status.running, "{status:?}");
    assert_eq!(status.image.as_deref(), Some(runtime::DEFAULT_IMAGE));
    let saved: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&state).unwrap()).unwrap();
    let run_args: Vec<String> = serde_json::from_value(saved[&status.name]["args"].clone()).unwrap();
    assert!(run_args.windows(2).any(|pair| pair == ["--network", "none"]));
    assert!(run_args.windows(2).any(|pair| pair == ["--memory", "1g"]));
    assert!(run_args.iter().any(|arg| arg.starts_with("type=bind,") && arg.ends_with("target=/workspace")));

    // Starting again is a no-op; stop, then start brings the same container back.
    assert!(runtime::sandbox_start(&engine, &project_path, &settings.runtime).await.unwrap().running);
    assert!(!runtime::sandbox_stop(&engine, &project_path).await.unwrap().running);

    // A sandbox terminal restarts the stopped container and talks to it.
    let events = Arc::new(Mutex::new(Vec::<TerminalEvent>::new()));
    let sink_events = events.clone();
    let manager = TerminalManager::new(Arc::new(move |event| sink_events.lock().unwrap().push(event)));
    let request = TerminalRequest { project: project_path.clone(), target: "sandbox".into(), ..Default::default() };
    let spec = service.terminal_spec(&request).await.unwrap();
    assert_eq!(spec.program, engine);
    assert_eq!(spec.args[..6], ["exec", "--interactive", "--env", "TERM=dumb", "--workdir", "/workspace"]);
    assert!(runtime::sandbox_status(&engine, &project_path).await.running, "opening the shell started the sandbox");
    let info = manager.start(spec).unwrap();
    assert_eq!(info.display.label.as_deref(), Some(format!("docker · {}", status.name).as_str()));
    assert!(!info.display.claude_routed);
    manager.write(&info.id, "ls -la\nexit\n").unwrap();
    let exited = wait_for(&events, |event| matches!(event, TerminalEvent::Exit { .. })).await;
    assert!(exited, "the sandbox shell ended");
    let output = output_of(&events);
    assert!(output.contains("fake shell in alisa-sbx-"), "{output}");
    assert!(output.contains("sandbox$ ls -la"), "{output}");

    // Remove deletes the container; the project folder stays.
    let removed = runtime::sandbox_remove(&engine, &project_path).await.unwrap();
    assert!(!removed.exists);
    assert!(project.is_dir());

    // The hand-off tells Bun which engine and container to exec into.
    let handoff: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(config_dir.join(".alisa-bridge.json")).unwrap()).unwrap();
    let runtime_handoff = handoff["projects"].as_object().unwrap().values().next().unwrap()["runtime"].clone();
    assert_eq!(runtime_handoff["kind"], "docker");
    assert_eq!(runtime_handoff["engine"], engine);
    assert_eq!(runtime_handoff["container"], status.name);
    assert_eq!(runtime_handoff["agentCommands"], true);

    // A project without a runtime cannot open a sandbox shell.
    let plain = temp_dir("plain");
    let error = service
        .terminal_spec(&TerminalRequest { project: plain.to_string_lossy().into_owned(), target: "sandbox".into(), ..Default::default() })
        .await
        .unwrap_err();
    assert!(error.contains("no Docker, Podman or WSL runtime"), "{error}");

    for dir in [config_dir, project, plain, state.parent().unwrap().to_path_buf()] {
        std::fs::remove_dir_all(dir).ok();
    }
}

async fn wait_for(events: &Arc<Mutex<Vec<TerminalEvent>>>, matches: impl Fn(&TerminalEvent) -> bool) -> bool {
    for _ in 0..200 {
        if events.lock().unwrap().iter().any(&matches) {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    false
}

fn output_of(events: &Arc<Mutex<Vec<TerminalEvent>>>) -> String {
    events
        .lock()
        .unwrap()
        .iter()
        .filter_map(|event| match event {
            TerminalEvent::Output { data, .. } => Some(data.clone()),
            _ => None,
        })
        .collect()
}
