//! What a new agent worktree gets before anyone works in it.
//!
//! * `copy_files`: files git does not carry (`.env`, local config) copied from
//!   the project into every new worktree. The Bun backend does the copying when
//!   it creates a worktree (`copyIntoWorktree` in `src/server/worktree-setup.ts`),
//!   from the list this core publishes in the hand-off; both sides apply the
//!   same pattern rules (`valid_copy_pattern` / `validCopyPattern`).
//! * `setup_command`: typed into a terminal tab of a new worktree (`bun install`).
//! * `run_command`: the worktree's dev server, started on a free `PORT` so
//!   several worktrees can run side by side.
//!
//! Commands are the user's own settings and run in a visible terminal, exactly
//! as if typed there.

use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::net::TcpListener;

pub const MAX_COPY_PATTERNS: usize = 50;
pub const MAX_COMMAND_CHARS: usize = 2000;
/// Longest task handed to an agent on its command line.
pub const MAX_TASK_CHARS: usize = 1500;
pub const DEFAULT_RUN_PORT: u16 = 3000;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct WorktreeSetup {
    /// Paths relative to the project, `*`/`?` allowed in the last part only,
    /// e.g. `.env`, `.env.*`, `config/*.local.json`.
    pub copy_files: Vec<String>,
    pub setup_command: String,
    pub run_command: String,
    /// First port tried for the run command.
    pub run_port: u16,
}

impl Default for WorktreeSetup {
    fn default() -> Self {
        Self { copy_files: Vec::new(), setup_command: String::new(), run_command: String::new(), run_port: DEFAULT_RUN_PORT }
    }
}

impl WorktreeSetup {
    /// Anything to do for a new worktree at all.
    pub fn is_empty(&self) -> bool {
        self.copy_files.is_empty() && self.setup_command.trim().is_empty() && self.run_command.trim().is_empty()
    }
}

/// The same rules as `validCopyPattern` in `src/server/worktree-setup.ts`.
pub fn valid_copy_pattern(pattern: &str) -> bool {
    let pattern = pattern.trim();
    if pattern.is_empty() || pattern.len() > 200 || pattern.chars().any(|c| c.is_control() || "\\:[]{}\"<>|".contains(c)) {
        return false;
    }
    if pattern.starts_with('/') || pattern.starts_with('~') {
        return false;
    }
    let parts: Vec<&str> = pattern.split('/').collect();
    let last = parts.len() - 1;
    parts.iter().enumerate().all(|(index, part)| {
        !part.is_empty()
            && *part != "."
            && *part != ".."
            && !part.eq_ignore_ascii_case(".git")
            && !part.contains("**")
            && (index == last || !part.contains(['*', '?']))
    })
}

pub fn validate(setup: &WorktreeSetup) -> Result<(), String> {
    if setup.copy_files.len() > MAX_COPY_PATTERNS {
        return Err(format!("At most {MAX_COPY_PATTERNS} files or patterns can be copied into worktrees"));
    }
    if let Some(bad) = setup.copy_files.iter().find(|pattern| !valid_copy_pattern(pattern)) {
        return Err(format!(
            "`{bad}` cannot be copied: use a path inside the project such as `.env` or `config/*.local.json` (`*` only in the file name, no `..`, `.git` or drive letters)"
        ));
    }
    for (name, command) in [("Setup", &setup.setup_command), ("Run", &setup.run_command)] {
        if command.chars().count() > MAX_COMMAND_CHARS {
            return Err(format!("The {name} command is longer than {MAX_COMMAND_CHARS} characters"));
        }
        if command.contains(['\n', '\r']) || command.chars().any(|c| c.is_control() && c != '\t') {
            return Err(format!("The {name} command must be one line (join steps with `;` or `&&`)"));
        }
    }
    if setup.run_port < 1024 {
        return Err("The first run port must be 1024 or higher".into());
    }
    Ok(())
}

/// Which script a terminal request asks for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Script {
    Setup,
    Run,
}

impl Script {
    pub fn parse(value: &str) -> Result<Self, String> {
        match value {
            "setup" => Ok(Self::Setup),
            "run" => Ok(Self::Run),
            other => Err(format!("Unknown script: {other}")),
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Setup => "Setup",
            Self::Run => "Run",
        }
    }

    /// The configured command, or why there is none.
    pub fn command(self, setup: &WorktreeSetup) -> Result<String, String> {
        let command = match self {
            Self::Setup => setup.setup_command.trim(),
            Self::Run => setup.run_command.trim(),
        };
        if command.is_empty() {
            return Err(format!("This project has no {} command yet. Add one in Settings → Worktrees.", self.label().to_lowercase()));
        }
        Ok(command.to_string())
    }
}

/// The first port at or above `base` that nothing listens on and that was not
/// just handed to another run, so two worktrees' dev servers don't collide.
pub fn free_port(base: u16, reserved: &HashSet<u16>) -> Option<u16> {
    (base..=base.saturating_add(400)).find(|port| {
        !reserved.contains(port) && TcpListener::bind(("127.0.0.1", *port)).is_ok() && TcpListener::bind(("0.0.0.0", *port)).is_ok()
    })
}

