//! Container and VM runtimes for a project.
//!
//! * **Docker / Podman sandbox**: one long-lived container per project with the
//!   project folder bind-mounted at `/workspace`. Terminals and (optionally) the
//!   agent's commands run inside it with `exec`.
//! * **WSL**: a Windows Subsystem for Linux distribution (a lightweight VM)
//!   running in the project folder.
//! * Remote VMs keep using the SSH terminal the app already has.
//!
//! Every command is built as an argument vector, never as a shell string. The
//! container engine's socket is never mounted into a sandbox, so code running
//! inside cannot control the host's engine.

use crate::config::{normalize_path, project_key, RuntimeKind, RuntimeSettings};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

pub const DEFAULT_IMAGE: &str = "node:22-bookworm";
pub const MOUNT_PATH: &str = "/workspace";
pub const SANDBOX_LABEL: &str = "com.project.alisa.sandbox";

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EngineInfo {
    pub name: String,
    pub installed: bool,
    pub client_version: Option<String>,
    pub server_version: Option<String>,
    /// The engine answered, i.e. Docker Desktop / the Podman machine is up.
    pub daemon_running: bool,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WslDistro {
    pub name: String,
    pub state: String,
    pub version: u8,
    pub is_default: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WslInfo {
    pub supported: bool,
    pub installed: bool,
    pub distros: Vec<WslDistro>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeReport {
    pub platform: String,
    pub docker: EngineInfo,
    pub podman: EngineInfo,
    pub wsl: WslInfo,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SandboxStatus {
    pub engine: String,
    pub name: String,
    pub exists: bool,
    pub running: bool,
    pub image: Option<String>,
    pub error: Option<String>,
}

/// Output of a finished helper command.
#[derive(Debug, Clone)]
pub struct CommandOutput {
    pub success: bool,
    pub stdout: Vec<u8>,
    pub stderr: String,
}

/// Run a short helper command with a timeout and no console window.
pub async fn run_command(program: &str, args: &[String], timeout: Duration) -> Result<CommandOutput, String> {
    let mut command = tokio::process::Command::new(program);
    command.args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    #[cfg(windows)]
    {
        // CREATE_NO_WINDOW: detection must not flash console windows.
        command.creation_flags(0x0800_0000);
    }
    let child = command.spawn().map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            format!("{program} is not installed or not on PATH")
        } else {
            format!("Cannot start {program}: {error}")
        }
    })?;
    match tokio::time::timeout(timeout, child.wait_with_output()).await {
        Ok(Ok(output)) => Ok(CommandOutput {
            success: output.status.success(),
            stdout: output.stdout,
            stderr: String::from_utf8_lossy(&output.stderr).trim().to_string(),
        }),
        Ok(Err(error)) => Err(format!("{program} failed: {error}")),
        Err(_) => Err(format!("{program} did not answer within {}s", timeout.as_secs())),
    }
}

fn first_line(bytes: &[u8]) -> Option<String> {
    String::from_utf8_lossy(bytes).lines().map(str::trim).find(|line| !line.is_empty()).map(|line| line.chars().take(160).collect())
}

/// Probe one engine: client version, then whether its daemon answers.
/// `program` is the executable (`docker`, or a full path).
pub async fn detect_engine(name: &str, program: &str) -> EngineInfo {
    let mut info = EngineInfo { name: name.into(), ..Default::default() };
    let name = program;
    match run_command(name, &["--version".into()], Duration::from_secs(8)).await {
        Ok(output) if output.success => {
            info.installed = true;
            info.client_version = first_line(&output.stdout);
        }
        Ok(output) => {
            info.error = Some(if output.stderr.is_empty() { format!("{name} --version failed") } else { output.stderr });
            return info;
        }
        Err(error) => {
            info.error = Some(error);
            return info;
        }
    }
    let args = vec!["version".to_string(), "--format".into(), "{{.Server.Version}}".into()];
    match run_command(name, &args, Duration::from_secs(12)).await {
        Ok(output) if output.success => {
            info.daemon_running = true;
            info.server_version = first_line(&output.stdout);
        }
        Ok(output) => {
            info.error = Some(if output.stderr.is_empty() {
                format!("The {name} engine is not running")
            } else {
                output.stderr.lines().next().unwrap_or_default().chars().take(300).collect()
            });
        }
        Err(error) => info.error = Some(error),
    }
    info
}

/// `wsl.exe` writes UTF-16LE; fall back to UTF-8 for other builds.
pub fn decode_wsl_output(bytes: &[u8]) -> String {
    let looks_utf16 = bytes.len() >= 2 && bytes.iter().skip(1).step_by(2).take(16).filter(|byte| **byte == 0).count() >= 2;
    if looks_utf16 {
        let units: Vec<u16> = bytes.chunks_exact(2).map(|pair| u16::from_le_bytes([pair[0], pair[1]])).collect();
        String::from_utf16_lossy(&units).replace('\u{feff}', "")
    } else {
        String::from_utf8_lossy(bytes).into_owned()
    }
}

/// Parse `wsl.exe --list --verbose`. Docker Desktop's internal distributions are
/// hidden because they are not meant for shells.
pub fn parse_wsl_list(text: &str) -> Vec<WslDistro> {
    text.lines()
        .skip_while(|line| !line.to_ascii_uppercase().contains("NAME"))
        .skip(1)
        .filter_map(|line| {
            let line = line.trim_end();
            if line.trim().is_empty() {
                return None;
            }
            let is_default = line.trim_start().starts_with('*');
            let fields: Vec<&str> = line.trim_start().trim_start_matches('*').split_whitespace().collect();
            if fields.len() < 3 {
                return None;
            }
            let version = fields[fields.len() - 1].parse::<u8>().ok()?;
            let state = fields[fields.len() - 2].to_string();
            let name = fields[..fields.len() - 2].join(" ");
            if name.starts_with("docker-desktop") {
                return None;
            }
            Some(WslDistro { name, state, version, is_default })
        })
        .collect()
}

pub async fn detect_wsl() -> WslInfo {
    if !cfg!(windows) {
        return WslInfo { supported: false, ..Default::default() };
    }
    let mut info = WslInfo { supported: true, ..Default::default() };
    match run_command("wsl.exe", &["--list".into(), "--verbose".into()], Duration::from_secs(12)).await {
        Ok(output) if output.success => {
            info.installed = true;
            info.distros = parse_wsl_list(&decode_wsl_output(&output.stdout));
            if info.distros.is_empty() {
                info.error = Some("WSL is installed but has no Linux distribution yet (run `wsl --install -d Ubuntu`)".into());
            }
        }
        Ok(output) => {
            let text = decode_wsl_output(&output.stdout);
            info.error = Some(first_line(text.as_bytes()).unwrap_or_else(|| "WSL is not set up on this PC".into()));
        }
        Err(error) => info.error = Some(error),
    }
    info
}

pub async fn detect() -> RuntimeReport {
    let docker_program = engine_for(RuntimeKind::Docker).unwrap_or_default();
    let podman_program = engine_for(RuntimeKind::Podman).unwrap_or_default();
    let (docker, podman, wsl) = tokio::join!(detect_engine("docker", &docker_program), detect_engine("podman", &podman_program), detect_wsl());
    RuntimeReport { platform: std::env::consts::OS.into(), docker, podman, wsl }
}

/// 64-bit FNV-1a: tiny, stable across runs and platforms.
fn fnv1a(text: &str) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in text.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    hash
}

