//! Skill and plugin store.
//!
//! Claude Code plugins, Codex plugins and bare skill folders are installed into
//! Alisa's own folder (`<config dir>/plugins/<name>`) and enabled per project.
//! Claude Code started by Alisa for that project loads them with
//! `--plugin-dir`, for that one process; Alisa's own agent reads their skills.
//! Nothing is written to `~/.claude`, to a project's `.claude`, or to Claude
//! Code's own plugin settings, so a `claude` started anywhere else is unchanged.
//!
//! Installing only copies files. Skills, commands and agents are instructions,
//! enabled with one click. Hooks, MCP and LSP servers, monitors and `bin/`
//! programs run code on this computer as soon as Claude Code loads the plugin,
//! so enabling such a plugin needs the user's confirmation, and that approval
//! covers the exact content approved (an update asks again).
//!
//! A few plugins come with Alisa (`bundled`): the user chose them, hooks
//! included, to be on in every project. They install themselves from the
//! commit that was reviewed and are loaded only while their files still match
//! what was installed.

use crate::config::{now_ms, project_key, write_atomic};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::hash::{Hash, Hasher};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;

pub const PLUGINS_DIR: &str = "plugins";
pub const PLUGINS_FILE: &str = "alisa-plugins.json";
const MAX_FILES: usize = 5000;
const MAX_TOTAL_BYTES: u64 = 64 * 1024 * 1024;
const MAX_FILE_BYTES: u64 = 16 * 1024 * 1024;
const MAX_MANIFEST_BYTES: u64 = 256 * 1024;
const GIT_TIMEOUT: Duration = Duration::from_secs(240);

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum PluginFormat {
    /// `.claude-plugin/plugin.json`.
    #[default]
    Claude,
    /// `.codex-plugin/plugin.json`; Alisa adds a Claude manifest.
    Codex,
    /// `SKILL.md` folders without a manifest; Alisa wraps them in one.
    Skills,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct PluginContents {
    /// Skill folders, relative to the plugin folder.
    pub skills: Vec<String>,
    pub commands: Vec<String>,
    pub agents: Vec<String>,
    pub output_styles: Vec<String>,
    /// These run code as soon as Claude Code loads the plugin.
    pub hooks: Vec<String>,
    pub mcp_servers: Vec<String>,
    pub lsp_servers: Vec<String>,
    /// Monitors, modules, `bin/` programs and anything else Claude Code
    /// reports that runs on its own.
    pub other_code: Vec<String>,
    /// Script files a skill may ask the agent to run; the agent asks first.
    pub scripts: Vec<String>,
    pub files: usize,
    pub bytes: u64,
}

impl PluginContents {
    pub fn runs_code(&self) -> bool {
        !(self.hooks.is_empty() && self.mcp_servers.is_empty() && self.lsp_servers.is_empty() && self.other_code.is_empty())
    }

    /// One line naming what runs, for confirmations.
    pub fn code_summary(&self) -> String {
        let mut parts = Vec::new();
        for (label, list) in [("hooks", &self.hooks), ("MCP servers", &self.mcp_servers), ("LSP servers", &self.lsp_servers), ("programs", &self.other_code)] {
            if !list.is_empty() {
                parts.push(format!("{label}: {}", list.join("; ")));
            }
        }
        parts.join(" · ")
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InstalledPlugin {
    pub name: String,
    pub description: String,
    pub version: Option<String>,
    /// What the user typed (or the catalog used), to update from again.
    pub source: String,
    pub url: Option<String>,
    pub reference: Option<String>,
    pub subdir: Option<String>,
    /// Git commit of the installed files.
    pub commit: Option<String>,
    /// SHA-256 over the installed files.
    pub digest: String,
    pub format: PluginFormat,
    pub contents: PluginContents,
    pub installed_at: u64,
    pub warnings: Vec<String>,
}

impl InstalledPlugin {
    pub fn runs_code(&self) -> bool {
        self.contents.runs_code()
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct EnabledPlugin {
    pub enabled_at: u64,
    /// Content the user allowed to run code; a later update needs approval again.
    pub approved_digest: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProjectPlugins {
    pub path: String,
    pub enabled: BTreeMap<String, EnabledPlugin>,
}

/// `alisa-plugins.json`: owned by the Rust core.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PluginsFile {
    pub version: u32,
    pub plugins: BTreeMap<String, InstalledPlugin>,
    /// By project key.
    pub projects: BTreeMap<String, ProjectPlugins>,
}

/// A plugin as one project sees it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginView {
    #[serde(flatten)]
    pub plugin: InstalledPlugin,
    pub dir: String,
    pub enabled: bool,
    /// Enabled, but it runs code and its content changed since approval.
    pub needs_approval: bool,
    /// Changed on disk in a way that needs review (see `loadable`); not loaded until reinstalled.
    pub changed_on_disk: bool,
    /// Comes with Alisa and is on in every project.
    pub bundled: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginsView {
    pub store_dir: String,
    pub git_available: bool,
    pub plugins: Vec<PluginView>,
    pub suggestions: Vec<Suggestion>,
    /// What Alisa found in the project, with the file that showed it.
    pub stack: BTreeMap<String, String>,
    /// The plugins that come with Alisa, installed or not yet.
    pub bundled: Vec<BundledStatus>,
}

/// An enabled plugin that agents for a project load.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ActivePlugin {
    pub name: String,
    pub dir: String,
    pub skill_dirs: Vec<String>,
    pub runs_code: bool,
    /// `folder_digest` of the approved files; Bun checks it again before each spawn.
    pub digest: String,
    /// For a bundled plugin, the skill folder whose rules are always on; Alisa's
    /// own agent gets its text in every task.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub always_skill: Option<String>,
}

// ---------------------------------------------------------------------------
// Plugins that come with Alisa
// ---------------------------------------------------------------------------

/// A plugin Alisa installs by itself and keeps on in every project.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BundledPlugin {
    /// The name in its manifest, which is also its folder.
    pub name: String,
    pub title: String,
    pub description: String,
    /// `owner/repo@<commit>`: the reviewed commit, nothing newer.
    pub source: String,
    /// Skill folder (relative) whose rules apply to every task.
    pub always_skill: String,
    pub license: String,
    pub homepage: String,
}

/// The user chose these three, with their hooks, to be on everywhere
/// (2026-12-15). Each source is the commit whose files were read before it
/// was added here; a newer version is added by reviewing it and changing the
/// commit, never by following a branch.
pub fn bundled() -> Vec<BundledPlugin> {
    let entry = |name: &str, title: &str, description: &str, source: &str, always_skill: &str, license: &str, homepage: &str| BundledPlugin {
        name: name.into(),
        title: title.into(),
        description: description.into(),
        source: source.into(),
        always_skill: always_skill.into(),
        license: license.into(),
        homepage: homepage.into(),
    };
    vec![
        entry(
            "superpowers",
            "Superpowers",
            "Skills for brainstorming, planning, test-driven development, systematic debugging and code review; a session-start hook tells the agent to use them.",
            "obra/superpowers@522986dabe61efd8bee711a6ffe30df679cf6195",
            "skills/using-superpowers",
            "MIT",
            "https://github.com/obra/superpowers",
        ),
        entry(
            "caveman",
            "Caveman",
            "Short answers that keep every technical detail; hooks keep the mode on and record savings.",
            "JuliusBrussee/caveman@c5fea1e0b4f1a619f1c92f0ca5faa78d746bff97",
            "skills/caveman",
            "Apache-2.0",
            "https://github.com/JuliusBrussee/caveman",
        ),
        entry(
            "ponytail",
            "Ponytail",
            "The smallest complete change: reuse before writing, no code nobody asked for; hooks keep the mode on.",
            "DietrichGebert/ponytail@c01848810e995f356b91dfcf5d1d24fa8c5dda67",
            "skills/ponytail",
            "MIT",
            "https://github.com/DietrichGebert/ponytail",
        ),
    ]
}

/// One bundled plugin as the settings screen shows it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BundledStatus {
    #[serde(flatten)]
    pub plugin: BundledPlugin,
    /// Installed from its pinned source.
    pub installed: bool,
    /// Installed and its files unchanged, so agents load it.
    pub ready: bool,
    pub installing: bool,
    /// Why the last install failed.
    pub error: Option<String>,
}

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

/// A curated entry, pinned to a commit so what installs is what was reviewed.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogEntry {
    /// The name the plugin installs as.
    pub name: &'static str,
    pub title: &'static str,
    pub description: &'static str,
    pub source: String,
    /// Project traits it suits (see `detect_stack`); `any` suits every project.
    pub tags: &'static [&'static str],
    pub runs_code: bool,
    pub note: Option<&'static str>,
}

const OFFICIAL: &str = "anthropics/claude-plugins-official/plugins";
const OFFICIAL_AT: &str = "c976f697a0dd0ea98e9836908c6954f490674239";
const SKILLS: &str = "anthropics/skills/skills";
const SKILLS_AT: &str = "c82f95bc9d46711013adb11f692bcd915f559ce0";

