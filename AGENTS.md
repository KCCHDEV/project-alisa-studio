# AGENTS.md

## Project overview

This repository is Project Alisa Studio: a React + Bun desktop app running inside Tauri, with a local Bun backend, streaming OpenAI-compatible LLM integration, and project-first workspace orchestration.

For the full product and safety model, see:

- [README.md](README.md)
- [docs/RESTORATION.md](docs/RESTORATION.md)
- [docs/AGENT-ORCHESTRATOR.md](docs/AGENT-ORCHESTRATOR.md)

## Working conventions

- Prefer TypeScript and the existing Bun/Tauri patterns already used in this repo.
- Keep logic grouped by responsibility:
  - `src/core/` for agent, workspace, tool, and orchestration logic
  - `src/server/` for backend services, API routes, persistence, and session management
  - `src/web/` for React UI and front-end components
  - `tests/` for runtime verification and regression checks
- Keep changes minimal and consistent with surrounding code rather than introducing a new framework or abstraction.
- When updating agent, tool, or workspace behavior, preserve the existing security and isolation patterns described in the project docs.

## Commands to run

Use the repo scripts as the source of truth:

```sh
bun install --frozen-lockfile
bun test
bun run build
bun run app
```

For desktop packaging:

```sh
bun run dist
```

## Safety and project-specific guardrails

- Never trust user-supplied workspace or worktree paths without validation.
- Preserve the repo’s path-isolation and worktree safety rules; in orchestration and Git worktree work, validate before using any path.
- Treat shell and terminal access as user-authorized execution, not a sandboxed environment.
- Do not bypass approval or safety checks for tool calls or workspace mutation flows.
- For multi-agent/orchestrator work, follow the worktree and merge protections documented in [docs/AGENT-ORCHESTRATOR.md](docs/AGENT-ORCHESTRATOR.md).

## Before finishing a change

- Run the smallest relevant verification first.
- For logic or agent behavior changes, prefer the repo test suite and TypeScript build checks.
- If a fix changes UI, backend contracts, or orchestration flows, verify the affected behavior with targeted tests and the project build before concluding.

## Good default behavior for AI agents

- Read existing files and patterns before making changes.
- Prefer edits that match current architecture and naming conventions.
- Link to the existing docs above instead of re-explaining product behavior in new prose.
- Keep this file concise and practical; detailed implementation guidance belongs in the project docs, not here.
