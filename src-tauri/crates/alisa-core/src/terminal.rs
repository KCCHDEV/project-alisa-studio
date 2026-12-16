//! Interactive shells for the integrated terminal.
//!
//! Sessions live in the Rust core rather than in the Bun backend, so they
//! survive backend restarts and webview reloads; a reloaded UI gets them back
//! with `TerminalManager::list`, including recent output.
//!
//! Events go through one sink in order: `terminal_started`, then output, then
//! `terminal_exit` or `terminal_error`. A client learns a session from its
//! `terminal_started` event (matching `owner`), never from the start call's
//! result alone, so no output can arrive for a session it does not know yet.
//!
//! Two kinds of session:
//! - **PTY** (ConPTY on Windows, a pseudo-terminal on unix): a real terminal,
//!   rendered by xterm.js in the UI. Colours, line editing and full-screen
//!   programs such as `claude`, `codex` or `vim` work, and Ctrl+C reaches the
//!   foreground program. Agent tabs use this.
//! - **Pipe**: plain stdin/stdout, shown as text. Kept for clients that cannot
//!   render a terminal.
//!
//! PTY sessions also report `terminal_status` transitions (working, idle,
//! attention) so the UI can show which agent needs the user.

use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::sync::{mpsc, watch, Notify};

pub const MAX_INPUT_BYTES: usize = 64 * 1024;
pub const DEFAULT_MAX_SESSIONS: usize = 12;
pub const DEFAULT_IDLE_TIMEOUT: Duration = Duration::from_secs(30 * 60);
const SCROLLBACK_BYTES: usize = 160 * 1024;
/// PTY sessions keep more: a reloaded UI replays it to redraw the screen.
const PTY_SCROLLBACK_BYTES: usize = 512 * 1024;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum TerminalKind {
    Local,
    /// A shell inside a sandbox container or WSL distribution.
    Exec,
    Ssh,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TerminalDisplay {
    pub label: Option<String>,
    pub cwd: Option<String>,
    pub host: Option<String>,
    pub username: Option<String>,
    pub port: Option<u16>,
    /// The open project this shell belongs to.
    pub project: Option<String>,
    /// `claude` in this shell is routed through Alisa.
    pub claude_routed: bool,
    /// The shell prints typed lines itself (it has a PTY, or it is PowerShell
    /// reading a pipe), so the UI should not echo them again.
    pub echoes_input: bool,
    /// A real terminal: output carries escape sequences for a terminal
    /// emulator, and input is raw keystrokes.
    pub pty: bool,
    /// The coding agent this session was opened for (`claude`, `codex`…).
    pub agent: Option<String>,
    /// The project script this session runs: `setup` or `run` (see `worktree_setup`).
    pub script: Option<String>,
    /// The agent this session installs (see `agents::CATALOG`).
    pub install: Option<String>,
}

/// What a PTY session is doing, judged from its output.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum TerminalStatus {
    /// Output keeps arriving that the user did not just type.
    Working,
    /// Quiet: the program finished or waits at its prompt.
    Idle,
    /// Quiet at a question (a permission prompt, `y/n`), or it rang the bell.
    Attention,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TerminalSessionInfo {
    pub id: String,
    pub kind: TerminalKind,
    /// Which part of the UI opened it, e.g. `studio` or `worktree:<id>`.
    pub owner: String,
    pub started_at: u64,
    #[serde(flatten)]
    pub display: TerminalDisplay,
}

/// A process to run as a terminal, built by `CoreService::terminal_spec`.
#[derive(Debug, Clone)]
pub struct TerminalSpec {
    pub kind: TerminalKind,
    pub program: String,
    pub args: Vec<String>,
    /// Passed verbatim on Windows (for `cmd.exe /K` command lines).
    pub raw_args: Option<String>,
    pub cwd: Option<PathBuf>,
    pub env: BTreeMap<String, String>,
    pub unset_env: Vec<String>,
    pub owner: String,
    pub display: TerminalDisplay,
    /// First line shown in the terminal.
    pub banner: String,
    /// Run in a pseudo-terminal of this many columns and rows.
    pub pty: Option<(u16, u16)>,
    /// End the session after `idle_timeout` without input or output. Off for
    /// agents, which may wait at a prompt for as long as the user is away.
    pub idle_timeout: bool,
    /// Typed into the session once it starts (e.g. the agent command).
    pub initial_input: Option<String>,
}

impl TerminalSpec {
    /// Turn a spec into a PTY session of the given size: colour on, and the
    /// terminal echoes what is typed.
    pub fn into_pty(mut self, cols: u16, rows: u16) -> Self {
        self.pty = Some((cols.clamp(20, 500), rows.clamp(5, 300)));
        self.env.insert("TERM".into(), "xterm-256color".into());
        self.env.insert("COLORTERM".into(), "truecolor".into());
        self.unset_env.retain(|name| name != "COLORTERM");
        self.display.pty = true;
        self.display.echoes_input = true;
        self.raw_args = None;
        self
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "type")]
pub enum TerminalEvent {
    #[serde(rename = "terminal_started")]
    Started(TerminalSessionInfo),
    #[serde(rename = "terminal_output", rename_all = "camelCase")]
    /// `seq` counts output chunks per session; a snapshot names the last
    /// one it holds, so a reconnecting UI skips what it already has.
    Output { session_id: String, data: String, stream: String, seq: u64 },
    #[serde(rename = "terminal_exit", rename_all = "camelCase")]
    Exit { session_id: String, code: Option<i32>, signal: Option<String>, reason: Option<String> },
    #[serde(rename = "terminal_error", rename_all = "camelCase")]
    Error { session_id: String, message: String },
    /// Sent when a PTY session's status changes, never repeated.
    #[serde(rename = "terminal_status", rename_all = "camelCase")]
    Status { session_id: String, status: TerminalStatus, agent: Option<String> },
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TerminalSnapshot {
    #[serde(flatten)]
    pub info: TerminalSessionInfo,
    /// Recent output, for a UI that reconnects.
    pub output: String,
    /// Last known status of a PTY session.
    pub status: Option<TerminalStatus>,
    /// `seq` of the last output chunk in `output`.
    pub seq: u64,
}

pub type TerminalSink = Arc<dyn Fn(TerminalEvent) + Send + Sync>;

/// Output this soon after a keystroke is taken to be its echo, not work.
const ECHO_WINDOW: Duration = Duration::from_millis(450);
/// Quiet this long after work means the program is done or waiting.
const QUIET_AFTER_WORK: Duration = Duration::from_millis(1800);
/// Text kept to recognise a question on screen.
const RECENT_TEXT_CHARS: usize = 1200;

/// Watches a PTY session's output to tell work from waiting.
struct Activity {
    status: TerminalStatus,
    last_input: Option<Instant>,
    last_work: Option<Instant>,
    bell: bool,
    /// Tail of the output with escape sequences removed.
    recent: String,
    /// Inside an OSC sequence that continues into the next chunk.
    in_osc: bool,
}

impl Activity {
    fn new() -> Self {
        Self { status: TerminalStatus::Idle, last_input: None, last_work: None, bell: false, recent: String::new(), in_osc: false }
    }

    /// Record output; returns a new status to announce, if any.
    fn output(&mut self, text: &str, now: Instant) -> Option<TerminalStatus> {
        let (plain, bell) = strip_terminal_codes(text, &mut self.in_osc);
        self.recent.push_str(&plain);
        if self.recent.chars().count() > RECENT_TEXT_CHARS {
            let skip = self.recent.chars().count() - RECENT_TEXT_CHARS;
            self.recent = self.recent.chars().skip(skip).collect();
        }
        if bell {
            self.bell = true;
        }
        let echo = self.last_input.is_some_and(|input| now.duration_since(input) < ECHO_WINDOW);
        if !echo && !plain.trim().is_empty() {
            self.last_work = Some(now);
            if self.status != TerminalStatus::Working {
                self.bell = bell;
                self.status = TerminalStatus::Working;
                return Some(TerminalStatus::Working);
            }
        }
        if bell && self.status == TerminalStatus::Idle {
            self.status = TerminalStatus::Attention;
            return Some(TerminalStatus::Attention);
        }
        None
    }

    fn input(&mut self, now: Instant) {
        self.last_input = Some(now);
        self.bell = false;
        if self.status == TerminalStatus::Attention {
            // Answered; it is idle until output shows it working again.
            self.status = TerminalStatus::Idle;
        }
    }

    /// Called on a timer; returns a new status once work has gone quiet.
    fn tick(&mut self, now: Instant) -> Option<TerminalStatus> {
        if self.status != TerminalStatus::Working {
            return None;
        }
        if self.last_work.is_some_and(|work| now.duration_since(work) < QUIET_AFTER_WORK) {
            return None;
        }
        self.status = if self.bell || looks_like_a_question(&self.recent) { TerminalStatus::Attention } else { TerminalStatus::Idle };
        self.bell = false;
        Some(self.status)
    }
}

/// Remove CSI/OSC/other escape sequences; also report a bell outside OSC.
fn strip_terminal_codes(text: &str, in_osc: &mut bool) -> (String, bool) {
    let mut plain = String::with_capacity(text.len());
    let mut bell = false;
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if *in_osc {
            // OSC ends with BEL or ST (ESC \).
            if c == '\u{7}' {
                *in_osc = false;
            } else if c == '\u{1b}' && chars.peek() == Some(&'\\') {
                chars.next();
                *in_osc = false;
            }
            continue;
        }
        match c {
            '\u{1b}' => match chars.next() {
                Some('[') => {
                    // CSI: parameters, then one final byte in @..~.
                    for next in chars.by_ref() {
                        if ('@'..='~').contains(&next) {
                            break;
                        }
                    }
                }
                Some(']') => *in_osc = true,
                Some('P') | Some('X') | Some('^') | Some('_') => *in_osc = true,
                _ => {}
            },
            '\u{7}' => bell = true,
            '\r' => {}
            c if c.is_control() && c != '\n' && c != '\t' => {}
            c => plain.push(c),
        }
    }
    (plain, bell)
}

/// The last lines on screen ask the user something.
fn looks_like_a_question(recent: &str) -> bool {
    let tail: String = recent.lines().rev().filter(|line| !line.trim().is_empty()).take(12).collect::<Vec<_>>().join("\n").to_lowercase();
    // Agents' permission and selection prompts (Claude Code, Codex, OpenCode…)
    // and the usual shell confirmations.
    const PROMPTS: [&str; 14] = [
        "do you want to",
        "would you like to",
        "do you trust",
        "(y/n)",
        "[y/n]",
        "allow this",
        "approve",
        "press enter to",
        "enter to confirm",
        "esc to cancel",
        "❯ 1. yes",
        "› 1. yes",
        "waiting for your",
        "needs your approval",
    ];
    PROMPTS.iter().any(|prompt| tail.contains(prompt))
}

struct Session {
    info: TerminalSessionInfo,
    pid: Option<u32>,
    input: Mutex<Option<mpsc::UnboundedSender<Vec<u8>>>>,
    stop: Notify,
    stop_reason: Mutex<Option<String>>,
    last_activity: Mutex<Instant>,
    /// Recent output and the `seq` of its last chunk.
    scrollback: Mutex<(String, u64)>,
    ended: AtomicBool,
    ended_tx: watch::Sender<bool>,
    /// The pseudo-console; dropping it closes the terminal (PTY sessions).
    master: Mutex<Option<Box<dyn MasterPty + Send>>>,
    killer: Mutex<Option<Box<dyn ChildKiller + Send + Sync>>>,
    activity: Mutex<Activity>,
}

impl Session {
    fn touch(&self) {
        if let Ok(mut last) = self.last_activity.lock() {
            *last = Instant::now();
        }
    }

    fn status(&self) -> Option<TerminalStatus> {
        self.info.display.pty.then(|| self.activity.lock().map(|activity| activity.status).unwrap_or(TerminalStatus::Idle))
    }

    /// Keep output for reconnecting UIs; returns its `seq`.
    fn remember(&self, text: &str) -> u64 {
        let limit = if self.info.display.pty { PTY_SCROLLBACK_BYTES } else { SCROLLBACK_BYTES };
        let Ok(mut scrollback) = self.scrollback.lock() else { return 0 };
        let (buffer, seq) = &mut *scrollback;
        buffer.push_str(text);
        if buffer.len() > limit {
            let mut cut = buffer.len() - limit;
            while !buffer.is_char_boundary(cut) {
                cut += 1;
            }
            buffer.drain(..cut);
        }
        *seq += 1;
        *seq
    }
}

pub struct TerminalManager {
    sessions: Mutex<HashMap<String, Arc<Session>>>,
    sink: TerminalSink,
    max_sessions: usize,
    idle_timeout: Duration,
}

/// Number of trailing bytes that start a UTF-8 sequence not finished yet.
fn incomplete_utf8_tail(bytes: &[u8]) -> usize {
    for back in 1..=bytes.len().min(3) {
        let byte = bytes[bytes.len() - back];
        if byte & 0b1100_0000 == 0b1000_0000 {
            continue;
        }
        let needed = match byte {
            0xF0..=0xFF => 4,
            0xE0..=0xEF => 3,
            0xC0..=0xDF => 2,
            _ => 1,
        };
        return if needed > back { back } else { 0 };
    }
    0
}

/// Decodes a byte stream as UTF-8 without splitting characters across chunks.
#[derive(Default)]
pub struct Utf8Stream {
    pending: Vec<u8>,
}

impl Utf8Stream {
    pub fn push(&mut self, bytes: &[u8]) -> String {
        self.pending.extend_from_slice(bytes);
        let keep = incomplete_utf8_tail(&self.pending);
        let ready = self.pending.len() - keep;
        let text = String::from_utf8_lossy(&self.pending[..ready]).into_owned();
        self.pending.drain(..ready);
        text
    }

    pub fn finish(&mut self) -> String {
        let text = String::from_utf8_lossy(&self.pending).into_owned();
        self.pending.clear();
        text
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or_default()
}

/// Stop a process and everything it started (a dev server run from the shell).
async fn kill_tree(pid: u32) {
    #[cfg(windows)]
    {
        let args = ["/PID".to_string(), pid.to_string(), "/T".into(), "/F".into()];
        let _ = crate::runtime::run_command("taskkill", &args, Duration::from_secs(10)).await;
    }
    #[cfg(unix)]
    {
        // The shell leads its own process group (see `process_group(0)`).
        let group = format!("-{pid}");
        let _ = crate::runtime::run_command("kill", &["-TERM".into(), "--".into(), group.clone()], Duration::from_secs(5)).await;
        tokio::time::sleep(Duration::from_millis(300)).await;
        let _ = crate::runtime::run_command("kill", &["-KILL".into(), "--".into(), group], Duration::from_secs(5)).await;
    }
}

fn kill_tree_blocking(pid: u32) {
    let mut command = if cfg!(windows) {
        let mut command = std::process::Command::new("taskkill");
        command.args(["/PID", &pid.to_string(), "/T", "/F"]);
        command
    } else {
        let mut command = std::process::Command::new("kill");
        command.args(["-KILL", "--", &format!("-{pid}")]);
        command
    };
    command.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    let _ = command.status();
}

/// Ctrl+C for a Windows shell that reads a pipe: there is no console to send
/// the signal through, so end what the shell started and keep the shell.
#[cfg(windows)]
fn interrupt_children_blocking(pid: u32) {
    use std::os::windows::process::CommandExt;
    // The shell's own conhost.exe is also its child; ending it would end the shell.
    let script = format!(
        "Get-CimInstance Win32_Process -Filter 'ParentProcessId={pid}' | Where-Object {{ $_.Name -ne 'conhost.exe' }} | ForEach-Object {{ taskkill /PID $_.ProcessId /T /F | Out-Null }}"
    );
    let _ = std::process::Command::new("powershell.exe")
        .args(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", &script])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(0x0800_0000)
        .status();
}

impl TerminalManager {
    pub fn new(sink: TerminalSink) -> Arc<Self> {
        Self::with_limits(sink, DEFAULT_MAX_SESSIONS, DEFAULT_IDLE_TIMEOUT)
    }

    pub fn with_limits(sink: TerminalSink, max_sessions: usize, idle_timeout: Duration) -> Arc<Self> {
        Arc::new(Self { sessions: Mutex::new(HashMap::new()), sink, max_sessions: max_sessions.max(1), idle_timeout })
    }

    fn get(&self, id: &str) -> Option<Arc<Session>> {
        self.sessions.lock().ok()?.get(id).cloned()
    }

    fn emit_output(&self, session: &Session, data: String, stream: &str) {
        if data.is_empty() {
            return;
        }
        let seq = session.remember(&data);
        let change = if session.info.display.pty { session.activity.lock().ok().and_then(|mut activity| activity.output(&data, Instant::now())) } else { None };
        (self.sink)(TerminalEvent::Output { session_id: session.info.id.clone(), data, stream: stream.into(), seq });
        if let Some(status) = change {
            (self.sink)(TerminalEvent::Status { session_id: session.info.id.clone(), status, agent: session.info.display.agent.clone() });
        }
    }

    fn check_capacity(&self, spec: &TerminalSpec) -> Result<(), String> {
        let sessions = self.sessions.lock().map_err(|_| "Terminal registry is unavailable".to_string())?;
        if sessions.len() >= self.max_sessions {
            return Err(format!("Only {} terminal sessions can be open at once. Close one first.", self.max_sessions));
        }
        if let Some(cwd) = &spec.cwd {
            if !cwd.is_dir() {
                return Err(format!("Terminal folder not found: {}", cwd.display()));
            }
        }
        Ok(())
    }

    /// Register a started process and announce it: `terminal_started`, then
    /// the banner, before any of its own output.
    fn register(&self, spec: &TerminalSpec, pid: Option<u32>, input: mpsc::UnboundedSender<Vec<u8>>, master: Option<Box<dyn MasterPty + Send>>, killer: Option<Box<dyn ChildKiller + Send + Sync>>) -> (Arc<Session>, watch::Receiver<bool>) {
        let (ended_tx, ended_rx) = watch::channel(false);
        let info = TerminalSessionInfo {
            id: uuid::Uuid::new_v4().to_string(),
            kind: spec.kind,
            owner: spec.owner.clone(),
            started_at: now_ms(),
            display: spec.display.clone(),
        };
        let session = Arc::new(Session {
            info: info.clone(),
            pid,
            input: Mutex::new(Some(input)),
            stop: Notify::new(),
            stop_reason: Mutex::new(None),
            last_activity: Mutex::new(Instant::now()),
            scrollback: Mutex::new((String::new(), 0)),
            ended: AtomicBool::new(false),
            ended_tx,
            master: Mutex::new(master),
            killer: Mutex::new(killer),
            activity: Mutex::new(Activity::new()),
        });
        if let Ok(mut sessions) = self.sessions.lock() {
            sessions.insert(info.id.clone(), session.clone());
        }
        (self.sink)(TerminalEvent::Started(info));
        if !spec.banner.is_empty() {
            let newline = if spec.pty.is_some() { "\r\n" } else { "\n" };
            self.emit_output(&session, format!("{}{newline}", spec.banner), "stdout");
        }
        (session, ended_rx)
    }

    /// End a session after its process is gone: it leaves the registry and the
    /// last event (`terminal_exit` or `terminal_error`) is sent.
    fn finish(&self, session: &Session, status: Result<(Option<i32>, Option<String>), String>) {
        session.ended.store(true, Ordering::SeqCst);
        let _ = session.ended_tx.send(true);
        if let Ok(mut input) = session.input.lock() {
            input.take();
        }
        if let Ok(mut sessions) = self.sessions.lock() {
            sessions.remove(&session.info.id);
        }
        let reason = session.stop_reason.lock().ok().and_then(|reason| reason.clone());
        match status {
            Ok((code, signal)) => (self.sink)(TerminalEvent::Exit { session_id: session.info.id.clone(), code, signal, reason }),
            Err(message) => (self.sink)(TerminalEvent::Error { session_id: session.info.id.clone(), message }),
        }
    }

    fn watch_idle(self: &Arc<Self>, session: &Arc<Session>, ended_rx: &watch::Receiver<bool>) {
        if self.idle_timeout.is_zero() {
            return;
        }
        let manager = Arc::downgrade(self);
        let session = session.clone();
        let idle = self.idle_timeout;
        let mut ended_rx = ended_rx.clone();
        tokio::spawn(async move {
            loop {
                let elapsed = session.last_activity.lock().map(|last| last.elapsed()).unwrap_or_default();
                if elapsed >= idle {
                    if let Some(manager) = manager.upgrade() {
                        manager.stop(&session.info.id, "Terminal idle timeout");
                    }
                    break;
                }
                tokio::select! {
                    _ = tokio::time::sleep(idle - elapsed) => {}
                    _ = ended_rx.changed() => break,
                }
            }
        });
    }

    /// Announce when a PTY session's work goes quiet.
    fn watch_status(self: &Arc<Self>, session: &Arc<Session>, ended_rx: &watch::Receiver<bool>) {
        let manager = Arc::downgrade(self);
        let session = session.clone();
        let mut ended_rx = ended_rx.clone();
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(Duration::from_millis(400));
            loop {
                tokio::select! {
                    _ = ticker.tick() => {}
                    _ = ended_rx.changed() => break,
                }
                let change = session.activity.lock().ok().and_then(|mut activity| activity.tick(Instant::now()));
                if let (Some(status), Some(manager)) = (change, manager.upgrade()) {
                    (manager.sink)(TerminalEvent::Status { session_id: session.info.id.clone(), status, agent: session.info.display.agent.clone() });
                }
            }
        });
    }

    /// Start a shell. The `terminal_started` event is sent before this returns
    /// and before any output.
    pub fn start(self: &Arc<Self>, spec: TerminalSpec) -> Result<TerminalSessionInfo, String> {
        self.check_capacity(&spec)?;
        if spec.pty.is_some() {
            return self.start_pty(spec);
        }

        let mut command = tokio::process::Command::new(&spec.program);
        command.args(&spec.args);
        #[cfg(windows)]
        if let Some(raw) = &spec.raw_args {
            command.raw_arg(raw);
        }
        if let Some(cwd) = &spec.cwd {
            command.current_dir(cwd);
        }
        for name in &spec.unset_env {
            command.env_remove(name);
        }
        command.envs(&spec.env);
        command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
        #[cfg(windows)]
        {
            // CREATE_NO_WINDOW: the shell gets a hidden console of its own.
            command.creation_flags(0x0800_0000);
        }
        #[cfg(unix)]
        {
            command.process_group(0);
        }
        let mut child = command.spawn().map_err(|error| spawn_error(&spec.program, error))?;

        let stdin = child.stdin.take();
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let (input_tx, mut input_rx) = mpsc::unbounded_channel::<Vec<u8>>();
        let (session, ended_rx) = self.register(&spec, child.id(), input_tx, None, None);
        let info = session.info.clone();

        if let Some(mut stdin) = stdin {
            tokio::spawn(async move {
                while let Some(bytes) = input_rx.recv().await {
                    if stdin.write_all(&bytes).await.is_err() || stdin.flush().await.is_err() {
                        break;
                    }
                }
                // Dropping stdin sends EOF, which ends most shells.
            });
        }

        let mut readers = Vec::new();
        for (stream, name) in [(stdout.map(|s| Box::new(s) as Box<dyn AsyncRead + Unpin + Send>), "stdout"), (stderr.map(|s| Box::new(s) as Box<dyn AsyncRead + Unpin + Send>), "stderr")] {
            let Some(mut stream) = stream else { continue };
            let manager = self.clone();
            let session = session.clone();
            readers.push(tokio::spawn(async move {
                let mut decoder = Utf8Stream::default();
                let mut buffer = vec![0u8; 8192];
                loop {
                    match stream.read(&mut buffer).await {
                        Ok(0) | Err(_) => break,
                        Ok(read) => {
                            session.touch();
                            let text = decoder.push(&buffer[..read]);
                            manager.emit_output(&session, text, name);
                        }
                    }
                }
                let rest = decoder.finish();
                manager.emit_output(&session, rest, name);
            }));
        }

        if spec.idle_timeout {
            self.watch_idle(&session, &ended_rx);
        }
        if let Some(text) = spec.initial_input.as_deref().filter(|text| !text.is_empty()) {
            let _ = self.write(&info.id, text);
        }

        let manager = self.clone();
        tokio::spawn(async move {
            let status = tokio::select! {
                status = child.wait() => status,
                _ = session.stop.notified() => {
                    if let Some(pid) = session.pid {
                        kill_tree(pid).await;
                    }
                    match tokio::time::timeout(Duration::from_millis(1500), child.wait()).await {
                        Ok(status) => status,
                        Err(_) => {
                            let _ = child.start_kill();
                            child.wait().await
                        }
                    }
                }
            };
            // Let the readers deliver the last output; a background process that
            // still holds the pipes must not keep the session open.
            for reader in readers {
                let abort = reader.abort_handle();
                if tokio::time::timeout(Duration::from_millis(700), reader).await.is_err() {
                    abort.abort();
                }
            }
            let status = match status {
                Ok(status) => {
                    #[cfg(unix)]
                    let signal = std::os::unix::process::ExitStatusExt::signal(&status).map(|signal| format!("signal {signal}"));
                    #[cfg(not(unix))]
                    let signal: Option<String> = None;
                    Ok((status.code(), signal))
                }
                Err(error) => Err(format!("Terminal process failed: {error}")),
            };
            manager.finish(&session, status);
        });

        Ok(info)
    }

    fn start_pty(self: &Arc<Self>, spec: TerminalSpec) -> Result<TerminalSessionInfo, String> {
        #[cfg(windows)]
        allow_ctrl_c_in_children();
        let (cols, rows) = spec.pty.unwrap_or((120, 32));
        let pair = native_pty_system()
            .openpty(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
            .map_err(|error| format!("Cannot open a terminal: {error}"))?;
        let mut command = CommandBuilder::new(&spec.program);
        command.args(&spec.args);
        if let Some(cwd) = &spec.cwd {
            command.cwd(cwd);
        }
        #[cfg(windows)]
        if let Some(path) = search_path() {
            command.env("PATH", path);
        }
        for name in &spec.unset_env {
            command.env_remove(name);
        }
        for (name, value) in &spec.env {
            command.env(name, value);
        }
        let mut child = pair.slave.spawn_command(command).map_err(|error| {
            let text = error.to_string();
            if text.contains("not found") || text.contains("No such file") || text.contains("cannot find") {
                format!("{} is not installed or not on PATH", spec.program)
            } else {
                format!("Cannot start {}: {text}", spec.program)
            }
        })?;
        // Only the child keeps the terminal's other end; when it exits the
        // reader can see the end of the stream.
        drop(pair.slave);
        let pid = child.process_id();
        let killer = child.clone_killer();
        let mut reader = pair.master.try_clone_reader().map_err(|error| format!("Cannot read the terminal: {error}"))?;
        let mut writer = pair.master.take_writer().map_err(|error| format!("Cannot write to the terminal: {error}"))?;

        let (input_tx, mut input_rx) = mpsc::unbounded_channel::<Vec<u8>>();
        // ConPTY is created with "inherit cursor": its first output is a
        // cursor-position query, and it draws nothing until that is answered.
        // The core answers it here, so the shell starts before any UI is
        // attached and a replayed scrollback never carries the query.
        let mut startup_query = cfg!(windows).then(|| input_tx.clone());
        let (session, ended_rx) = self.register(&spec, pid, input_tx, Some(pair.master), Some(killer));
        let info = session.info.clone();

        // The PTY's reader and writer block, so each gets a thread.
        std::thread::spawn(move || {
            while let Some(bytes) = input_rx.blocking_recv() {
                if writer.write_all(&bytes).is_err() || writer.flush().is_err() {
                    break;
                }
            }
        });
        let (reader_done_tx, reader_done_rx) = tokio::sync::oneshot::channel::<()>();
        {
            let manager = self.clone();
            let session = session.clone();
            std::thread::spawn(move || {
                let mut decoder = Utf8Stream::default();
                let mut buffer = vec![0u8; 16384];
                let mut seen = 0usize;
                loop {
                    match reader.read(&mut buffer) {
                        Ok(0) | Err(_) => break,
                        Ok(read) => {
                            session.touch();
                            let mut text = decoder.push(&buffer[..read]);
                            if let Some(reply) = startup_query.as_ref() {
                                seen += read;
                                if let Some(at) = text.find("\u{1b}[6n") {
                                    text.replace_range(at..at + 4, "");
                                    let _ = reply.send(b"\x1b[1;1R".to_vec());
                                    startup_query = None;
                                } else if seen > 4096 {
                                    startup_query = None;
                                }
                            }
                            manager.emit_output(&session, text, "stdout");
                        }
                    }
                }
                let rest = decoder.finish();
                manager.emit_output(&session, rest, "stdout");
                let _ = reader_done_tx.send(());
            });
        }

        if spec.idle_timeout {
            self.watch_idle(&session, &ended_rx);
        }
        self.watch_status(&session, &ended_rx);
        if let Some(text) = spec.initial_input.as_deref().filter(|text| !text.is_empty()) {
            let _ = self.write(&info.id, text);
        }

        // A plain thread, not the blocking pool: the runtime never waits on it.
        let (wait_tx, mut wait) = tokio::sync::oneshot::channel();
        std::thread::spawn(move || {
            let _ = wait_tx.send(child.wait());
        });
        let manager = self.clone();
        tokio::spawn(async move {
            let status = tokio::select! {
                status = &mut wait => status,
                _ = session.stop.notified() => {
                    if let Some(pid) = session.pid {
                        kill_tree(pid).await;
                    }
                    if let Some(mut killer) = session.killer.lock().ok().and_then(|mut killer| killer.take()) {
                        let _ = killer.kill();
                    }
                    match tokio::time::timeout(Duration::from_millis(2500), &mut wait).await {
                        Ok(status) => status,
                        Err(_) => Ok(Ok(portable_pty::ExitStatus::with_signal("killed"))),
                    }
                }
            };
            // Closing the pseudo-console ends the reader (ConPTY keeps it open
            // until then); give it a moment to deliver the last output.
            if let Ok(mut master) = session.master.lock() {
                master.take();
            }
            let _ = tokio::time::timeout(Duration::from_millis(1500), reader_done_rx).await;
            let status = match status {
                Ok(Ok(status)) => Ok((i32::try_from(status.exit_code()).ok(), status.signal().map(str::to_string))),
                Ok(Err(error)) => Err(format!("Terminal process failed: {error}")),
                Err(error) => Err(format!("Terminal process failed: {error}")),
            };
            manager.finish(&session, status);
        });

        Ok(info)
    }

    pub fn write(&self, id: &str, data: &str) -> Result<(), String> {
        if data.len() > MAX_INPUT_BYTES {
            return Err("Terminal input is too large".into());
        }
        let session = self.get(id).filter(|session| !session.ended.load(Ordering::SeqCst)).ok_or("Terminal session is no longer active")?;
        session.touch();
        if session.info.display.pty {
            // Under a PTY, Ctrl+C reaches the foreground program as an
            // interrupt; nothing to translate.
            if let Ok(mut activity) = session.activity.lock() {
                activity.input(Instant::now());
            }
        } else {
            #[cfg(windows)]
            if data == "\u{3}" && session.info.kind == TerminalKind::Local {
                // A pipe carries Ctrl+C as a plain byte; stop the running command instead.
                if let Some(pid) = session.pid {
                    std::thread::spawn(move || interrupt_children_blocking(pid));
                }
                return Ok(());
            }
        }
        let sender = session.input.lock().ok().and_then(|input| input.clone()).ok_or("Terminal session is closing")?;
        sender.send(data.as_bytes().to_vec()).map_err(|_| "Terminal session is closing".to_string())
    }

    /// Tell a PTY session its new size (the UI's terminal was resized).
    pub fn resize(&self, id: &str, cols: u16, rows: u16) -> Result<(), String> {
        let session = self.get(id).filter(|session| !session.ended.load(Ordering::SeqCst)).ok_or("Terminal session is no longer active")?;
        let master = session.master.lock().map_err(|_| "Terminal is unavailable".to_string())?;
        let Some(master) = master.as_ref() else { return Err("This terminal has no size to change".into()) };
        master
            .resize(PtySize { rows: rows.clamp(5, 300), cols: cols.clamp(20, 500), pixel_width: 0, pixel_height: 0 })
            .map_err(|error| format!("Cannot resize the terminal: {error}"))
    }

    /// Ask a session to end; its exit event follows. False if it was not running.
    pub fn stop(&self, id: &str, reason: &str) -> bool {
        let Some(session) = self.get(id) else { return false };
        if session.ended.load(Ordering::SeqCst) {
            return false;
        }
        if let Ok(mut slot) = session.stop_reason.lock() {
            slot.get_or_insert_with(|| reason.to_string());
        }
        if let Ok(mut input) = session.input.lock() {
            input.take();
        }
        session.stop.notify_one();
        true
    }

    pub fn list(&self) -> Vec<TerminalSnapshot> {
        let Ok(sessions) = self.sessions.lock() else { return Vec::new() };
        let mut list: Vec<TerminalSnapshot> = sessions
            .values()
            .filter(|session| !session.ended.load(Ordering::SeqCst))
            .map(|session| {
                // One lock, so the output and its seq match.
                let (output, seq) = session.scrollback.lock().map(|scrollback| scrollback.clone()).unwrap_or_default();
                TerminalSnapshot { info: session.info.clone(), output, seq, status: session.status() }
            })
            .collect();
        list.sort_by_key(|snapshot| snapshot.info.started_at);
        list
    }

    /// Kill every shell now (app shutdown). No events are sent.
    pub fn dispose_all(&self) {
        let sessions: Vec<Arc<Session>> = self.sessions.lock().map(|mut sessions| sessions.drain().map(|(_, s)| s).collect()).unwrap_or_default();
        for session in sessions {
            session.ended.store(true, Ordering::SeqCst);
            if let Ok(mut input) = session.input.lock() {
                input.take();
            }
            if let Some(pid) = session.pid {
                kill_tree_blocking(pid);
            }
            if let Ok(mut master) = session.master.lock() {
                master.take();
            }
        }
    }
}

/// A process started with Ctrl+C ignored (by a launcher that made it a new
/// process group, as IDEs and task runners do) passes that on to every child,
/// so Ctrl+C typed into a terminal tab would do nothing. Restore normal Ctrl+C
/// handling once; children started after this inherit it. The app itself is
/// never attached to a terminal tab's console, so it gets no Ctrl+C from one.
#[cfg(windows)]
fn allow_ctrl_c_in_children() {
    #[link(name = "kernel32")]
    extern "system" {
        fn SetConsoleCtrlHandler(handler: Option<unsafe extern "system" fn(u32) -> i32>, add: i32) -> i32;
    }
    static ONCE: std::sync::Once = std::sync::Once::new();
    // SAFETY: a null handler with add = FALSE only clears the process's
    // "ignore Ctrl+C" flag; no callback is registered.
    ONCE.call_once(|| unsafe {
        SetConsoleCtrlHandler(None, 0);
    });
}

fn spawn_error(program: &str, error: std::io::Error) -> String {
    if error.kind() == std::io::ErrorKind::NotFound {
        format!("{program} is not installed or not on PATH")
    } else {
        format!("Cannot start {program}: {error}")
    }
}

// ---------------------------------------------------------------------------
// Building specs
// ---------------------------------------------------------------------------

/// A request from the UI to open a terminal.
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TerminalRequest {
    /// The open project; routing and runtimes follow its settings.
    pub project: String,
    /// `local`, `sandbox` or `ssh`.
    pub target: String,
    /// Folder for a local shell: the project, a folder inside it, or one of its
    /// git worktrees. Defaults to the project.
    pub workdir: Option<String>,
    pub owner: Option<String>,
    pub host: Option<String>,
    pub username: Option<String>,
    pub port: Option<u16>,
    pub identity_file: Option<String>,
    pub remote_cwd: Option<String>,
    /// A real terminal (rendered by xterm.js) instead of plain text.
    pub pty: bool,
    pub cols: Option<u16>,
    pub rows: Option<u16>,
    /// Start this coding agent in the shell, e.g. `claude` (see `agents::CATALOG`).
    pub agent: Option<String>,
    /// The agent's first message, for agents that take one as an argument
    /// (`worktree_setup::AGENTS_WITH_TASK`).
    pub task: Option<String>,
    /// Launch options of that agent by id, e.g. `bypass` (see `agents::option_args`).
    pub options: Vec<String>,
    /// Run the project's `setup` or `run` command in the shell.
    pub script: Option<String>,
    /// Install this agent with its vendor's command (see `agents::CATALOG`).
    pub install: Option<String>,
    /// Keep the session however long it sits idle.
    pub persistent: bool,
}

/// The line typed into a PTY shell to start an agent, with its extra
/// arguments quoted for that shell (PowerShell on Windows, POSIX elsewhere).
pub fn agent_command_line(agent: &str, extra_args: &[String]) -> Result<String, String> {
    let program = crate::agents::find(agent).ok_or_else(|| format!("Unknown agent: {agent}"))?.command;
    let mut line = program.to_string();
    for arg in extra_args {
        line.push(' ');
        // Anything else is quoted: PowerShell reads `@` and `,` as splatting and arrays, zsh expands a leading `=`.
        let bare = if cfg!(windows) { "-_./:+\\" } else { "-_./:+" };
        let plain = !arg.is_empty() && arg.chars().all(|c| c.is_ascii_alphanumeric() || bare.contains(c));
        if plain {
            line.push_str(arg);
        } else if cfg!(windows) {
            line.push_str(&powershell_quote(arg));
        } else {
            line.push_str(&shell_quote(arg));
        }
    }
    line.push('\r');
    Ok(line)
}

/// The PATH a terminal searches. On Windows, portable-pty builds a PTY child's
/// environment from the registry (so tools installed since the app started are
/// found), which drops entries the app's own PATH has, such as those added by
/// the shell that started it. A terminal gets both, the app's first, and agent
/// detection searches the same list, so a CLI shown as installed is one the
/// shell finds. `%USERPROFILE%\.local\bin` comes last when it exists: the
/// Claude Code and uv installers put programs there without always adding it
/// to PATH, and an agent installed from the app should start from the app.
/// Elsewhere this is the app's PATH.
pub fn search_path() -> Option<std::ffi::OsString> {
    let process = std::env::var_os("PATH");
    #[cfg(windows)]
    {
        let registry = registry_path();
        let local_bin = std::env::var_os("USERPROFILE").map(|home| PathBuf::from(home).join(".local").join("bin")).filter(|dir| dir.is_dir());
        let mut seen = std::collections::HashSet::new();
        let dirs: Vec<PathBuf> = process
            .iter()
            .chain(registry.iter())
            .flat_map(std::env::split_paths)
            .chain(local_bin)
            .filter(|dir| !dir.as_os_str().is_empty())
            .filter(|dir| seen.insert(dir.to_string_lossy().trim_end_matches(['\\', '/']).to_lowercase()))
            .collect();
        if let Ok(joined) = std::env::join_paths(dirs) {
            return Some(joined);
        }
    }
    process
}

/// The machine's and the user's PATH from the registry, as a new process
/// started by Explorer would get them. Read only.
#[cfg(windows)]
fn registry_path() -> Option<std::ffi::OsString> {
    use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};
    use winreg::RegKey;
    let read = |root, key: &str| {
        RegKey::predef(root).open_subkey(key).ok().and_then(|key| key.get_value::<String, _>("Path").ok()).map(|value| expand_env_vars(&value))
    };
    let system = read(HKEY_LOCAL_MACHINE, r"System\CurrentControlSet\Control\Session Manager\Environment");
    let user = read(HKEY_CURRENT_USER, "Environment");
    match (system, user) {
        (Some(system), Some(user)) => Some(format!("{system};{user}").into()),
        (system, user) => system.or(user).map(Into::into),
    }
}

/// Expands `%NAME%` from this process's environment, leaving unknown names
/// as they are (like ExpandEnvironmentStrings).
pub fn expand_env_vars(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut rest = value;
    while let Some(start) = rest.find('%') {
        out.push_str(&rest[..start]);
        let after = &rest[start + 1..];
        match after.find('%') {
            Some(end) if end > 0 => {
                let name = &after[..end];
                match std::env::var(name) {
                    Ok(found) => out.push_str(&found),
                    Err(_) => {
                        out.push('%');
                        out.push_str(name);
                        out.push('%');
                    }
                }
                rest = &after[end + 1..];
            }
            _ => {
                out.push('%');
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

/// Whether a command can be found on the terminal's PATH (with PATHEXT's
/// launchable extensions on Windows, as a shell would).
pub fn on_path(command: &str) -> bool {
    let Some(path) = search_path() else { return false };
    let extensions: Vec<String> = if cfg!(windows) { vec![".exe".into(), ".cmd".into(), ".bat".into(), ".com".into()] } else { vec![String::new()] };
    std::env::split_paths(&path).any(|dir| {
        extensions.iter().any(|extension| {
            let candidate = dir.join(format!("{command}{extension}"));
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                candidate.metadata().is_ok_and(|meta| meta.is_file() && meta.permissions().mode() & 0o111 != 0)
            }
            #[cfg(not(unix))]
            {
                candidate.is_file()
            }
        })
    })
}

pub fn agent_label(agent: &str) -> Option<&'static str> {
    crate::agents::find(agent).map(|spec| spec.label)
}

/// A PowerShell single-quoted string. PowerShell also ends such a string at
/// the typographic quotes ‘ ’ ‚ ‛, so those are doubled like `'`: a task such
/// as "fix Ann’s page" must stay one argument and never run as code.
pub fn powershell_quote(value: &str) -> String {
    let mut quoted = String::with_capacity(value.len() + 2);
    quoted.push('\'');
    for c in value.chars() {
        if matches!(c, '\'' | '\u{2018}' | '\u{2019}' | '\u{201A}' | '\u{201B}') {
            quoted.push(c);
        }
        quoted.push(c);
    }
    quoted.push('\'');
    quoted
}

pub fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

pub fn valid_ssh_host(value: &str) -> bool {
    !value.is_empty() && value.len() <= 253 && value.chars().all(|c| c.is_ascii_alphanumeric() || "_.:-".contains(c))
}

pub fn valid_ssh_username(value: &str) -> bool {
    !value.is_empty() && value.len() <= 128 && value.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))
}

fn base_env() -> BTreeMap<String, String> {
    // Output is shown as plain text, so programs should not emit colour codes
    // or terminal queries.
    BTreeMap::from([("TERM".to_string(), "dumb".to_string())])
}

fn home_dir() -> PathBuf {
    std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from).unwrap_or_default()
}

