//! The Rust core as one object the Tauri shell (or a test) can own.
//!
//! It owns the bridge, the per-project tokens, and the hand-off file the Bun
//! backend reads when it spawns processes for a project.

use crate::agents;
use crate::bridge::{self, BridgeState, BridgeStats, PingResult, Upstream, UpstreamResolver};
use crate::claude_env::{claude_code_env, route_for, target_for, UNSET_FOR_CLAUDE};
use crate::config::{
    now_ms, project_key, write_atomic, AgentRouting, AlisaConfig, BridgeMode, ClaudeCodeSettings, IntegrationsStore, ProjectSettings, ProviderProfile,
    RuntimeKind, ALISA_CONFIG_FILE, HANDOFF_FILE,
};
use crate::plugins::{ActivePlugin, InstalledPlugin, PluginStore, PluginsView};
use crate::routing::Gateway;
use crate::runtime;
use crate::terminal::{self, TerminalDisplay, TerminalKind, TerminalRequest, TerminalSpec};
use crate::usage::{UsageLog, UsageView};
use crate::worktree_setup::{self, Script};
use serde::Serialize;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant, SystemTime};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeHandoff {
    pub mode: BridgeMode,
    pub model: String,
    pub small_model: String,
    pub env: BTreeMap<String, String>,
    pub unset_env: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeHandoff {
    pub kind: RuntimeKind,
    pub engine: Option<String>,
    pub container: Option<String>,
    pub mount_path: Option<String>,
    pub image: Option<String>,
    pub distro: Option<String>,
    pub agent_commands: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectHandoff {
    pub path: String,
    pub claude_code: Option<ClaudeHandoff>,
    pub claude_code_error: Option<String>,
    pub runtime: RuntimeHandoff,
    /// Plugins enabled for this project: Claude Code gets `--plugin-dir` for
    /// each, Alisa's agent reads their skills.
    pub plugins: Vec<ActivePlugin>,
    /// Files the Bun backend copies from the project into each new worktree.
    pub copy_files: Vec<String>,
}

/// Arguments and variables for one routed agent process (plus the key, which
/// the spawner adds).
#[derive(Debug, Clone, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentLaunch {
    /// Go before the agent's own arguments.
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
}

/// Routing for agents in every project (see `AgentRouting`). The gateway key is
/// not in here: the Bun backend reads it from its own provider profile
/// (`provider_id`) into `key_var` for each routed child.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentsHandoff {
    pub provider: String,
    pub provider_id: String,
    pub key_var: String,
    pub model: String,
    /// Claude Code in a project without routing of its own.
    pub claude_code: Option<ClaudeHandoff>,
    pub codex: Option<AgentLaunch>,
    pub opencode: Option<AgentLaunch>,
    /// Why routing is on but cannot be applied.
    pub error: Option<String>,
}

/// Contents of `.alisa-bridge.json`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Handoff {
    pub version: u32,
    pub pid: u32,
    pub bridge_url: Option<String>,
    pub bridge_error: Option<String>,
    pub updated_at: u64,
    pub projects: BTreeMap<String, ProjectHandoff>,
    /// Plugins that come with Alisa: every project loads them.
    pub plugins: Vec<ActivePlugin>,
    /// Agent routing for every project, when the user turned it on.
    pub agents: Option<AgentsHandoff>,
}

/// The agents-wide routing as the settings screen shows it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentsView {
    pub routing: AgentRouting,
    pub provider: Option<String>,
    pub base_url: Option<String>,
    pub model: Option<String>,
    pub has_key: bool,
    pub error: Option<String>,
}

/// Bridge token key for Claude Code processes routed by the agents-wide
/// setting when no project is known (the Bun backend's headless runs).
const AGENTS_KEY: &str = "*";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderSummary {
    pub id: String,
    pub name: String,
    pub base_url: String,
    pub model: String,
    pub has_key: bool,
    pub active: bool,
}

/// Everything the settings screen shows for one project.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectView {
    pub settings: ProjectSettings,
    pub providers: Vec<ProviderSummary>,
    pub provider_error: Option<String>,
    pub effective_model: String,
    pub effective_small_model: String,
    pub effective_provider: Option<String>,
    pub claude_code_error: Option<String>,
    /// Variables Claude Code receives, with secrets masked.
    pub env_preview: BTreeMap<String, String>,
    pub sandbox_name: String,
    pub devcontainer_image: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CoreStatus {
    pub version: String,
    pub config_dir: String,
    pub bridge_running: bool,
    pub bridge_url: Option<String>,
    pub bridge_error: Option<String>,
    pub stats: BridgeStats,
    pub routed_projects: usize,
    pub handoff_file: String,
}

pub struct CoreService {
    config_dir: PathBuf,
    store: IntegrationsStore,
    bridge: Arc<BridgeState>,
    bridge_url: RwLock<Option<String>>,
    bridge_error: RwLock<Option<String>>,
    /// project key → token, stable for the life of the process.
    tokens: Mutex<HashMap<String, String>>,
    shutdown: Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
    plugins: PluginStore,
    usage: Arc<UsageLog>,
    /// Ports recently given to run scripts, so two dev servers that have not
    /// bound yet do not get the same one.
    reserved_ports: Mutex<HashMap<u16, Instant>>,
}

fn mask(value: &str) -> String {
    let chars: Vec<char> = value.chars().collect();
    if chars.len() <= 8 {
        "••••".into()
    } else {
        let head: String = chars[..4].iter().collect();
        let tail: String = chars[chars.len() - 4..].iter().collect();
        format!("{head}••••{tail}")
    }
}