pub fn catalog() -> Vec<CatalogEntry> {
    // `owner/repo/path/<name>@<commit>`
    let official = |name: &str| format!("{OFFICIAL}/{name}@{OFFICIAL_AT}");
    let skill = |name: &str| format!("{SKILLS}/{name}@{SKILLS_AT}");
    vec![
        CatalogEntry { name: "commit-commands", title: "Commit commands", description: "Commands for committing, pushing and opening pull requests.", source: official("commit-commands"), tags: &["git"], runs_code: false, note: None },
        CatalogEntry { name: "code-review", title: "Code review", description: "Reviews pull requests with several specialised agents and confidence scores.", source: official("code-review"), tags: &["git"], runs_code: false, note: None },
        CatalogEntry { name: "pr-review-toolkit", title: "PR review toolkit", description: "Agents for reviewing comments, tests, error handling and types in a pull request.", source: official("pr-review-toolkit"), tags: &["git"], runs_code: false, note: None },
        CatalogEntry { name: "feature-dev", title: "Feature development", description: "A guided workflow with explorer, architect and reviewer agents for building a feature.", source: official("feature-dev"), tags: &["any"], runs_code: false, note: None },
        CatalogEntry { name: "frontend-design", title: "Frontend design", description: "A skill for distinctive, production-grade web interfaces.", source: official("frontend-design"), tags: &["web"], runs_code: false, note: None },
        CatalogEntry { name: "webapp-testing", title: "Web app testing", description: "A skill for testing local web apps with Playwright.", source: skill("webapp-testing"), tags: &["web"], runs_code: false, note: Some("Its scripts need Python and Playwright; the agent asks before running them.") },
        CatalogEntry { name: "mcp-server-dev", title: "MCP server development", description: "Skills for designing and building MCP servers.", source: official("mcp-server-dev"), tags: &["mcp"], runs_code: false, note: None },
        CatalogEntry { name: "mcp-builder", title: "MCP builder", description: "A skill for writing high-quality MCP servers in Python or TypeScript.", source: skill("mcp-builder"), tags: &["mcp"], runs_code: false, note: None },
        CatalogEntry { name: "claude-api", title: "Claude API", description: "A skill for building with the Claude API and the Anthropic SDKs.", source: skill("claude-api"), tags: &["anthropic-sdk"], runs_code: false, note: None },
        CatalogEntry { name: "security-guidance", title: "Security guidance", description: "Warns about insecure patterns while editing and reviews diffs for vulnerabilities.", source: official("security-guidance"), tags: &["web", "backend"], runs_code: true, note: Some("Runs Python hooks (through bash) at session start, on every prompt, on edits and at the end of each turn; the first session creates a Python venv in Claude Code's plugin data folder and pip-installs the Claude Agent SDK, which it uses to review diffs.") },
        CatalogEntry { name: "typescript-lsp", title: "TypeScript language server", description: "Code intelligence for TypeScript and JavaScript.", source: official("typescript-lsp"), tags: &["typescript"], runs_code: true, note: Some("Starts typescript-language-server, which must be installed.") },
        CatalogEntry { name: "rust-analyzer-lsp", title: "rust-analyzer", description: "Code intelligence for Rust.", source: official("rust-analyzer-lsp"), tags: &["rust"], runs_code: true, note: Some("Starts rust-analyzer, which must be installed.") },
        CatalogEntry { name: "pyright-lsp", title: "Pyright", description: "Code intelligence for Python.", source: official("pyright-lsp"), tags: &["python"], runs_code: true, note: Some("Starts pyright, which must be installed.") },
        CatalogEntry { name: "pdf", title: "PDF", description: "A skill for reading, filling and creating PDF files.", source: skill("pdf"), tags: &["documents"], runs_code: false, note: Some("Source-available under Anthropic's terms; see its LICENSE.") },
        CatalogEntry { name: "docx", title: "Word documents", description: "A skill for creating and editing .docx files.", source: skill("docx"), tags: &["documents"], runs_code: false, note: Some("Source-available under Anthropic's terms; see its LICENSE.") },
        CatalogEntry { name: "xlsx", title: "Spreadsheets", description: "A skill for creating and editing .xlsx files.", source: skill("xlsx"), tags: &["documents"], runs_code: false, note: Some("Source-available under Anthropic's terms; see its LICENSE.") },
        CatalogEntry { name: "skill-creator", title: "Skill creator", description: "A skill for writing and testing new skills.", source: official("skill-creator"), tags: &["claude-plugin"], runs_code: false, note: None },
    ]
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Suggestion {
    #[serde(flatten)]
    pub entry: CatalogEntry,
    pub installed: bool,
    /// The name it is installed under, to enable it.
    pub installed_name: Option<String>,
    pub enabled: bool,
    /// Why it suits this project.
    pub reasons: Vec<String>,
}

/// Traits of a project, each with the file that showed it.
pub fn detect_stack(project: &Path) -> BTreeMap<String, String> {
    let mut found = BTreeMap::new();
    let mut tag = |name: &str, why: &str| {
        found.entry(name.to_string()).or_insert_with(|| why.to_string());
    };
    let exists = |rel: &str| project.join(rel).exists();
    if exists(".git") {
        tag("git", ".git");
    }
    if let Ok(text) = std::fs::read_to_string(project.join("package.json")) {
        tag("node", "package.json");
        if let Ok(json) = serde_json::from_str::<serde_json::Value>(&text) {
            let mut deps = BTreeSet::new();
            for section in ["dependencies", "devDependencies", "peerDependencies"] {
                if let Some(map) = json.get(section).and_then(|value| value.as_object()) {
                    deps.extend(map.keys().cloned());
                }
            }
            let has = |name: &str| deps.iter().any(|dep| dep == name || dep.starts_with(&format!("{name}/")));
            for web in ["react", "vue", "svelte", "next", "nuxt", "@angular/core", "solid-js", "astro", "vite", "@sveltejs/kit"] {
                if has(web) {
                    tag("web", &format!("package.json: {web}"));
                }
            }
            if has("typescript") {
                tag("typescript", "package.json: typescript");
            }
            if has("@modelcontextprotocol/sdk") {
                tag("mcp", "package.json: @modelcontextprotocol/sdk");
            }
            if has("@anthropic-ai/sdk") || has("@anthropic-ai/claude-agent-sdk") {
                tag("anthropic-sdk", "package.json: @anthropic-ai/sdk");
            }
            for server in ["express", "fastify", "koa", "hono", "@nestjs/core"] {
                if has(server) {
                    tag("backend", &format!("package.json: {server}"));
                }
            }
        }
    }
    if exists("tsconfig.json") {
        tag("typescript", "tsconfig.json");
    }
    if exists("Cargo.toml") || exists("src-tauri/Cargo.toml") {
        tag("rust", if exists("Cargo.toml") { "Cargo.toml" } else { "src-tauri/Cargo.toml" });
    }
    for file in ["pyproject.toml", "requirements.txt", "setup.py", "Pipfile"] {
        if exists(file) {
            tag("python", file);
            let text = std::fs::read_to_string(project.join(file)).unwrap_or_default().to_lowercase();
            if text.contains("anthropic") {
                tag("anthropic-sdk", &format!("{file}: anthropic"));
            }
            if text.contains("mcp") {
                tag("mcp", &format!("{file}: mcp"));
            }
            for server in ["django", "flask", "fastapi"] {
                if text.contains(server) {
                    tag("backend", &format!("{file}: {server}"));
                }
            }
        }
    }
    if exists("go.mod") {
        tag("go", "go.mod");
        tag("backend", "go.mod");
    }
    if exists(".claude-plugin") || exists("SKILL.md") || exists("skills") {
        tag("claude-plugin", if exists(".claude-plugin") { ".claude-plugin" } else { "SKILL.md / skills" });
    }
    // Office documents near the top of the project.
    let mut stack = vec![(project.to_path_buf(), 0)];
    'docs: while let Some((dir, depth)) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        for entry in entries.flatten().take(400) {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().to_lowercase();
            if name.starts_with('.') || name == "node_modules" || name == "target" {
                continue;
            }
            if path.is_dir() {
                if depth < 2 {
                    stack.push((path, depth + 1));
                }
            } else if [".docx", ".xlsx", ".pptx", ".pdf"].iter().any(|ext| name.ends_with(ext)) {
                let rel = path.strip_prefix(project).unwrap_or(&path).to_string_lossy().replace('\\', "/");
                tag("documents", &rel);
                break 'docs;
            }
        }
    }
    found
}

// ---------------------------------------------------------------------------
// Sources
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Source {
    Git { url: String, reference: Option<String>, subdir: Option<String> },
    Folder(PathBuf),
}

fn valid_segment(value: &str) -> bool {
    !value.is_empty() && value != "." && value != ".." && value.len() <= 100 && value.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))
}

fn valid_reference(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 200
        && !value.starts_with('-')
        && !value.contains("..")
        && !value.contains("//")
        && value.chars().all(|c| c.is_ascii_alphanumeric() || "._/-".contains(c))
}

fn valid_subdir(value: &str) -> bool {
    value.split('/').all(valid_segment)
}

