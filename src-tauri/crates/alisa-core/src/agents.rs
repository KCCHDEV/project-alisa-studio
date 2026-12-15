//! The coding agents a terminal tab can start, how each is installed, and the
//! launch options (permission modes…) the UI may ask for.
//!
//! Everything the UI can make a shell run comes from here, keyed by id: a
//! request names an agent, an install or an option, never a command line or a
//! flag. Install commands are the ones each vendor's own docs give (npm
//! packages are the vendor's own scope); an agent without a confirmed command
//! for this OS shows its docs instead. Options are only flags the agent's docs
//! or `--help` list for its interactive command.

use serde::Serialize;

/// One launch option: a permission mode or a session choice.
#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentOption {
    pub id: &'static str,
    /// At most one option per group, e.g. one permission `mode`.
    pub group: &'static str,
    pub label: &'static str,
    pub hint: &'static str,
    /// Added to the agent's command line, before a task.
    pub args: &'static [&'static str],
    /// Lets the agent act without asking: shown with a warning.
    pub danger: bool,
}

#[derive(Debug, Clone, Copy)]
pub struct AgentSpec {
    pub id: &'static str,
    pub label: &'static str,
    pub vendor: &'static str,
    /// The program typed into the shell, and looked for on PATH.
    pub command: &'static str,
    pub docs: &'static str,
    pub install_windows: Option<&'static str>,
    pub install_unix: Option<&'static str>,
    /// The program the install command runs (`npm`, `uv`, `python`), when it
    /// needs one the machine may not have.
    pub install_needs: Option<&'static str>,
    pub options: &'static [AgentOption],
}

impl AgentSpec {
    /// The install command for the OS Alisa runs on.
    pub fn install_command(&self) -> Option<&'static str> {
        if cfg!(windows) {
            self.install_windows
        } else {
            self.install_unix
        }
    }
}

const fn opt(id: &'static str, group: &'static str, label: &'static str, hint: &'static str, args: &'static [&'static str], danger: bool) -> AgentOption {
    AgentOption { id, group, label, hint, args, danger }
}

const fn npm(command: &'static str) -> (Option<&'static str>, Option<&'static str>, Option<&'static str>) {
    (Some(command), Some(command), Some("npm"))
}

macro_rules! agent {
    ($id:expr, $label:expr, $vendor:expr, $command:expr, $docs:expr, $install:expr, $options:expr) => {{
        let (install_windows, install_unix, install_needs) = $install;
        AgentSpec { id: $id, label: $label, vendor: $vendor, command: $command, docs: $docs, install_windows, install_unix, install_needs, options: $options }
    }};
}

// `claude --help`: --permission-mode (acceptEdits, auto, bypassPermissions,
// manual, dontAsk, plan), --dangerously-skip-permissions, --continue.
const CLAUDE_OPTIONS: &[AgentOption] = &[
    opt("accept-edits", "mode", "Accept edits", "Edits files without asking; still asks before other actions", &["--permission-mode", "acceptEdits"], false),
    opt("plan", "mode", "Plan mode", "Reads and plans; changes nothing until you approve the plan", &["--permission-mode", "plan"], false),
    opt("auto", "mode", "Auto mode", "Claude Code's auto permission mode", &["--permission-mode", "auto"], false),
    opt("bypass", "mode", "Bypass permissions", "Runs every tool without asking (--dangerously-skip-permissions)", &["--dangerously-skip-permissions"], true),
    opt("continue", "session", "Continue last chat", "Reopens the most recent conversation in this folder", &["--continue"], false),
];

// developers.openai.com/codex/cli/reference
const CODEX_OPTIONS: &[AgentOption] = &[
    opt("full-auto", "mode", "Full auto", "Works in this folder, asks only when it needs more (--full-auto)", &["--full-auto"], false),
    opt("read-only", "mode", "Read only", "Can read files and answer, not change them", &["--sandbox", "read-only"], false),
    opt("bypass", "mode", "Bypass approvals and sandbox", "No sandbox and no approvals (--dangerously-bypass-approvals-and-sandbox)", &["--dangerously-bypass-approvals-and-sandbox"], true),
];