fn resolve_provider(config_dir: &Path, provider_id: &str) -> Result<ProviderProfile, String> {
    let config = AlisaConfig::read(config_dir)?;
    let id = (!provider_id.trim().is_empty()).then_some(provider_id);
    config.provider(id).ok_or_else(|| "No provider is configured in Alisa yet".to_string())
}

fn provider_label(provider: &ProviderProfile) -> String {
    if provider.name.is_empty() { provider.id.clone() } else { provider.name.clone() }
}

impl CoreService {
    pub fn new(config_dir: impl Into<PathBuf>) -> Arc<Self> {
        let config_dir = config_dir.into();
        let store = IntegrationsStore::new(&config_dir);
        let resolver_dir = config_dir.clone();
        let resolver_store = store.clone();
        let resolver: UpstreamResolver = Arc::new(move |key: &str| {
            // The project's own settings, or the agents-wide routing.
            let claude = resolver_store.load().claude_for(key);
            if !claude.enabled {
                return Err("Claude Code routing is turned off for this project".into());
            }
            let provider = resolve_provider(&resolver_dir, &claude.provider_id)?;
            if provider.base_url.trim().is_empty() {
                return Err(format!("Provider {} has no base URL", provider.name));
            }
            Ok(Upstream {
                provider_name: provider_label(&provider),
                base_url: provider.base_url.clone(),
                api_key: provider.api_key.clone(),
                route: route_for(&claude, &provider),
            })
        });
        let usage = Arc::new(UsageLog::new(&config_dir));
        let bridge = BridgeState::new(resolver);
        bridge.set_usage_log(usage.clone());
        Arc::new(Self {
            plugins: PluginStore::new(&config_dir),
            config_dir,
            store,
            bridge,
            usage,
            reserved_ports: Mutex::new(HashMap::new()),
            bridge_url: RwLock::new(None),
            bridge_error: RwLock::new(None),
            tokens: Mutex::new(HashMap::new()),
            shutdown: Mutex::new(None),
        })
    }

    pub fn config_dir(&self) -> &Path {
        &self.config_dir
    }

    pub fn store(&self) -> &IntegrationsStore {
        &self.store
    }

    pub fn bridge_url(&self) -> Option<String> {
        self.bridge_url.read().ok().and_then(|url| url.clone())
    }

    /// Bind the bridge (port 0 = any free port) and serve it on the current
    /// Tokio runtime. Also starts watching Alisa's settings file.
    pub async fn start(self: &Arc<Self>, port: u16) -> Result<String, String> {
        let listener = match bridge::bind(port).await {
            Ok(listener) => listener,
            Err(error) => {
                let message = format!("Cannot open the Claude Code bridge port: {error}");
                if let Ok(mut slot) = self.bridge_error.write() {
                    *slot = Some(message.clone());
                }
                let _ = self.refresh_handoff();
                return Err(message);
            }
        };
        let address = listener.local_addr().map_err(|error| error.to_string())?;
        let url = format!("http://127.0.0.1:{}", address.port());
        let (sender, receiver) = tokio::sync::oneshot::channel::<()>();
        if let Ok(mut slot) = self.shutdown.lock() {
            *slot = Some(sender);
        }
        let state = self.bridge.clone();
        let service = Arc::downgrade(self);
        tokio::spawn(async move {
            let result = bridge::serve(listener, state, async {
                let _ = receiver.await;
            })
            .await;
            if let (Err(error), Some(service)) = (result, service.upgrade()) {
                if let Ok(mut slot) = service.bridge_error.write() {
                    *slot = Some(format!("The Claude Code bridge stopped: {error}"));
                }
                if let Ok(mut slot) = service.bridge_url.write() {
                    *slot = None;
                }
                let _ = service.refresh_handoff();
            }
        });
        if let Ok(mut slot) = self.bridge_url.write() {
            *slot = Some(url.clone());
        }
        if let Ok(mut slot) = self.bridge_error.write() {
            *slot = None;
        }
        self.refresh_handoff()?;
        self.watch_settings();
        Ok(url)
    }

    /// Stop the bridge and mark the hand-off file so Bun stops injecting it.
    pub fn stop(&self) {
        if let Ok(mut slot) = self.shutdown.lock() {
            if let Some(sender) = slot.take() {
                let _ = sender.send(());
            }
        }
        if let Ok(mut slot) = self.bridge_url.write() {
            *slot = None;
        }
        let _ = std::fs::remove_file(self.config_dir.join(HANDOFF_FILE));
    }

    /// Provider keys, URLs and default models live in the Bun backend's file.
    /// Re-publish the hand-off whenever it changes so env never goes stale.
    fn watch_settings(self: &Arc<Self>) {
        let service = Arc::downgrade(self);
        let path = self.config_dir.join(ALISA_CONFIG_FILE);
        tokio::spawn(async move {
            let modified = |path: &Path| std::fs::metadata(path).and_then(|meta| meta.modified()).ok();
            let mut last: Option<SystemTime> = modified(&path);
            loop {
                tokio::time::sleep(Duration::from_secs(2)).await;
                let Some(service) = service.upgrade() else { return };
                let current = modified(&path);
                if current != last {
                    last = current;
                    let _ = service.refresh_handoff();
                }
            }
        });
    }

    fn token_for(&self, key: &str) -> String {
        let mut tokens = self.tokens.lock().expect("token lock");
        tokens.entry(key.to_string()).or_insert_with(|| format!("alisa-{}", uuid::Uuid::new_v4().simple())).clone()
    }