/// Container name for a project, e.g. `alisa-sbx-myapp-3f9a1c2b7d`.
pub fn sandbox_name(project_path: &str) -> String {
    let key = project_key(project_path);
    let base: String = Path::new(project_path.trim_end_matches(['/', '\\']))
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("project")
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_lowercase() } else { '-' })
        .collect();
    let base = base.trim_matches('-');
    let base: String = if base.is_empty() { "project".into() } else { base.chars().take(24).collect() };
    format!("alisa-sbx-{}-{:010x}", base.trim_end_matches('-'), fnv1a(&key) & 0xff_ffff_ffff)
}

/// The engine executable for a runtime: `docker` / `podman` from PATH, or the
/// path in `ALISA_DOCKER_PATH` / `ALISA_PODMAN_PATH` (for an engine installed
/// elsewhere, and for tests).
pub fn engine_for(kind: RuntimeKind) -> Option<String> {
    let (variable, default) = match kind {
        RuntimeKind::Docker => ("ALISA_DOCKER_PATH", "docker"),
        RuntimeKind::Podman => ("ALISA_PODMAN_PATH", "podman"),
        _ => return None,
    };
    Some(std::env::var(variable).ok().filter(|value| !value.trim().is_empty()).unwrap_or_else(|| default.to_string()))
}

/// `docker` / `podman` for display, whatever executable is used.
pub fn engine_name(kind: RuntimeKind) -> Option<&'static str> {
    match kind {
        RuntimeKind::Docker => Some("docker"),
        RuntimeKind::Podman => Some("podman"),
        _ => None,
    }
}