// geminicli.com: --approval-mode default | auto_edit | plan | yolo
const GEMINI_OPTIONS: &[AgentOption] = &[
    opt("auto-edit", "mode", "Auto edit", "Approves file edits, asks before other tools", &["--approval-mode", "auto_edit"], false),
    opt("plan", "mode", "Plan mode", "Read only: plans without changing anything", &["--approval-mode", "plan"], false),
    opt("yolo", "mode", "YOLO", "Approves every tool call", &["--approval-mode", "yolo"], true),
];

// qwenlm.github.io/qwen-code-docs: --approval-mode plan | default | auto-edit | yolo
const QWEN_OPTIONS: &[AgentOption] = &[
    opt("auto-edit", "mode", "Auto edit", "Approves file edits, asks before other tools", &["--approval-mode", "auto-edit"], false),
    opt("plan", "mode", "Plan mode", "Read only: plans without changing anything", &["--approval-mode", "plan"], false),
    opt("yolo", "mode", "YOLO", "Approves every tool call", &["--approval-mode", "yolo"], true),
];

// cursor.com/docs/cli/reference/parameters: --plan, -f/--force
const CURSOR_OPTIONS: &[AgentOption] = &[
    opt("plan", "mode", "Plan mode", "Starts in plan mode", &["--plan"], false),
    opt("force", "mode", "Run everything", "Runs commands unless they are explicitly denied (--force)", &["--force"], true),
];

// docs.github.com Copilot CLI: --allow-all (alias --yolo)
const COPILOT_OPTIONS: &[AgentOption] = &[opt("allow-all", "mode", "Allow all", "Every tool, path and URL without asking (--allow-all)", &["--allow-all"], true)];

// crush root command: -y/--yolo
const CRUSH_OPTIONS: &[AgentOption] = &[opt("yolo", "mode", "YOLO", "Accepts every permission request (--yolo)", &["--yolo"], true)];

// aider.chat options: --yes-always
const AIDER_OPTIONS: &[AgentOption] = &[opt("yes-always", "mode", "Yes to everything", "Answers yes to every confirmation (--yes-always)", &["--yes-always"], true)];