/// Understands `owner/repo[/path][@ref]`, GitHub URLs (including
/// `…/tree/<ref>/<path>`), other `https://` git URLs, and folders on disk.
pub fn parse_source(spec: &str) -> Result<Source, String> {
    let spec = spec.trim();
    if spec.is_empty() {
        return Err("Enter a GitHub repository (owner/repo), a git URL or a folder".into());
    }
    let path = Path::new(spec);
    if path.is_absolute() {
        if !path.is_dir() {
            return Err(format!("Folder not found: {spec}"));
        }
        // A git checkout installs its committed files and records the commit.
        return Ok(if path.join(".git").exists() {
            Source::Git { url: spec.to_string(), reference: None, subdir: None }
        } else {
            Source::Folder(path.to_path_buf())
        });
    }
    let (body, reference) = match spec.split_once('@') {
        Some((body, reference)) => (body, Some(reference.to_string())),
        None => (spec, None),
    };
    if let Some(reference) = &reference {
        if !valid_reference(reference) {
            return Err(format!("Not a valid branch, tag or commit: {reference}"));
        }
    }
    if let Some(rest) = body.strip_prefix("https://") {
        let parts: Vec<&str> = rest.trim_end_matches('/').split('/').collect();
        let host = parts.first().copied().unwrap_or_default();
        if host.is_empty() || host.contains(':') && !host.chars().all(|c| c.is_ascii_alphanumeric() || ".:-".contains(c)) {
            return Err("Not a valid repository URL".into());
        }
        if host.eq_ignore_ascii_case("github.com") {
            if parts.len() < 3 || !valid_segment(parts[1]) || !valid_segment(parts[2].trim_end_matches(".git")) {
                return Err("A GitHub URL needs an owner and a repository".into());
            }
            let url = format!("https://github.com/{}/{}.git", parts[1], parts[2].trim_end_matches(".git"));
            if parts.len() == 3 {
                return Ok(Source::Git { url, reference, subdir: None });
            }
            if parts.len() >= 5 && (parts[3] == "tree" || parts[3] == "blob") {
                if reference.is_some() {
                    return Err("Give the branch either in the URL or after @, not both".into());
                }
                if !valid_reference(parts[4]) {
                    return Err(format!("Not a valid branch, tag or commit: {}", parts[4]));
                }
                let subdir = parts[5..].join("/");
                if !subdir.is_empty() && !valid_subdir(&subdir) {
                    return Err(format!("Not a valid folder in the repository: {subdir}"));
                }
                return Ok(Source::Git { url, reference: Some(parts[4].to_string()), subdir: (!subdir.is_empty()).then_some(subdir) });
            }
            return Err("Use a repository URL, or a …/tree/<branch>/<folder> URL".into());
        }
        if !parts.iter().skip(1).all(|part| valid_segment(part)) {
            return Err("Not a valid repository URL".into());
        }
        return Ok(Source::Git { url: format!("https://{rest}"), reference, subdir: None });
    }
    if body.contains("://") || body.starts_with("git@") {
        return Err("Only https:// repositories, GitHub owner/repo names and folders on this computer are supported".into());
    }
    let parts: Vec<&str> = body.trim_matches('/').split('/').collect();
    if parts.len() < 2 || !parts.iter().all(|part| valid_segment(part)) {
        return Err("Use owner/repo, owner/repo/folder, a git URL or a full folder path".into());
    }
    let subdir = parts[2..].join("/");
    Ok(Source::Git {
        url: format!("https://github.com/{}/{}.git", parts[0], parts[1].trim_end_matches(".git")),
        reference,
        subdir: (!subdir.is_empty()).then_some(subdir),
    })
}

// ---------------------------------------------------------------------------
// The store
// ---------------------------------------------------------------------------

pub struct PluginStore {
    config_dir: PathBuf,
    /// Serialises registry read-modify-write and the final folder swap.
    lock: Mutex<()>,
    bundled: Vec<BundledPlugin>,
    /// Folder → (stamp of its file list, sizes and modified times, digest), so a
    /// large plugin is read again only after a file changes.
    digests: Mutex<HashMap<PathBuf, (u64, String)>>,
    /// Why a bundled plugin failed to install, by name.
    bundled_errors: Mutex<BTreeMap<String, String>>,
    bundled_busy: AtomicBool,
}

impl PluginStore {
    pub fn new(config_dir: impl Into<PathBuf>) -> Self {
        Self::with_bundled(config_dir, bundled())
    }

    /// A store with its own bundled list (tests use local repositories).
    pub fn with_bundled(config_dir: impl Into<PathBuf>, bundled: Vec<BundledPlugin>) -> Self {
        Self {
            config_dir: config_dir.into(),
            lock: Mutex::new(()),
            bundled,
            digests: Mutex::new(HashMap::new()),
            bundled_errors: Mutex::new(BTreeMap::new()),
            bundled_busy: AtomicBool::new(false),
        }
    }

    /// The bundled entry this installed plugin is, when it came from the pinned source.
    fn bundled_entry(&self, plugin: &InstalledPlugin) -> Option<&BundledPlugin> {
        self.bundled.iter().find(|entry| entry.name == plugin.name && entry.source == plugin.source)
    }

    /// Bundled plugins installed from their pinned source.
    pub fn is_bundled(&self, name: &str) -> bool {
        self.load().plugins.get(name).is_some_and(|plugin| self.bundled_entry(plugin).is_some())
    }

    /// Bundled plugins that every project loads now.
    pub fn active_bundled(&self) -> Vec<ActivePlugin> {
        let file = self.load();
        self.bundled
            .iter()
            .filter_map(|entry| {
                let plugin = file.plugins.get(&entry.name).filter(|plugin| plugin.source == entry.source)?;
                let dir = self.plugin_dir(&entry.name);
                if !dir.join(".claude-plugin").join("plugin.json").is_file() || !self.loadable(plugin) {
                    return None;
                }
                let always = dir.join(&entry.always_skill);
                Some(ActivePlugin {
                    name: entry.name.clone(),
                    dir: dir.to_string_lossy().into_owned(),
                    skill_dirs: plugin.contents.skills.iter().map(|skill| dir.join(skill).to_string_lossy().into_owned()).collect(),
                    runs_code: plugin.runs_code(),
                    digest: plugin.digest.clone(),
                    always_skill: always.join("SKILL.md").is_file().then(|| always.to_string_lossy().into_owned()),
                })
            })
            .collect()
    }

    pub fn bundled_status(&self) -> Vec<BundledStatus> {
        let file = self.load();
        let errors = self.bundled_errors.lock().map(|errors| errors.clone()).unwrap_or_default();
        let installing = self.bundled_busy.load(Ordering::SeqCst);
        self.bundled
            .iter()
            .map(|entry| {
                let plugin = file.plugins.get(&entry.name).filter(|plugin| plugin.source == entry.source);
                BundledStatus {
                    plugin: entry.clone(),
                    installed: plugin.is_some(),
                    ready: plugin.is_some_and(|plugin| self.plugin_dir(&entry.name).join(".claude-plugin").join("plugin.json").is_file() && self.loadable(plugin)),
                    installing,
                    error: errors.get(&entry.name).cloned(),
                }
            })
            .collect()
    }

    /// Install every bundled plugin that is missing, from another commit, or
    /// changed on disk. Needs git and the network the first time; a failure is
    /// kept for the settings screen and tried again on the next start.
    /// Returns the failures by name.
    pub async fn ensure_bundled(&self) -> BTreeMap<String, String> {
        if self.bundled_busy.swap(true, Ordering::SeqCst) {
            return self.bundled_errors.lock().map(|errors| errors.clone()).unwrap_or_default();
        }
        let mut errors = BTreeMap::new();
        for entry in self.bundled.clone() {
            let ready = self.load().plugins.get(&entry.name).is_some_and(|plugin| {
                plugin.source == entry.source && self.plugin_dir(&entry.name).join(".claude-plugin").join("plugin.json").is_file() && self.loadable(plugin)
            });
            if ready {
                continue;
            }
            match self.install(&entry.source).await {
                Ok(plugin) if plugin.name == entry.name => {}
                Ok(plugin) => {
                    errors.insert(entry.name.clone(), format!("{} installs as {}, not {}", entry.source, plugin.name, entry.name));
                }
                Err(error) => {
                    errors.insert(entry.name.clone(), error);
                }
            }
        }
        if let Ok(mut slot) = self.bundled_errors.lock() {
            *slot = errors.clone();
        }
        self.bundled_busy.store(false, Ordering::SeqCst);
        errors
    }

    pub fn store_dir(&self) -> PathBuf {
        self.config_dir.join(PLUGINS_DIR)
    }

    pub fn plugin_dir(&self, name: &str) -> PathBuf {
        self.store_dir().join(name)
    }

    fn file_path(&self) -> PathBuf {
        self.config_dir.join(PLUGINS_FILE)
    }

    pub fn load(&self) -> PluginsFile {
        std::fs::read_to_string(self.file_path()).ok().and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default()
    }

