[English](README.md) | **简体中文**

# Super Agent Linux Docker 节点

本目录是独立的 `docker-compose` 部署目录。可只复制本目录到任意 Linux 服务器的任意路径，无需源码仓库和 Git 元数据，直接运行 `./up.sh` 即可按版本从 GHCR 拉取镜像并启动。

## 启动

```bash
./up.sh            # 拉取 latest 并启动
./up.sh v0.1.2     # 拉取 0.1.2 并启动
./up.sh 0.1.2      # 与 v0.1.2 相同
```

首次运行会在当前目录生成默认 `.env`。可修改镜像名、版本、节点名称、端口、容器主机名和固定节点 ID。

## 离线镜像

先导入在其他机器保存的镜像，再跳过网络拉取：

```bash
docker load -i super-agent-node-0.1.2.tar
./up.sh --no-pull 0.1.2
```

如果 `.env` 已包含 `NODE_APP_VERSION=0.1.2`，也可以直接运行 `./up.sh --no-pull`。

## 配置

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `NODE_IMAGE` | `ghcr.io/dustinkaiwang/super-agent-node` | 镜像仓库名 |
| `NODE_APP_VERSION` | `latest` | 镜像标签；命令行版本参数仅临时覆盖该值 |
| `NODE_NAME` | `linux-docker-node` | 节点显示名称 |
| `NODE_PORT` | `28731` | 宿主机端口，映射到容器内 `28731` |
| `NODE_HOSTNAME` | `super-agent-node` | 容器内主机名 |
| `NODE_ID` | 空 | 可选的固定节点 ID |

容器使用 `restart: unless-stopped`。防火墙或安全组放行 TCP `28731` 后，在主控端添加 `http://<服务器IP>:28731` 作为远程节点。可执行 `curl -s http://127.0.0.1:28731/local/status` 快速查看状态。

常用命令：`docker compose logs -f super-agent-node`、`docker compose ps`、`docker compose restart`、`docker compose down`。

如主机有 NVIDIA GPU，安装 `nvidia-container-toolkit` 并取消 `docker-compose.yml` 中 GPU 段注释。

## GHCR 镜像可见性

首次发布后，GHCR 包默认可能是私有。如希望服务器匿名拉取，请打开 GitHub 包页面，将 `super-agent-node` 包设置为 **Public**。