    fn claude_handoff(&self, key: &str, claude: &ClaudeCodeSettings) -> Result<ClaudeHandoff, String> {
        let provider = resolve_provider(&self.config_dir, &claude.provider_id)?;
        let token = self.token_for(key);
        let url = self.bridge_url();
        let target = target_for(claude, &provider, url.as_deref(), &token)?;
        let env = claude_code_env(&target, claude);
        Ok(ClaudeHandoff {
            mode: claude.mode,
            model: target.route.main.clone(),
            small_model: target.route.small.clone(),
            env,
            unset_env: UNSET_FOR_CLAUDE.iter().map(|name| name.to_string()).collect(),
        })
    }

    fn runtime_handoff(settings: &ProjectSettings) -> RuntimeHandoff {
        let runtime = &settings.runtime;
        let engine = runtime::engine_for(runtime.kind);
        RuntimeHandoff {
            kind: runtime.kind,
            container: engine.as_ref().map(|_| runtime::sandbox_name(&settings.path)),
            mount_path: engine.as_ref().map(|_| runtime::MOUNT_PATH.to_string()),
            image: engine.as_ref().map(|_| runtime.image.clone()),
            engine,
            distro: (runtime.kind == RuntimeKind::Wsl).then(|| runtime.wsl_distro.clone()),
            agent_commands: runtime.agent_commands,
        }
    }

    /// The gateway agents use under the agents-wide routing.
    fn gateway(&self, routing: &AgentRouting) -> Result<Gateway, String> {
        let provider = resolve_provider(&self.config_dir, &routing.provider_id)?;
        let model = if routing.model.trim().is_empty() { provider.model.trim().to_string() } else { routing.model.trim().to_string() };
        let gateway = Gateway {
            id: provider.id.clone(),
            name: provider_label(&provider),
            base_url: provider.base_url.clone(),
            api_key: provider.api_key.clone(),
            model,
            small_model: routing.small_model.trim().to_string(),
        };
        gateway.check()?;
        Ok(gateway)
    }

    fn agents_handoff(&self, routing: &AgentRouting) -> Option<AgentsHandoff> {
        if !routing.enabled {
            return None;
        }
        let gateway = match self.gateway(routing) {
            Ok(gateway) => gateway,
            Err(error) => {
                return Some(AgentsHandoff {
                    provider: String::new(),
                    provider_id: String::new(),
                    key_var: crate::routing::KEY_VAR.into(),
                    model: String::new(),
                    claude_code: None,
                    codex: None,
                    opencode: None,
                    error: Some(error),
                })
            }
        };
        let claude = routing.claude_settings();
        let (claude_code, error) = if claude.enabled {
            match self.claude_handoff(AGENTS_KEY, &claude) {
                Ok(handoff) => (Some(handoff), None),
                Err(error) => (None, Some(format!("Claude Code: {error}"))),
            }
        } else {
            (None, None)
        };
        Some(AgentsHandoff {
            provider: gateway.name.clone(),
            provider_id: gateway.id.clone(),
            key_var: crate::routing::KEY_VAR.into(),
            model: gateway.model.clone(),
            claude_code,
            codex: routing.codex.then(|| AgentLaunch { args: gateway.codex_args(), env: BTreeMap::new() }),
            opencode: routing.opencode.then(|| AgentLaunch { args: Vec::new(), env: BTreeMap::from([("OPENCODE_CONFIG_CONTENT".to_string(), gateway.opencode_config())]) }),
            error,
        })
    }

    pub fn agents_view(&self) -> AgentsView {
        let routing = self.store.agents();
        let provider = resolve_provider(&self.config_dir, &routing.provider_id).ok();
        let error = if routing.enabled { self.gateway(&routing).err() } else { None };
        AgentsView {
            provider: provider.as_ref().map(provider_label),
            base_url: provider.as_ref().map(|provider| provider.base_url.clone()),
            model: provider.as_ref().map(|provider| if routing.model.trim().is_empty() { provider.model.clone() } else { routing.model.clone() }),
            has_key: provider.as_ref().is_some_and(|provider| !provider.api_key.is_empty()),
            routing,
            error,
        }
    }

    /// Turn the agents-wide routing on or off. Turning it on needs a provider
    /// whose URL and model can be handed to every agent.
    pub fn save_agents(&self, routing: AgentRouting) -> Result<AgentsView, String> {
        if routing.enabled {
            self.gateway(&routing)?;
        }
        self.store.save_agents(routing)?;
        self.refresh_handoff()?;
        Ok(self.agents_view())
    }

    /// Rebuild tokens and rewrite `.alisa-bridge.json`.
    pub fn refresh_handoff(&self) -> Result<Handoff, String> {
        let mut file = self.store.load();
        let mut projects = BTreeMap::new();
        let mut routed: HashMap<String, String> = HashMap::new();
        // Projects with plugins are published even without routing or a runtime.
        let with_plugins = self.plugins.projects();
        for (key, path) in &with_plugins {
            file.projects.entry(key.clone()).or_insert_with(|| ProjectSettings { path: path.clone(), ..Default::default() });
        }
        for (key, settings) in &file.projects {
            let claude_enabled = settings.claude_code.enabled;
            if !claude_enabled && settings.runtime.kind == RuntimeKind::Local && !with_plugins.contains_key(key) && settings.worktree.copy_files.is_empty() {
                continue;
            }
            let (claude_code, claude_code_error) = if claude_enabled {
                match self.claude_handoff(key, &settings.claude_code) {
                    Ok(handoff) => {
                        if handoff.mode == BridgeMode::Translate {
                            routed.insert(self.token_for(key), key.clone());
                        }
                        (Some(handoff), None)
                    }
                    Err(error) => (None, Some(error)),
                }
            } else {
                (None, None)
            };
            projects.insert(
                key.clone(),
                ProjectHandoff {
                    path: settings.path.clone(),
                    claude_code,
                    claude_code_error,
                    runtime: Self::runtime_handoff(settings),
                    plugins: self.plugins.active_enabled(&settings.path),
                    copy_files: settings.worktree.copy_files.iter().map(|pattern| pattern.trim().to_string()).filter(|pattern| worktree_setup::valid_copy_pattern(pattern)).collect(),
                },
            );
        }
        let agents = self.agents_handoff(&file.agents);
        let agents_claude = file.agents.claude_settings();
        if agents_claude.enabled && agents_claude.mode == BridgeMode::Translate && agents.as_ref().is_some_and(|agents| agents.claude_code.is_some()) {
            // Projects without routing of their own that were given a token in
            // this process (terminals, agent tabs) resolve to the agents-wide
            // routing, and so does the shared token Bun's runs use.
            let tokens = self.tokens.lock().map(|tokens| tokens.clone()).unwrap_or_default();
            for (key, token) in tokens {
                routed.entry(token).or_insert(key);
            }
        }
        self.bridge.set_tokens(routed);
        let handoff = Handoff {
            version: 1,
            pid: std::process::id(),
            bridge_url: self.bridge_url(),
            bridge_error: self.bridge_error.read().ok().and_then(|error| error.clone()),
            updated_at: now_ms(),
            projects,
            plugins: self.plugins.active_bundled(),
            agents,
        };
        let text = serde_json::to_vec_pretty(&handoff).map_err(|error| error.to_string())?;
        write_atomic(&self.config_dir.join(HANDOFF_FILE), &text)?;
        Ok(handoff)
    }