    fn save(&self, file: &PluginsFile) -> Result<(), String> {
        let mut file = file.clone();
        file.version = 1;
        let text = serde_json::to_vec_pretty(&file).map_err(|error| error.to_string())?;
        write_atomic(&self.file_path(), &text)
    }

    fn update<T>(&self, change: impl FnOnce(&mut PluginsFile) -> Result<T, String>) -> Result<T, String> {
        let _guard = self.lock.lock().map_err(|_| "Plugin store is unavailable".to_string())?;
        let mut file = self.load();
        let value = change(&mut file)?;
        self.save(&file)?;
        Ok(value)
    }

    /// Plugins agents in a project should load now: the bundled ones, then the
    /// ones this project enabled.
    pub fn active_for(&self, project: &str) -> Vec<ActivePlugin> {
        let mut active = self.active_bundled();
        active.extend(self.active_enabled(project));
        active
    }

    /// Plugins this project enabled itself that agents should load now.
    pub fn active_enabled(&self, project: &str) -> Vec<ActivePlugin> {
        let file = self.load();
        let Some(entry) = file.projects.get(&project_key(project)) else { return Vec::new() };
        entry
            .enabled
            .iter()
            .filter_map(|(name, enabled)| {
                let plugin = file.plugins.get(name)?;
                if self.bundled_entry(plugin).is_some() {
                    return None;
                }
                if plugin.runs_code() && enabled.approved_digest.as_deref() != Some(plugin.digest.as_str()) {
                    return None;
                }
                let dir = self.plugin_dir(name);
                if !dir.join(".claude-plugin").join("plugin.json").is_file() {
                    return None;
                }
                // Files edited after install (by an agent, say) could add hooks or
                // servers nobody approved: such a plugin is not loaded.
                if !self.loadable(plugin) {
                    return None;
                }
                Some(ActivePlugin {
                    name: name.clone(),
                    dir: dir.to_string_lossy().into_owned(),
                    skill_dirs: plugin.contents.skills.iter().map(|skill| dir.join(skill).to_string_lossy().into_owned()).collect(),
                    runs_code: plugin.runs_code(),
                    digest: plugin.digest.clone(),
                    always_skill: None,
                })
            })
            .collect()
    }

    /// Whether the folder may be loaded as it is now. A plugin that runs code
    /// must hold exactly the approved files (Python's `__pycache__` aside); an
    /// instruction-only one may change (skills write notes) but must still run
    /// nothing by itself. `src/server/integrations.ts` applies the same rule.
    fn loadable(&self, plugin: &InstalledPlugin) -> bool {
        let dir = self.plugin_dir(&plugin.name);
        if plugin.runs_code() {
            return self.digest_now(&dir).is_ok_and(|digest| digest == plugin.digest);
        }
        !live_runs_code(&dir)
    }

    /// `folder_digest`, read again only when a file was added, removed,
    /// resized or modified since the last time (a large plugin is checked on
    /// every agent start).
    fn digest_now(&self, dir: &Path) -> Result<String, String> {
        let scan = scan_tree(dir)?;
        if let Some((stamp, digest)) = self.digests.lock().ok().and_then(|cache| cache.get(dir).cloned()) {
            if stamp == scan.stamp {
                return Ok(digest);
            }
        }
        let digest = digest_tree(dir, &scan)?;
        if let Ok(mut cache) = self.digests.lock() {
            cache.insert(dir.to_path_buf(), (scan.stamp, digest.clone()));
        }
        Ok(digest)
    }

    /// Projects with at least one enabled plugin: key → path.
    pub fn projects(&self) -> BTreeMap<String, String> {
        self.load().projects.into_iter().filter(|(_, entry)| !entry.enabled.is_empty()).map(|(key, entry)| (key, entry.path)).collect()
    }

    pub fn view(&self, project: &str) -> PluginsView {
        let file = self.load();
        let enabled = file.projects.get(&project_key(project)).map(|entry| entry.enabled.clone()).unwrap_or_default();
        let plugins = file
            .plugins
            .values()
            .map(|plugin| {
                let state = enabled.get(&plugin.name);
                let bundled = self.bundled_entry(plugin).is_some();
                PluginView {
                    plugin: plugin.clone(),
                    dir: self.plugin_dir(&plugin.name).to_string_lossy().into_owned(),
                    enabled: bundled || state.is_some(),
                    needs_approval: !bundled && state.is_some_and(|state| plugin.runs_code() && state.approved_digest.as_deref() != Some(plugin.digest.as_str())),
                    changed_on_disk: !self.loadable(plugin),
                    bundled,
                }
            })
            .collect();
        let stack = if project.trim().is_empty() { BTreeMap::new() } else { detect_stack(Path::new(project)) };
        let suggestions = catalog()
            .into_iter()
            .filter_map(|entry| {
                let reasons: Vec<String> = entry.tags.iter().filter_map(|tag| stack.get(*tag).map(|why| format!("{tag} ({why})"))).collect();
                let general = entry.tags.contains(&"any");
                if reasons.is_empty() && !general {
                    return None;
                }
                // Installed under its own manifest name, which may differ from the catalog's.
                let installed = file.plugins.values().find(|plugin| plugin.name == entry.name || same_source(&plugin.source, &entry.source));
                Some(Suggestion {
                    installed_name: installed.map(|plugin| plugin.name.clone()),
                    installed: installed.is_some(),
                    enabled: installed.is_some_and(|plugin| enabled.contains_key(&plugin.name)),
                    reasons: if reasons.is_empty() { vec!["useful in any project".into()] } else { reasons },
                    entry,
                })
            })
            .collect();
        PluginsView {
            store_dir: self.store_dir().to_string_lossy().into_owned(),
            git_available: crate::terminal::on_path("git"),
            plugins,
            suggestions,
            stack,
            bundled: self.bundled_status(),
        }
    }

    /// Turn a plugin on or off for one project. A plugin that runs code needs
    /// `allow_code`, which approves its current content only.
    pub fn set_enabled(&self, project: &str, name: &str, enabled: bool, allow_code: bool) -> Result<(), String> {
        if project.trim().is_empty() {
            return Err("Open a project first".into());
        }
        if self.is_bundled(name) {
            return if enabled { Ok(()) } else { Err(format!("{name} comes with Alisa and is always on")) };
        }
        self.update(|file| {
            let plugin = file.plugins.get(name).ok_or_else(|| format!("{name} is not installed"))?.clone();
            let key = project_key(project);
            if enabled {
                if plugin.runs_code() && !allow_code {
                    return Err(format!("{name} runs code on this computer ({}). Review it, then confirm to enable it.", plugin.contents.code_summary()));
                }
                let entry = file.projects.entry(key).or_default();
                entry.path = project.trim().to_string();
                entry.enabled.insert(
                    name.to_string(),
                    EnabledPlugin { enabled_at: now_ms(), approved_digest: plugin.runs_code().then(|| plugin.digest.clone()) },
                );
            } else if let Some(entry) = file.projects.get_mut(&key) {
                entry.enabled.remove(name);
                if entry.enabled.is_empty() {
                    file.projects.remove(&key);
                }
            }
            Ok(())
        })
    }

    pub fn remove(&self, name: &str) -> Result<(), String> {
        if !valid_name(name) {
            return Err("Not a plugin name".into());
        }
        if self.is_bundled(name) {
            return Err(format!("{name} comes with Alisa and is always on"));
        }
        let dir = self.plugin_dir(name);
        let trash = self.store_dir().join(format!(".removed-{}", uuid::Uuid::new_v4().simple()));
        self.update(|file| {
            if !file.plugins.contains_key(name) {
                return Err(format!("{name} is not installed"));
            }
            // Move the folder first: a running language server or hook can hold a
            // file open on Windows, and then the plugin stays installed as it was.
            if dir.exists() {
                std::fs::rename(&dir, &trash).map_err(|error| format!("Cannot remove {name} while a program is using its files ({error}). Close agent tabs that use it and try again."))?;
            }
            file.plugins.remove(name);
            for entry in file.projects.values_mut() {
                entry.enabled.remove(name);
            }
            file.projects.retain(|_, entry| !entry.enabled.is_empty());
            Ok(())
        })?;
        let _ = remove_tree(&trash);
        Ok(())
    }

    /// A text file of an installed plugin, for review before enabling.
    pub fn read_file(&self, name: &str, relative: &str) -> Result<String, String> {
        if !valid_name(name) {
            return Err("Not a plugin name".into());
        }
        let relative = relative.replace('\\', "/");
        if Path::new(&relative).components().any(|part| !matches!(part, Component::Normal(_))) {
            return Err("Not a file of this plugin".into());
        }
        let path = self.plugin_dir(name).join(&relative);
        let meta = std::fs::symlink_metadata(&path).map_err(|_| format!("{relative} not found"))?;
        if !meta.is_file() || meta.len() > 512 * 1024 {
            return Err(format!("{relative} is not a small text file"));
        }
        std::fs::read_to_string(&path).map_err(|_| format!("{relative} is not text"))
    }

    /// Install (or update) from a source; nothing is enabled.
    pub async fn install(&self, spec: &str) -> Result<InstalledPlugin, String> {
        let source = parse_source(spec)?;
        self.install_from(spec.trim(), &source).await
    }

