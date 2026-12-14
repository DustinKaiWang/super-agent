FROM node:24-bookworm-slim

ARG APT_MIRROR=mirrors.aliyun.com

RUN if [ -n "$APT_MIRROR" ]; then \
      for f in /etc/apt/sources.list /etc/apt/sources.list.d/debian.sources; do \
        if [ -f "$f" ]; then \
          sed -i "s|deb.debian.org|${APT_MIRROR}|g; s|security.debian.org|${APT_MIRROR}|g" "$f"; \
        fi; \
      done; \
    fi \
 && apt-get update && apt-get install -y --no-install-recommends \
    git python3 ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY app /app

# Restore execute bits for embedded ripgrep binaries copied from Windows.
RUN find /app -name rg -type f -exec chmod +x {} + 2>/dev/null || true

ENV NODE_ENV=production \
    NODE_PORT=28731 \
    NODE_CONFIG_DIR=/data/config \
    NODE_WORKDIR=/data/workspaces \
    SUPER_AGENT_HARNESSES=/app/harnesses \
    IS_SANDBOX=1 \
    PYTHONUTF8=1 \
    npm_config_registry=https://registry.npmmirror.com

EXPOSE 28731

CMD ["node", "/app/daemon/dist/index.js"]