    pub fn status(&self) -> CoreStatus {
        let file = self.store.load();
        CoreStatus {
            version: env!("CARGO_PKG_VERSION").into(),
            config_dir: self.config_dir.display().to_string(),
            bridge_running: self.bridge_url().is_some(),
            bridge_url: self.bridge_url(),
            bridge_error: self.bridge_error.read().ok().and_then(|error| error.clone()),
            stats: self.bridge.stats(),
            routed_projects: file.projects.values().filter(|project| project.claude_code.enabled).count(),
            handoff_file: self.config_dir.join(HANDOFF_FILE).display().to_string(),
        }
    }

    pub fn project(&self, path: &str) -> ProjectView {
        let settings = self.store.project(path);
        let key = project_key(path);
        let config = AlisaConfig::read(&self.config_dir);
        let (providers, provider_error) = match &config {
            Ok(config) => (
                config
                    .providers
                    .iter()
                    .map(|provider| ProviderSummary {
                        id: provider.id.clone(),
                        name: provider.name.clone(),
                        base_url: provider.base_url.clone(),
                        model: provider.model.clone(),
                        has_key: !provider.api_key.is_empty(),
                        active: provider.id == config.active_provider_id,
                    })
                    .collect(),
                None,
            ),
            Err(error) => (Vec::new(), Some(error.clone())),
        };
        let provider = resolve_provider(&self.config_dir, &settings.claude_code.provider_id).ok();
        let route = provider.as_ref().map(|provider| route_for(&settings.claude_code, provider));
        let (env_preview, claude_code_error) = match self.claude_handoff(&key, &settings.claude_code) {
            Ok(handoff) => (
                handoff
                    .env
                    .into_iter()
                    .map(|(name, value)| {
                        let shown = if name.contains("TOKEN") || name.contains("KEY") { mask(&value) } else { value };
                        (name, shown)
                    })
                    .collect(),
                None,
            ),
            Err(error) => (BTreeMap::new(), Some(error)),
        };
        ProjectView {
            sandbox_name: runtime::sandbox_name(path),
            devcontainer_image: runtime::devcontainer_image(path),
            effective_model: route.as_ref().map(|route| route.main.clone()).unwrap_or_default(),
            effective_small_model: route.as_ref().map(|route| route.small.clone()).unwrap_or_default(),
            effective_provider: provider.map(|provider| provider.name),
            settings,
            providers,
            provider_error,
            claude_code_error,
            env_preview,
        }
    }

    pub fn save_project(&self, settings: ProjectSettings) -> Result<ProjectView, String> {
        let path = settings.path.clone();
        if !Path::new(&path).is_dir() {
            return Err(format!("Project folder not found: {path}"));
        }
        self.store.save_project(settings)?;
        self.refresh_handoff()?;
        Ok(self.project(&path))
    }

    /// Environment for a Claude Code process in this project, plus the
    /// variables to remove. Errors explain why routing is unavailable.
    pub fn claude_env(&self, path: &str) -> Result<(BTreeMap<String, String>, Vec<String>), String> {
        let key = project_key(path);
        // The project's own routing, or the agents-wide one.
        let claude = self.store.load().claude_for(&key);
        if !claude.enabled {
            return Ok((BTreeMap::new(), Vec::new()));
        }
        let handoff = self.claude_handoff(&key, &claude)?;
        // Make sure the bridge accepts the token we are about to hand out.
        self.refresh_handoff()?;
        Ok((handoff.env, handoff.unset_env))
    }

    /// Send a test turn through the bridge for this project.
    pub async fn ping(&self, path: &str) -> PingResult {
        let claude = self.store.load().claude_for(&project_key(path));
        let failed = |error: String| PingResult { ok: false, latency_ms: 0, model: String::new(), reply: String::new(), error: Some(error) };
        if !claude.enabled {
            return failed("Turn on Claude Code routing for this project first".into());
        }
        let handoff = match self.claude_handoff(&project_key(path), &claude) {
            Ok(handoff) => handoff,
            Err(error) => return failed(error),
        };
        if let Err(error) = self.refresh_handoff() {
            return failed(error);
        }
        let url = handoff.env.get("ANTHROPIC_BASE_URL").cloned().unwrap_or_default();
        let token = handoff.env.get("ANTHROPIC_AUTH_TOKEN").cloned().unwrap_or_default();
        bridge::ping(&url, &token, &handoff.model).await
    }

