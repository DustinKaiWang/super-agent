[English](README.md) | **简体中文**

# Super Agent Linux Docker 节点

完全本地、自包含的 Docker 部署。镜像直接使用本目录下的 `app/` 构建，不拉取 GHCR、不依赖源码仓库，也不需要 `.env` 文件。

## 本机构建

在仓库根目录执行（Node 22+ / pnpm 10+）：

```bash
pnpm install
pnpm bundle:node-linux
```

该命令就地填充 `app/`，包含 daemon、Claude Code 与 Pi harness 以及 antigravity/codex/grok-build 适配器，不会生成任何压缩包。

镜像还会通过 `NPM_REGISTRY` 构建参数全局预装 `pnpm@10` 以及 `@openai/codex`、`@anthropic-ai/claude-code` 与（容错）`@xai-official/grok` 外部 CLI，远端容器开箱即支持 Claude Code / Pi / Codex / Grok Build 引擎，且不会在运行时触发 Corepack 下载。

### Python 工具链

镜像内置轻量 Python 运行环境：`python3`、`pip3`、`venv`（`python3-pip` / `python3-venv`）以及 `uv` 包管理器，远端 Operator 可直接在工作区内安装 Python 工具，无需额外构建。`uv` 通过 `PIP_INDEX_URL` 以预编译 wheel 安装（不走 GitHub 安装脚本），镜像地址在构建时写入 `/etc/pip.conf` 与 `/etc/uv/uv.toml`。不安装 `build-essential` 等编译工具链，保持镜像精简。

## 部署

把整个 `deploy/super-agent-linux-node` 目录（含 `app/`）复制到 Linux 主机，然后执行：

```bash
docker compose up -d
```

（同样兼容旧版 `docker-compose up -d`。）

本机更新后，重新覆盖复制目录中的 `app/`，再执行：

```bash
docker compose up -d --build
```

## 配置

直接编辑 `docker-compose.yml`。主要默认值：

- `build`：`.`，`image`：`super-agent-node:local`
- `APT_MIRROR`（构建参数）：默认 `mirrors.aliyun.com`，置空（`""`）回退 Debian 官方源
- `NPM_REGISTRY`（构建参数）：默认 `https://registry.npmmirror.com`，用于预装 `pnpm@10`、`@openai/codex`、`@anthropic-ai/claude-code` 与（容错）`@xai-official/grok` 并派生容器内镜像源环境变量；海外构建可传 `--build-arg NPM_REGISTRY=https://registry.npmjs.org`
- `npm_config_registry`、`pnpm_config_registry`、`COREPACK_NPM_REGISTRY`：均由 `NPM_REGISTRY` 派生；`COREPACK_ENABLE_DOWNLOAD_PROMPT=0` 避免交互提示
- `PNPM_STORE_DIR` / `pnpm_config_store_dir`：`/data/.pnpm-store`，`npm_config_cache`：`/data/.npm-cache` —— 与 `NODE_WORKDIR`（`/data/workspaces`）位于同一 `/data` 卷的持久缓存，使 pnpm 可在各 worktree 间硬链复用而非跨挂载点复制
- `npm_config_registry`（运行时覆盖）：取 `NPM_REGISTRY`，默认 `https://registry.npmmirror.com`；海外服务器可在宿主机环境变量中设置 `NPM_REGISTRY=https://registry.npmjs.org`
- `ELECTRON_SKIP_BINARY_DOWNLOAD`：默认 `1`，在无头容器中跳过 Electron 桌面二进制下载
- `PIP_INDEX_URL`（构建参数）：默认 `https://mirrors.aliyun.com/pypi/simple/`，写入 `/etc/pip.conf` 与 `/etc/uv/uv.toml` 并用于安装 `uv`；置空（`""`）回退 PyPI 官方源
- `PIP_INDEX_URL` / `UV_DEFAULT_INDEX`（运行时环境变量）：`pip3` 与 `uv` 使用的阿里云 PyPI 镜像。海外服务器可将两者改为 `https://pypi.org/simple/`，无需重建镜像
- `container_name` / `hostname`：`super-agent-node`
- `ports`：`28731:28731`（宿主机端口 → 容器端口）
- `NODE_NAME`：`linux-docker-node`
- `NODE_CONFIG_DIR`：`/data/config`，`NODE_WORKDIR`：`/data/workspaces`
- `NODE_ID`：可选，固定节点 ID

容器没有宿主机目录挂载。配置由 `docker-compose.yml` 固定，局域网免 Token 接入，重建容器时工作区缓存会自动清空。

容器使用 `restart: unless-stopped`。防火墙或安全组放行 TCP `28731` 后，在主控端添加 `http://<服务器IP>:28731` 作为远程节点。可执行 `curl -s http://127.0.0.1:28731/local/status` 快速查看状态。

常用命令：`docker compose logs -f super-agent-node`、`docker compose ps`、`docker compose restart`、`docker compose down`。

如主机有 NVIDIA GPU，安装 `nvidia-container-toolkit` 并取消 `docker-compose.yml` 中 GPU 段注释。
