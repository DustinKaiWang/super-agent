[English](README.md) | **简体中文**

# Super Agent Linux Docker 节点

完全本地、自包含的 Docker 部署。镜像直接使用本目录下的 `app/` 构建，不拉取 GHCR、不依赖源码仓库，也不需要 `.env` 文件。

## 本机构建

在仓库根目录执行（Node 22+ / pnpm 10+）：

```bash
pnpm install
pnpm bundle:node-linux
```

该命令就地填充 `app/`，包含 daemon、Claude Code harness 以及 antigravity/codex/deepseek 适配器，不会生成任何压缩包。

## 部署

把整个 `deploy/super-agent-linux-node` 目录（含 `app/`）复制到 Linux 主机，然后执行：

```bash
docker-compose up -d
```

本机更新后，重新覆盖复制目录中的 `app/`，再执行：

```bash
docker-compose up -d --build
```

## 配置

直接编辑 `docker-compose.yml`。主要默认值：

- `build`：`.`，`image`：`super-agent-node:local`
- `container_name` / `hostname`：`super-agent-node`
- `ports`：`28731:28731`（宿主机端口 → 容器端口）
- `volumes`：`./data/config` 与 `./data/workspaces`，重建镜像后仍保留节点 ID、配对 Token、配置与工作区
- `NODE_NAME`：`linux-docker-node`
- `NODE_CONFIG_DIR`：`/data/config`，`NODE_WORKDIR`：`/data/workspaces`
- `NODE_ID`：可选，固定节点 ID

容器使用 `restart: unless-stopped`。防火墙或安全组放行 TCP `28731` 后，在主控端添加 `http://<服务器IP>:28731` 作为远程节点。可执行 `curl -s http://127.0.0.1:28731/local/status` 快速查看状态。

常用命令：`docker compose logs -f super-agent-node`、`docker compose ps`、`docker compose restart`、`docker compose down`。

如主机有 NVIDIA GPU，安装 `nvidia-container-toolkit` 并取消 `docker-compose.yml` 中 GPU 段注释。