    /// Turn a terminal request from the UI into the process to run.
    pub async fn terminal_spec(&self, request: &TerminalRequest) -> Result<TerminalSpec, String> {
        let owner = request.owner.clone().filter(|owner| !owner.trim().is_empty()).unwrap_or_else(|| "studio".into());
        let agent = request.agent.as_deref().map(str::trim).filter(|agent| !agent.is_empty());
        if agent.is_some() && !matches!(request.target.as_str(), "local" | "") {
            return Err("Agents start in a local terminal of the project or one of its worktrees".into());
        }
        let script = request.script.as_deref().map(str::trim).filter(|script| !script.is_empty()).map(Script::parse).transpose()?;
        if script.is_some() && (agent.is_some() || !matches!(request.target.as_str(), "local" | "")) {
            return Err("Setup and run scripts start in a local terminal of the project or one of its worktrees".into());
        }
        let task = request.task.as_deref().map(str::trim).filter(|task| !task.is_empty());
        if task.is_some() && agent.is_none() {
            return Err("A task is given to an agent; choose which one".into());
        }
        if !request.options.is_empty() && agent.is_none() {
            return Err("Launch options are for an agent; choose which one".into());
        }
        let install = request.install.as_deref().map(str::trim).filter(|install| !install.is_empty());
        if install.is_some() && (agent.is_some() || script.is_some() || task.is_some() || !matches!(request.target.as_str(), "local" | "")) {
            return Err("An agent is installed in a terminal of its own on this computer".into());
        }
        let install = install
            .map(|id| {
                let spec = agents::find(id).ok_or_else(|| format!("Unknown agent: {id}"))?;
                let command = spec.install_command().ok_or_else(|| format!("{} has no install command for this system; see {}", spec.label, spec.docs))?;
                Ok::<_, String>((spec, command))
            })
            .transpose()?;
        // Agents draw full-screen interfaces (and installers progress bars), so they always get a real terminal.
        let pty = request.pty || agent.is_some() || install.is_some();
        let (cols, rows) = (request.cols.unwrap_or(120), request.rows.unwrap_or(32));
        let mut spec = match request.target.as_str() {
            "ssh" => terminal::ssh_spec(request, owner)?,
            "sandbox" => self.sandbox_terminal_spec(request, owner).await?,
            "local" | "" => self.local_terminal_spec(request, owner, pty.then_some((cols, rows))).await?,
            other => return Err(format!("Unknown terminal target: {other}")),
        };
        if pty && spec.pty.is_none() {
            if spec.kind == TerminalKind::Exec && spec.args.first().map(String::as_str) == Some("exec") {
                // `docker exec` needs `--tty` to give the shell a terminal.
                spec.args.insert(1, "--tty".into());
                if let Some(term) = spec.args.iter_mut().find(|arg| arg.as_str() == "TERM=dumb") {
                    *term = "TERM=xterm-256color".into();
                }
            }
            spec = spec.into_pty(cols, rows);
        }
        if request.persistent {
            spec.idle_timeout = false;
        }
        if let Some(script) = script {
            let setup = self.store.project(&request.project).worktree;
            let command = script.command(&setup)?;
            spec.display.script = Some(script.label().to_lowercase());
            spec.display.label = Some(script.label().to_string());
            if script == Script::Run {
                let port = self.reserve_port(setup.run_port).ok_or_else(|| format!("No free port from {} upwards", setup.run_port))?;
                spec.env.insert("PORT".into(), port.to_string());
                spec.display.port = Some(port);
                spec.display.label = Some(format!("Run · :{port}"));
                spec.banner.push_str(&format!("\n✦ Run script with PORT={port} → http://localhost:{port}"));
            } else {
                spec.banner.push_str("\n✦ Setup script for this checkout");
            }
            // A dev server or an install may sit quiet for a long time.
            spec.idle_timeout = false;
            spec.initial_input = Some(format!("{command}\r"));
        }
        if let Some((installing, command)) = install {
            spec.display.install = Some(installing.id.to_string());
            spec.display.label = Some(format!("Install · {}", installing.label));
            spec.banner.push_str(&format!("\n✦ Installing {} with its vendor's command: {command}", installing.label));
            spec.idle_timeout = false;
            spec.initial_input = Some(format!("{command}\r"));
        }
        if let Some(agent) = agent {
            let label = terminal::agent_label(agent).ok_or_else(|| format!("Unknown agent: {agent}"))?;
            let mut args = self.agent_launch_args(&request.project, agent);
            // Options are ids from the catalog; their flags come from there.
            args.extend(agents::option_args(agent, &request.options)?);
            if let Some(task) = task {
                args.extend(worktree_setup::agent_task_args(agent, task)?);
            }
            spec.initial_input = Some(terminal::agent_command_line(agent, &args)?);
            spec.display.agent = Some(agent.to_string());
            spec.display.label = Some(label.to_string());
            // An agent may wait at a prompt for as long as the user is away.
            spec.idle_timeout = false;
        }
        Ok(spec)
    }

    /// A free port for a run script, held for a minute so a dev server that
    /// has not bound yet keeps it.
    fn reserve_port(&self, base: u16) -> Option<u16> {
        let mut reserved = self.reserved_ports.lock().ok()?;
        reserved.retain(|_, at| at.elapsed() < Duration::from_secs(60));
        let taken: HashSet<u16> = reserved.keys().copied().collect();
        let port = worktree_setup::free_port(base, &taken)?;
        reserved.insert(port, Instant::now());
        Some(port)
    }

    // -- Usage of the Claude Code bridge -----------------------------------------

