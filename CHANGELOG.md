# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.1] - 2026-12-11

First release with both Windows and macOS installers.

### Added

- macOS ARM64 `.dmg` packaging with an embedded official portable Node 22 runtime (backend health smoke-tested inside the `.app` before publishing).
- macOS immersive title bar and tray adaptation for the Electron desktop shell.
- GitHub Actions dual-platform (Windows + macOS) automated release pipeline with cross-platform backend health smoke tests.
- README demo GIF and dark console screenshots.

### Fixed

- Clean-clone CI build ordering (build before test).
- Cross-platform unit test path compatibility on desktop and claude-code harness.
- Windows cross-drive `pnpm deploy` staging path issues.

## [0.1.0] - Initial Public Release

### Highlights

- **Commander + Operator hierarchical orchestration** — a strong model plans and reviews as Commander, while cheap sub-agents (Operators) execute tasks in parallel; cuts token costs by 80%–90%.
- **Four engine adapters, pure Node 22, zero Python** — Claude Code (SDK / CLI), Codex (SDK / CLI), Antigravity (CLI-only), and DeepSeek (SDK-only).
- **Cross-OS collaboration**:
  - Windows desktop: single-file smart-cache instant-start build `SuperAgent-v0.1.0.exe` (splash screen and double-click protection included).
  - Windows tray node: `super-agent-node-v0.1.0.exe`.
  - Linux: one-command Docker node deployment.
- **Engineering workflow** — Git worktree isolation, branch protection, hardware telemetry multi-dimensional routing, and a dark minimal web console (English / 简体中文).

[0.1.0]: https://github.com/DustinKaiWang/super-agent/releases/tag/v0.1.0