/// `--mount` uses CSV parsing, so a path with a comma or quote must be quoted.
pub fn mount_spec(host_path: &str) -> String {
    let source = if host_path.contains([',', '"']) {
        format!("\"source={}\"", host_path.replace('"', "\"\""))
    } else {
        format!("source={host_path}")
    };
    format!("type=bind,{source},target={MOUNT_PATH}")
}

/// Arguments for `<engine> run` that create the project's sandbox.
pub fn sandbox_run_args(project_path: &str, settings: &RuntimeSettings) -> Vec<String> {
    let image = if settings.image.trim().is_empty() { DEFAULT_IMAGE.to_string() } else { settings.image.trim().to_string() };
    let mut args = vec![
        "run".to_string(),
        "--detach".into(),
        "--init".into(),
        "--name".into(),
        sandbox_name(project_path),
        "--label".into(),
        format!("{SANDBOX_LABEL}=1"),
        "--label".into(),
        format!("com.project.alisa.project={}", project_key(project_path)),
        "--mount".into(),
        mount_spec(project_path),
        "--workdir".into(),
        MOUNT_PATH.into(),
        "--security-opt".into(),
        "no-new-privileges".into(),
    ];
    if !settings.network {
        args.extend(["--network".into(), "none".into()]);
    }
    if !settings.memory.trim().is_empty() {
        args.extend(["--memory".into(), settings.memory.trim().into()]);
    }
    if !settings.cpus.trim().is_empty() {
        args.extend(["--cpus".into(), settings.cpus.trim().into()]);
    }
    args.extend([image, "sleep".into(), "infinity".into()]);
    args
}

/// Map a host folder inside the project onto its path in the sandbox.
pub fn container_path(project_path: &str, host_dir: &str) -> Option<String> {
    let project = project_key(project_path);
    let dir = project_key(host_dir);
    if dir == project {
        return Some(MOUNT_PATH.into());
    }
    let separator = if cfg!(windows) { '\\' } else { '/' };
    let prefix = format!("{}{}", project.trim_end_matches(separator), separator);
    let rest = dir.strip_prefix(&prefix)?;
    // Keys are lower-cased on Windows, but Linux paths inside the container are
    // case-sensitive, so the tail keeps the folder's own casing when it can.
    let cased = normalize_path(host_dir, cfg!(windows), false);
    let tail = cased
        .get(cased.len().saturating_sub(rest.len())..)
        .filter(|tail| project_key(tail) == project_key(rest) || !cfg!(windows))
        .unwrap_or(rest);
    Some(format!("{MOUNT_PATH}/{}", tail.replace('\\', "/").trim_matches('/')))
}

/// Arguments for `<engine> exec` that run one command inside the sandbox.
pub fn sandbox_exec_args(project_path: &str, workdir: &str, command: &str) -> Vec<String> {
    vec![
        "exec".into(),
        "--interactive".into(),
        "--workdir".into(),
        workdir.into(),
        sandbox_name(project_path),
        "sh".into(),
        "-lc".into(),
        command.into(),
    ]
}

/// Arguments for `<engine> exec` that open an interactive shell in the sandbox.
pub fn sandbox_shell_args(project_path: &str) -> Vec<String> {
    vec![
        "exec".into(),
        "--interactive".into(),
        "--env".into(),
        "TERM=dumb".into(),
        "--workdir".into(),
        MOUNT_PATH.into(),
        sandbox_name(project_path),
        "sh".into(),
        "-c".into(),
        "if command -v bash >/dev/null 2>&1; then exec bash -i; else exec sh -i; fi".into(),
    ]
}

/// Arguments for an interactive shell in WSL for a Windows folder.
pub fn wsl_shell_args(distro: &str, windows_dir: &str) -> Vec<String> {
    vec!["-d".into(), distro.into(), "--cd".into(), windows_dir.into(), "--exec".into(), "bash".into(), "-li".into()]
}