    /// Token usage of this project's Claude Code turns, days in the caller's zone.
    pub fn usage_view(&self, project: &str, utc_offset_minutes: i32) -> UsageView {
        self.usage.view(&project_key(project), utc_offset_minutes)
    }

    pub fn usage_clear(&self, project: &str) -> Result<(), String> {
        self.usage.clear(&project_key(project))
    }

    /// Extra arguments for an agent started by Alisa in this project: the
    /// plugin folders Claude Code loads, or the gateway Codex uses, for this
    /// process only. They go before the agent's other arguments.
    pub fn agent_launch_args(&self, project: &str, agent: &str) -> Vec<String> {
        match agent {
            "claude" => self.plugins.active_for(project).into_iter().flat_map(|plugin| ["--plugin-dir".to_string(), plugin.dir]).collect(),
            "codex" => {
                let routing = self.store.agents();
                if !(routing.enabled && routing.codex) {
                    return Vec::new();
                }
                self.gateway(&routing).map(|gateway| gateway.codex_args()).unwrap_or_default()
            }
            _ => Vec::new(),
        }
    }

    // -- Skill and plugin store ------------------------------------------------

    pub fn plugins_view(&self, project: &str) -> PluginsView {
        self.plugins.view(project)
    }

    /// Install the plugins that come with Alisa in the background (git and the
    /// network, the first time), then publish them to every project.
    pub fn install_bundled(self: &Arc<Self>) {
        let service = self.clone();
        tokio::spawn(async move {
            service.plugins.ensure_bundled().await;
            let _ = service.refresh_handoff();
        });
    }

    /// Try the bundled plugins again now (the settings screen's Retry).
    pub async fn plugins_install_bundled(&self, project: &str) -> PluginsView {
        self.plugins.ensure_bundled().await;
        let _ = self.refresh_handoff();
        self.plugins.view(project)
    }

    pub async fn plugins_install(&self, source: &str) -> Result<InstalledPlugin, String> {
        let plugin = self.plugins.install(source).await?;
        // An update changes what enabled projects load.
        let _ = self.refresh_handoff();
        Ok(plugin)
    }

    pub async fn plugins_update(&self, name: &str) -> Result<InstalledPlugin, String> {
        let plugin = self.plugins.update_plugin(name).await?;
        let _ = self.refresh_handoff();
        Ok(plugin)
    }

    pub fn plugins_remove(&self, name: &str) -> Result<(), String> {
        self.plugins.remove(name)?;
        self.refresh_handoff().map(|_| ())
    }

    pub fn plugins_enable(&self, project: &str, name: &str, enabled: bool, allow_code: bool) -> Result<PluginsView, String> {
        self.plugins.set_enabled(project, name, enabled, allow_code)?;
        self.refresh_handoff()?;
        Ok(self.plugins.view(project))
    }

    pub fn plugins_read_file(&self, name: &str, path: &str) -> Result<String, String> {
        self.plugins.read_file(name, path)
    }

    pub fn plugin_store(&self) -> &PluginStore {
        &self.plugins
    }

    async fn local_terminal_spec(&self, request: &TerminalRequest, owner: String, pty: Option<(u16, u16)>) -> Result<TerminalSpec, String> {
        let project = request.project.trim();
        if project.is_empty() {
            return Err("Open a project before starting a terminal".into());
        }
        let project_dir = plain_path(std::fs::canonicalize(project).map_err(|_| format!("Project folder not found: {project}"))?);
        let requested = match request.workdir.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
            Some(dir) if Path::new(dir).is_absolute() => PathBuf::from(dir),
            Some(dir) => project_dir.join(dir),
            None => project_dir.clone(),
        };
        let workdir = plain_path(std::fs::canonicalize(&requested).map_err(|_| format!("Terminal folder not found: {}", requested.display()))?);
        if !workdir.is_dir() {
            return Err(format!("Terminal folder is not a directory: {}", workdir.display()));
        }
        // Agent worktrees live outside the project folder; they are accepted only
        // when git lists them as worktrees of this project.
        if !workdir.starts_with(&project_dir) && !git_worktrees(&project_dir).await.iter().any(|tree| workdir.starts_with(tree)) {
            return Err("A terminal must open inside the project or one of its git worktrees".into());
        }