/// Today's coding agent CLIs, roughly by how widely they are used.
pub const CATALOG: &[AgentSpec] = &[
    agent!(
        "claude",
        "Claude Code",
        "Anthropic",
        "claude",
        "https://code.claude.com/docs/en/setup",
        (Some("irm https://claude.ai/install.ps1 | iex"), Some("curl -fsSL https://claude.ai/install.sh | bash"), None::<&str>),
        CLAUDE_OPTIONS
    ),
    agent!("codex", "Codex", "OpenAI", "codex", "https://developers.openai.com/codex/cli", npm("npm install -g @openai/codex"), CODEX_OPTIONS),
    agent!("gemini", "Gemini CLI", "Google", "gemini", "https://geminicli.com/docs/", npm("npm install -g @google/gemini-cli"), GEMINI_OPTIONS),
    agent!("copilot", "Copilot CLI", "GitHub", "copilot", "https://docs.github.com/en/copilot/how-tos/copilot-cli", npm("npm install -g @github/copilot"), COPILOT_OPTIONS),
    agent!(
        "cursor-agent",
        "Cursor Agent",
        "Cursor",
        "cursor-agent",
        "https://cursor.com/docs/cli/installation",
        (Some("irm 'https://cursor.com/install?win32=true' | iex"), Some("curl https://cursor.com/install -fsS | bash"), None::<&str>),
        CURSOR_OPTIONS
    ),
    agent!("opencode", "OpenCode", "opencode", "opencode", "https://opencode.ai/docs/", npm("npm install -g opencode-ai"), &[]),
    agent!("amp", "Amp", "Amp", "amp", "https://ampcode.com/manual", npm("npm install -g @sourcegraph/amp"), &[]),
    agent!("qwen", "Qwen Code", "Alibaba Qwen", "qwen", "https://qwenlm.github.io/qwen-code-docs/", npm("npm install -g @qwen-code/qwen-code"), QWEN_OPTIONS),
    agent!("droid", "Droid", "Factory", "droid", "https://www.npmjs.com/package/@factory/cli", npm("npm install -g @factory/cli"), &[]),
    agent!("kimi", "Kimi Code", "Moonshot AI", "kimi", "https://www.kimi.com/code/docs/en/kimi-cli/guides/getting-started.html", npm("npm install -g @moonshot-ai/kimi-code"), &[]),
    agent!("crush", "Crush", "Charm", "crush", "https://github.com/charmbracelet/crush", npm("npm install -g @charmland/crush"), CRUSH_OPTIONS),
    agent!("cline", "Cline", "Cline", "cline", "https://www.npmjs.com/package/cline", npm("npm install -g cline"), &[]),
    agent!("auggie", "Auggie", "Augment Code", "auggie", "https://www.npmjs.com/package/@augmentcode/auggie", npm("npm install -g @augmentcode/auggie"), &[]),
    agent!("kilocode", "Kilo Code", "Kilo", "kilocode", "https://www.npmjs.com/package/@kilocode/cli", npm("npm install -g @kilocode/cli"), &[]),
    agent!("junie", "Junie", "JetBrains", "junie", "https://junie.jetbrains.com/docs/junie-cli.html", npm("npm install -g @jetbrains/junie"), &[]),
    agent!("qoder", "Qoder CLI", "Qoder", "qodercli", "https://www.npmjs.com/package/@qoder-ai/qodercli", npm("npm install -g @qoder-ai/qodercli"), &[]),
    agent!("codebuddy", "CodeBuddy Code", "Tencent", "codebuddy", "https://www.npmjs.com/package/@tencent-ai/codebuddy-code", npm("npm install -g @tencent-ai/codebuddy-code"), &[]),
    agent!("iflow", "iFlow CLI", "iFlow", "iflow", "https://www.npmjs.com/package/@iflow-ai/iflow-cli", npm("npm install -g @iflow-ai/iflow-cli"), &[]),
    agent!("continue", "Continue CLI", "Continue", "cn", "https://www.npmjs.com/package/@continuedev/cli", npm("npm install -g @continuedev/cli"), &[]),
    agent!(
        "aider",
        "Aider",
        "Aider",
        "aider",
        "https://aider.chat/docs/install.html",
        (Some("python -m pip install aider-install; aider-install"), Some("python3 -m pip install aider-install && aider-install"), Some(if cfg!(windows) { "python" } else { "python3" })),
        AIDER_OPTIONS
    ),
    agent!("vibe", "Mistral Vibe", "Mistral AI", "vibe", "https://docs.mistral.ai/mistral-vibe/terminal", (Some("uv tool install mistral-vibe"), Some("uv tool install mistral-vibe"), Some("uv")), &[]),
    // Goose's installer differs by OS and moved repositories; its docs say how.
    agent!("goose", "Goose", "Block", "goose", "https://github.com/block/goose", (None::<&str>, None::<&str>, None::<&str>), &[]),
];

pub fn find(id: &str) -> Option<&'static AgentSpec> {
    CATALOG.iter().find(|agent| agent.id == id)
}

/// Arguments for the chosen options, in the catalog's order. Unknown options
/// and two choices from one group are refused.
pub fn option_args(agent: &str, chosen: &[String]) -> Result<Vec<String>, String> {
    let spec = find(agent).ok_or_else(|| format!("Unknown agent: {agent}"))?;
    let mut groups: Vec<&str> = Vec::new();
    for id in chosen {
        let option = spec.options.iter().find(|option| option.id == id).ok_or_else(|| format!("{} has no option {id}", spec.label))?;
        if groups.contains(&option.group) {
            return Err(format!("Choose one {} option for {}", option.group, spec.label));
        }
        groups.push(option.group);
    }
    Ok(spec.options.iter().filter(|option| chosen.iter().any(|id| id == option.id)).flat_map(|option| option.args.iter().map(|arg| arg.to_string())).collect())
}