pub async fn sandbox_status(engine: &str, project_path: &str) -> SandboxStatus {
    let name = sandbox_name(project_path);
    let mut status = SandboxStatus { engine: engine.into(), name: name.clone(), ..Default::default() };
    let args = vec!["container".to_string(), "inspect".into(), "--format".into(), "{{.State.Running}}|{{.Config.Image}}".into(), name];
    match run_command(engine, &args, Duration::from_secs(10)).await {
        Ok(output) if output.success => {
            status.exists = true;
            let line = first_line(&output.stdout).unwrap_or_default();
            let mut parts = line.splitn(2, '|');
            status.running = parts.next() == Some("true");
            status.image = parts.next().map(str::to_string);
        }
        Ok(output) => {
            let lower = output.stderr.to_ascii_lowercase();
            if !(lower.contains("no such") || lower.contains("not found") || lower.contains("does not exist")) {
                status.error = Some(output.stderr);
            }
        }
        Err(error) => status.error = Some(error),
    }
    status
}

/// Create (or restart) the project's sandbox and return its status.
pub async fn sandbox_start(engine: &str, project_path: &str, settings: &RuntimeSettings) -> Result<SandboxStatus, String> {
    if !Path::new(project_path).is_dir() {
        return Err(format!("Project folder not found: {project_path}"));
    }
    let current = sandbox_status(engine, project_path).await;
    if let Some(error) = &current.error {
        return Err(error.clone());
    }
    let args = if current.exists {
        if current.running {
            return Ok(current);
        }
        vec!["start".to_string(), current.name.clone()]
    } else {
        sandbox_run_args(project_path, settings)
    };
    // A first run may pull the image, which can take a while.
    let output = run_command(engine, &args, Duration::from_secs(600)).await?;
    if !output.success {
        return Err(if output.stderr.is_empty() { format!("{engine} could not start the sandbox") } else { output.stderr });
    }
    Ok(sandbox_status(engine, project_path).await)
}

pub async fn sandbox_stop(engine: &str, project_path: &str) -> Result<SandboxStatus, String> {
    let name = sandbox_name(project_path);
    let output = run_command(engine, &["stop".into(), "--time".into(), "5".into(), name], Duration::from_secs(60)).await?;
    if !output.success && !output.stderr.to_ascii_lowercase().contains("no such") {
        return Err(output.stderr);
    }
    Ok(sandbox_status(engine, project_path).await)
}

/// Delete the container. The project folder is a bind mount and is untouched.
pub async fn sandbox_remove(engine: &str, project_path: &str) -> Result<SandboxStatus, String> {
    let name = sandbox_name(project_path);
    let output = run_command(engine, &["rm".into(), "--force".into(), name], Duration::from_secs(60)).await?;
    if !output.success && !output.stderr.to_ascii_lowercase().contains("no such") {
        return Err(output.stderr);
    }
    Ok(sandbox_status(engine, project_path).await)
}

/// The `image` from `.devcontainer/devcontainer.json`, if the project has one.
pub fn devcontainer_image(project_path: &str) -> Option<String> {
    let root = Path::new(project_path);
    let candidates = [root.join(".devcontainer").join("devcontainer.json"), root.join(".devcontainer.json")];
    for candidate in candidates {
        let Ok(text) = std::fs::read_to_string(&candidate) else { continue };
        let stripped = strip_json_comments(&text);
        if let Ok(value) = serde_json::from_str::<serde_json::Value>(&stripped) {
            if let Some(image) = value.get("image").and_then(|image| image.as_str()) {
                return Some(image.to_string());
            }
        }
    }
    None
}

