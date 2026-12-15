# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

Bun is the package manager and runtime (`bun.lock`); Rust + Tauri prerequisites are needed for the desktop shell.

```sh
bun install --frozen-lockfile
bun run app                      # tauri dev: starts Vite webview (127.0.0.1:3050) + Bun backend (src/server/index.ts, --watch) via scripts/desktop-dev.ts
bun test                         # all tests (bun:test, local mock providers + temp workspaces)
bun test tests/worktree.test.ts  # single file; add -t "name" to filter by test name
bun run typecheck                # tsc --noEmit
bun run build                    # typecheck + vite build (this is what CI runs after bun test)
bun run dist                     # tauri build; compiles the Bun backend to a standalone exe (scripts/build-server.ts) bundled as a Tauri resource

# Rust core (run from src-tauri/)
cargo test -p alisa-core         # unit + integration tests: bridge (mock OpenAI provider), real shells, sandbox lifecycle (examples/fake_engine.rs); no Tauri build
cargo run -p alisa-core --example headless_bridge -- <config-dir> <project-dir> [seconds]   # core without the app; prints Claude Code env as JSON
cargo run -p alisa-core --example detect_runtimes   # what Docker/Podman/WSL detection sees on this machine
cargo run -p alisa-core --example plugins -- <config-dir> list <project> | install <source> | enable <project> <name> [--allow-code]
```

There is no lint script and no standalone browser mode — the supported runtime is the Tauri desktop app only. Vite is an internal webview build step. Some `bun test` cases spawn `bun` itself, so `bun` must be on PATH.

## Architecture

Four layers. The app is being moved to Rust in stages; `docs/RUST-MIGRATION.md` has the module map and order. New systems go into `alisa-core`; a Bun module is deleted only once its Rust replacement passes equivalent tests.