    /// Install from a parsed source; `label` is recorded as its source.
    pub async fn install_from(&self, label: &str, source: &Source) -> Result<InstalledPlugin, String> {
        let store = self.store_dir();
        std::fs::create_dir_all(&store).map_err(|error| format!("Cannot create {}: {error}", store.display()))?;
        cleanup_leftovers(&store);
        let staging = store.join(format!(".staging-{}", uuid::Uuid::new_v4().simple()));
        let result = self.install_into(label, source, &staging).await;
        let _ = remove_tree(&staging);
        result
    }

    /// Install again from the recorded source.
    pub async fn update_plugin(&self, name: &str) -> Result<InstalledPlugin, String> {
        let source = self.load().plugins.get(name).map(|plugin| plugin.source.clone()).ok_or_else(|| format!("{name} is not installed"))?;
        let updated = self.install(&source).await?;
        if updated.name != name {
            return Err(format!("{source} now installs as {}, not {name}", updated.name));
        }
        Ok(updated)
    }

    async fn install_into(&self, spec: &str, source: &Source, staging: &Path) -> Result<InstalledPlugin, String> {
        std::fs::create_dir_all(staging).map_err(|error| format!("Cannot create {}: {error}", staging.display()))?;
        let checkout = staging.join("checkout");
        let mut warnings = Vec::new();
        let (root, url, reference, subdir, commit) = match source {
            Source::Git { url, reference, subdir } => {
                let commit = git_fetch(url, reference.as_deref(), subdir.as_deref(), &checkout, &mut warnings).await?;
                let _ = remove_tree(&checkout.join(".git"));
                let root = match subdir {
                    Some(subdir) => checkout.join(subdir),
                    None => checkout.clone(),
                };
                if !root.is_dir() {
                    return Err(format!("Folder {} not found in the repository", subdir.as_deref().unwrap_or("")));
                }
                (root, Some(url.clone()), reference.clone(), subdir.clone(), Some(commit))
            }
            Source::Folder(path) => {
                copy_tree(path, &checkout)?;
                (checkout.clone(), None, None, None, None)
            }
        };
        let content = staging.join("content");
        std::fs::rename(&root, &content).map_err(|error| format!("Cannot stage the plugin: {error}"))?;
        scan_tree(&content)?;

        let fallback = subdir
            .as_deref()
            .and_then(|dir| dir.rsplit('/').next())
            .or_else(|| url.as_deref().and_then(|url| url.trim_end_matches('/').trim_end_matches(".git").rsplit(['/', '\\']).next()))
            .or_else(|| match source {
                Source::Folder(path) => path.file_name().and_then(|name| name.to_str()),
                _ => None,
            })
            .unwrap_or("plugin")
            .to_string();
        let (content, detected) = prepare(&content, staging, &fallback)?;
        let mut contents = detected.contents;
        warnings.extend(detected.warnings);
        if let Some(report) = claude_validate(&content).await {
            report.merge_into(&mut contents)?;
        }
        let scan = scan_tree(&content)?;
        contents.files = scan.files.len();
        contents.bytes = scan.bytes;
        let digest = digest_tree(&content, &scan)?;
        let name = detected.name;

        let plugin = InstalledPlugin {
            name: name.clone(),
            description: detected.description,
            version: detected.version,
            source: spec.to_string(),
            url,
            reference,
            subdir,
            commit,
            digest,
            format: detected.format,
            contents,
            installed_at: now_ms(),
            warnings,
        };
        let target = self.plugin_dir(&name);
        self.update(|file| {
            if let Some(existing) = file.plugins.get(&name) {
                if !same_source(&existing.source, spec) {
                    return Err(format!("A plugin named {name} is already installed from {}. Remove it first.", existing.source));
                }
            }
            if target.exists() {
                let old = self.store_dir().join(format!(".old-{}", uuid::Uuid::new_v4().simple()));
                std::fs::rename(&target, &old).map_err(|error| format!("Cannot replace {}: {error}", target.display()))?;
                if let Err(error) = std::fs::rename(&content, &target) {
                    let _ = std::fs::rename(&old, &target);
                    return Err(format!("Cannot install into {}: {error}", target.display()));
                }
                let _ = remove_tree(&old);
            } else {
                std::fs::rename(&content, &target).map_err(|error| format!("Cannot install into {}: {error}", target.display()))?;
            }
            file.plugins.insert(name.clone(), plugin.clone());
            Ok(())
        })?;
        Ok(plugin)
    }
}

fn same_source(a: &str, b: &str) -> bool {
    let strip = |value: &str| value.trim().split('@').next().unwrap_or_default().trim_end_matches('/').to_lowercase();
    strip(a) == strip(b)
}

pub fn valid_name(name: &str) -> bool {
    const RESERVED: [&str; 6] = ["con", "prn", "aux", "nul", "com1", "lpt1"];
    !name.is_empty()
        && name.len() <= 64
        && !name.starts_with(['.', '-'])
        && name.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))
        && !RESERVED.contains(&name.to_lowercase().as_str())
}

/// Folder name for a plugin without a manifest: lower-case, dashes.
fn slug(value: &str) -> String {
    let mut out = String::new();
    for c in value.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_lowercase());
        } else if !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
    }
    let out = out.trim_matches('-').chars().take(64).collect::<String>();
    if out.is_empty() { "plugin".into() } else { out }
}

fn cleanup_leftovers(store: &Path) {
    let Ok(entries) = std::fs::read_dir(store) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with(".old-") || name.starts_with(".removed-") {
            let _ = remove_tree(&entry.path());
        } else if name.starts_with(".staging-") {
            // Another install may still be running; only clear old ones.
            let old = entry.metadata().and_then(|meta| meta.modified()).ok().and_then(|time| time.elapsed().ok()).is_some_and(|age| age > Duration::from_secs(3600));
            if old {
                let _ = remove_tree(&entry.path());
            }
        }
    }
}

/// `remove_dir_all` that also clears read-only files (git objects on Windows).
fn remove_tree(path: &Path) -> std::io::Result<()> {
    if !path.exists() {
        return Ok(());
    }
    if std::fs::remove_dir_all(path).is_ok() {
        return Ok(());
    }
    fn writable(path: &Path) {
        if let Ok(entries) = std::fs::read_dir(path) {
            for entry in entries.flatten() {
                let child = entry.path();
                if let Ok(meta) = std::fs::symlink_metadata(&child) {
                    let mut permissions = meta.permissions();
                    #[allow(clippy::permissions_set_readonly_false)]
                    permissions.set_readonly(false);
                    let _ = std::fs::set_permissions(&child, permissions);
                    if meta.is_dir() {
                        writable(&child);
                    }
                }
            }
        }
    }
    writable(path);
    std::fs::remove_dir_all(path)
}

// ---------------------------------------------------------------------------
// Fetching and checking files
// ---------------------------------------------------------------------------

async fn git(args: &[&str], cwd: Option<&Path>) -> Result<String, String> {
    let mut command = tokio::process::Command::new("git");
    // No credential prompts, no LFS filters, no symlinks, long Windows paths.
    command
        .args(["-c", "core.symlinks=false", "-c", "core.longpaths=true", "-c", "filter.lfs.smudge=", "-c", "filter.lfs.process=", "-c", "filter.lfs.required=false", "-c", "advice.detachedHead=false"])
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "never")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    if let Some(cwd) = cwd {
        command.current_dir(cwd);
    }
    #[cfg(windows)]
    command.creation_flags(0x0800_0000);
    let child = command.spawn().map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            "git is not installed or not on PATH; it is needed to install plugins from a repository".to_string()
        } else {
            format!("Cannot run git: {error}")
        }
    })?;
    let output = tokio::time::timeout(GIT_TIMEOUT, child.wait_with_output()).await.map_err(|_| "git took too long; check the network and try again".to_string())?.map_err(|error| format!("git failed: {error}"))?;
    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    } else {
        Err(String::from_utf8_lossy(&output.stderr).trim().to_string())
    }
}

