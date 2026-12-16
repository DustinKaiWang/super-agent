<p align="center">
  <img src="docs/logo/super_agent_pelican_badge.svg" width="72" alt="Super Agent logo" />
</p>

<h1 align="center">Super Agent</h1>

<p align="center">
  <em>Distributed Commander × Operators AI coding control plane — Commander runs a strong model for quality, Operators run cheap models for the heavy lifting, slashing token cost.</em>
</p>

<p align="center">
  <a href="README.md">English</a> | <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  ⚡ <a href="https://github.com/DustinKaiWang/super-agent/releases/latest"><b>Download</b></a> — pick the right file:<br>
  <b><code>SuperAgent-v0.1.1.exe</code> (most users want this)</b> — standalone Windows desktop app (control plane + UI + local worker), double-click to run.<br>
  <b><code>SuperAgent-v0.1.1-mac-arm64.dmg</code> (Preview)</b> — macOS Apple Silicon (M-series) desktop app; not notarized. If Gatekeeper blocks the first launch, run <code>xattr -cr "/Applications/Super Agent.app"</code> once in Terminal.<br>
  <b><code>super-agent-node-v0.1.1.exe</code> (multi-machine only)</b> — headless tray worker node for <i>additional</i> LAN Windows machines; single-PC users do <b>not</b> need it.<br>
  First launch may trigger a Windows SmartScreen prompt; verify <code>SHA256SUMS.txt</code> from the release page, then click <b>More info → Run anyway</b>.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/node-22%2B-339933?logo=node.js&logoColor=white" alt="Node 22+" />
  <img src="https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white" alt="TypeScript" />
  <img src="https://img.shields.io/badge/pnpm-workspace-F69220?logo=pnpm&logoColor=white" alt="pnpm" />
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20Linux%20%7C%20macOS-lightgrey" alt="Platforms" />
</p>

<p align="center">
  <img src="docs/assets/demo.gif" width="100%" alt="Super Agent demo — Commander dispatches parallel Operators across Windows and Linux nodes, reviews diffs, and merges into a protected branch" />
</p>

<p align="center">
  <em>Commander orchestrates parallel Operators across Windows &amp; Linux nodes, reviews diffs, and merges into a protected branch.</em>
</p>

---

> [!TIP]
> **Where your token bill really goes.** In AI coding, **80%–90% of token spend** happens in high-frequency execution — reading the codebase, editing files, running builds/tests and scanning logs. Super Agent runs the **expensive strong model only in the Commander** for planning and diff acceptance, and offloads the heavy execution to **cheap, fast Operator sub-agents** — keeping engineering quality while **drastically cutting token cost**.

## Why Super Agent?

Running one heavy agent per task on your laptop is slow, expensive and fragile. Super Agent turns AI coding into a **distributed team of agents** you fully control.

| | |
| --- | --- |
| **① Commander × Operators architecture** | One architect-grade **Commander** plans tasks, dispatches work orders, reviews diffs and merges branches. Multiple **Operators** execute in parallel across devices, each in an isolated Git worktree (`sa/op-*`) — no stepping on each other's code. |
| **② Strong model as brain, cheap model as hands** | In AI coding, 80%–90% of tokens are burned on high-frequency chores: reading codebases, editing files, running tests, checking logs. A traditional single agent runs the most expensive model through all of it, and your bill explodes. Super Agent lets the **Commander run a strong (premium) model** focused on decomposition, decisions and diff acceptance, and dispatches the token-hungry research / coding / build / test work to **cheap, fast Operator sub-agents** — same architecture and delivery quality, a fraction of the token cost. |
| **③ Break the single-machine bottleneck** | Concurrent builds, tests and multi-repo workloads are routed to idle **Windows / Linux / Docker** nodes on your LAN, guided by live CPU / memory / disk / GPU telemetry and multi-factor scoring — your main dev machine stays cool. |
| **④ Reuse the machines & subscriptions you already have** | Any dev box or idle team machine on the same LAN joins with one command and immediately reuses the locally-logged-in coding CLIs on that machine — **Claude Code**, **Codex**, **Antigravity** — plus OpenAI-compatible SDK engines (**DeepSeek**) and custom relays. Pool idle compute and quota across the team without re-configuring anything. |