        let mut banner = format!("✦ Terminal ready ({})", workdir.display());
        let (env, unset) = match self.claude_env(project) {
            Ok(pair) => pair,
            Err(error) => {
                banner.push_str(&format!("\n✦ Claude Code routing is unavailable: {error}"));
                (BTreeMap::new(), Vec::new())
            }
        };
        let routed = !env.is_empty();
        if let Some(model) = env.get("ANTHROPIC_MODEL").filter(|_| routed) {
            banner.push_str(&format!("\n✦ `claude` in this shell goes through Alisa → {model} (only programs Alisa starts)"));
        }
        // Agents-wide routing: OpenCode reads its config from the environment,
        // so even one typed here is routed; Codex needs arguments, which only
        // the launcher adds.
        let mut agent_env = BTreeMap::new();
        let routing = self.store.agents();
        if routing.enabled && (routing.codex || routing.opencode) {
            match self.gateway(&routing) {
                Ok(gateway) => {
                    agent_env.extend(gateway.env());
                    let mut names = Vec::new();
                    if routing.opencode {
                        agent_env.insert("OPENCODE_CONFIG_CONTENT".to_string(), gateway.opencode_config());
                        names.push("`opencode`");
                    }
                    if routing.codex {
                        names.push("Codex started from the launcher");
                    }
                    banner.push_str(&format!("\n✦ {} go through {} → {}", names.join(" and "), gateway.name, gateway.model));
                }
                Err(error) => banner.push_str(&format!("\n✦ Agent routing is unavailable: {error}")),
            }
        }
        let display = TerminalDisplay {
            cwd: Some(workdir.to_string_lossy().into_owned()),
            project: Some(project.to_string()),
            claude_routed: routed,
            ..Default::default()
        };
        let mut spec = match pty {
            Some((cols, rows)) => terminal::local_pty_spec(workdir, owner, display, banner, cols, rows),
            None => terminal::local_shell_spec(workdir, owner, display, banner),
        };
        spec.env.extend(env);
        spec.env.extend(agent_env);
        spec.unset_env.extend(unset);
        Ok(spec)
    }

    async fn sandbox_terminal_spec(&self, request: &TerminalRequest, owner: String) -> Result<TerminalSpec, String> {
        let project = request.project.trim();
        let project_dir = plain_path(std::fs::canonicalize(project).map_err(|_| format!("Project folder not found: {project}"))?);
        let settings = self.store.project(project);
        let runtime_settings = &settings.runtime;
        let display = |label: String| TerminalDisplay {
            label: Some(label),
            cwd: Some(project_dir.to_string_lossy().into_owned()),
            project: Some(project.to_string()),
            ..Default::default()
        };
        match runtime_settings.kind {
            RuntimeKind::Docker | RuntimeKind::Podman => {
                let engine = runtime::engine_for(runtime_settings.kind).unwrap_or_default();
                let name = runtime::engine_name(runtime_settings.kind).unwrap_or("engine");
                // Starting is a no-op for a running sandbox; a missing one is created.
                let status = runtime::sandbox_start(&engine, project, runtime_settings).await?;
                if !status.running {
                    return Err(status.error.unwrap_or_else(|| format!("The {name} sandbox did not start")));
                }
                let label = format!("{name} · {}", status.name);
                Ok(TerminalSpec {
                    kind: TerminalKind::Exec,
                    program: engine,
                    args: runtime::sandbox_shell_args(project),
                    raw_args: None,
                    cwd: Some(project_dir.clone()),
                    env: BTreeMap::new(),
                    unset_env: Vec::new(),
                    owner,
                    banner: format!("✦ Sandbox shell ({label}) · project mounted at {}", runtime::MOUNT_PATH),
                    display: display(label),
                    pty: None,
                    idle_timeout: true,
                    initial_input: None,
                })
            }
            RuntimeKind::Wsl => {
                if !cfg!(windows) {
                    return Err("WSL is only available on Windows".into());
                }
                let distro = runtime_settings.wsl_distro.trim();
                if distro.is_empty() {
                    return Err("Choose a WSL distribution in Settings → Runtime".into());
                }
                let label = format!("WSL · {distro}");
                Ok(TerminalSpec {
                    kind: TerminalKind::Exec,
                    program: "wsl.exe".into(),
                    args: runtime::wsl_shell_args(distro, &project_dir.to_string_lossy()),
                    raw_args: None,
                    cwd: Some(project_dir.clone()),
                    env: BTreeMap::new(),
                    unset_env: Vec::new(),
                    owner,
                    banner: format!("✦ {label} · {}", project_dir.display()),
                    display: display(label),
                    pty: None,
                    idle_timeout: true,
                    initial_input: None,
                })
            }
            RuntimeKind::Local => Err("This project has no Docker, Podman or WSL runtime. Choose one in Settings → Runtime.".into()),
        }
    }
}

/// `canonicalize` on Windows returns `\\?\C:\...`, which `cmd.exe` refuses as a
/// working directory; drop that prefix for ordinary drive paths.
fn plain_path(path: PathBuf) -> PathBuf {
    let text = path.to_string_lossy();
    match text.strip_prefix(r"\\?\") {
        Some(rest) if !rest.starts_with("UNC\\") => PathBuf::from(rest),
        _ => path,
    }
}