/// Agents that start an interactive session with a first message given as an
/// argument: `claude "task"`, `codex "task"`.
pub const AGENTS_WITH_TASK: [&str; 2] = ["claude", "codex"];

pub fn agent_takes_task(agent: &str) -> bool {
    AGENTS_WITH_TASK.contains(&agent)
}

/// The task as one line an agent can take as an argument. Line breaks become
/// spaces (a shell would run each line), and on Windows double quotes become
/// single ones: Windows PowerShell drops them when it passes arguments on.
pub fn clean_task(task: &str) -> Result<String, String> {
    let mut text = task.split_whitespace().collect::<Vec<_>>().join(" ");
    if cfg!(windows) {
        text = text.replace('"', "'");
        // Agents installed by npm are `.cmd` shims, and cmd.exe reads their
        // arguments again: there `&`, `|`, `<`, `>`, `^` start commands (a task
        // without spaces is not even quoted) and `%NAME%` expands. Changing the
        // text would hand the agent a different task, so refuse it instead.
        if let Some(bad) = text.chars().find(|c| WINDOWS_SHELL_CHARS.contains(*c)) {
            return Err(format!(
                "On Windows a task given to an agent can't contain {bad} (or any of {WINDOWS_SHELL_CHARS_LIST}): the command prompt would read it as a command. Start the agent without the task and paste it in."
            ));
        }
    }
    text.retain(|c| !c.is_control());
    if text.is_empty() {
        return Err("The task is empty".into());
    }
    if text.chars().count() > MAX_TASK_CHARS {
        text = text.chars().take(MAX_TASK_CHARS).collect();
    }
    Ok(text)
}

/// Characters cmd.exe acts on in an agent's arguments (see `clean_task`).
const WINDOWS_SHELL_CHARS: &str = "&|<>^%";
const WINDOWS_SHELL_CHARS_LIST: &str = "& | < > ^ %";

/// Arguments that give `agent` its first task.
pub fn agent_task_args(agent: &str, task: &str) -> Result<Vec<String>, String> {
    if !agent_takes_task(agent) {
        return Err(format!("{agent} cannot be started with a task; paste it into the agent instead"));
    }
    Ok(vec![clean_task(task)?])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn copy_patterns_stay_inside_the_project() {
        for good in [".env", ".env.*", "config/*.local.json", "apps/web/.env.local", "secrets/dev?.key"] {
            assert!(valid_copy_pattern(good), "{good}");
        }
        for bad in ["", "../.env", "/etc/passwd", "C:/x", "a\\b", "*/x.json", "a/**/b", ".git/config", "a/./b", "a//b", "~/.ssh/id", "x[1]", "a\nb"] {
            assert!(!valid_copy_pattern(bad), "{bad:?}");
        }
    }

    #[test]
    fn validates_commands_and_lists() {
        let mut setup = WorktreeSetup { copy_files: vec![".env".into()], setup_command: "bun install".into(), run_command: "bun run dev".into(), run_port: 3000 };
        assert!(validate(&setup).is_ok());
        setup.setup_command = "bun install\nrm -rf /".into();
        assert!(validate(&setup).unwrap_err().contains("one line"));
        setup.setup_command = "bun install && bun run build".into();
        setup.copy_files.push("../outside".into());
        assert!(validate(&setup).unwrap_err().contains("../outside"));
        setup.copy_files.pop();
        setup.run_port = 80;
        assert!(validate(&setup).is_err());
        assert!(WorktreeSetup::default().is_empty());
        assert_eq!(Script::parse("run").unwrap().command(&WorktreeSetup::default()).unwrap_err(), "This project has no run command yet. Add one in Settings → Worktrees.");
        assert!(Script::parse("deploy").is_err());
    }

    #[test]
    fn finds_a_port_nothing_listens_on() {
        let busy = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = busy.local_addr().unwrap().port();
        let found = free_port(port, &HashSet::new()).unwrap();
        assert!(found > port, "the busy port is skipped");
        let reserved: HashSet<u16> = [found].into_iter().collect();
        assert!(free_port(port, &reserved).unwrap() > found, "a port just given to another run is skipped");
    }

    #[test]
    fn tasks_become_one_safe_argument() {
        assert_eq!(agent_task_args("claude", "Fix the\nlogin  bug\tplease").unwrap(), vec!["Fix the login bug please".to_string()]);
        if cfg!(windows) {
            assert_eq!(clean_task(r#"say "hi""#).unwrap(), "say 'hi'");
        }
        assert!(agent_task_args("goose", "x").is_err());
        assert!(agent_task_args("codex", " \n ").is_err());
        assert_eq!(clean_task(&"a".repeat(5000)).unwrap().len(), MAX_TASK_CHARS);
    }
}
