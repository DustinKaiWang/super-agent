#!/usr/bin/env bash
# Super Agent Linux Docker 节点一键部署/升级脚本
# 用法：./deploy/linux-node/up.sh [--pull] [--no-cache] [-h]
set -euo pipefail

usage() {
  cat <<'EOF'
用法: up.sh [选项]

选项:
  --pull      先执行 git pull --ff-only 同步最新代码，再构建启动
  --no-cache  构建镜像时不使用缓存
  -h, --help  显示本帮助
EOF
}

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
COMPOSE_FILE="$SCRIPT_DIR/docker-compose.yml"
ENV_FILE="$SCRIPT_DIR/.env"

DO_PULL=0
NO_CACHE=0
while [ $# -gt 0 ]; do
  case "$1" in
    --pull) DO_PULL=1 ;;
    --no-cache) NO_CACHE=1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "[up] 未知参数: $1"; usage; exit 1 ;;
  esac
  shift
done

# 兼容 docker compose (v2) 与 docker-compose (v1)
if docker compose version >/dev/null 2>&1; then
  COMPOSE=(docker compose)
elif command -v docker-compose >/dev/null 2>&1; then
  COMPOSE=(docker-compose)
else
  echo "[up] 错误：未检测到 docker compose / docker-compose，请先安装 Docker。" >&2
  exit 1
fi

# 首次使用：自动生成 .env
if [ ! -f "$ENV_FILE" ] && [ -f "$SCRIPT_DIR/.env.example" ]; then
  cp "$SCRIPT_DIR/.env.example" "$ENV_FILE"
  echo "[up] 已根据 .env.example 自动生成 .env，可编辑 $ENV_FILE 自定义节点名/端口。"
fi

# 可选：同步最新代码
if [ "$DO_PULL" -eq 1 ]; then
  echo "[up] 正在拉取最新代码（git pull --ff-only）..."
  git -C "$REPO_ROOT" pull --ff-only
fi

# 切换到脚本目录：保证 compose 稳定加载 ./​.env 与相对卷路径（v1/v2 均以项目目录解析）
cd "$SCRIPT_DIR"

# .env 存在时显式指定 --env-file，确保任意目录调用都能读到 NODE_NAME/NODE_PORT/NODE_ID
COMPOSE_ENV_FILE=()
if [ -f "$ENV_FILE" ]; then
  COMPOSE_ENV_FILE=(--env-file "$ENV_FILE")
fi

# 镜像版本号：默认从仓库根 package.json 提取 version（去掉前导 v），解析失败回退 0.1.0；
# 环境/.env 已显式指定 NODE_APP_VERSION 时以显式值为准
if [ -z "${NODE_APP_VERSION:-}" ] && [ -f "$ENV_FILE" ]; then
  NODE_APP_VERSION="$(grep -E '^NODE_APP_VERSION=' "$ENV_FILE" | tail -n 1 | cut -d= -f2- | tr -d '[:space:]' || true)"
fi
if [ -z "${NODE_APP_VERSION:-}" ]; then
  NODE_APP_VERSION="$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$REPO_ROOT/package.json" 2>/dev/null | head -n 1 || true)"
  NODE_APP_VERSION="${NODE_APP_VERSION#v}"
  if [ -z "$NODE_APP_VERSION" ]; then
    NODE_APP_VERSION="0.1.0"
    echo "[up] 未能从 package.json 解析版本号，镜像标签回退为 v0.1.0。"
  fi
  export NODE_APP_VERSION
fi
echo "[up] 镜像版本: super-agent-node:v${NODE_APP_VERSION}"

echo "[up] 开始构建并启动节点容器（context: $REPO_ROOT）..."
if [ "$NO_CACHE" -eq 1 ]; then
  # up 不支持 --no-cache，需拆分：先 build --no-cache，再 up
  "${COMPOSE[@]}" ${COMPOSE_ENV_FILE[@]+"${COMPOSE_ENV_FILE[@]}"} -f "$COMPOSE_FILE" build --no-cache
  "${COMPOSE[@]}" ${COMPOSE_ENV_FILE[@]+"${COMPOSE_ENV_FILE[@]}"} -f "$COMPOSE_FILE" up -d --remove-orphans
else
  "${COMPOSE[@]}" ${COMPOSE_ENV_FILE[@]+"${COMPOSE_ENV_FILE[@]}"} -f "$COMPOSE_FILE" up -d --build --remove-orphans
fi

# 读取端口（.env 优先级低于环境变量本身）
PORT="${NODE_PORT:-}"
if [ -z "$PORT" ] && [ -f "$ENV_FILE" ]; then
  PORT="$(grep -E '^NODE_PORT=' "$ENV_FILE" | tail -n 1 | cut -d= -f2- | tr -d '[:space:]' || true)"
fi
PORT="${PORT:-28731}"

# 轻量健康探活：节点提供状态页 / 与 /local/status（无 /health 端点）
if command -v curl >/dev/null 2>&1; then
  echo "[up] 正在探活 http://127.0.0.1:${PORT}（最多等待 15 秒）..."
  HEALTH_OK=0
  for _ in $(seq 1 15); do
    if curl -sf -o /dev/null "http://127.0.0.1:${PORT}/local/status" \
       || curl -sf -o /dev/null "http://127.0.0.1:${PORT}/"; then
      HEALTH_OK=1
      break
    fi
    sleep 1
  done
  if [ "$HEALTH_OK" -eq 1 ]; then
    echo "[up] ✔ 节点已就绪！"
    echo "    状态页:   http://127.0.0.1:${PORT}"
    echo "    局域网访问: http://<本机IP>:${PORT}"
    echo "    接入主控: 「资源 · Nodes → + 添加远程节点」填入 http://<服务器IP>:${PORT} 即可（免 Token）。"
  else
    echo "[up] ⚠ 探活未通过（15 秒内未就绪），请查看日志排查："
    echo "    ${COMPOSE[0]} ${COMPOSE[1]:-} logs -f super-agent-node"
  fi
else
  echo "[up] 容器已启动（宿主机未安装 curl，跳过探活）。"
  echo "    访问地址: http://127.0.0.1:${PORT}；如需排查请查看: docker compose logs -f super-agent-node"
fi
