//! Integrated-terminal sessions hosted by the Rust core: real shells, routing
//! env, worktree validation, stop/idle handling and limits.

use alisa_core::config::{ClaudeCodeSettings, ALISA_CONFIG_FILE};
use alisa_core::service::CoreService;
use alisa_core::terminal::{TerminalEvent, TerminalManager, TerminalRequest, TerminalStatus, MAX_INPUT_BYTES};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::Duration;

type Events = Arc<Mutex<Vec<TerminalEvent>>>;

fn temp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("alisa-term-{name}-{}", uuid::Uuid::new_v4().simple()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn manager(max: usize, idle: Duration) -> (Arc<TerminalManager>, Events) {
    let events: Events = Arc::new(Mutex::new(Vec::new()));
    let sink = events.clone();
    (TerminalManager::with_limits(Arc::new(move |event| sink.lock().unwrap().push(event)), max, idle), events)
}

fn local(project: &Path, workdir: Option<&Path>) -> TerminalRequest {
    TerminalRequest {
        project: project.to_string_lossy().into_owned(),
        target: "local".into(),
        workdir: workdir.map(|dir| dir.to_string_lossy().into_owned()),
        ..Default::default()
    }
}

async fn wait_for(events: &Events, matches: impl Fn(&TerminalEvent) -> bool) -> bool {
    for _ in 0..300 {
        if events.lock().unwrap().iter().any(&matches) {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    false
}

fn output_of(events: &Events, id: &str) -> String {
    events
        .lock()
        .unwrap()
        .iter()
        .filter_map(|event| match event {
            TerminalEvent::Output { session_id, data, .. } if session_id == id => Some(data.clone()),
            _ => None,
        })
        .collect()
}

fn exit_reason(events: &Events, id: &str) -> Option<Option<String>> {
    events.lock().unwrap().iter().find_map(|event| match event {
        TerminalEvent::Exit { session_id, reason, .. } if session_id == id => Some(reason.clone()),
        _ => None,
    })
}

// Every probe prints something its own command line does not contain, because
// shells with a PTY (and PowerShell) echo the line they run.
const ECHO_VAR: &str = if cfg!(windows) { "echo \"[$env:ANTHROPIC_BASE_URL]\"\n" } else { "echo \"[$ANTHROPIC_BASE_URL]\"\n" };
const LONG_COMMAND: &str = if cfg!(windows) { "ping -n 120 127.0.0.1\n" } else { "sleep 120\n" };
const JOINED_MARKER: &str = if cfg!(windows) { "echo ('ALISA_RUST_' + 'TERMINAL_OK')\n" } else { "echo ALISA_RUST_''TERMINAL_OK\n" };
const PRINT_DIR: &str = if cfg!(windows) { "(Get-Location).Path\n" } else { "pwd\n" };
const JOINED_THAI: &str = if cfg!(windows) { "echo ('สวัส' + 'ดี-ไทย')\n" } else { "echo สวัส''ดี-ไทย\n" };

#[tokio::test]
async fn local_shell_round_trip_in_order_with_unicode() {
    let config = temp_dir("config");
    // A Thai folder name: the shell prints it back (cmd.exe in UTF-8 mode).
    let project = temp_dir("โปรเจกต์");
    let service = CoreService::new(&config);
    let (manager, events) = manager(4, Duration::from_secs(600));
    let info = manager.start(service.terminal_spec(&local(&project, None)).await.unwrap()).unwrap();
    assert_eq!(info.owner, "studio");
    assert!(!info.display.claude_routed);
    manager.write(&info.id, &format!("{JOINED_MARKER}{PRINT_DIR}{JOINED_THAI}exit\n")).unwrap();
    assert!(wait_for(&events, |event| matches!(event, TerminalEvent::Exit { session_id, .. } if *session_id == info.id)).await);

    let output = output_of(&events, &info.id);
    assert!(output.contains("ALISA_RUST_TERMINAL_OK"), "{output}");
    assert!(output.starts_with("✦ Terminal ready"), "{output}");
    assert!(
        output.lines().any(|line| line.trim().ends_with("โปรเจกต์") || line.trim().ends_with(&format!("{}", project.display()))),
        "the shell prints its folder as UTF-8: {output}"
    );
    // Typed non-ASCII input reaches the shell intact; cmd.exe garbled it, which
    // is why Windows uses PowerShell. (On Linux readline's handling depends on
    // the runner's locale, so this guard is Windows-only.)
    if cfg!(windows) {
        assert!(output.lines().any(|line| line.trim() == "สวัสดี-ไทย"), "typed Thai survives the pipe: {output}");
    }
    // started → output… → exit, nothing after exit.
    let events = events.lock().unwrap();
    assert!(matches!(events.first(), Some(TerminalEvent::Started(started)) if started.id == info.id));
    assert!(matches!(events.last(), Some(TerminalEvent::Exit { .. })));
    assert!(manager.list().is_empty(), "ended sessions are removed");
    drop(events);
    std::fs::remove_dir_all(config).ok();
    std::fs::remove_dir_all(project).ok();
}

#[tokio::test]
async fn routed_projects_get_the_claude_env_in_their_shell_only() {
    let config = temp_dir("config-routed");
    let project = temp_dir("routed");
    let other = temp_dir("other");
    std::fs::write(
        config.join(ALISA_CONFIG_FILE),
        r#"{"activeProviderId":"omniroute","providers":[{"id":"omniroute","name":"OmniRoute","baseURL":"http://127.0.0.1:9/v1","apiKey":"sk-x","model":"auto/best-coding"}]}"#,
    )
    .unwrap();
    let service = CoreService::new(&config);
    let bridge_url = service.start(0).await.unwrap();
    let mut settings = service.store().project(&project.to_string_lossy());
    settings.claude_code = ClaudeCodeSettings { enabled: true, ..Default::default() };
    service.save_project(settings).unwrap();

    let (manager, events) = manager(4, Duration::from_secs(600));
    let spec = service.terminal_spec(&local(&project, None)).await.unwrap();
    assert!(spec.unset_env.contains(&"ANTHROPIC_API_KEY".to_string()));
    let routed = manager.start(spec).unwrap();
    assert!(routed.display.claude_routed);
    let plain = manager.start(service.terminal_spec(&local(&other, None)).await.unwrap()).unwrap();
    assert!(!plain.display.claude_routed);
    for id in [&routed.id, &plain.id] {
        manager.write(id, &format!("{ECHO_VAR}exit\n")).unwrap();
    }
    assert!(wait_for(&events, |event| matches!(event, TerminalEvent::Exit { session_id, .. } if *session_id == routed.id)).await);
    assert!(wait_for(&events, |event| matches!(event, TerminalEvent::Exit { session_id, .. } if *session_id == plain.id)).await);
    let routed_output = output_of(&events, &routed.id);
    assert!(routed_output.contains(&format!("[{bridge_url}]")), "{routed_output}");
    assert!(routed_output.contains("goes through Alisa"), "{routed_output}");
    assert!(!output_of(&events, &plain.id).contains(&bridge_url), "another project's shell is not routed");
    service.stop();
    for dir in [config, project, other] {
        std::fs::remove_dir_all(dir).ok();
    }
}

#[tokio::test]
async fn unset_variables_are_removed_from_the_shell() {
    // A name no other test reads, so setting it here cannot race them.
    std::env::set_var("ALISA_TERMINAL_UNSET_PROBE", "inherited");
    let project = temp_dir("unset");
    let (manager, events) = manager(4, Duration::from_secs(600));
    let mut spec = alisa_core::terminal::local_shell_spec(project.clone(), "studio".into(), Default::default(), String::new());
    spec.unset_env.push("ALISA_TERMINAL_UNSET_PROBE".into());
    spec.env.insert("ALISA_TERMINAL_SET_PROBE".into(), "patched".into());
    let info = manager.start(spec).unwrap();
    let probe = if cfg!(windows) {
        "echo \"[$env:ALISA_TERMINAL_UNSET_PROBE][$env:ALISA_TERMINAL_SET_PROBE]\"\nexit\n"
    } else {
        "echo \"[${ALISA_TERMINAL_UNSET_PROBE:-}][$ALISA_TERMINAL_SET_PROBE]\"\nexit\n"
    };
    manager.write(&info.id, probe).unwrap();
    assert!(wait_for(&events, |event| matches!(event, TerminalEvent::Exit { session_id, .. } if *session_id == info.id)).await);
    let output = output_of(&events, &info.id);
    assert!(output.contains("[][patched]"), "{output}");
    std::fs::remove_dir_all(project).ok();
}

#[tokio::test]
async fn folders_outside_the_project_need_to_be_its_git_worktrees() {
    let config = temp_dir("config-wt");
    // Thai in the path, like a repo under OneDrive\เอกสาร: git may quote such
    // paths in its output.
    let root = temp_dir("เอกสาร-repo");
    let project = root.join("app");
    std::fs::create_dir_all(project.join("src")).unwrap();
    let outside = temp_dir("outside");
    let service = CoreService::new(&config);

    assert!(service.terminal_spec(&local(&project, Some(&project.join("src")))).await.is_ok());
    assert!(service.terminal_spec(&local(&project, Some(Path::new("src")))).await.is_ok(), "relative folders resolve inside the project");
    let error = service.terminal_spec(&local(&project, Some(&outside))).await.unwrap_err();
    assert!(error.contains("inside the project"), "{error}");
    assert!(service.terminal_spec(&local(&project, Some(&project.join("..").join("app").join("..")))).await.is_err(), "`..` cannot escape");

    let git = |args: &[&str]| Command::new("git").args(args).current_dir(&project).output();
    if git(&["--version"]).is_ok() {
        assert!(git(&["init", "-q"]).unwrap().status.success());
        assert!(git(&["-c", "user.name=alisa", "-c", "user.email=alisa@example.invalid", "commit", "-q", "--allow-empty", "-m", "init"]).unwrap().status.success());
        let worktree = root.join("wt-feature");
        let added = git(&["worktree", "add", "-q", "-b", "alisa/feature", &worktree.to_string_lossy()]).unwrap();
        assert!(added.status.success(), "{}", String::from_utf8_lossy(&added.stderr));
        let spec = service.terminal_spec(&local(&project, Some(&worktree))).await.unwrap();
        assert!(spec.display.cwd.unwrap().ends_with("wt-feature"));
        assert!(service.terminal_spec(&local(&project, Some(&outside))).await.is_err(), "still only listed worktrees");
    }
    for dir in [config, root, outside] {
        std::fs::remove_dir_all(dir).ok();
    }
}

#[tokio::test]
async fn stop_ends_the_shell_and_what_it_started() {
    let config = temp_dir("config-stop");
    let project = temp_dir("stop");
    let service = CoreService::new(&config);
    let (manager, events) = manager(4, Duration::from_secs(600));
    let info = manager.start(service.terminal_spec(&local(&project, None)).await.unwrap()).unwrap();
    manager.write(&info.id, LONG_COMMAND).unwrap();
    tokio::time::sleep(Duration::from_millis(800)).await;
    let started = std::time::Instant::now();
    assert!(manager.stop(&info.id, "Stopped by user"));
    assert!(wait_for(&events, |event| matches!(event, TerminalEvent::Exit { session_id, .. } if *session_id == info.id)).await);
    assert!(started.elapsed() < Duration::from_secs(8), "stop took {:?}", started.elapsed());
    assert_eq!(exit_reason(&events, &info.id), Some(Some("Stopped by user".into())));
    assert!(!manager.stop(&info.id, "again"), "a second stop is a no-op");
    assert!(manager.write(&info.id, "echo late\n").is_err());
    std::fs::remove_dir_all(config).ok();
    std::fs::remove_dir_all(project).ok();
}

#[cfg(windows)]
#[tokio::test]
async fn npm_style_ps1_shims_run_by_bare_name() {
    // `npm i -g` and Node install `<tool>.ps1` next to `<tool>.cmd`; PowerShell
    // picks the .ps1, which the default Restricted policy would refuse.
    let project = temp_dir("ps1-shim");
    let bin = temp_dir("ps1-bin");
    std::fs::write(bin.join("alisa-shim-tool.ps1"), "Write-Output ('PS1_' + 'SHIM_RAN')\r\n").unwrap();
    std::fs::write(bin.join("alisa-shim-tool.cmd"), "@echo CMD_%SHIM_FALLBACK%RAN\r\n").unwrap();
    let (manager, events) = manager(4, Duration::from_secs(600));
    let mut spec = alisa_core::terminal::local_shell_spec(project.clone(), "studio".into(), Default::default(), String::new());
    let path = format!("{};{}", bin.display(), std::env::var("PATH").unwrap_or_default());
    spec.env.insert("PATH".into(), path);
    let info = manager.start(spec).unwrap();
    manager.write(&info.id, "alisa-shim-tool\nexit\n").unwrap();
    assert!(wait_for(&events, |event| matches!(event, TerminalEvent::Exit { session_id, .. } if *session_id == info.id)).await);
    let output = output_of(&events, &info.id);
    assert!(!output.contains("running scripts is disabled"), "{output}");
    assert!(output.contains("PS1_SHIM_RAN") || output.contains("CMD_RAN"), "{output}");
    std::fs::remove_dir_all(project).ok();
    std::fs::remove_dir_all(bin).ok();
}

#[cfg(windows)]
#[tokio::test]
async fn ctrl_c_stops_the_running_command_and_keeps_the_shell() {
    let config = temp_dir("config-ctrlc");
    let project = temp_dir("ctrlc");
    let service = CoreService::new(&config);
    let (manager, events) = manager(4, Duration::from_secs(600));
    let info = manager.start(service.terminal_spec(&local(&project, None)).await.unwrap()).unwrap();
    manager.write(&info.id, LONG_COMMAND).unwrap();
    // Wait until ping is really running (its first reply line).
    assert!(wait_for(&events, |event| matches!(event, TerminalEvent::Output { data, .. } if data.contains("127.0.0.1:"))).await);
    let started = std::time::Instant::now();
    manager.write(&info.id, "\u{3}").unwrap();
    manager.write(&info.id, "echo ('AFTER_' + 'INTERRUPT')\nexit\n").unwrap();
    assert!(wait_for(&events, |event| matches!(event, TerminalEvent::Exit { session_id, .. } if *session_id == info.id)).await);
    assert!(started.elapsed() < Duration::from_secs(14), "ping was interrupted, not waited out: {:?}", started.elapsed());
    let output = output_of(&events, &info.id);
    assert!(output.contains("AFTER_INTERRUPT"), "the shell kept running after Ctrl+C: {output}");
    assert_eq!(exit_reason(&events, &info.id), Some(None), "the shell exited by itself, not by stop");
    std::fs::remove_dir_all(config).ok();
    std::fs::remove_dir_all(project).ok();
}

/// Text without terminal escape codes (a PTY shell colours and repositions).
fn plain(text: &str) -> String {
    let mut out = String::new();
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            match chars.next() {
                Some('[') => {
                    for next in chars.by_ref() {
                        if ('@'..='~').contains(&next) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    while let Some(next) = chars.next() {
                        if next == '\u{7}' || (next == '\u{1b}' && chars.peek() == Some(&'\\')) {
                            break;
                        }
                    }
                }
                _ => {}
            }
        } else if c != '\r' {
            out.push(c);
        }
    }
    out
}

fn pty_request(project: &Path) -> TerminalRequest {
    TerminalRequest { pty: true, cols: Some(100), rows: Some(30), ..local(project, None) }
}

const PTY_MARKER: &str = if cfg!(windows) { "echo ('PTY_' + 'OK')\r" } else { "echo PTY_''OK\r" };
const PTY_LONG: &str = if cfg!(windows) { "ping -n 60 127.0.0.1\r" } else { "for i in $(seq 1 60); do echo tick $i; sleep 1; done\r" };
const PTY_AFTER: &str = if cfg!(windows) { "echo ('AFTER_' + 'CTRL_C')\r" } else { "echo AFTER_''CTRL_C\r" };
const PTY_SIZE: &str = if cfg!(windows) { "echo (\"SIZE=\" + [Console]::WindowWidth + \"x\" + [Console]::WindowHeight)\r" } else { "echo SIZE=$(tput cols)x$(tput lines)\r" };

#[tokio::test]
async fn pty_shells_run_commands_resize_and_survive_ctrl_c() {
    let config = temp_dir("config-pty");
    let project = temp_dir("pty-โปรเจกต์");
    let service = CoreService::new(&config);
    let (manager, events) = manager(4, Duration::from_secs(600));
    let spec = service.terminal_spec(&pty_request(&project)).await.unwrap();
    assert_eq!(spec.pty, Some((100, 30)));
    assert_eq!(spec.env.get("TERM").map(String::as_str), Some("xterm-256color"));
    let info = manager.start(spec).unwrap();
    assert!(info.display.pty && info.display.echoes_input);

    let wait_text = |needle: &'static str| {
        let events = events.clone();
        let id = info.id.clone();
        async move {
            for _ in 0..400 {
                if plain(&output_of(&events, &id)).contains(needle) {
                    return true;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            false
        }
    };

    manager.write(&info.id, PTY_MARKER).unwrap();
    assert!(wait_text("PTY_OK").await, "{}", plain(&output_of(&events, &info.id)));

    // The program in the terminal sees the new size.
    manager.resize(&info.id, 132, 40).unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    manager.write(&info.id, PTY_SIZE).unwrap();
    assert!(wait_text("SIZE=132x40").await, "{}", plain(&output_of(&events, &info.id)));

    // A long command reports working; Ctrl+C interrupts it and the shell stays.
    manager.write(&info.id, PTY_LONG).unwrap();
    assert!(wait_for(&events, |event| matches!(event, TerminalEvent::Status { session_id, status: TerminalStatus::Working, .. } if *session_id == info.id)).await);
    tokio::time::sleep(Duration::from_millis(1500)).await;
    let interrupted = std::time::Instant::now();
    manager.write(&info.id, "\u{3}").unwrap();
    tokio::time::sleep(Duration::from_millis(500)).await;
    manager.write(&info.id, PTY_AFTER).unwrap();
    assert!(wait_text("AFTER_CTRL_C").await, "{}", plain(&output_of(&events, &info.id)));
    assert!(interrupted.elapsed() < Duration::from_secs(15));
    assert_eq!(manager.list().len(), 1, "Ctrl+C left the shell running");

    // Quiet after work: idle again.
    assert!(wait_for(&events, |event| matches!(event, TerminalEvent::Status { session_id, status: TerminalStatus::Idle, .. } if *session_id == info.id)).await);
    assert_eq!(manager.list()[0].status, Some(TerminalStatus::Idle));

    manager.write(&info.id, "exit\r").unwrap();
    assert!(wait_for(&events, |event| matches!(event, TerminalEvent::Exit { session_id, .. } if *session_id == info.id)).await);
    assert_eq!(exit_reason(&events, &info.id), Some(None));
    assert!(manager.list().is_empty());
    std::fs::remove_dir_all(config).ok();
    std::fs::remove_dir_all(project).ok();
}

#[tokio::test]
async fn stopping_a_pty_session_ends_it() {
    let config = temp_dir("config-pty-stop");
    let project = temp_dir("pty-stop");
    let service = CoreService::new(&config);
    let (manager, events) = manager(4, Duration::from_secs(600));
    let info = manager.start(service.terminal_spec(&pty_request(&project)).await.unwrap()).unwrap();
    manager.write(&info.id, PTY_LONG).unwrap();
    tokio::time::sleep(Duration::from_millis(1500)).await;
    let started = std::time::Instant::now();
    assert!(manager.stop(&info.id, "Closed tab"));
    assert!(wait_for(&events, |event| matches!(event, TerminalEvent::Exit { session_id, .. } if *session_id == info.id)).await);
    assert!(started.elapsed() < Duration::from_secs(8), "{:?}", started.elapsed());
    assert_eq!(exit_reason(&events, &info.id), Some(Some("Closed tab".into())));
    std::fs::remove_dir_all(config).ok();
    std::fs::remove_dir_all(project).ok();
}

#[tokio::test]
async fn agent_tabs_type_the_agent_command_and_never_idle_out() {
    let config = temp_dir("config-agent");
    let project = temp_dir("agent");
    let service = CoreService::new(&config);
    let request = TerminalRequest { agent: Some("codex".into()), owner: Some("worktree:feature".into()), ..local(&project, None) };
    let spec = service.terminal_spec(&request).await.unwrap();
    assert!(spec.pty.is_some(), "agents always get a real terminal");
    assert_eq!(spec.initial_input.as_deref(), Some("codex\r"));
    assert!(!spec.idle_timeout);
    assert_eq!(spec.display.agent.as_deref(), Some("codex"));
    assert_eq!(spec.display.label.as_deref(), Some("Codex"));
    assert_eq!(spec.owner, "worktree:feature");

    let unknown = TerminalRequest { agent: Some("rm -rf /".into()), ..local(&project, None) };
    assert!(service.terminal_spec(&unknown).await.unwrap_err().contains("Unknown agent"));
    let remote = TerminalRequest { agent: Some("claude".into()), target: "ssh".into(), ..local(&project, None) };
    assert!(service.terminal_spec(&remote).await.is_err());
    assert_eq!(alisa_core::terminal::agent_command_line("claude", &["C:\\it's dir".into()]).unwrap(), if cfg!(windows) { "claude 'C:\\it''s dir'\r" } else { "claude 'C:\\it'\\''s dir'\r" });
    // Plain flags and paths stay readable; splatting, arrays and expansions are quoted.
    let line = alisa_core::terminal::agent_command_line("claude", &["--plugin-dir".into(), "/a/b-c.d".into(), "@x".into(), "a,b".into(), "=x".into()]).unwrap();
    assert_eq!(line, "claude --plugin-dir /a/b-c.d '@x' 'a,b' '=x'\r");
    std::fs::remove_dir_all(config).ok();
    std::fs::remove_dir_all(project).ok();
}

#[tokio::test]
async fn idle_sessions_close_and_limits_hold() {
    let config = temp_dir("config-idle");
    let project = temp_dir("idle");
    let service = CoreService::new(&config);
    let (manager, events) = manager(1, Duration::from_millis(700));
    let info = manager.start(service.terminal_spec(&local(&project, None)).await.unwrap()).unwrap();

    let second = manager.start(service.terminal_spec(&local(&project, None)).await.unwrap());
    assert!(second.unwrap_err().contains("Only 1 terminal"));
    assert!(manager.write(&info.id, &"x".repeat(MAX_INPUT_BYTES + 1)).unwrap_err().contains("too large"));
    assert_eq!(manager.list().len(), 1);
    assert!(manager.list()[0].output.contains("Terminal ready"), "the snapshot keeps recent output for a reloaded UI");

    assert!(wait_for(&events, |event| matches!(event, TerminalEvent::Exit { session_id, .. } if *session_id == info.id)).await);
    assert_eq!(exit_reason(&events, &info.id), Some(Some("Terminal idle timeout".into())));
    std::fs::remove_dir_all(config).ok();
    std::fs::remove_dir_all(project).ok();
}
