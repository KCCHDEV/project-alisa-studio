//! Rust core of Project Alisa Studio.
//!
//! This crate is the destination of the TypeScript → Rust migration (see
//! `docs/RUST-MIGRATION.md`). It has no Tauri dependency so it can be tested with
//! a plain `cargo test -p alisa-core`.
//!
//! * [`anthropic`]: Anthropic Messages ⇄ OpenAI Chat Completions translation.
//! * [`bridge`]: the loopback server Claude Code talks to.
//! * [`claude_env`]: the per-project environment for Claude Code processes.
//! * [`config`]: shared settings files and per-project integrations.
//! * [`routing`]: Codex and OpenCode through the same gateway, per process.
//! * [`runtime`]: Docker / Podman sandboxes and WSL.
//! * [`launcher`]: opens Claude Code for one project in a terminal window.
//! * [`terminal`]: shells for the integrated terminal (local, sandbox, SSH).
//! * [`usage`]: token usage of Claude Code turns, per project.
//! * [`worktree_setup`]: files copied into new worktrees and their setup/run scripts.
//! * [`service`]: everything above as one object for the app shell.

pub mod agents;
pub mod anthropic;
pub mod bridge;
pub mod claude_env;
pub mod config;
pub mod launcher;
pub mod plugins;
pub mod routing;
pub mod runtime;
pub mod service;
pub mod terminal;
pub mod usage;
pub mod worktree_setup;