/// Windows PowerShell, which ships with every supported Windows.
#[cfg(windows)]
fn windows_powershell() -> String {
    std::env::var_os("SystemRoot")
        .map(|root| PathBuf::from(root).join(r"System32\WindowsPowerShell\v1.0\powershell.exe"))
        .filter(|path| path.is_file())
        .map(|path| path.to_string_lossy().into_owned())
        .unwrap_or_else(|| "powershell.exe".into())
}

/// The user's interactive shell for a local terminal.
#[cfg(windows)]
pub fn local_shell_spec(cwd: PathBuf, owner: String, mut display: TerminalDisplay, banner: String) -> TerminalSpec {
    // Windows PowerShell, not cmd.exe: cmd decodes piped UTF-8 input one byte at a time
    // even under `chcp 65001`, so typed Thai turned into U+FFFD. PowerShell reads
    // and writes the pipe as UTF-8 once told to, shows its prompt and echoes each
    // line it runs. The profile is skipped so prompt themes and slow modules stay
    // out of a plain-text terminal.
    //
    // Windows clients default to the Restricted execution policy, under which
    // the `npm.ps1`/`npx.ps1` shims Node installs (and PowerShell prefers over
    // `npm.cmd`) refuse to load. `-ExecutionPolicy RemoteSigned` applies to this
    // one process only — nothing is written to the registry or a profile — and
    // a Group Policy setting still wins over it.
    display.echoes_input = true;
    let utf8 = "[Console]::InputEncoding = [Console]::OutputEncoding = $OutputEncoding = [Text.UTF8Encoding]::new($false)";
    TerminalSpec {
        kind: TerminalKind::Local,
        program: windows_powershell(),
        args: ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "RemoteSigned", "-NoExit", "-Command", utf8].into_iter().map(str::to_string).collect(),
        raw_args: None,
        cwd: Some(cwd),
        env: base_env(),
        unset_env: vec!["COLORTERM".to_string()],
        owner,
        display,
        banner,
        pty: None,
        idle_timeout: true,
        initial_input: None,
    }
}

