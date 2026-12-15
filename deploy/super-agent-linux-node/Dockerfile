FROM node:24-bookworm-slim

ARG APT_MIRROR=mirrors.aliyun.com
ARG NPM_REGISTRY=https://registry.npmmirror.com

RUN if [ -n "$APT_MIRROR" ]; then \
      for f in /etc/apt/sources.list /etc/apt/sources.list.d/debian.sources; do \
        if [ -f "$f" ]; then \
          sed -i "s|deb.debian.org|${APT_MIRROR}|g; s|security.debian.org|${APT_MIRROR}|g" "$f"; \
        fi; \
      done; \
    fi \
 && apt-get update && apt-get install -y --no-install-recommends \
    git python3 ca-certificates curl procps \
 && rm -rf /var/lib/apt/lists/*

# Pre-install pnpm and the Codex CLI before `COPY app /app` so this layer stays
# cached when the bundled app tree changes. Installing pnpm globally avoids
# Corepack downloading it at runtime.
RUN npm install -g pnpm@10 @openai/codex --registry="${NPM_REGISTRY:-https://registry.npmjs.org}" \
 && npm cache clean --force

WORKDIR /app
COPY app /app

# Restore execute bits for embedded ripgrep binaries copied from Windows.
RUN find /app -name rg -type f -exec chmod +x {} + 2>/dev/null || true

# NODE_ENV is intentionally not set to production: the remote Operator runs
# `pnpm install` inside worktrees and would otherwise skip devDependencies
# (typescript, vite, tsx).
ENV NODE_PORT=28731 \
    NODE_CONFIG_DIR=/data/config \
    NODE_WORKDIR=/data/workspaces \
    SUPER_AGENT_HARNESSES=/app/harnesses \
    IS_SANDBOX=1 \
    PYTHONUTF8=1 \
    npm_config_registry=${NPM_REGISTRY} \
    pnpm_config_registry=${NPM_REGISTRY} \
    COREPACK_NPM_REGISTRY=${NPM_REGISTRY} \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0

EXPOSE 28731

CMD ["node", "/app/daemon/dist/index.js"]
