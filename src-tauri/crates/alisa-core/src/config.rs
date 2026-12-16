//! Settings shared between the Rust core and the (legacy) Bun backend.
//!
//! * `.alisa-config.json` belongs to the Bun backend, which rewrites it whole.
//!   The Rust core only **reads** it, to find provider URLs and keys.
//! * `alisa-integrations.json` belongs to the Rust core: per-project Claude Code
//!   bridge and runtime (Docker / WSL) settings.
//! * `.alisa-bridge.json` is the hand-off file the Rust core rewrites whenever
//!   something changes. The Bun backend reads it each time it spawns a process
//!   for a project, so it never needs to talk to Rust directly.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

pub const ALISA_CONFIG_FILE: &str = ".alisa-config.json";
pub const INTEGRATIONS_FILE: &str = "alisa-integrations.json";
pub const HANDOFF_FILE: &str = ".alisa-bridge.json";

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct ProviderProfile {
    pub id: String,
    pub name: String,
    #[serde(rename = "baseURL")]
    pub base_url: String,
    pub api_key: String,
    pub model: String,
}

/// The parts of the Bun backend's settings file the Rust core needs.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AlisaConfig {
    pub active_provider_id: String,
    pub providers: Vec<ProviderProfile>,
    pub workspace_dir: String,
    pub recent_workspaces: Vec<String>,
    #[serde(rename = "baseURL")]
    pub base_url: String,
    pub api_key: String,
    pub model: String,
}

impl AlisaConfig {
    /// Read the settings file, falling back to the newest readable backup the Bun
    /// backend keeps next to it.
    pub fn read(dir: &Path) -> Result<Self, String> {
        let primary = dir.join(ALISA_CONFIG_FILE);
        let mut candidates = vec![primary.clone()];
        for index in 1..=3 {
            candidates.push(dir.join(format!("{ALISA_CONFIG_FILE}.bak{index}")));
        }
        let mut last_error = format!("No Alisa settings file found in {}", dir.display());
        for candidate in candidates {
            match fs::read_to_string(&candidate) {
                Ok(text) => match serde_json::from_str::<AlisaConfig>(&text) {
                    Ok(config) => return Ok(config),
                    Err(error) => last_error = format!("{} is not valid JSON: {error}", candidate.display()),
                },
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => last_error = format!("Cannot read {}: {error}", candidate.display()),
            }
        }
        Err(last_error)
    }

    pub fn provider(&self, id: Option<&str>) -> Option<ProviderProfile> {
        let wanted = id.filter(|id| !id.trim().is_empty()).unwrap_or(&self.active_provider_id);
        if let Some(found) = self.providers.iter().find(|provider| provider.id == wanted) {
            return Some(found.clone());
        }
        // Legacy files stored only the flat baseURL/apiKey/model triple.
        if !self.base_url.is_empty() {
            return Some(ProviderProfile {
                id: "legacy".into(),
                name: "Configured endpoint".into(),
                base_url: self.base_url.clone(),
                api_key: self.api_key.clone(),
                model: self.model.clone(),
            });
        }
        self.providers.first().cloned()
    }
}

/// How Claude Code reaches the model.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum BridgeMode {
    /// Claude Code → Alisa's local bridge → OpenAI-compatible provider.
    #[default]
    Translate,
    /// Claude Code → provider directly, for gateways that already speak the
    /// Anthropic Messages API (OmniRoute's Anthropic endpoint, LiteLLM…).
    Direct,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct ClaudeCodeSettings {
    pub enabled: bool,
    pub mode: BridgeMode,
    /// Provider profile to use; empty means "whatever Alisa is using right now".
    pub provider_id: String,
    /// Model route for normal turns; empty means the provider's model.
    pub model: String,
    /// Model route for Claude Code's background (Haiku-class) calls.
    pub small_model: String,
    /// Stop Claude Code from calling Anthropic for telemetry, auto-update checks
    /// and similar traffic that would fail (or leak) behind a custom gateway.
    pub disable_nonessential_traffic: bool,
}