/// The user's shell in a real terminal (PTY). Unlike the pipe shell it loads
/// the user's profile, as any terminal app would.
pub fn local_pty_spec(cwd: PathBuf, owner: String, display: TerminalDisplay, banner: String, cols: u16, rows: u16) -> TerminalSpec {
    #[cfg(windows)]
    let (program, args) = {
        // PowerShell 7 when installed, else Windows PowerShell. The console is
        // switched to UTF-8 so native programs' output (git, npm) decodes right.
        let pwsh = search_path().and_then(|path| std::env::split_paths(&path).map(|dir| dir.join("pwsh.exe")).find(|candidate| candidate.is_file()));
        let program = pwsh.map(|path| path.to_string_lossy().into_owned()).unwrap_or_else(windows_powershell);
        let utf8 = "[Console]::InputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)";
        (program, ["-NoLogo", "-ExecutionPolicy", "RemoteSigned", "-NoExit", "-Command", utf8].into_iter().map(str::to_string).collect::<Vec<_>>())
    };
    #[cfg(not(windows))]
    let (program, args) = {
        let shell = std::env::var("SHELL").ok().filter(|value| !value.is_empty()).unwrap_or_else(|| "/bin/bash".into());
        // A login shell on macOS, as Terminal.app does; interactive elsewhere.
        (shell, if cfg!(target_os = "macos") { vec!["-l".to_string()] } else { Vec::new() })
    };
    TerminalSpec {
        kind: TerminalKind::Local,
        program,
        args,
        raw_args: None,
        cwd: Some(cwd),
        env: base_env(),
        unset_env: Vec::new(),
        owner,
        display,
        banner,
        pty: None,
        idle_timeout: true,
        initial_input: None,
    }
    .into_pty(cols, rows)
}

