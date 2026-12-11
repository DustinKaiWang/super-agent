[English](README.md) | **简体中文**

# Super Agent · Linux Docker 节点部署

本目录仅打包轻量的 `node-daemon` 与引擎适配器（不包含主控端与前端代码），以 Git 仓库为构建 context，配合 `up.sh` 实现「跟随 Git 版本同步 + 一键拉取重建升级」。当前节点为**免 Token** 架构，无需任何接入密钥。

## 一、首次部署

```bash
cd <仓库根目录>/deploy/linux-node
./up.sh                # 自动生成 .env → 构建镜像 → 启动容器 → 健康探活
```

- 启动成功后访问 `http://127.0.0.1:28731` 查看节点状态页（CPU / 内存 / GPU / 日志）。
- 防火墙 / 云安全组放行 `28731`（TCP）后，在主控机打开 **「资源 · Nodes → + 添加远程节点」**，填入 `http://<服务器IP>:28731` 即可接入（免 Token）。

## 二、后续一键同步更新

```bash
./deploy/linux-node/up.sh --pull        # git pull --ff-only 同步最新代码 → 重建镜像 → 滚动升级
./deploy/linux-node/up.sh --pull --no-cache   # 必要时完全重建（不使用构建缓存）
```

任意目录调用均可（脚本自动定位仓库根目录）；容器使用 `restart: unless-stopped`，重启宿主机后自动拉起。

## 三、常用环境变量与排障命令

在 `deploy/linux-node/.env` 中配置：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `NODE_NAME` | `linux-docker-node` | 节点显示名称（主控 Nodes 列表） |
| `NODE_PORT` | `28731` | 宿主机映射端口（容器内固定监听 28731） |
| `NODE_ID` | 按主机名自动生成 | 可选，固定节点 ID |
| `NODE_HOSTNAME` | `super-agent-node` | 可选，容器内主机名（参与默认 nodeId 生成，同局域网多节点可按需区分） |
| `NODE_APP_VERSION` | 读自仓库 `package.json` | 可选，镜像版本标签（`docker ps` 可见 `super-agent-node:v<version>`） |

## 四、无目录挂载的干净模式

当前配置**不挂载任何宿主机目录**（无 `volumes:`）：每次 `up.sh` 重建容器都会彻底清空旧的工作区与临时文件，适合无状态的干净部署。节点 ID 稳定性由以下机制保障，重建不会掉主控端引擎绑定：

- 容器 `hostname` 固定为 `super-agent-node`（可通过 `NODE_HOSTNAME` 调整），默认 `nodeId` 按主机名生成，因此不随重建变化；
- 如仍需绝对稳定，可在 `.env` 中显式指定 `NODE_ID`。

排障命令（在 `deploy/linux-node/` 目录下执行）：

```bash
docker compose logs -f super-agent-node   # 实时日志
docker compose ps                          # 容器状态
docker compose restart                     # 重启容器
docker compose down                        # 停止并移除容器
curl -s http://127.0.0.1:28731/local/status | head   # 本地健康/状态 JSON
```

> 如宿主机有 NVIDIA GPU：安装 `nvidia-container-toolkit` 并取消 `docker-compose.yml` 中 GPU 段注释即可自动识别显存。