/// What the UI shows for an agent on this machine.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentView {
    pub id: &'static str,
    pub label: &'static str,
    pub vendor: &'static str,
    pub command: &'static str,
    pub docs: &'static str,
    pub installed: bool,
    /// Starts with a first message given on its command line.
    pub takes_task: bool,
    /// What the Install button runs here, if there is a confirmed command.
    pub install: Option<&'static str>,
    /// The program that command needs and the machine lacks (`npm`…).
    pub install_missing: Option<&'static str>,
    pub options: &'static [AgentOption],
}

/// Every agent with whether it is on the terminal's PATH. Looks at the disk.
pub fn views() -> Vec<AgentView> {
    CATALOG
        .iter()
        .map(|spec| {
            let install = spec.install_command();
            AgentView {
                id: spec.id,
                label: spec.label,
                vendor: spec.vendor,
                command: spec.command,
                docs: spec.docs,
                installed: crate::terminal::on_path(spec.command),
                takes_task: crate::worktree_setup::agent_takes_task(spec.id),
                install,
                install_missing: install.and(spec.install_needs).filter(|needs| !crate::terminal::on_path(needs)),
                options: spec.options,
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn ids_and_commands_are_unique_and_plain() {
        let mut ids = HashSet::new();
        let mut commands = HashSet::new();
        for agent in CATALOG {
            assert!(ids.insert(agent.id), "{} listed twice", agent.id);
            assert!(commands.insert(agent.command), "{} shares a command", agent.command);
            assert!(agent.command.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'), "{}", agent.command);
            assert!(agent.docs.starts_with("https://"), "{}", agent.docs);
            let mut option_ids = HashSet::new();
            for option in agent.options {
                assert!(option_ids.insert(option.id), "{} option {} twice", agent.id, option.id);
                assert!(!option.args.is_empty());
                // Flags only: an option never smuggles in a task or a command.
                assert!(option.args[0].starts_with("--"), "{} {}", agent.id, option.id);
            }
        }
        for task_agent in crate::worktree_setup::AGENTS_WITH_TASK {
            assert!(find(task_agent).is_some(), "{task_agent} takes a task but is not in the catalog");
        }
    }

    #[test]
    fn installs_use_the_vendors_own_sources() {
        for agent in CATALOG {
            for command in [agent.install_windows, agent.install_unix].into_iter().flatten() {
                assert!(!command.contains('\n') && !command.contains('\r'), "{command:?}");
                if let Some(package) = command.strip_prefix("npm install -g ") {
                    assert_eq!(agent.install_needs, Some("npm"), "{}", agent.id);
                    assert!(!package.contains(' '), "one package: {command}");
                }
            }
        }
        // The vendor packages, not look-alikes.
        assert_eq!(find("codex").unwrap().install_windows, Some("npm install -g @openai/codex"));
        assert_eq!(find("droid").unwrap().install_unix, Some("npm install -g @factory/cli"));
        assert_eq!(find("kimi").unwrap().install_unix, Some("npm install -g @moonshot-ai/kimi-code"));
        assert_eq!(find("claude").unwrap().install_windows, Some("irm https://claude.ai/install.ps1 | iex"));
        assert!(find("goose").unwrap().install_command().is_none());
    }

    #[test]
    fn options_map_to_their_flags() {
        assert_eq!(option_args("claude", &["bypass".into()]).unwrap(), vec!["--dangerously-skip-permissions"]);
        assert_eq!(option_args("claude", &["continue".into(), "plan".into()]).unwrap(), vec!["--permission-mode", "plan", "--continue"]);
        assert_eq!(option_args("gemini", &["yolo".into()]).unwrap(), vec!["--approval-mode", "yolo"]);
        assert!(option_args("claude", &[]).unwrap().is_empty());
        assert!(option_args("claude", &["plan".into(), "bypass".into()]).unwrap_err().contains("Choose one mode"));
        assert!(option_args("claude", &["--rm".into()]).unwrap_err().contains("no option"));
        assert!(option_args("amp", &["bypass".into()]).is_err());
        assert!(option_args("nope", &[]).is_err());
        assert!(find("claude").unwrap().options.iter().any(|option| option.id == "bypass" && option.danger));
    }
}
