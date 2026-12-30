# AGENTS.md

Guidance for AI coding agents (Claude Code, Codex, etc.) working in this repository.
Read this before making changes; keep edits focused and verify with the commands below.

## 1. Project Overview & Architecture

Super Agent is a local-first multi-agent control plane: a **Commander** (control plane,
high-tier model) orchestrates parallel **Operator** workers (worktree-isolated, cheap/fast
models) across local and remote nodes. It is a pnpm monorepo (`apps/*`, `packages/*`,
`harnesses/*`) that runs **100% on Node >= 22 — Python-free, no native SQLite addons**.

- `apps/server` — Express + WebSocket control plane using built-in `node:sqlite`
- `apps/web` — React + Vite console UI
- `apps/desktop` — Electron shell bundling a portable Node 22 runtime
- `apps/node-daemon` — LAN/Docker worker node agent
- `packages/protocol` — shared Zod schemas/types (`dist/*.d.ts` emitted at build time);
  apps must depend on its built output, never duplicate schema definitions inline
- `packages/node-runtime` — bundled Node runtime helpers for worker nodes
- `harnesses/{claude-code,codex,antigravity,pi}` — engine adapters, pure Node 22
- `scripts/` — Win SFX & macOS ARM64 `.dmg` bundlers; `deploy/super-agent-linux-node` — Linux node setup

## 2. Essential Commands (order matters!)

Always re-read the root `package.json` scripts if a command here seems out of date.

```bash
pnpm install

# On a clean clone, `pnpm build` MUST run BEFORE `pnpm typecheck` / `pnpm test`:
# workspace packages like @super-agent/protocol only emit dist/*.d.ts during build,
# so typecheck first fails with TS2307 "cannot find module".
pnpm build
pnpm typecheck
pnpm test

# Engine adapter unit tests (Node built-in test runner):
node --test harnesses/codex/adapter.test.mjs
node --test harnesses/antigravity/adapter.test.mjs
```

Dev: `pnpm dev` (server on `:4310` + web console), `pnpm dev:server`, `pnpm dev:web`,
`pnpm dev:desktop`, `pnpm dev:node`. Prerequisites: Node 22+, pnpm 10+ (lockfile v9.0).
Bundle: `pnpm bundle:desktop-win`, `pnpm bundle:desktop-win:dev`, `pnpm bundle:desktop-mac`, `pnpm bundle:node-win`, `pnpm bundle:node-linux`.
`pnpm bundle:desktop-win:dev` produces the unversioned dev-channel `SuperAgent-dev.exe` without touching the stable release exe in `dist/` (see Packaging below).
`pnpm bundle:node-linux` populates `deploy/super-agent-linux-node/app/` in place (no archive); deploy from that directory with `docker compose up -d` (also compatible with `docker-compose up -d`).

## 3. Engineering Conventions & Pitfalls

**Runtime.** Node `>= 22`, ESM (`"type": "module"`), built-in `node:sqlite`. Do NOT add
native addons (`better-sqlite3`, etc.) or Python runtime dependencies; adapters must stay
pure Node 22.

**Cross-platform tests.** CI verifies on `ubuntu-latest`; packaging runs on
`windows-latest` and `macos-latest`. Never hardcode Windows drive paths (`C:/...`) into
values fed to `path.resolve` in tests, and never feed `path.win32` paths to real `fs` on
POSIX — inject fake `exists`/`readFile` deps or use `path.resolve('/...')`.

**Three distributable targets (mandatory impact check).** Every feature, protocol, workspace/Git runtime, harness, or packaging-script
change must consider all three artifacts across design, tests, and release so affected targets ship in sync: **Main App /
主体程序（Desktop + Server + Web）** (`pnpm bundle:desktop-win` / `pnpm bundle:desktop-mac`; `apps/desktop`, `apps/server`, `apps/web`,
`apps/server/bundled-skills/`), **Windows Node / Win node** (`pnpm bundle:node-win` → `dist/super-agent-node-v<version>.exe`;
`apps/node-daemon`, `packages/node-runtime`, `packages/protocol`, `harnesses/*`, `scripts/win-tray/`), **Linux Node / Linux node**
(`pnpm bundle:node-linux` → `deploy/super-agent-linux-node/app/`; `apps/node-daemon`, `packages/node-runtime`, `packages/protocol`,
`harnesses/*`, `deploy/super-agent-linux-node/`). Changes to `packages/protocol`, `packages/node-runtime`, `apps/node-daemon`, or
`harnesses/*` affect all three and must never land on only one target.
Release reporting: after each packaging run, check the real change scope via `git diff` and state per target whether a redeploy is
needed. If `apps/node-daemon`, `packages/node-runtime`, `harnesses/*`, or any Node-facing `packages/protocol` contract changed, tell the
user to redeploy the affected Win Node / Linux Node (new installer, or `docker compose up -d --build`) — otherwise remote nodes keep
running stale logic or break on protocol mismatch. If the diff is control-plane only (`apps/server` / `apps/web` / `apps/desktop` plus
protocol fields consumed solely by the main app), say so explicitly: main app restart/update only, no Win/Linux Node redeploy, so users
do not redeploy for nothing.

