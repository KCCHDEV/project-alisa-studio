# Changelog

## [2.2.3](https://github.com/KCCHDEV/project-alisa-studio/releases/tag/v2.2.3) — 2026-12-16

### Added

- In-app update checks, signed Windows downloads and user-controlled restarts.
- Multiple Codex sessions, persistent goals, resizable panels and a refreshed pixel art interface.
- OmniRoute fallback routing, per-provider quota information, bundled plugins and the agent launcher.

### Changed

- Moved terminal sessions and the Claude Code bridge to Rust.
- Added separate CI configurations for Intel and Apple silicon Macs.

### Fixed on macOS

- The checkout editor accepts Windows-style paths.
- Cancelling a CLI launcher also stops its process group.

### Distribution

Windows x64 uses the prebuilt installer staged in commit 4699a16. The Intel Mac DMG includes the subsequent Mac fixes. Only Windows has a signed updater package for this version.

[Compare with 2.0.2](https://github.com/KCCHDEV/project-alisa-studio/compare/V2.0.2...v2.2.3)
