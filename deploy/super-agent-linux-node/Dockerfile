FROM node:24-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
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
    PYTHONUTF8=1

VOLUME ["/data/config", "/data/workspaces"]
EXPOSE 28731

CMD ["node", "/app/daemon/dist/index.js"]
