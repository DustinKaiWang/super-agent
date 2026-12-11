# Contributing to Super Agent

Thanks for your interest in contributing! This document covers the essentials for getting a development environment up and running and getting your changes merged.

## Prerequisites

- **Node.js 22+** (required by `engines` in the root `package.json`)
- **pnpm 9** (matches `pnpm-lock.yaml` lockfile version 9.0)
- **Git**

## Getting started

```bash
git clone https://github.com/DustinKaiWang/super-agent.git
cd super-agent
pnpm install
pnpm dev   # starts the server (port 4310) and web console
```

## Branching model

- `main` — public, stable mainline.
- `dev` — default development target branch. **Open your PR against `dev`, not `main`.**
- Feature branches: use short, descriptive names such as `feat/session-router` or `fix/desktop-splash`.
- Do not push local `sa/op-*` working branches — they are ephemeral per-task worktrees.

## Verification

Run these before opening a PR:

```bash
# build first: workspace packages (e.g. @super-agent/protocol) only emit
# their dist/*.d.ts during `pnpm build`, so typecheck/test before build can
# fail with TS2307 on a clean clone.
pnpm build
pnpm typecheck
pnpm test
# engine adapter unit tests (plain node test runner):
node --test harnesses/codex/adapter.test.mjs
node --test harnesses/antigravity/adapter.test.mjs
```

CI runs exactly these commands on every push and PR targeting `main` or `dev`.

## Code style

- TypeScript with strict mode; keep types explicit at module boundaries.
- Follow the formatting conventions already present in the files you touch — do not reformat unrelated code.
- Keep changes focused: one logical change per PR.
- Do not commit secrets, local databases (`*.db*`), or `.env` files; `.env.example` files are the place to document required configuration.

## Pull requests

- Fill in the PR template (summary, linked issue, self-check list).
- Make sure CI is green before requesting review.
- Keep the diff minimal; refactoring should be its own PR.