/// The user's interactive shell for a local terminal.
#[cfg(not(windows))]
pub fn local_shell_spec(cwd: PathBuf, owner: String, mut display: TerminalDisplay, banner: String) -> TerminalSpec {
    let mut env = base_env();
    let unset_env = vec!["COLORTERM".to_string()];
    let shell = std::env::var("SHELL").ok().filter(|value| !value.is_empty()).unwrap_or_else(|| "/bin/bash".into());
    let script = ["/usr/bin/script", "/bin/script"].into_iter().find(|candidate| std::path::Path::new(candidate).exists());
    let (program, args) = match script {
        // util-linux `script` gives the shell a real PTY so prompts and line
        // editing work; startup files that probe the terminal are skipped.
        Some(script) if cfg!(target_os = "linux") => {
            env.insert("SHELL".into(), "/bin/sh".into());
            display.echoes_input = true;
            (script.to_string(), vec!["-qefc".to_string(), format!("SHELL={0} exec {0} -i", shell_quote(&shell)), "/dev/null".into()])
        }
        _ => (shell, vec!["-i".to_string()]),
    };
    TerminalSpec { kind: TerminalKind::Local, program, args, raw_args: None, cwd: Some(cwd), env, unset_env, owner, display, banner, pty: None, idle_timeout: true, initial_input: None }
}

