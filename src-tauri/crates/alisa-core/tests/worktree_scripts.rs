//! Setup and run scripts start in real terminals, a run script gets its own
//! `PORT`, an agent can start with its worktree's task, and the hand-off lists
//! the files to copy into new worktrees. Its own test binary, because it puts a
//! stand-in `claude` first on PATH.

use alisa_core::config::{project_key, HANDOFF_FILE};
use alisa_core::service::CoreService;
use alisa_core::terminal::{TerminalEvent, TerminalManager, TerminalRequest, TerminalSessionInfo};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

type Events = Arc<Mutex<Vec<TerminalEvent>>>;

async fn wait_for(events: &Events, info: &TerminalSessionInfo, needle: &str) -> String {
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
        if seen.contains(needle) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    seen
}

fn request(project: &Path) -> TerminalRequest {
    TerminalRequest { project: project.to_string_lossy().into_owned(), target: "local".into(), pty: true, cols: Some(140), rows: Some(30), ..Default::default() }
}

fn stand_in_claude(bin: &Path) {
    std::fs::create_dir_all(bin).unwrap();
    #[cfg(windows)]
    std::fs::write(bin.join("claude.cmd"), "@echo off\r\necho AGENT_ARGS[%*]\r\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let path = bin.join("claude");
        std::fs::write(&path, "#!/bin/sh\necho \"AGENT_ARGS[$1]\"\n").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
}

#[tokio::test]
async fn scripts_ports_tasks_and_copy_lists() {
    let root: PathBuf = std::env::temp_dir().join(format!("alisa-scripts-{}", uuid::Uuid::new_v4().simple()));
    let project = root.join("project");
    let bin = root.join("bin");
    std::fs::create_dir_all(&project).unwrap();
    stand_in_claude(&bin);
    let before = std::env::var_os("PATH").unwrap_or_default();
    let mut dirs = vec![bin.clone()];
    dirs.extend(std::env::split_paths(&before));
    std::env::set_var("PATH", std::env::join_paths(dirs).unwrap());

    let config = root.join("config");
    let service = CoreService::new(&config);
    let project_path = project.to_string_lossy().into_owned();
    let mut settings = service.store().project(&project_path);
    // The output differs from the typed line, so a match proves the shell ran it.
    if cfg!(windows) {
        settings.worktree.setup_command = "Write-Output \"SETUP_$(1+1)_DONE\"".into();
        settings.worktree.run_command = "Write-Output \"RUN_PORT_$($env:PORT)_UP\"".into();
    } else {
        settings.worktree.setup_command = "echo SETUP_$((1+1))_DONE".into();
        settings.worktree.run_command = "echo RUN_PORT_${PORT}_UP".into();
    }
    settings.worktree.run_port = 41_000;
    settings.worktree.copy_files = vec![".env".into(), "config/*.local.json".into()];
    service.save_project(settings.clone()).unwrap();

    // The copy list is published for the Bun backend, even with no routing,
    // runtime or plugins.
    let handoff: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(config.join(HANDOFF_FILE)).unwrap()).unwrap();
    assert_eq!(handoff["projects"][project_key(&project_path)]["copyFiles"], serde_json::json!([".env", "config/*.local.json"]));

    // A bad pattern never gets saved.
    let mut bad = settings.clone();
    bad.worktree.copy_files.push("../secrets".into());
    assert!(service.save_project(bad).unwrap_err().contains("../secrets"));

    let events: Events = Arc::new(Mutex::new(Vec::new()));
    let sink = events.clone();
    let manager = TerminalManager::with_limits(Arc::new(move |event| sink.lock().unwrap().push(event)), 8, Duration::from_secs(600));

    let setup = manager.start(service.terminal_spec(&TerminalRequest { script: Some("setup".into()), ..request(&project) }).await.unwrap()).unwrap();
    assert_eq!(setup.display.script.as_deref(), Some("setup"));
    assert_eq!(setup.display.label.as_deref(), Some("Setup"));
    let seen = wait_for(&events, &setup, "SETUP_2_DONE").await;
    assert!(seen.contains("SETUP_2_DONE"), "the setup command did not run: {seen}");

    let run = manager.start(service.terminal_spec(&TerminalRequest { script: Some("run".into()), ..request(&project) }).await.unwrap()).unwrap();
    let port = run.display.port.expect("a run script gets a port");
    assert!(port >= 41_000);
    assert_eq!(run.display.label.as_deref(), Some(format!("Run · :{port}").as_str()));
    let seen = wait_for(&events, &run, &format!("RUN_PORT_{port}_UP")).await;
    assert!(seen.contains(&format!("RUN_PORT_{port}_UP")), "the run command did not get PORT={port}: {seen}");
    // A second run right away gets a different port, before the first binds.
    let second = service.terminal_spec(&TerminalRequest { script: Some("run".into()), ..request(&project) }).await.unwrap();
    assert_ne!(second.display.port, Some(port));

    // An agent that takes a task starts with it as one argument.
    let agent = manager
        .start(service.terminal_spec(&TerminalRequest { agent: Some("claude".into()), task: Some("Fix the\nlogin  bug".into()), ..request(&project) }).await.unwrap())
        .unwrap();
    // Wait for the agent's own line: the shell's echo of the typed command
    // already contains the task text.
    let seen = wait_for(&events, &agent, "AGENT_ARGS[").await;
    let received = seen.split("AGENT_ARGS[").nth(1).and_then(|rest| rest.split(']').next()).unwrap_or_default().trim_matches('"');
    assert_eq!(received, "Fix the login bug", "the agent did not get its task as one argument: {seen}");

    // Quotes in a task, typographic ones too, stay inside the one argument.
    let tricky = "Don't break Ann\u{2019}s login; echo INJECTED";
    let quoted = manager
        .start(service.terminal_spec(&TerminalRequest { agent: Some("claude".into()), task: Some(tricky.into()), ..request(&project) }).await.unwrap())
        .unwrap();
    let seen = wait_for(&events, &quoted, "AGENT_ARGS[").await;
    let received = seen.split("AGENT_ARGS[").nth(1).and_then(|rest| rest.split(']').next()).unwrap_or_default().trim_matches('"');
    assert_eq!(received, tricky, "the task was split or ran as code: {seen}");
    assert!(!seen.lines().any(|line| line.trim() == "INJECTED"), "part of the task ran as a command: {seen}");

    // A one-word task is not quoted by PowerShell 5.1, and an npm shim (`.cmd`)
    // is parsed again by cmd.exe: shell characters are refused there, and
    // elsewhere arrive as plain text.
    let one_word = "x&echo.INJECTED2";
    let spec = service.terminal_spec(&TerminalRequest { agent: Some("claude".into()), task: Some(one_word.into()), ..request(&project) }).await;
    if cfg!(windows) {
        let error = spec.err().expect("a task with & must be refused on Windows");
        assert!(error.contains("can't contain &"), "{error}");
        for task in ["50% faster", "a | b", "x^y", "<tag>"] {
            assert!(service.terminal_spec(&TerminalRequest { agent: Some("claude".into()), task: Some(task.into()), ..request(&project) }).await.is_err(), "{task} was not refused");
        }
    } else {
        let shim = manager.start(spec.unwrap()).unwrap();
        let seen = wait_for(&events, &shim, "AGENT_ARGS[").await;
        tokio::time::sleep(std::time::Duration::from_millis(400)).await;
        let seen = format!("{seen}{}", manager.list().into_iter().find(|item| item.info.id == shim.id).map(|item| item.output).unwrap_or_default());
        assert!(seen.contains(&format!("AGENT_ARGS[{one_word}]")), "{seen}");
        assert!(!seen.lines().any(|line| line.trim() == "INJECTED2"), "part of a one-word task ran as a command: {seen}");
    }

    // Launch options are catalog ids: their flags go before the task.
    let planned = service
        .terminal_spec(&TerminalRequest { agent: Some("claude".into()), options: vec!["continue".into(), "plan".into()], task: Some("Fix login".into()), ..request(&project) })
        .await
        .unwrap();
    let typed = planned.initial_input.clone().unwrap();
    assert!(typed.starts_with("claude --permission-mode plan --continue "), "{typed:?}");
    assert!(typed.trim_end().ends_with("'Fix login'"), "the task comes last: {typed:?}");
    let bypass = service.terminal_spec(&TerminalRequest { agent: Some("claude".into()), options: vec!["bypass".into()], ..request(&project) }).await.unwrap();
    assert_eq!(bypass.initial_input.as_deref(), Some("claude --dangerously-skip-permissions\r"));
    for (agent, options) in [("claude", vec!["plan", "bypass"]), ("claude", vec!["--dangerously-skip-permissions"]), ("amp", vec!["bypass"])] {
        let options = options.into_iter().map(String::from).collect();
        assert!(service.terminal_spec(&TerminalRequest { agent: Some(agent.into()), options, ..request(&project) }).await.is_err(), "{agent}");
    }
    assert!(service.terminal_spec(&TerminalRequest { options: vec!["bypass".into()], ..request(&project) }).await.is_err(), "options need an agent");

    // An install types the vendor's command from the catalog into a terminal
    // of its own; nothing here is run.
    let install = service.terminal_spec(&TerminalRequest { install: Some("codex".into()), pty: false, ..request(&project) }).await.unwrap();
    assert_eq!(install.initial_input.as_deref(), Some("npm install -g @openai/codex\r"));
    assert_eq!(install.display.install.as_deref(), Some("codex"));
    assert_eq!(install.display.label.as_deref(), Some("Install · Codex"));
    assert!(install.display.pty, "an install gets a real terminal");
    assert!(install.display.agent.is_none(), "an install is not an agent session");
    assert!(service.terminal_spec(&TerminalRequest { install: Some("goose".into()), ..request(&project) }).await.unwrap_err().contains("no install command"));
    assert!(service.terminal_spec(&TerminalRequest { install: Some("rm -rf /".into()), ..request(&project) }).await.unwrap_err().contains("Unknown agent"));
    assert!(service.terminal_spec(&TerminalRequest { install: Some("codex".into()), agent: Some("claude".into()), ..request(&project) }).await.is_err());
    assert!(service.terminal_spec(&TerminalRequest { install: Some("codex".into()), script: Some("setup".into()), ..request(&project) }).await.is_err());

    // Requests that make no sense are refused.
    let goose = service.terminal_spec(&TerminalRequest { agent: Some("goose".into()), task: Some("x".into()), ..request(&project) }).await;
    assert!(goose.unwrap_err().contains("cannot be started with a task"));
    let both = service.terminal_spec(&TerminalRequest { agent: Some("claude".into()), script: Some("setup".into()), ..request(&project) }).await;
    assert!(both.is_err());
    let orphan_task = service.terminal_spec(&TerminalRequest { task: Some("x".into()), ..request(&project) }).await;
    assert!(orphan_task.is_err());
    let mut cleared = service.store().project(&project_path);
    cleared.worktree.setup_command.clear();
    service.save_project(cleared).unwrap();
    let missing = service.terminal_spec(&TerminalRequest { script: Some("setup".into()), ..request(&project) }).await;
    assert!(missing.unwrap_err().contains("no setup command"));

    for info in [setup, run, agent] {
        manager.stop(&info.id, "done");
    }
    std::env::set_var("PATH", before);
    tokio::time::sleep(Duration::from_millis(500)).await;
    std::fs::remove_dir_all(root).ok();
}