/// Fetch one commit (only `subdir` when given) into `dir`; returns its id.
async fn git_fetch(url: &str, reference: Option<&str>, subdir: Option<&str>, dir: &Path, warnings: &mut Vec<String>) -> Result<String, String> {
    std::fs::create_dir_all(dir).map_err(|error| format!("Cannot create {}: {error}", dir.display()))?;
    let dir_text = dir.to_string_lossy().into_owned();
    git(&["init", "-q", &dir_text], None).await.map_err(|error| format!("git init failed: {error}"))?;
    let wanted = reference.unwrap_or("HEAD");
    let mut fetch = vec!["fetch", "--depth", "1", "--no-tags", "--quiet"];
    if subdir.is_some() {
        // Only the blobs of the chosen folder are downloaded.
        fetch.push("--filter=blob:none");
    }
    fetch.extend(["--", url, wanted]);
    git(&fetch, Some(dir)).await.map_err(|error| {
        let lower = error.to_lowercase();
        if lower.contains("couldn't find remote ref") || lower.contains("not our ref") || lower.contains("unadvertised") {
            format!("{wanted} was not found in {url}")
        } else if lower.contains("repository not found") || lower.contains("could not read username") || lower.contains("authentication") || lower.contains("does not appear to be a git repository") {
            format!("Repository not found (or it is private): {url}")
        } else {
            format!("Download failed: {error}")
        }
    })?;
    if let Some(subdir) = subdir {
        git(&["sparse-checkout", "set", "--no-cone", &format!("/{subdir}/")], Some(dir)).await.map_err(|error| format!("git sparse-checkout failed: {error}"))?;
    }
    git(&["checkout", "-q", "--detach", "FETCH_HEAD"], Some(dir)).await.map_err(|error| format!("Checkout failed: {error}"))?;
    // Symlinks are refused whatever the platform would have made of them.
    let listing = git(&["ls-files", "-s", "-z"], Some(dir)).await.map_err(|error| format!("git ls-files failed: {error}"))?;
    for record in listing.split('\0').filter(|record| !record.is_empty()) {
        let Some((meta, path)) = record.split_once('\t') else { continue };
        if let Some(subdir) = subdir {
            if !path.starts_with(&format!("{subdir}/")) {
                continue;
            }
        }
        if meta.starts_with("120000") {
            return Err(format!("{path} is a symbolic link; plugins with symlinks are not installed"));
        }
        if meta.starts_with("160000") {
            warnings.push(format!("{path} is a git submodule and was not installed"));
        }
    }
    Ok(git(&["rev-parse", "HEAD"], Some(dir)).await?.trim().to_string())
}

#[derive(Debug, Default)]
struct Scan {
    /// Relative paths (forward slashes) and sizes, sorted.
    files: Vec<(String, u64)>,
    bytes: u64,
    /// Changes when a file is added, removed, resized or modified: the paths,
    /// sizes and modified times combined in any order. Only used to know when
    /// a cached digest must be computed again.
    stamp: u64,
}

/// Walk a folder: no links, inside the limits. `__pycache__` folders are left
/// out: Python writes them next to a plugin's own scripts when they run.
fn scan_tree(root: &Path) -> Result<Scan, String> {
    let mut scan = Scan::default();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let entries = std::fs::read_dir(&dir).map_err(|error| format!("Cannot read {}: {error}", dir.display()))?;
        for entry in entries {
            let entry = entry.map_err(|error| error.to_string())?;
            let path = entry.path();
            let meta = std::fs::symlink_metadata(&path).map_err(|error| error.to_string())?;
            let relative = path.strip_prefix(root).unwrap_or(&path).to_string_lossy().replace('\\', "/");
            if meta.file_type().is_symlink() {
                return Err(format!("{relative} is a link; plugins with links are not installed"));
            }
            if meta.is_dir() {
                if entry.file_name() != "__pycache__" {
                    stack.push(path);
                }
            } else if meta.is_file() {
                if meta.len() > MAX_FILE_BYTES {
                    return Err(format!("{relative} is larger than {} MB", MAX_FILE_BYTES / 1024 / 1024));
                }
                scan.bytes += meta.len();
                let mut hasher = std::collections::hash_map::DefaultHasher::new();
                relative.hash(&mut hasher);
                meta.len().hash(&mut hasher);
                meta.modified().ok().and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok()).map(|age| age.as_nanos()).hash(&mut hasher);
                scan.stamp = scan.stamp.wrapping_add(hasher.finish());
                scan.files.push((relative, meta.len()));
                if scan.files.len() > MAX_FILES {
                    return Err(format!("More than {MAX_FILES} files; is this the right folder?"));
                }
                if scan.bytes > MAX_TOTAL_BYTES {
                    return Err(format!("Larger than {} MB; is this the right folder?", MAX_TOTAL_BYTES / 1024 / 1024));
                }
            }
        }
    }
    scan.files.sort();
    Ok(scan)
}

/// Copy a folder from disk, skipping `.git`, with the same rules as `scan_tree`.
fn copy_tree(from: &Path, to: &Path) -> Result<(), String> {
    let mut count = 0usize;
    let mut bytes = 0u64;
    let mut stack = vec![(from.to_path_buf(), to.to_path_buf())];
    while let Some((source, target)) = stack.pop() {
        std::fs::create_dir_all(&target).map_err(|error| format!("Cannot create {}: {error}", target.display()))?;
        for entry in std::fs::read_dir(&source).map_err(|error| format!("Cannot read {}: {error}", source.display()))? {
            let entry = entry.map_err(|error| error.to_string())?;
            let path = entry.path();
            if entry.file_name() == ".git" {
                continue;
            }
            let meta = std::fs::symlink_metadata(&path).map_err(|error| error.to_string())?;
            let relative = path.strip_prefix(from).unwrap_or(&path).to_string_lossy().replace('\\', "/");
            if meta.file_type().is_symlink() {
                return Err(format!("{relative} is a link; plugins with links are not installed"));
            }
            if meta.is_dir() {
                stack.push((path, target.join(entry.file_name())));
            } else if meta.is_file() {
                count += 1;
                bytes += meta.len();
                if meta.len() > MAX_FILE_BYTES || count > MAX_FILES || bytes > MAX_TOTAL_BYTES {
                    return Err(format!("{} is too large to install as a plugin (at {relative})", from.display()));
                }
                std::fs::copy(&path, target.join(entry.file_name())).map_err(|error| format!("Cannot copy {relative}: {error}"))?;
            }
        }
    }
    Ok(())
}

/// SHA-256 over a plugin folder: for each file, sorted by its `/`-separated
/// path (UTF-8 bytes), the path, a 0 byte, its size as a little-endian u64, then
/// its bytes. `pluginDigest` in `src/server/integrations.ts` must match.
pub fn folder_digest(root: &Path) -> Result<String, String> {
    let scan = scan_tree(root)?;
    digest_tree(root, &scan)
}

/// Whether a plugin folder, as it is now, has hooks, servers or programs.
fn live_runs_code(root: &Path) -> bool {
    let Ok(manifest) = read_json(&root.join(".claude-plugin").join("plugin.json")) else { return true };
    claude_contents(root, &manifest, &mut Vec::new()).map_or(true, |contents| contents.runs_code())
}

fn digest_tree(root: &Path, scan: &Scan) -> Result<String, String> {
    let mut hasher = Sha256::new();
    for (relative, size) in &scan.files {
        let data = std::fs::read(root.join(relative)).map_err(|error| format!("Cannot read {relative}: {error}"))?;
        hasher.update(relative.as_bytes());
        hasher.update([0]);
        hasher.update(size.to_le_bytes());
        hasher.update(&data);
    }
    Ok(hasher.finalize().iter().map(|byte| format!("{byte:02x}")).collect())
}

// ---------------------------------------------------------------------------
// What a plugin contains
// ---------------------------------------------------------------------------

struct Detected {
    name: String,
    description: String,
    version: Option<String>,
    format: PluginFormat,
    contents: PluginContents,
    warnings: Vec<String>,
}

fn read_json(path: &Path) -> Result<serde_json::Value, String> {
    let meta = std::fs::metadata(path).map_err(|_| format!("{} not found", path.display()))?;
    if meta.len() > MAX_MANIFEST_BYTES {
        return Err(format!("{} is too large", path.display()));
    }
    let text = std::fs::read_to_string(path).map_err(|error| format!("Cannot read {}: {error}", path.display()))?;
    serde_json::from_str(text.trim_start_matches('\u{feff}')).map_err(|error| format!("{} is not valid JSON: {error}", path.display()))
}

/// `name:` and `description:` from a SKILL.md front matter.
fn skill_front_matter(path: &Path) -> (Option<String>, Option<String>) {
    let text = std::fs::read_to_string(path).unwrap_or_default();
    let mut lines = text.lines();
    if lines.next().map(str::trim) != Some("---") {
        return (None, None);
    }
    let (mut name, mut description) = (None, None);
    for line in lines {
        let line = line.trim();
        if line == "---" {
            break;
        }
        if let Some(value) = line.strip_prefix("name:") {
            name = Some(value.trim().trim_matches(['"', '\'']).to_string());
        } else if let Some(value) = line.strip_prefix("description:") {
            description = Some(value.trim().trim_matches(['"', '\'']).to_string());
        }
    }
    (name, description)
}

fn write_manifest(root: &Path, name: &str, description: &str, version: Option<&str>) -> Result<(), String> {
    let mut manifest = serde_json::json!({ "name": name, "description": description });
    if let Some(version) = version {
        manifest["version"] = serde_json::Value::String(version.to_string());
    }
    let dir = root.join(".claude-plugin");
    std::fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    std::fs::write(dir.join("plugin.json"), serde_json::to_vec_pretty(&manifest).unwrap_or_default()).map_err(|error| error.to_string())
}

