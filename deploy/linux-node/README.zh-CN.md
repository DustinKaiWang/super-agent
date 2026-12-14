[English](README.md) | **简体中文**

# Super Agent Linux Docker 节点

独立的 Docker Compose 部署。只需把 `docker-compose.yml` 拷贝到任意 Linux 服务器的任意路径（无需源码仓库或 Git 元数据），即可启动；镜像从 GHCR 拉取。

## 启动 / 升级

```bash
docker compose pull && docker compose up -d
```

就这一条命令。想固定版本，改 `image:` 的标签（例如 `:v0.1.2`）；想改端口，改 `ports:` 对应行。所有配置都是 `docker-compose.yml` 中的字面量，无需 `.env` 文件。

## 离线镜像

先导入在其他机器保存的镜像，按需把 `image:` 改为本地标签，然后跳过网络拉取直接启动：

```bash
docker load -i super-agent-node-0.1.2.tar
docker compose up -d
```

## 配置

直接编辑 `docker-compose.yml`。主要默认值：

- `image`：`ghcr.io/dustinkaiwang/super-agent-node:latest`
- `container_name` / `hostname`：`super-agent-node`
- `ports`：`28731:28731`（宿主机端口 → 容器端口）
- `NODE_NAME`：`linux-docker-node`
- `NODE_CONFIG_DIR`：`/data/config`，`NODE_WORKDIR`：`/data/workspaces`
- `NODE_ID`：可选，固定节点 ID

容器使用 `restart: unless-stopped`。防火墙或安全组放行 TCP `28731` 后，在主控端添加 `http://<服务器IP>:28731` 作为远程节点。可执行 `curl -s http://127.0.0.1:28731/local/status` 快速查看状态。

常用命令：`docker compose logs -f super-agent-node`、`docker compose ps`、`docker compose restart`、`docker compose down`。

如主机有 NVIDIA GPU，安装 `nvidia-container-toolkit` 并取消 `docker-compose.yml` 中 GPU 段注释。

## GHCR 镜像可见性

首次发布后，GHCR 包默认可能是私有。如希望服务器匿名拉取，请打开 GitHub 包页面，将 `super-agent-node` 包设置为 **Public**。