/// devcontainer.json is JSONC: drop `//` and `/* */` comments (outside strings)
/// and trailing commas.
pub fn strip_json_comments(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let chars: Vec<char> = text.chars().collect();
    let mut index = 0;
    let mut in_string = false;
    while index < chars.len() {
        let c = chars[index];
        if in_string {
            out.push(c);
            if c == '\\' && index + 1 < chars.len() {
                out.push(chars[index + 1]);
                index += 2;
                continue;
            }
            if c == '"' {
                in_string = false;
            }
            index += 1;
            continue;
        }
        if c == '"' {
            in_string = true;
            out.push(c);
            index += 1;
        } else if c == '/' && chars.get(index + 1) == Some(&'/') {
            while index < chars.len() && chars[index] != '\n' {
                index += 1;
            }
        } else if c == '/' && chars.get(index + 1) == Some(&'*') {
            index += 2;
            while index + 1 < chars.len() && !(chars[index] == '*' && chars[index + 1] == '/') {
                index += 1;
            }
            index += 2;
        } else if c == ',' {
            let next = chars[index + 1..].iter().find(|c| !c.is_whitespace());
            if !matches!(next, Some('}') | Some(']')) {
                out.push(c);
            }
            index += 1;
        } else {
            out.push(c);
            index += 1;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sandbox_names_are_stable_and_safe() {
        let name = sandbox_name("C:\\Users\\A\\เอกสาร\\My App");
        assert!(name.starts_with("alisa-sbx-my-app-"), "{name}");
        assert!(name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'));
        assert_eq!(name, sandbox_name("C:\\Users\\A\\เอกสาร\\My App"));
        assert_ne!(name, sandbox_name("C:\\Users\\B\\My App"));
        assert!(sandbox_name("/").starts_with("alisa-sbx-project-"));
    }

    #[test]
    fn run_args_mount_the_project_and_never_the_engine_socket() {
        let settings = RuntimeSettings { network: false, memory: "2g".into(), cpus: "2".into(), ..Default::default() };
        let args = sandbox_run_args("/home/a/app", &settings);
        assert_eq!(args[0], "run");
        let mount = args.iter().position(|arg| arg == "--mount").unwrap();
        assert_eq!(args[mount + 1], "type=bind,source=/home/a/app,target=/workspace");
        assert!(args.windows(2).any(|pair| pair == ["--network", "none"]));
        assert!(args.windows(2).any(|pair| pair == ["--memory", "2g"]));
        assert!(!args.iter().any(|arg| arg.contains("docker.sock")));
        assert_eq!(&args[args.len() - 3..], &[DEFAULT_IMAGE.to_string(), "sleep".into(), "infinity".into()]);
        assert_eq!(mount_spec("/a,b"), "type=bind,\"source=/a,b\",target=/workspace");
    }

    #[test]
    fn exec_args_keep_the_command_as_one_argument() {
        let args = sandbox_exec_args("/p", "/workspace/src", "npm test && echo 'ok'");
        assert_eq!(args.last().unwrap(), "npm test && echo 'ok'");
        assert_eq!(args[args.len() - 3..args.len() - 1], ["sh".to_string(), "-lc".into()]);
    }

    #[cfg(not(windows))]
    #[test]
    fn maps_host_folders_into_the_sandbox() {
        assert_eq!(container_path("/home/a/app", "/home/a/app").as_deref(), Some("/workspace"));
        assert_eq!(container_path("/home/a/app", "/home/a/app/src/lib").as_deref(), Some("/workspace/src/lib"));
        assert_eq!(container_path("/home/a/app", "/home/a/other"), None);
        assert_eq!(container_path("/home/a/app", "/home/a/apple"), None);
    }

    #[cfg(windows)]
    #[test]
    fn maps_host_folders_into_the_sandbox() {
        assert_eq!(container_path("C:\\Work\\App", "c:\\work\\app").as_deref(), Some("/workspace"));
        assert_eq!(container_path("C:\\Work\\App", "C:\\Work\\App\\Src\\Lib").as_deref(), Some("/workspace/Src/Lib"));
        assert_eq!(container_path("C:\\Work\\App", "C:\\Work\\Apple"), None);
    }

    #[test]
    fn parses_wsl_listing_in_utf16() {
        let text = "  NAME                   STATE           VERSION\r\n* Ubuntu-24.04           Running         2\r\n  docker-desktop         Stopped         2\r\n  Debian                 Stopped         1\r\n";
        let utf16: Vec<u8> = text.encode_utf16().flat_map(|unit| unit.to_le_bytes()).collect();
        let decoded = decode_wsl_output(&utf16);
        let distros = parse_wsl_list(&decoded);
        assert_eq!(distros.len(), 2);
        assert_eq!(distros[0], WslDistro { name: "Ubuntu-24.04".into(), state: "Running".into(), version: 2, is_default: true });
        assert_eq!(distros[1].name, "Debian");
        assert!(!distros[1].is_default);
        assert_eq!(decode_wsl_output(b"plain"), "plain");
    }

    #[test]
    fn reads_devcontainer_images_from_jsonc() {
        let text = "{\n  // dev image\n  \"name\": \"x // not a comment\",\n  /* block */ \"image\": \"mcr.microsoft.com/devcontainers/rust:1\",\n}\n";
        let value: serde_json::Value = serde_json::from_str(&strip_json_comments(text)).unwrap();
        assert_eq!(value["image"], "mcr.microsoft.com/devcontainers/rust:1");
        assert_eq!(value["name"], "x // not a comment");
    }

    #[tokio::test]
    async fn missing_engines_are_reported_not_fatal() {
        let info = detect_engine("docker", "alisa-engine-that-does-not-exist").await;
        assert_eq!(info.name, "docker");
        assert!(!info.installed);
        assert!(!info.daemon_running);
        assert!(info.error.unwrap().contains("not installed"));
    }
}