/// Work out the format, add a Claude manifest when there is none, and list
/// the contents. Returns the folder to install (a single skill is wrapped).
fn prepare(content: &Path, staging: &Path, fallback: &str) -> Result<(PathBuf, Detected), String> {
    let mut warnings = Vec::new();
    let claude = content.join(".claude-plugin").join("plugin.json");
    if claude.is_file() {
        let manifest = read_json(&claude)?;
        let name = manifest.get("name").and_then(|value| value.as_str()).unwrap_or_default().trim().to_string();
        if !valid_name(&name) {
            return Err(format!("The plugin's name {name:?} is not usable as a folder name"));
        }
        let contents = claude_contents(content, &manifest, &mut warnings)?;
        return Ok((
            content.to_path_buf(),
            Detected {
                description: manifest.get("description").and_then(|value| value.as_str()).unwrap_or_default().to_string(),
                version: manifest.get("version").and_then(|value| value.as_str()).map(str::to_string),
                name,
                format: PluginFormat::Claude,
                contents,
                warnings,
            },
        ));
    }
    let marketplace = content.join(".claude-plugin").join("marketplace.json");
    if marketplace.is_file() {
        let manifest = read_json(&marketplace)?;
        let entries: Vec<String> = manifest
            .get("plugins")
            .and_then(|value| value.as_array())
            .map(|plugins| {
                plugins
                    .iter()
                    .filter_map(|plugin| {
                        let name = plugin.get("name")?.as_str()?;
                        let source = plugin.get("source").and_then(|value| value.as_str()).map(|source| source.trim_start_matches("./").to_string());
                        Some(match source {
                            Some(path) => format!("{name} (folder {path})"),
                            None => name.to_string(),
                        })
                    })
                    .take(30)
                    .collect()
            })
            .unwrap_or_default();
        return Err(format!(
            "This is a plugin marketplace, not a plugin. Install one of its plugins by adding its folder to the source, e.g. owner/repo/plugins/<name>. It lists: {}",
            if entries.is_empty() { "no plugins".into() } else { entries.join(", ") }
        ));
    }
    let codex = content.join(".codex-plugin").join("plugin.json");
    if codex.is_file() {
        let manifest = read_json(&codex)?;
        let name = manifest.get("name").and_then(|value| value.as_str()).map(slug).unwrap_or_else(|| slug(fallback));
        let description = manifest.get("description").and_then(|value| value.as_str()).unwrap_or_default().to_string();
        let version = manifest.get("version").and_then(|value| value.as_str()).map(str::to_string);
        write_manifest(content, &name, &description, version.as_deref())?;
        let generated = read_json(&content.join(".claude-plugin").join("plugin.json"))?;
        let contents = claude_contents(content, &generated, &mut warnings)?;
        return Ok((content.to_path_buf(), Detected { name, description, version, format: PluginFormat::Codex, contents, warnings }));
    }
    if content.join("SKILL.md").is_file() {
        // One skill: becomes skills/<name>/ inside a generated plugin.
        let (skill_name, description) = skill_front_matter(&content.join("SKILL.md"));
        let name = slug(skill_name.as_deref().unwrap_or(fallback));
        let wrapped = staging.join("wrapped");
        let skills = wrapped.join("skills");
        std::fs::create_dir_all(&skills).map_err(|error| error.to_string())?;
        std::fs::rename(content, skills.join(&name)).map_err(|error| format!("Cannot wrap the skill: {error}"))?;
        let description = description.unwrap_or_else(|| format!("The {name} skill"));
        write_manifest(&wrapped, &name, &description, None)?;
        let manifest = read_json(&wrapped.join(".claude-plugin").join("plugin.json"))?;
        let contents = claude_contents(&wrapped, &manifest, &mut warnings)?;
        return Ok((wrapped, Detected { name, description, version: None, format: PluginFormat::Skills, contents, warnings }));
    }
    let has_skills = std::fs::read_dir(content.join("skills")).ok().is_some_and(|entries| entries.flatten().any(|entry| entry.path().join("SKILL.md").is_file()));
    if has_skills {
        let name = slug(fallback);
        let description = format!("Skills from {fallback}");
        write_manifest(content, &name, &description, None)?;
        let manifest = read_json(&content.join(".claude-plugin").join("plugin.json"))?;
        let contents = claude_contents(content, &manifest, &mut warnings)?;
        return Ok((content.to_path_buf(), Detected { name, description, version: None, format: PluginFormat::Skills, contents, warnings }));
    }
    Err("No plugin here: expected .claude-plugin/plugin.json, a SKILL.md, or skills/<name>/SKILL.md folders".into())
}

/// Paths a manifest field points at (a string or an array of strings), inside the plugin.
fn manifest_paths(root: &Path, value: Option<&serde_json::Value>) -> Vec<PathBuf> {
    let list: Vec<&str> = match value {
        Some(serde_json::Value::String(path)) => vec![path.as_str()],
        Some(serde_json::Value::Array(items)) => items.iter().filter_map(|item| item.as_str()).collect(),
        _ => Vec::new(),
    };
    list.into_iter()
        .filter_map(|path| {
            let relative = path.trim_start_matches("./").replace('\\', "/");
            let inside = Path::new(&relative).components().all(|part| matches!(part, Component::Normal(_)));
            inside.then(|| root.join(relative))
        })
        .collect()
}

fn relative(root: &Path, path: &Path) -> String {
    path.strip_prefix(root).unwrap_or(path).to_string_lossy().replace('\\', "/")
}

/// `.md` files under a folder (or the file itself).
fn markdown_under(root: &Path, start: &Path, out: &mut BTreeSet<String>) {
    if start.is_file() {
        if start.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("md")) {
            out.insert(relative(root, start));
        }
        return;
    }
    let mut stack = vec![start.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                stack.push(path);
            } else if path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("md")) {
                out.insert(relative(root, &path));
            }
        }
    }
}

fn hook_lines(value: &serde_json::Value, out: &mut Vec<String>) {
    // `{ "hooks": { "Event": [ { "matcher": "...", "hooks": [ { "type": "command", "command": "..." } ] } ] } }`
    let events = value.get("hooks").filter(|inner| inner.is_object()).unwrap_or(value);
    let Some(events) = events.as_object() else { return };
    for (event, groups) in events {
        for group in groups.as_array().into_iter().flatten() {
            let matcher = group.get("matcher").and_then(|value| value.as_str()).filter(|value| !value.is_empty());
            for hook in group.get("hooks").and_then(|value| value.as_array()).into_iter().flatten() {
                let what = hook
                    .get("command")
                    .and_then(|value| value.as_str())
                    .map(str::to_string)
                    .or_else(|| hook.get("type").and_then(|value| value.as_str()).map(|kind| format!("{kind} hook")))
                    .unwrap_or_else(|| "hook".into());
                out.push(match matcher {
                    Some(matcher) => format!("{event} ({matcher}): {what}"),
                    None => format!("{event}: {what}"),
                });
            }
        }
    }
}

fn server_lines(value: &serde_json::Value, key: &str, out: &mut Vec<String>) {
    let servers = value.get(key).filter(|inner| inner.is_object()).unwrap_or(value);
    let Some(servers) = servers.as_object() else { return };
    for (name, server) in servers {
        let command = server.get("command").and_then(|value| value.as_str());
        let args: Vec<&str> = server.get("args").and_then(|value| value.as_array()).map(|args| args.iter().filter_map(|arg| arg.as_str()).collect()).unwrap_or_default();
        let url = server.get("url").and_then(|value| value.as_str());
        out.push(match (command, url) {
            (Some(command), _) => format!("{name}: {} {}", command, args.join(" ")).trim_end().to_string(),
            (None, Some(url)) => format!("{name}: {url}"),
            _ => name.clone(),
        });
    }
}

