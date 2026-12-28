**English** | [简体中文](README.zh-CN.md)

# Super Agent Linux Docker Node

A fully local, self-contained Docker deployment. The image builds from the bundled `app/` tree in this directory — no GHCR pull, no source checkout, and no `.env` file.

## Build locally

From the repository root (Node 22+ / pnpm 10+):

```bash
pnpm install
pnpm bundle:node-linux
```

This fills `app/` in place with the daemon, the Claude Code and Pi harnesses, and the antigravity/codex/grok-build adapters. No archive is produced.

The image also pre-installs global `pnpm@10` plus the `@openai/codex`, `@anthropic-ai/claude-code`, and (best-effort) `@xai-official/grok` external CLIs (via the `NPM_REGISTRY` build arg below), so the remote container supports Claude Code, Pi, Codex, and Grok Build out of the box and never falls back to a runtime Corepack download.

### Python toolchain

The image ships a lightweight Python runtime — `python3`, `pip3`, `venv` (`python3-pip` / `python3-venv`) and the `uv` package manager — so the remote Operator can install Python tooling inside worktrees without a separate build. `uv` is installed as a prebuilt wheel from `PIP_INDEX_URL` (not the GitHub installer script), and the mirror is written to `/etc/pip.conf` and `/etc/uv/uv.toml` at build time. No compilers (`build-essential`) are installed, keeping the image small.

## Deploy

Copy the entire `deploy/super-agent-linux-node` directory (including `app/`) to the Linux host, then run:

```bash
docker compose up -d
```

(Also compatible with legacy `docker-compose up -d`.)

To update after rebuilding locally, refresh the copied directory (at least its `app/` tree) and run:

```bash
docker compose up -d --build
```

## Configuration

Edit `docker-compose.yml` directly. Key defaults:

- `build`: `.` and `image`: `super-agent-node:local`
- `APT_MIRROR` (build arg): `mirrors.aliyun.com` for Debian apt; set empty (`""`) to fall back to official Debian mirrors
- `NPM_REGISTRY` (build arg): `https://registry.npmmirror.com` used to pre-install `pnpm@10`, `@openai/codex`, `@anthropic-ai/claude-code`, and (best-effort) `@xai-official/grok`, and to derive the container registry env vars; pass `--build-arg NPM_REGISTRY=https://registry.npmjs.org` outside mainland China
- `npm_config_registry`, `pnpm_config_registry`, `COREPACK_NPM_REGISTRY`: all derived from `NPM_REGISTRY`; `COREPACK_ENABLE_DOWNLOAD_PROMPT=0` prevents interactive prompts
- `PNPM_STORE_DIR` / `pnpm_config_store_dir`: `/data/.pnpm-store`, `npm_config_cache`: `/data/.npm-cache` — persistent caches on the same `/data` volume as `NODE_WORKDIR` (`/data/workspaces`), so pnpm hard-links packages across worktrees instead of copying across mount points
- `npm_config_registry` (runtime override): takes `NPM_REGISTRY`, defaulting to `https://registry.npmmirror.com`; set `NPM_REGISTRY=https://registry.npmjs.org` on the host outside mainland China
- `ELECTRON_SKIP_BINARY_DOWNLOAD`: defaults to `1` to skip the Electron desktop binary download in the headless container
- `PIP_INDEX_URL` (build arg): `https://mirrors.aliyun.com/pypi/simple/` — written to `/etc/pip.conf` and `/etc/uv/uv.toml` and used to install `uv`; set empty (`""`) to fall back to the official PyPI index
- `PIP_INDEX_URL` / `UV_DEFAULT_INDEX` (runtime env): the same Aliyun PyPI mirror for `pip3` and `uv`. On servers outside mainland China, point both to `https://pypi.org/simple/` — no image rebuild needed
- `container_name` / `hostname`: `super-agent-node`
- `ports`: `28731:28731` (host port → container port)
- `NODE_NAME`: `linux-docker-node`
- `NODE_CONFIG_DIR`: `/data/config`, `NODE_WORKDIR`: `/data/workspaces`
- `NODE_ID`: optional fixed node ID

The container has no host directory mounts. Configuration is fixed by `docker-compose.yml`; LAN access is token-free, and rebuilding the container automatically clears its workspace cache.

The container uses `restart: unless-stopped`. After allowing TCP port `28731` through the firewall, add `http://<server-ip>:28731` as a remote node in the control plane. Check status with `curl -s http://127.0.0.1:28731/local/status`.

Routine operations: `docker compose logs -f super-agent-node`, `docker compose ps`, `docker compose restart`, `docker compose down`.

If the host has an NVIDIA GPU, install `nvidia-container-toolkit` and uncomment the GPU section in `docker-compose.yml`.