**Packaging.** `pnpm deploy --legacy` targets must live on the same drive as the workspace
(bundle scripts use relative paths and `.sa-bundle-tmp-*` temp dirs) — required by pnpm v10
on Windows. macOS bundling must use the official statically linked `nodejs.org` tarballs
(never Homebrew `node`) and must recursively dereference symlinks.

Windows desktop stable vs. `-dev` channel: `dist/` must always keep a verified, working
stable release `SuperAgent-v<version>.exe`. Routine development/debug iteration MUST use
`pnpm bundle:desktop-win:dev`, which writes the unversioned `SuperAgent-dev.exe` (so
shortcuts keep working across version bumps) and only cleans up older dev builds
(`SuperAgent-dev.exe`, legacy `SuperAgent-v*-dev.exe`) — never overwrite or delete the
stable release exe. Use `pnpm bundle:desktop-win` to update the stable-versioned
`SuperAgent-v<version>.exe` only for a major release or a release that has passed
real-data upgrade acceptance testing (the non-dev script only cleans stable
`SuperAgent-v*.exe`/legacy `SuperAgent.exe` and leaves `SuperAgent-dev.exe`/`*-dev.exe`
alone).

**Linux node deployment.** Remote Linux node deployment scripts and Docker Compose setup
live in `deploy/super-agent-linux-node/` (`docker-compose.yml`, `Dockerfile`, `README.md`,
`README.zh-CN.md`) and are started directly on the Linux host with `docker compose up -d`
(also compatible with `docker-compose`) from that directory (rebuild/refresh with
`docker compose up -d --build`).
`pnpm bundle:node-linux` writes the self-contained bundle in place to
`deploy/super-agent-linux-node/app/` (daemon, claude-code and pi harnesses, antigravity/codex
adapters — validated by the script, no `.tar.gz`/archive is produced). The image pre-installs
the `@openai/codex` and `@anthropic-ai/claude-code` external CLIs so remote harnesses call them
directly. Do **NOT** compress the Linux node bundle into `.tar.gz` or any archive; keep it as
an uncompressed directory ready for direct `docker compose` launch. To deploy, copy the entire
`deploy/super-agent-linux-node/` directory (including `app/`) to the Linux host and run the
compose command there.

**UI.** `apps/web` follows `docs/ui-guidelines.md`: dark-first minimalist aesthetic,
restrained low-saturation contrast, left-aligned layouts, 2-column compact card
grids for 4+ options, dialogs capped at `max-height: 84vh` with scrollable body, single-line
ellipsis + `title` for long paths/IDs.

**Security.** External links in Electron/web MUST enforce strict `http://` / `https://`
protocol allowlists and strict origin checks (`new URL(a).origin === new URL(b).origin`).
Never weaken shell/openExternal validation.

**Prompting (Smart vs. Cheap Model Layering & KV Cache Stability).** Editing
`prompt-composer.ts`, `prompts.ts`, `routing_policy`, skills, or any system prompt:
- **Smart models (Commander, Goal Runner, Pelican) — principles, methods, and mental models:** Commander-class roles normally run on strong reasoning models. Write plain-language engineering principles, decision methods, and explicit *why* rationales instead of rigid micro-rules, magic numbers (file/line counts), step-by-step scripts, "NEVER / MUST" slogans, or vague architectural jargon. Reserve hard constraints strictly for non-negotiable runtime, safety, and protocol contracts (tool schemas, output markers, branch/workspace boundaries); keep tactical execution guardrails in cheap-model Operator briefs.
- **KV Cache stability by design:** Keep every prompt and composition pipeline strictly ordered from **static → volatile**. Freeze the first-turn system prefix (`frozen_system_append`) and route mid-session changes (routing policy, project context, Goal `plan.md`, dynamic state) exclusively into tail-appended deltas (`<session_context_delta>` / user-turn headers) — never inject per-turn timestamps, random IDs, or unstable ordering into system prefixes. Every added line dilutes attention and grows cold-start cache cost; keep each rule single-source across composer, `routing_policy`, and skills, and trim stale guidance.

## 4. Git & Branching Rules

- Daily development targets **`dev`**. `main` is protected and accepts changes ONLY via
  Pull Requests with green `CI / Verify`.
- Do not push ephemeral `sa/op-*` worktree branches.
- Never commit secrets, `.env`, SQLite `*.db`, `dist/` artifacts, or temporary diagnostic
  files (`DIAG_*.md`, `.sa-bundle-tmp-*`).
- Releases are cut by pushing `v*` tags from `main` (automated Windows + macOS ARM64
  builds via `.github/workflows/release.yml`; routine CI in `.github/workflows/ci.yml`).
- Code style: TypeScript strict mode, explicit types at module boundaries, one logical
  change per PR, no reformatting of untouched code. See `CONTRIBUTING.md`.