fn claude_contents(root: &Path, manifest: &serde_json::Value, warnings: &mut Vec<String>) -> Result<PluginContents, String> {
    let mut contents = PluginContents::default();

    let mut skill_roots = vec![root.join("skills")];
    skill_roots.extend(manifest_paths(root, manifest.get("skills")));
    let mut skills = BTreeSet::new();
    for start in skill_roots {
        if start.join("SKILL.md").is_file() {
            skills.insert(relative(root, &start));
        } else if let Ok(entries) = std::fs::read_dir(&start) {
            for entry in entries.flatten() {
                if entry.path().join("SKILL.md").is_file() {
                    skills.insert(relative(root, &entry.path()));
                }
            }
        }
    }
    contents.skills = skills.into_iter().collect();

    for (field, default, list) in [("commands", "commands", &mut contents.commands), ("agents", "agents", &mut contents.agents), ("outputStyles", "output-styles", &mut contents.output_styles)] {
        let mut found = BTreeSet::new();
        markdown_under(root, &root.join(default), &mut found);
        for path in manifest_paths(root, manifest.get(field)) {
            markdown_under(root, &path, &mut found);
        }
        *list = found.into_iter().collect();
    }

    // Hooks: hooks/hooks.json, or the manifest (a path or inline).
    let mut hook_sources = Vec::new();
    if root.join("hooks").join("hooks.json").is_file() {
        hook_sources.push(read_json(&root.join("hooks").join("hooks.json"))?);
    }
    match manifest.get("hooks") {
        Some(inline @ serde_json::Value::Object(_)) => hook_sources.push(inline.clone()),
        Some(other) => {
            for path in manifest_paths(root, Some(other)) {
                hook_sources.push(read_json(&path)?);
            }
        }
        None => {}
    }
    for source in &hook_sources {
        hook_lines(source, &mut contents.hooks);
    }
    if !hook_sources.is_empty() && contents.hooks.is_empty() {
        contents.hooks.push("hooks (unrecognised format)".into());
    }

    for (file, field, list) in [(".mcp.json", "mcpServers", &mut contents.mcp_servers), (".lsp.json", "lspServers", &mut contents.lsp_servers)] {
        let mut sources = Vec::new();
        if root.join(file).is_file() {
            sources.push(read_json(&root.join(file))?);
        }
        match manifest.get(field) {
            Some(inline @ serde_json::Value::Object(_)) => sources.push(inline.clone()),
            Some(other) => {
                for path in manifest_paths(root, Some(other)) {
                    sources.push(read_json(&path)?);
                }
            }
            None => {}
        }
        for source in &sources {
            server_lines(source, field, list);
        }
        if !sources.is_empty() && list.is_empty() {
            list.push(format!("{field} (unrecognised format)"));
        }
    }

    // Other fields Claude Code runs on its own.
    for field in ["monitors", "modules", "workflows", "wasm"] {
        if manifest.get(field).is_some() {
            contents.other_code.push(format!("{field} (plugin.json)"));
        }
    }
    if let Ok(entries) = std::fs::read_dir(root.join("bin")) {
        for entry in entries.flatten() {
            if entry.path().is_file() {
                contents.other_code.push(format!("bin/{}", entry.file_name().to_string_lossy()));
            }
        }
    }

    const SCRIPT_EXTENSIONS: [&str; 16] = ["sh", "bash", "ps1", "bat", "cmd", "exe", "js", "mjs", "cjs", "ts", "py", "rb", "pl", "dll", "so", "dylib"];
    let scan = scan_tree(root)?;
    contents.scripts = scan
        .files
        .iter()
        .map(|(path, _)| path)
        .filter(|path| !path.starts_with("bin/"))
        .filter(|path| Path::new(path).extension().and_then(|ext| ext.to_str()).is_some_and(|ext| SCRIPT_EXTENSIONS.contains(&ext.to_ascii_lowercase().as_str())))
        .take(200)
        .cloned()
        .collect();
    if contents.skills.is_empty() && contents.commands.is_empty() && contents.agents.is_empty() && contents.output_styles.is_empty() && !contents.runs_code() {
        warnings.push("No skills, commands, agents or servers were found in this plugin".into());
    }
    Ok(contents)
}

/// What `claude plugin validate --json` reports, when Claude Code is installed.
struct ValidateReport {
    success: bool,
    errors: Vec<String>,
    provides: BTreeMap<String, Vec<String>>,
}

impl ValidateReport {
    fn merge_into(self, contents: &mut PluginContents) -> Result<(), String> {
        if !self.success {
            return Err(format!("Claude Code rejects this plugin: {}", if self.errors.is_empty() { "invalid manifest".into() } else { self.errors.join("; ") }));
        }
        let add = |list: &mut Vec<String>, items: &[String]| {
            if list.is_empty() && !items.is_empty() {
                list.extend(items.iter().cloned());
            }
        };
        let get = |key: &str| self.provides.get(key).cloned().unwrap_or_default();
        add(&mut contents.hooks, &get("hooks"));
        add(&mut contents.mcp_servers, &get("mcpServers"));
        add(&mut contents.lsp_servers, &get("lspServers"));
        // Anything else that runs by itself, including kinds Alisa does not know yet.
        let known_instructions = ["skills", "commands", "agents", "outputStyles", "themes", "hooks", "mcpServers", "lspServers"];
        for (kind, items) in &self.provides {
            if known_instructions.contains(&kind.as_str()) || items.is_empty() {
                continue;
            }
            for item in items {
                let line = format!("{kind}: {item}");
                if !contents.other_code.contains(&line) {
                    contents.other_code.push(line);
                }
            }
        }
        Ok(())
    }
}

async fn claude_validate(root: &Path) -> Option<ValidateReport> {
    if !crate::terminal::on_path("claude") {
        return None;
    }
    let mut command = tokio::process::Command::new("claude");
    command.args(["plugin", "validate", "--json"]).arg(root).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::null()).kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x0800_0000);
    let output = tokio::time::timeout(Duration::from_secs(60), command.output()).await.ok()?.ok()?;
    let report: serde_json::Value = serde_json::from_slice(&output.stdout).ok()?;
    let success = report.get("success").and_then(|value| value.as_bool()).unwrap_or(false);
    let errors = report
        .pointer("/manifest/errors")
        .and_then(|value| value.as_array())
        .map(|errors| errors.iter().filter_map(|error| error.get("message").and_then(|message| message.as_str()).map(str::to_string)).collect())
        .unwrap_or_default();
    let mut provides = BTreeMap::new();
    if let Some(map) = report.get("provides").and_then(|value| value.as_object()) {
        for (kind, items) in map {
            let list: Vec<String> = items
                .as_array()
                .map(|items| items.iter().map(|item| item.as_str().map(str::to_string).unwrap_or_else(|| item.to_string())).collect())
                .unwrap_or_default();
            provides.insert(kind.clone(), list);
        }
    }
    Some(ValidateReport { success, errors, provides })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sources_are_parsed_strictly() {
        assert_eq!(
            parse_source("anthropics/skills/skills/pdf@c82f95bc").unwrap(),
            Source::Git { url: "https://github.com/anthropics/skills.git".into(), reference: Some("c82f95bc".into()), subdir: Some("skills/pdf".into()) }
        );
        assert_eq!(
            parse_source("https://github.com/anthropics/claude-plugins-official/tree/main/plugins/code-review").unwrap(),
            Source::Git { url: "https://github.com/anthropics/claude-plugins-official.git".into(), reference: Some("main".into()), subdir: Some("plugins/code-review".into()) }
        );
        assert_eq!(parse_source("owner/repo").unwrap(), Source::Git { url: "https://github.com/owner/repo.git".into(), reference: None, subdir: None });
        for bad in ["", "repo", "owner/../x", "owner/repo@--upload-pack=x", "owner/repo@a..b", "git@github.com:o/r.git", "ssh://host/r", "http://example.com/r.git", "owner/repo/a b", "C:relative"] {
            assert!(parse_source(bad).is_err(), "{bad} should be refused");
        }
    }

    #[test]
    fn names_and_slugs() {
        assert!(valid_name("code-review") && valid_name("pdf") && !valid_name("..") && !valid_name("a/b") && !valid_name("con") && !valid_name(".hidden"));
        assert_eq!(slug("My Skill_Name!"), "my-skill-name");
        assert_eq!(slug("!!!"), "plugin");
    }

    #[test]
    fn hooks_and_servers_are_listed() {
        let mut hooks = Vec::new();
        hook_lines(&serde_json::json!({ "hooks": { "PreToolUse": [{ "matcher": "Edit", "hooks": [{ "type": "command", "command": "python3 check.py" }] }], "Stop": [{ "hooks": [{ "type": "prompt" }] }] } }), &mut hooks);
        assert_eq!(hooks, vec!["PreToolUse (Edit): python3 check.py", "Stop: prompt hook"]);
        let mut servers = Vec::new();
        server_lines(&serde_json::json!({ "mcpServers": { "db": { "command": "npx", "args": ["-y", "db-mcp"] }, "web": { "url": "https://x" } } }), "mcpServers", &mut servers);
        assert_eq!(servers, vec!["db: npx -y db-mcp", "web: https://x"]);
    }

    #[test]
    fn the_catalog_is_pinned_and_well_formed() {
        for entry in catalog() {
            assert!(valid_name(entry.name), "{}", entry.name);
            let Source::Git { reference: Some(reference), subdir: Some(subdir), .. } = parse_source(&entry.source).unwrap() else { panic!("{} is not pinned", entry.source) };
            assert_eq!(reference.len(), 40, "{} must be pinned to a commit", entry.name);
            assert!(subdir.ends_with(entry.name), "{} installs from {subdir}", entry.name);
        }
    }

    #[test]
    fn bundled_plugins_are_pinned_to_reviewed_commits() {
        let list = bundled();
        assert_eq!(list.iter().map(|entry| entry.name.as_str()).collect::<Vec<_>>(), ["superpowers", "caveman", "ponytail"]);
        for entry in list {
            assert!(valid_name(&entry.name), "{}", entry.name);
            let Source::Git { url, reference: Some(reference), subdir: None } = parse_source(&entry.source).unwrap() else { panic!("{} is not a pinned repository", entry.source) };
            assert!(url.starts_with("https://github.com/"), "{url}");
            assert!(reference.len() == 40 && reference.chars().all(|c| c.is_ascii_hexdigit()), "{} must be pinned to a commit", entry.name);
            assert!(entry.always_skill.starts_with("skills/") && valid_subdir(&entry.always_skill), "{}", entry.always_skill);
            assert!(entry.homepage.starts_with("https://github.com/"));
        }
    }
}