- **`src/web/`** — React 18 + Tailwind UI. One window: `AppV2.tsx` renders `WorktreeWorkspace` (projects rail, then tabs: **Alisa**, which is AppV2's own chat studio passed in as `alisaView` and kept mounted, the main checkout, one per worktree); a checkout tab with no terminal shows `workspace/AgentLauncher.tsx` (every agent in the catalog, launch options, Install). The app opens on the main checkout's launcher. Talks to the Bun backend over loopback HTTP + WebSocket, and to the Rust core through Tauri `invoke` (`core-api.ts`; `components/IntegrationsPanel.tsx` is the Claude Code / Runtime settings tabs).
- **`src/server/`** — local Bun backend (`index.ts` is the large HTTP/WS entrypoint, default port 3101 via `PORT`). Owns persistence and process management: `sessions.ts` (per-workspace chats), `config-store.ts` (atomic `.alisa-config.json` with 3 rolling `.bak` backups and auto-restore), `schedules.ts`, `git.ts`.
- **`src/core/` + `src/tools/` + `src/llm/`** — the agent engine: `Agent` (multi-turn tool loop), `SwarmRunner` (sequential Explorer→Planner→Builder→Reviewer in one workspace), `TaskSupervisor`, context compaction, skills discovery, snapshots/rollback. `LLMClient` speaks OpenAI-compatible **Chat Completions** (OmniRoute/OpenRouter), not the Codex protocol. `tools/registry.ts` wires file/search/terminal/plan/goal/skill tools; file tools reject traversal and symlinks outside the workspace (`core/workspace.ts`).
- **`src-tauri/`** — Tauri v2 shell (`src/lib.rs`: window commands, spawns the bundled Bun server in release builds, exposes the core's commands) plus the workspace crate **`crates/alisa-core`** (no Tauri dependency): the Claude Code bridge (`bridge.rs` + `anthropic.rs`, Anthropic Messages ⇄ Chat Completions incl. streaming and tool calls), per-project integration settings (`config.rs`), Docker/Podman/WSL runtimes (`runtime.rs`), the integrated terminal (`terminal.rs`), and `service.rs` (`CoreService`, which ties them together).

### Integrated terminal (Rust)

Shells live in the core's `TerminalManager`, not in Bun: the UI calls the `terminal_start`/`input`/`resize`/`stop`/`list`/`agents` Tauri commands and listens to the `alisa://terminal` event (`terminal_started` → `terminal_output`… → `terminal_exit`/`terminal_error`, in order; `terminal_status` interleaves for PTY sessions). A session belongs to an `owner` (`studio` for the drawer in `AppV2.tsx`; `worktree:<id>` for a worktree tab and `worktree:main@<ownerFolderKey>` for the main checkout (a web-only normalisation, not the shared `projectKey`) in `workspace/AgentTerminalPane.tsx`, see `agent-workspace.ts`, where the legacy `worktree:main` is shown in the main tab and never auto-closed); each view adopts only its own and restores them from `terminal_list` after a reload. `CoreService::terminal_spec` checks the folder is inside the project or one of its `git worktree list` checkouts and adds the project's Claude Code env.

The UI's sessions are real PTYs (`portable-pty`; ConPTY on Windows) rendered by xterm.js. `src/web/terminal-store.ts` owns one xterm per session and moves its DOM node between views, so switching tabs keeps the screen. Three Windows details live in `start_pty`: the core answers ConPTY's startup `ESC[6n` itself (it blocks until answered); it calls `SetConsoleCtrlHandler(NULL, FALSE)` once so children don't inherit "ignore Ctrl+C"; and it sets `PATH` to `search_path()` (the app's PATH, then the registry's), because portable-pty otherwise rebuilds a PTY child's environment from the registry and drops PATH entries the app has. Agent detection (`on_path`) searches the same list, so a CLI shown as installed is one the shell finds. A request with `agent` (an id from `agents::CATALOG`, the launcher's source of truth; `cli-agents.ts` is the separate headless engine list and only holds agents with real non-interactive args) types that CLI into the shell (plus `agent_launch_args`, i.e. `--plugin-dir` for Claude Code, then the flags of its `options` ids from the catalog, then the task) and never idles out. `install: <id>` types that agent's vendor install command from the catalog into its own terminal (the UI never sends a command or a flag); `search_path` also adds `%USERPROFILE%\.local\bin` on Windows, where the Claude Code and uv installers put programs; `Activity` infers working/idle/attention from output, bells and on-screen prompts, which drives tab dots and notifications. The older pipe mode is still there (Windows PowerShell because cmd.exe garbles piped UTF-8; Linux wraps the shell in `script`).

### Skills & plugins (Rust `plugins.rs`)

Plugins install into `ALISA_CONFIG_DIR/plugins/<name>` (registry `alisa-plugins.json`, Rust-owned) from GitHub, a git URL or a folder, and are enabled per project. Claude Code that Alisa spawns for that project gets `--plugin-dir` per plugin (agent tabs, `cli-agent-sessions` via `IntegrationsReader.claudePluginArgs`, the external launcher); Alisa's own agent gets their skills through `pluginSkills` → `discoverSkills`. Never use `claude plugin install`/`marketplace add` or write `.claude/skills`. Plugins with hooks, MCP/LSP servers, monitors or `bin/` need `allowCode` (user confirmation), tied to the content's sha256 (`folder_digest`, which skips `__pycache__`). The hand-off is a snapshot, so the same `loadable` rule runs in Rust (`active_for`) and again in Bun before every spawn (`pluginLoadable` in `integrations.ts`, whose `pluginDigest` must stay byte-identical to `folder_digest`; both tests assert one fixed hash): a code-running plugin must still match its approved digest, an instruction-only one must still run nothing. The suggestion catalog is pinned to commits in `plugins::catalog()`; tests use local git fixtures only (`tests/plugins_store.rs`).

### Rust ⇄ Bun contract

Both sides share `ALISA_CONFIG_DIR`. Bun owns `.alisa-config.json` (Rust only reads it, falling back to `.bak1-3`). Rust owns `alisa-integrations.json`, `alisa-plugins.json` and `alisa-usage.json` (token counts per project from the bridge, `usage.rs`; counts only, never prompts or keys) and publishes `.alisa-bridge.json` (including each project's enabled `plugins` and its worktree `copyFiles`), which `src/server/integrations.ts` (`IntegrationsReader`) reads before every spawn. That reader injects the Claude Code env patch into `claude` CLI-agent runs and terminal shells, and the runtime exec wrapper (`execWrapper` → `tools/terminal.ts`) into agent runs. The hand-off carries the Rust pid; translate-mode routing is skipped when that process is gone. `projectKey` (TS) and `project_key_for` (Rust) must stay identical, and so must the copy-pattern rules `validCopyPattern` (`server/worktree-setup.ts`) and `valid_copy_pattern` (`worktree_setup.rs`).

**Claude Code routing is per project and per process only.** Never implement it by writing `~/.claude/settings.json`, a project `.claude/settings*.json`, `setx`/registry, or shell profiles: a `claude` started outside Alisa must keep the user's normal account.

### Agent Orchestrator (spans several files — see `docs/AGENT-ORCHESTRATOR.md`)

Runs many agents in parallel, each in its own **git worktree** at `<repo-parent>/.alisa-worktrees/<repo>/<slug>` on branch `alisa/<slug>`. Pieces: `server/orchestrator.ts` (`OrchestratorRegistry`: runs survive WebSocket reconnects, concurrency capped by `ALISA_MAX_PARALLEL_AGENTS`, default 4), `server/worktrees.ts` + `worktree-git.ts` + `core/worktree.ts` (CRUD, commit, merge, diffs), `server/cli-agent-sessions.ts` + `core/cli-agents.ts` (spawn external CLIs such as claude/codex/opencode as the alternate `cli` engine vs. the built-in `alisa` engine), `server/annotations.ts` (per-line diff comments fed back to agents), `core/coordinator.ts`/`super-agent.ts`. Client-supplied worktree paths are never trusted: they must be validated against `git worktree list` and the worktree root.

- **Merging** (`worktree-git.ts`): `previewMerge` checks with `git merge-tree --write-tree` (git ≥ 2.38) before touching any checkout, so a conflicting branch is refused and the main workspace is never left mid-merge; strategies are `merge` (`--no-ff`), `squash` and `rebase` (rebased in the worktree, then fast-forward). Conflicts are resolved in the worktree via `updateWorktreeFromBase` / `abortWorktreeUpdate` (Review → Update from main).
- **Workspace view** (`WorktreeWorkspace.tsx`, Phase 11 in the doc): the explorer opens/edits/searches files through `/api/checkout/*` (`server/checkout-files.ts`: saves carry the hash read, so an agent's concurrent edit is a 409 conflict, never a silent overwrite); Changes opens `WorktreeReviewModal` in place; closing a tab goes through `CloseWorktreeDialog` (`closeWorktreeWarnings`); PR status/create use the user's own `gh` (`server/pull-requests.ts`, tests use a fake `gh` and a local bare origin); running agents are recorded in localStorage (`agent-resume.ts`) and offered back after a restart, never with danger options. App shortcuts (`shortcuts.ts`) are only Ctrl+Shift+letter, Ctrl+Tab and Ctrl+digit by physical `code`, captured on window before xterm — keys a TUI uses (Esc, Shift+Tab, plain Ctrl+letter) must stay the terminal's.
- **Ready-to-work worktrees** (Settings → Worktrees, `worktree_setup.rs`): `WorktreeRegistry.create` copies the hand-off's `copyFiles` into every new worktree (`copyIntoWorktree`: regular files only, no links, no overwrite, never outside the checkout). The terminal request's `script: setup|run` types the project's command (run gets a free `PORT`), and `task` starts an agent in `AGENTS_WITH_TASK` with the worktree's prompt as one argv argument (quoted for PowerShell incl. typographic quotes; on Windows a task with `& | < > ^ %` is refused because npm `.cmd` shims are re-parsed by cmd.exe) — never typed into the TUI, since Alisa never answers an agent's folder-trust prompt.

### Conventions worth knowing

- Config/chat storage lives in `ALISA_CONFIG_DIR`; don't write settings next to the source. Dev (`scripts/desktop-dev.ts`, and Rust debug builds) uses `%LOCALAPPDATA%\com.project.alisa` / `~/Library/Application Support/com.project.alisa` / `$XDG_DATA_HOME/com.project.alisa`; installed builds use Tauri's `app_data_dir` (Roaming on Windows), so on Windows dev and installed data are separate.
- Ask/Plan modes and path checks are backend-enforced but are **not** an OS sandbox; terminal tool calls need one-time approval unless YOLO mode is on (off by default, persisted). The Docker/Podman sandbox bind-mounts the project read-write, so it limits damage but is not a VM boundary.
- API keys are stored in plaintext in the config file — keep them out of git. The bridge keeps provider keys inside the Rust process; Claude Code only gets a per-project `alisa-<uuid>` token.
- reqwest uses `native-tls` (not rustls/aws-lc) to avoid cmake/NASM on Windows; Linux needs `libssl-dev`.
- Docs: `docs/RUST-MIGRATION.md`, `docs/RESTORATION.md` (workflow/isolation limits), `docs/CODEX-OMNIROUTE.md`, `docs/RELEASE.md`, `docs/UI-STYLE.md`/`BRAND.md` (UI/brand rules). README and docs are largely in Thai.
- CI (`.github/workflows/ci-build.yml`): `bun test` then `bun run build`, and `cargo test -p alisa-core` in parallel; then Tauri packaging for Linux/Windows/macOS on pushes to main and `v*` tags.