impl Default for ClaudeCodeSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            mode: BridgeMode::Translate,
            provider_id: String::new(),
            model: String::new(),
            small_model: String::new(),
            disable_nonessential_traffic: true,
        }
    }
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum RuntimeKind {
    #[default]
    Local,
    Docker,
    Podman,
    Wsl,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct RuntimeSettings {
    pub kind: RuntimeKind,
    /// Container image for Docker / Podman sandboxes.
    pub image: String,
    /// Give the sandbox network access (needed for package installs).
    pub network: bool,
    /// Optional limits passed to the container engine (`2g`, `1.5`).
    pub memory: String,
    pub cpus: String,
    /// WSL distribution name.
    pub wsl_distro: String,
    /// Run the Alisa agent's `terminal` tool inside the sandbox too.
    pub agent_commands: bool,
}

impl Default for RuntimeSettings {
    fn default() -> Self {
        Self {
            kind: RuntimeKind::Local,
            image: crate::runtime::DEFAULT_IMAGE.into(),
            network: true,
            memory: String::new(),
            cpus: String::new(),
            wsl_distro: String::new(),
            agent_commands: false,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct ProjectSettings {
    /// The project folder exactly as the user opened it.
    pub path: String,
    pub claude_code: ClaudeCodeSettings,
    pub runtime: RuntimeSettings,
    /// Files and scripts for new agent worktrees.
    pub worktree: crate::worktree_setup::WorktreeSetup,
    pub updated_at: u64,
}

/// One gateway for every agent Alisa starts (Claude Code, Codex, OpenCode), in
/// every project: the provider profile's OpenAI-compatible endpoint, OmniRoute
/// by default. Like project routing it reaches only processes Alisa starts; a
/// project that turned on Claude Code routing itself keeps those settings for
/// Claude Code.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct AgentRouting {
    pub enabled: bool,
    /// Provider profile; empty means Alisa's active provider.
    pub provider_id: String,
    /// Model route; empty means the provider's model.
    pub model: String,
    /// Route for Claude Code's background calls; empty means `model`.
    pub small_model: String,
    /// How Claude Code reaches it: Alisa's bridge, or the gateway's own
    /// Anthropic endpoint.
    pub claude_mode: BridgeMode,
    pub claude: bool,
    pub codex: bool,
    pub opencode: bool,
}

impl Default for AgentRouting {
    fn default() -> Self {
        Self {
            enabled: false,
            provider_id: String::new(),
            model: String::new(),
            small_model: String::new(),
            claude_mode: BridgeMode::Translate,
            claude: true,
            codex: true,
            opencode: true,
        }
    }
}

impl AgentRouting {
    /// Claude Code settings for a project without its own.
    pub fn claude_settings(&self) -> ClaudeCodeSettings {
        ClaudeCodeSettings {
            enabled: self.enabled && self.claude,
            mode: self.claude_mode,
            provider_id: self.provider_id.clone(),
            model: self.model.clone(),
            small_model: self.small_model.clone(),
            disable_nonessential_traffic: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct IntegrationsFile {
    pub version: u32,
    pub projects: BTreeMap<String, ProjectSettings>,
    /// Routing for agents in every project.
    pub agents: AgentRouting,
}

impl Default for IntegrationsFile {
    fn default() -> Self {
        Self { version: 1, projects: BTreeMap::new(), agents: AgentRouting::default() }
    }
}

impl IntegrationsFile {
    /// The Claude Code settings that apply to a project: its own when it turned
    /// routing on, otherwise the agents-wide routing (which may be off).
    pub fn claude_for(&self, key: &str) -> ClaudeCodeSettings {
        match self.projects.get(key) {
            Some(project) if project.claude_code.enabled => project.claude_code.clone(),
            _ => self.agents.claude_settings(),
        }
    }
}

/// Stable key for a project folder. The Bun backend computes the same key (see
/// `src/server/integrations.ts`), so both sides must change together.
///
/// Windows paths are case-insensitive and accept either separator, so they are
/// lower-cased and normalised to backslashes. Trailing separators are trimmed
/// except on a root.
pub fn project_key_for(path: &str, windows: bool) -> String {
    normalize_path(path, windows, true)
}

/// `project_key_for` without the lower-casing, for display and path mapping.
pub fn normalize_path(path: &str, windows: bool, lowercase: bool) -> String {
    let mut key = path.trim().to_string();
    if windows {
        key = key.replace('/', "\\");
        if lowercase {
            key = key.to_lowercase();
        }
    }
    let separator = if windows { '\\' } else { '/' };
    while key.len() > 1 && key.ends_with(separator) {
        let without = &key[..key.len() - 1];
        // Keep `c:\` and `/` intact.
        if windows && without.len() == 2 && without.ends_with(':') {
            break;
        }
        key.pop();
    }
    key
}

pub fn project_key(path: &str) -> String {
    project_key_for(path, cfg!(windows))
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

/// Write a file so readers only ever see the old or the new content.
pub fn write_atomic(path: &Path, contents: &[u8]) -> Result<(), String> {
    let dir = path.parent().ok_or_else(|| format!("{} has no parent folder", path.display()))?;
    fs::create_dir_all(dir).map_err(|error| format!("Cannot create {}: {error}", dir.display()))?;
    let temp = dir.join(format!(
        ".{}.{}.tmp",
        path.file_name().and_then(|name| name.to_str()).unwrap_or("alisa"),
        uuid::Uuid::new_v4().simple()
    ));
    let result = (|| {
        let mut file = fs::File::create(&temp).map_err(|error| format!("Cannot write {}: {error}", temp.display()))?;
        file.write_all(contents).map_err(|error| format!("Cannot write {}: {error}", temp.display()))?;
        file.sync_all().map_err(|error| format!("Cannot flush {}: {error}", temp.display()))?;
        drop(file);
        restrict_permissions(&temp);
        fs::rename(&temp, path).map_err(|error| format!("Cannot replace {}: {error}", path.display()))
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result
}

#[cfg(unix)]
fn restrict_permissions(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
}

#[cfg(not(unix))]
fn restrict_permissions(_path: &Path) {}

/// Per-project settings owned by the Rust core.
#[derive(Debug, Clone)]
pub struct IntegrationsStore {
    path: PathBuf,
}

impl IntegrationsStore {
    pub fn new(dir: &Path) -> Self {
        Self { path: dir.join(INTEGRATIONS_FILE) }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn load(&self) -> IntegrationsFile {
        fs::read_to_string(&self.path)
            .ok()
            .and_then(|text| serde_json::from_str::<IntegrationsFile>(&text).ok())
            .unwrap_or_default()
    }

    pub fn project(&self, path: &str) -> ProjectSettings {
        let key = project_key(path);
        self.load().projects.get(&key).cloned().unwrap_or_else(|| ProjectSettings { path: path.to_string(), ..Default::default() })
    }

    pub fn save_project(&self, mut settings: ProjectSettings) -> Result<ProjectSettings, String> {
        if settings.path.trim().is_empty() {
            return Err("A project folder is required".into());
        }
        validate_project_settings(&settings)?;
        settings.updated_at = now_ms();
        let mut file = self.load();
        file.version = 1;
        file.projects.insert(project_key(&settings.path), settings.clone());
        let text = serde_json::to_vec_pretty(&file).map_err(|error| error.to_string())?;
        write_atomic(&self.path, &text)?;
        Ok(settings)
    }

    pub fn agents(&self) -> AgentRouting {
        self.load().agents
    }

    pub fn save_agents(&self, routing: AgentRouting) -> Result<AgentRouting, String> {
        crate::routing::validate_names(&routing.model, &routing.small_model)?;
        if routing.provider_id.len() > 120 || routing.provider_id.chars().any(|c| c.is_control()) {
            return Err("Not a provider id".into());
        }
        let mut file = self.load();
        file.version = 1;
        file.agents = routing.clone();
        let text = serde_json::to_vec_pretty(&file).map_err(|error| error.to_string())?;
        write_atomic(&self.path, &text)?;
        Ok(routing)
    }
}

/// Reject values that would end up on a container engine's command line in a
/// form it could misread.
pub fn validate_project_settings(settings: &ProjectSettings) -> Result<(), String> {
    let runtime = &settings.runtime;
    let image_ok = |image: &str| {
        !image.is_empty()
            && image.len() <= 255
            && !image.starts_with('-')
            && image.chars().all(|c| c.is_ascii_alphanumeric() || "./:_-@".contains(c))
    };
    if matches!(runtime.kind, RuntimeKind::Docker | RuntimeKind::Podman) && !image_ok(runtime.image.trim()) {
        return Err("Container image must look like `name:tag` or `registry/name@sha256:…`".into());
    }
    let limit_ok = |value: &str| value.is_empty() || (value.len() <= 16 && value.chars().all(|c| c.is_ascii_alphanumeric() || c == '.'));
    if !limit_ok(runtime.memory.trim()) || !limit_ok(runtime.cpus.trim()) {
        return Err("Memory and CPU limits may only contain letters, digits and dots".into());
    }
    if runtime.kind == RuntimeKind::Wsl {
        let distro = runtime.wsl_distro.trim();
        if distro.is_empty() || distro.starts_with('-') || distro.len() > 64 || !distro.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c)) {
            return Err("Choose a WSL distribution".into());
        }
    }
    let route_ok = |value: &str| value.len() <= 240 && !value.chars().any(|c| c.is_control());
    let claude = &settings.claude_code;
    if !route_ok(&claude.model) || !route_ok(&claude.small_model) || !route_ok(&claude.provider_id) {
        return Err("Model routes must be plain text without control characters".into());
    }
    crate::worktree_setup::validate(&settings.worktree)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("alisa-core-{name}-{}", uuid::Uuid::new_v4().simple()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn project_keys_match_the_typescript_rules() {
        assert_eq!(project_key_for("C:/Users/A/Proj/", true), "c:\\users\\a\\proj");
        assert_eq!(project_key_for("C:\\Users\\A\\เอกสาร\\Proj\\\\", true), "c:\\users\\a\\เอกสาร\\proj");
        assert_eq!(project_key_for("C:\\", true), "c:\\");
        assert_eq!(project_key_for("/home/a/Proj/", false), "/home/a/Proj");
        assert_eq!(project_key_for("/", false), "/");
    }

    #[test]
    fn reads_bun_settings_and_falls_back_to_backups() {
        let dir = temp_dir("config");
        fs::write(dir.join(ALISA_CONFIG_FILE), "{ broken").unwrap();
        fs::write(
            dir.join(format!("{ALISA_CONFIG_FILE}.bak1")),
            r#"{"activeProviderId":"omniroute","providers":[{"id":"omniroute","name":"OmniRoute","baseURL":"http://127.0.0.1:10009/v1","apiKey":"k","model":"auto/best-coding","isPreset":true}],"yoloMode":false}"#,
        )
        .unwrap();
        let config = AlisaConfig::read(&dir).unwrap();
        let provider = config.provider(None).unwrap();
        assert_eq!(provider.base_url, "http://127.0.0.1:10009/v1");
        assert_eq!(provider.model, "auto/best-coding");
        assert!(config.provider(Some("missing")).is_some(), "an unknown id falls back instead of failing");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn saves_and_reloads_project_settings() {
        let dir = temp_dir("store");
        let store = IntegrationsStore::new(&dir);
        let mut settings = store.project("C:/Work/App");
        assert!(!settings.claude_code.enabled);
        assert!(settings.claude_code.disable_nonessential_traffic);
        settings.claude_code.enabled = true;
        settings.claude_code.model = "auto/best-coding".into();
        store.save_project(settings).unwrap();
        let reloaded = store.project("C:/Work/App");
        assert!(reloaded.claude_code.enabled);
        assert!(reloaded.updated_at > 0);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn agent_routing_applies_where_a_project_has_none() {
        let dir = temp_dir("agents");
        let store = IntegrationsStore::new(&dir);
        assert!(!store.agents().enabled, "off until the user turns it on");
        assert!(!store.load().claude_for("c:\\any").enabled);
        store.save_agents(AgentRouting { enabled: true, model: "auto/best-coding".into(), ..Default::default() }).unwrap();
        let mut own = store.project("C:/Own");
        own.claude_code.enabled = true;
        own.claude_code.model = "own-model".into();
        store.save_project(own).unwrap();
        let file = store.load();
        assert!(file.agents.enabled, "saving a project keeps the agents-wide routing");
        assert_eq!(file.claude_for(&project_key("C:/Own")).model, "own-model");
        let other = file.claude_for(&project_key("C:/Other"));
        assert!(other.enabled && other.model == "auto/best-coding");
        assert!(store.save_agents(AgentRouting { model: "bad\nmodel".into(), ..Default::default() }).is_err());
        assert!(store.save_agents(AgentRouting { model: "a & b".into(), ..Default::default() }).is_err());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn validates_runtime_values() {
        let mut settings = ProjectSettings { path: "/p".into(), ..Default::default() };
        settings.runtime.kind = RuntimeKind::Docker;
        settings.runtime.image = "--privileged".into();
        assert!(validate_project_settings(&settings).is_err());
        settings.runtime.image = "node:22-bookworm".into();
        assert!(validate_project_settings(&settings).is_ok());
        settings.runtime.memory = "2g; rm -rf /".into();
        assert!(validate_project_settings(&settings).is_err());
        settings.runtime.memory = "2g".into();
        settings.runtime.kind = RuntimeKind::Wsl;
        assert!(validate_project_settings(&settings).is_err());
        settings.runtime.wsl_distro = "Ubuntu-24.04".into();
        assert!(validate_project_settings(&settings).is_ok());
    }
}