## Architecture

```mermaid
flowchart LR
    You["You"] --> C["Commander (strong/premium model · decisions & acceptance)"]
    C --> R["Control Plane Router (telemetry + scoring)"]
    R --> L["Operators on local host (cheap/fast model · research / coding / tests — most tokens)"]
    R --> W["Operators on LAN Windows node (cheap/fast model)"]
    R --> D["Operators on LAN Linux Docker node (cheap/fast model)"]
    L --> T["Isolated Git worktrees (sa/op-*)"]
    W --> T
    D --> T
    T --> M["Diff review and protected target-branch merge"]
```

One control plane, many isolated worktrees — every change lands as a reviewed diff on the working target branch, never directly on `main` / `master`.

## Console Preview

| Commander parallel dispatch & live telemetry | Operator test pass & inline diff review |
| --- | --- |
| [![Commander parallel dispatch and dual-node live hardware telemetry](docs/assets/console-commander.png)](docs/assets/console-commander.png) | [![Operator test pass and inline diff review](docs/assets/console-diff.png)](docs/assets/console-diff.png) |

<sub>Click any screenshot to open the full-resolution 1280×800 image.</sub>

## Features at a Glance

- **Multi-engine, three-layer decoupling** — engine catalog maintained independently; the Commander may use any model from the full catalog, while Operators are restricted to an explicit whitelist pool.
- **No engine lock-in, no rate-limit stalls — from screen-watching to sign-off**
  Unified orchestration of Claude Code / Codex / Antigravity (local CLI subscription reuse) and DeepSeek (OpenAI-compatible SDK) with multi-dimensional node / engine / model routing; throttled or failing targets are bypassed via an automatic 5-minute cooldown. All four adapters are **zero-dependency, pure Node 22 — no Python install required**; **Antigravity is CLI-only** and **DeepSeek is SDK-only**. The Commander gates builds & tests, diff review and visual acceptance — you make the calls instead of supervising the screen.
- **Cross-OS synergy: Windows main machine × Linux servers**
  The control plane runs on your local Windows machine while remote Linux Docker nodes sync code incrementally, build and test inside containers, and pull clean Git commits back for merge — no more hand-rolled SSH.
- **Zero heavy infrastructure, fully self-hosted**
  Pure SQLite — no external database or message queue; the Windows node is a single-file `super-agent-node-v<version>.exe` with bundled portable Node (double-click, it lives in the tray); the standalone desktop is a single-file `SuperAgent-v<version>.exe` that self-caches behind a smart SHA-256 check for instant launches; the Linux node is a self-contained `deploy/super-agent-linux-node/` directory — build it locally with `pnpm bundle:node-linux`, copy it to any Linux server and run `docker compose up -d` there (compatible with `docker-compose`); LAN onboarding is token-free.
- **Live hardware telemetry + multi-factor balanced routing** — CPU / memory / disk / GPU signals keep workloads on the machines that can actually take them.
- **Git worktree isolation with branch protection** — per-task worktrees on a dedicated working branch; `main` / `master` are protected.
- **Dark, minimal web console** — zh/en switcher, dark/light themes, live streaming output and inline diff review.

## Quick Start

Prerequisites: **Node 22+**, **pnpm**, **Git**.

> [!NOTE]
> **Recommended: run Operators in `SDK` mode** — each Operator gets its own isolated config directory (no credential cross-talk, no concurrent config-lock conflicts), and runs on Windows / Linux Docker nodes with no pre-installed logged-in CLI; point it at a cheap high-speed API or relay and it works out of the box. Switch to `CLI` mode on demand when you want to reuse a **monthly subscription already logged in** on a local or LAN machine (Antigravity / Claude / Codex) — for example, letting the Commander ride a premium subscription.