/// Folders git lists as worktrees of the repository at `project`.
async fn git_worktrees(project: &Path) -> Vec<PathBuf> {
    let args = vec!["-C".to_string(), project.to_string_lossy().into_owned(), "worktree".into(), "list".into(), "--porcelain".into()];
    let Ok(output) = runtime::run_command("git", &args, Duration::from_secs(10)).await else { return Vec::new() };
    if !output.success {
        return Vec::new();
    }
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter_map(|line| line.strip_prefix("worktree "))
        .filter_map(|path| std::fs::canonicalize(path.trim()).ok())
        .map(plain_path)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{ClaudeCodeSettings, HANDOFF_FILE};

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("alisa-core-{name}-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_config(dir: &Path, base_url: &str) {
        std::fs::write(
            dir.join(ALISA_CONFIG_FILE),
            format!(r#"{{"activeProviderId":"omniroute","providers":[{{"id":"omniroute","name":"OmniRoute","baseURL":"{base_url}","apiKey":"sk-upstream","model":"auto/best-coding"}}]}}"#),
        )
        .unwrap();
    }

    #[tokio::test]
    async fn publishes_a_handoff_only_for_configured_projects() {
        let dir = temp_dir("service");
        let project = temp_dir("project");
        write_config(&dir, "http://127.0.0.1:9/v1");
        let service = CoreService::new(&dir);
        let url = service.start(0).await.unwrap();
        assert!(url.starts_with("http://127.0.0.1:"));

        let handoff: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(dir.join(HANDOFF_FILE)).unwrap()).unwrap();
        assert_eq!(handoff["bridgeUrl"], url);
        assert_eq!(handoff["projects"], serde_json::json!({}));

        let mut settings = service.store().project(project.to_str().unwrap());
        settings.claude_code = ClaudeCodeSettings { enabled: true, small_model: "auto/fast".into(), ..Default::default() };
        let view = service.save_project(settings).unwrap();
        assert_eq!(view.effective_model, "auto/best-coding");
        assert!(view.env_preview["ANTHROPIC_AUTH_TOKEN"].contains("••••"), "tokens are masked in the UI view");

        let handoff: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(dir.join(HANDOFF_FILE)).unwrap()).unwrap();
        let key = project_key(project.to_str().unwrap());
        let env = &handoff["projects"][&key]["claudeCode"]["env"];
        assert_eq!(env["ANTHROPIC_BASE_URL"], url);
        assert_eq!(env["ANTHROPIC_MODEL"], "auto/best-coding");
        assert!(env["ANTHROPIC_AUTH_TOKEN"].as_str().unwrap().starts_with("alisa-"));
        assert!(!handoff.to_string().contains("sk-upstream"), "the provider key stays out of translate-mode env");

        service.stop();
        assert!(!dir.join(HANDOFF_FILE).exists());
        std::fs::remove_dir_all(dir).ok();
        std::fs::remove_dir_all(project).ok();
    }

    #[tokio::test]
    async fn agents_routing_reaches_every_project_only_when_on() {
        let dir = temp_dir("agents-service");
        let project = temp_dir("agents-project");
        write_config(&dir, "http://localhost:20128/v1");
        let service = CoreService::new(&dir);
        let url = service.start(0).await.unwrap();
        let path = project.to_string_lossy().into_owned();
        let shell = TerminalRequest { project: path.clone(), target: "local".into(), ..Default::default() };
        let codex = TerminalRequest { project: path.clone(), target: "local".into(), agent: Some("codex".into()), ..Default::default() };

        // Off: agents keep their own accounts.
        assert!(service.refresh_handoff().unwrap().agents.is_none());
        let spec = service.terminal_spec(&shell).await.unwrap();
        assert!(!spec.env.contains_key("OMNIROUTE_API_KEY") && !spec.env.contains_key("ANTHROPIC_BASE_URL") && !spec.env.contains_key("OPENCODE_CONFIG_CONTENT"));
        assert!(service.agent_launch_args(&path, "codex").is_empty());

        // On, for a project that never configured anything.
        let view = service.save_agents(AgentRouting { enabled: true, ..Default::default() }).unwrap();
        assert_eq!(view.model.as_deref(), Some("auto/best-coding"));
        assert!(view.error.is_none() && view.has_key);
        let spec = service.terminal_spec(&shell).await.unwrap();
        assert_eq!(spec.env["OMNIROUTE_API_KEY"], "sk-upstream");
        assert_eq!(spec.env["ANTHROPIC_BASE_URL"], url, "claude goes through the bridge");
        let opencode: serde_json::Value = serde_json::from_str(&spec.env["OPENCODE_CONFIG_CONTENT"]).unwrap();
        assert_eq!(opencode["model"], "alisa/auto/best-coding");
        assert!(spec.banner.contains("`opencode`") && !spec.banner.contains("sk-upstream"), "{}", spec.banner);
        let token = spec.env["ANTHROPIC_AUTH_TOKEN"].clone();

        let spec = service.terminal_spec(&codex).await.unwrap();
        let typed = spec.initial_input.unwrap();
        assert!(typed.starts_with("codex -c ") && typed.contains("model_providers.alisa.base_url=http://localhost:20128/v1"), "{typed}");
        assert!(!typed.contains("sk-upstream"), "the key is never typed");
        assert_eq!(spec.env["OMNIROUTE_API_KEY"], "sk-upstream");

        // The hand-off names the provider but not its key; the bridge accepts
        // both the project's token and the shared one.
        let handoff = service.refresh_handoff().unwrap();
        let agents = handoff.agents.clone().unwrap();
        assert_eq!((agents.provider_id.as_str(), agents.key_var.as_str(), agents.model.as_str()), ("omniroute", "OMNIROUTE_API_KEY", "auto/best-coding"));
        assert!(agents.codex.unwrap().args.contains(&"model_provider=alisa".to_string()));
        assert!(agents.opencode.unwrap().env.contains_key("OPENCODE_CONFIG_CONTENT"));
        let shared = agents.claude_code.unwrap().env["ANTHROPIC_AUTH_TOKEN"].clone();
        assert!(!serde_json::to_string(&handoff).unwrap().contains("sk-upstream"));
        let client = reqwest::Client::new();
        for presented in [token.as_str(), shared.as_str()] {
            let response = client.get(format!("{url}/v1/models")).bearer_auth(presented).send().await.unwrap();
            assert_eq!(response.status(), 200, "{presented}");
        }

        // A project's own routing still wins for Claude Code.
        let mut settings = service.store().project(&path);
        settings.claude_code = ClaudeCodeSettings { enabled: true, model: "own/model".into(), ..Default::default() };
        service.save_project(settings).unwrap();
        assert_eq!(service.terminal_spec(&shell).await.unwrap().env["ANTHROPIC_MODEL"], "own/model");

        // Off again.
        service.save_agents(AgentRouting::default()).unwrap();
        assert!(service.agent_launch_args(&path, "codex").is_empty());
        assert!(!service.terminal_spec(&shell).await.unwrap().env.contains_key("OPENCODE_CONFIG_CONTENT"));
        let response = client.get(format!("{url}/v1/models")).bearer_auth(&shared).send().await.unwrap();
        assert_eq!(response.status(), 401, "the shared token stops working");

        // A gateway agents cannot be given is refused before it is saved.
        write_config(&dir, "http://localhost:20128/v1?x=1&y=2");
        assert!(service.save_agents(AgentRouting { enabled: true, ..Default::default() }).is_err());
        assert!(!service.store().agents().enabled);
        service.stop();
        std::fs::remove_dir_all(dir).ok();
        std::fs::remove_dir_all(project).ok();
    }
}