pub fn ssh_spec(request: &TerminalRequest, owner: String) -> Result<TerminalSpec, String> {
    let host = request.host.as_deref().unwrap_or_default().trim().to_string();
    let username = request.username.as_deref().unwrap_or_default().trim().to_string();
    let port = request.port.unwrap_or(22);
    if !valid_ssh_host(&host) {
        return Err("SSH host contains unsupported characters".into());
    }
    if !valid_ssh_username(&username) {
        return Err("SSH username contains unsupported characters".into());
    }
    if port == 0 {
        return Err("SSH port must be between 1 and 65535".into());
    }
    let remote_cwd = request.remote_cwd.as_deref().map(str::trim).filter(|value| !value.is_empty()).map(str::to_string);
    if remote_cwd.as_ref().is_some_and(|value| value.len() > 4096) {
        return Err("Remote working directory is too long".into());
    }
    let mut args: Vec<String> = ["-tt", "-o", "RequestTTY=force", "-o", "ConnectTimeout=12", "-o", "ServerAliveInterval=30", "-o", "ServerAliveCountMax=3", "-p"]
        .into_iter()
        .map(str::to_string)
        .collect();
    args.push(port.to_string());
    if let Some(identity) = request.identity_file.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
        let path = match identity.strip_prefix("~/").or_else(|| identity.strip_prefix("~\\")) {
            Some(rest) => home_dir().join(rest),
            None => PathBuf::from(identity),
        };
        if !path.is_absolute() {
            return Err("SSH identity file must be an absolute path".into());
        }
        if !path.is_file() {
            return Err(format!("SSH identity file was not found: {}", path.display()));
        }
        args.push("-i".into());
        args.push(path.to_string_lossy().into_owned());
    }
    args.push(format!("{username}@{host}"));
    if let Some(dir) = &remote_cwd {
        args.push(format!("cd -- {} && exec \"${{SHELL:-/bin/sh}}\" -il", shell_quote(dir)));
    }
    Ok(TerminalSpec {
        kind: TerminalKind::Ssh,
        program: "ssh".into(),
        args,
        raw_args: None,
        cwd: None,
        env: base_env(),
        unset_env: vec!["COLORTERM".into()],
        owner,
        // `-tt` gives the remote shell a PTY, which echoes what is typed.
        display: TerminalDisplay { host: Some(host.clone()), username: Some(username), port: Some(port), cwd: remote_cwd, echoes_input: true, ..Default::default() },
        banner: format!("✦ Connecting to {host}…"),
        pty: None,
        idle_timeout: true,
        initial_input: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utf8_stream_never_splits_characters() {
        let text = "สวัสดี ok ✦";
        let bytes = text.as_bytes();
        let mut stream = Utf8Stream::default();
        let mut out = String::new();
        for chunk in bytes.chunks(1) {
            out.push_str(&stream.push(chunk));
        }
        out.push_str(&stream.finish());
        assert_eq!(out, text);
        let mut stream = Utf8Stream::default();
        assert_eq!(stream.push(&[0xE0, 0xB8]), "");
        assert_eq!(stream.finish(), "\u{FFFD}");
        assert_eq!(Utf8Stream::default().push(b"\xFFabc"), "\u{FFFD}abc");
    }

    #[test]
    fn ssh_targets_are_validated() {
        let mut request = TerminalRequest { host: Some("host name".into()), username: Some("dev".into()), ..Default::default() };
        assert!(ssh_spec(&request, "studio".into()).is_err());
        request.host = Some("example.com".into());
        request.username = Some("dev;rm".into());
        assert!(ssh_spec(&request, "studio".into()).is_err());
        request.username = Some("dev".into());
        request.remote_cwd = Some("/srv/it's".into());
        let spec = ssh_spec(&request, "studio".into()).unwrap();
        assert_eq!(spec.program, "ssh");
        assert!(spec.args.contains(&"dev@example.com".to_string()));
        assert_eq!(spec.args.last().unwrap(), "cd -- '/srv/it'\\''s' && exec \"${SHELL:-/bin/sh}\" -il");
        request.identity_file = Some("relative/key".into());
        assert!(ssh_spec(&request, "studio".into()).is_err());
        assert_eq!(shell_quote("/tmp/a'b"), "'/tmp/a'\\''b'");
    }

    #[test]
    fn events_serialize_like_the_old_websocket_protocol() {
        let output = serde_json::to_value(TerminalEvent::Output { session_id: "s1".into(), data: "hi".into(), stream: "stdout".into(), seq: 1 }).unwrap();
        assert_eq!(output, serde_json::json!({ "type": "terminal_output", "sessionId": "s1", "data": "hi", "stream": "stdout", "seq": 1 }));
        let info = TerminalSessionInfo {
            id: "s1".into(),
            kind: TerminalKind::Exec,
            owner: "studio".into(),
            started_at: 5,
            display: TerminalDisplay { label: Some("docker · box".into()), ..Default::default() },
        };
        let started = serde_json::to_value(TerminalEvent::Started(info)).unwrap();
        assert_eq!(started["type"], "terminal_started");
        assert_eq!(started["id"], "s1");
        assert_eq!(started["kind"], "exec");
        assert_eq!(started["label"], "docker · box");
        assert_eq!(started["claudeRouted"], false);
        let exit = serde_json::to_value(TerminalEvent::Exit { session_id: "s1".into(), code: Some(0), signal: None, reason: Some("Stopped by user".into()) }).unwrap();
        assert_eq!(exit["type"], "terminal_exit");
        assert_eq!(exit["reason"], "Stopped by user");
        let status = serde_json::to_value(TerminalEvent::Status { session_id: "s1".into(), status: TerminalStatus::Attention, agent: Some("claude".into()) }).unwrap();
        assert_eq!(status["type"], "terminal_status");
        assert_eq!(status["status"], "attention");
    }

    #[test]
    fn escape_codes_are_removed_and_bells_noticed() {
        let mut in_osc = false;
        let (plain, bell) = strip_terminal_codes("\u{1b}[1;32mok\u{1b}[0m\r\n\u{1b}]0;title\u{7}done", &mut in_osc);
        assert_eq!(plain, "ok\ndone");
        assert!(!bell, "a BEL that ends an OSC title is not a bell");
        // An OSC split across chunks.
        let (plain, _) = strip_terminal_codes("a\u{1b}]633;Cwd=C:", &mut in_osc);
        assert_eq!(plain, "a");
        assert!(in_osc);
        let (plain, bell) = strip_terminal_codes("\\x\u{1b}\\b\u{7}", &mut in_osc);
        assert_eq!(plain, "b");
        assert!(bell && !in_osc);
    }

    #[test]
    fn status_tells_work_from_echo_and_questions_from_idle() {
        let start = Instant::now();
        let at = |ms: u64| start + Duration::from_millis(ms);
        let mut activity = Activity::new();
        // Typing echoes back right away: not work.
        activity.input(at(0));
        assert_eq!(activity.output("ls", at(20)), None);
        assert_eq!(activity.tick(at(3000)), None);
        // Output long after the keystroke is work, announced once.
        assert_eq!(activity.output("Reading files…", at(1000)), Some(TerminalStatus::Working));
        assert_eq!(activity.output("more", at(1200)), None);
        assert_eq!(activity.tick(at(2000)), None, "still within the quiet window");
        assert_eq!(activity.tick(at(3100)), Some(TerminalStatus::Idle));
        assert_eq!(activity.tick(at(5000)), None);
        // Work that stops at a question needs the user.
        assert_eq!(activity.output("Edit src/main.rs\nDo you want to make this edit?\n❯ 1. Yes\n  2. No", at(6000)), Some(TerminalStatus::Working));
        assert_eq!(activity.tick(at(8000)), Some(TerminalStatus::Attention));
        // Answering it clears attention.
        activity.input(at(9000));
        assert_eq!(activity.status, TerminalStatus::Idle);
        // A bell while idle asks for attention at once.
        assert_eq!(activity.output("\u{7}", at(20_000)), Some(TerminalStatus::Attention));
    }
}