```bash
# 1. Install & launch the control plane
pnpm install
pnpm build
pnpm start            # serves the console at http://localhost:4310
```

> For development with hot reload, use `pnpm dev` instead (server and web start in watch mode; the console prints their URLs).

### macOS / Linux (Run from Source)

All four engine adapters are **100% Python-free (pure Node 22)**, so macOS / Linux users can run Super Agent straight from source — no prebuilt binary needed, up and running in about a minute.

> [!NOTE]
> Apple Silicon (M1/M2/M3/M4) users can download the `SuperAgent-v0.1.1-mac-arm64.dmg` directly from the [Releases](https://github.com/DustinKaiWang/super-agent/releases/latest) page; Intel Mac / Linux users and secondary developers should build and run from source as described in this section.

**macOS First Launch tip** — the app is not notarized (no paid Apple Developer notarization; the package itself is intact), so macOS Gatekeeper may pop up `"Super Agent" is damaged and can't be opened` or "can't verify the developer". Fix in two steps: ① open the `.dmg` and drag `Super Agent.app` into **Applications**; ② run `xattr -cr "/Applications/Super Agent.app"` once in Terminal (if you only see the "can't verify the developer" prompt, you may instead allow it under **System Settings → Privacy & Security → Open Anyway**). After that, double-click to launch normally.

macOS prerequisite (Homebrew):

```bash
brew install node@22 git && corepack enable && corepack prepare pnpm@9 --activate
```

Linux: install **Node 22+** and **Git** yourself, then enable pnpm via Corepack (`corepack enable && corepack prepare pnpm@9 --activate`).

Clone and launch:

```bash
git clone https://github.com/DustinKaiWang/super-agent.git
cd super-agent
pnpm install
pnpm dev
```

Then open `http://localhost:5173` — the dev-mode web console (the backend API listens on `4310`).

Prefer the native Electron desktop window over the browser? On macOS / Linux, run:

```bash
pnpm dev:desktop   # builds the workspace, then launches the Electron desktop shell
```

```bash
# 2. (Optional) Add LAN compute nodes

# Windows node — build a single-file portable exe, then double-click it
pnpm bundle:node-win  # produces dist/super-agent-node-v<version>.exe

# Linux node — build the deploy directory in place, then copy it to any Linux server
pnpm bundle:node-linux  # generates deploy/super-agent-linux-node/app/ locally (no archive, no GHCR)
# copy the whole deploy/super-agent-linux-node/ directory to any Linux server, then run in that directory:
docker compose up -d    # compatible with docker-compose; after code updates: docker compose up -d --build

# Standalone desktop app — single-file portable exe with bundled Node
pnpm bundle:desktop-win  # produces dist/SuperAgent-v<version>.exe (double-click to run)

# Standalone desktop app — macOS Apple Silicon .dmg
pnpm bundle:desktop-mac  # produces dist/SuperAgent-v<version>-mac-arm64.dmg
```

3. In the web console, open **Settings → Execution Nodes → + Add remote node** and enter `http://<node-ip>:28731` — token-free.

## Project Layout

```
apps/
  server/        # control plane: router, telemetry, sessions, SQLite store (port 4310)
  web/           # dark minimal web console
  desktop/       # standalone Electron desktop console
  node-daemon/   # LAN node daemon (port 28731)
harnesses/       # engine adapters: claude-code, codex, antigravity, deepseek
packages/        # protocol & node-runtime
scripts/         # packaging (bundle:node-win) and Windows tray sources
deploy/          # super-agent-linux-node Docker deployment
```

## Documentation

- [Linux Docker node deployment](deploy/super-agent-linux-node/README.md)
- [Feishu bot setup guide (long connection)](docs/feishu-setup.md)

## License

[MIT](./LICENSE) © Super Agent Contributors
