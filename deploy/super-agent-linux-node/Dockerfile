FROM node:24-bookworm-slim

ARG APT_MIRROR=mirrors.aliyun.com
ARG NPM_REGISTRY=https://registry.npmmirror.com
# Set empty ("") to fall back to the official PyPI index.
ARG PIP_INDEX_URL=https://mirrors.aliyun.com/pypi/simple/

RUN if [ -n "$APT_MIRROR" ]; then \
      for f in /etc/apt/sources.list /etc/apt/sources.list.d/debian.sources; do \
        if [ -f "$f" ]; then \
          sed -i "s|deb.debian.org|${APT_MIRROR}|g; s|security.debian.org|${APT_MIRROR}|g" "$f"; \
        fi; \
      done; \
    fi \
 && apt-get update && apt-get install -y --no-install-recommends \
    git python3 python3-pip python3-venv ca-certificates curl procps \
 && rm -rf /var/lib/apt/lists/*

# Lightweight Python toolchain for the remote Operator: pip3 + venv, plus uv
# pulled from PIP_INDEX_URL as a prebuilt wheel (never the GitHub installer
# script, which is unreliable behind mainland China networks). The mirror
# defaults are written to the global config files so pip3 and uv both pick them
# up without baking a possibly-empty PIP_INDEX_URL into ENV; an empty build arg
# simply leaves the official PyPI defaults in place.
RUN if [ -n "$PIP_INDEX_URL" ]; then \
      printf '[global]\nindex-url = %s\ntimeout = 60\ndisable-pip-version-check = true\n' "$PIP_INDEX_URL" > /etc/pip.conf; \
      mkdir -p /etc/uv; \
      printf '[[index]]\nurl = "%s"\ndefault = true\n' "$PIP_INDEX_URL" > /etc/uv/uv.toml; \
    fi \
 && pip3 install --no-cache-dir --break-system-packages uv \
 && uv --version

# Pre-install pnpm, the Codex CLI, the Claude Code CLI, and the Grok Build CLI
# before `COPY app /app` so this layer stays cached when the bundled app tree
# changes. Installing pnpm globally avoids Corepack downloading it at runtime.
# `@xai-official/grok` is installed best-effort so mirrors that do not yet carry
# the package will not break the image build.
RUN npm install -g pnpm@10 @openai/codex @anthropic-ai/claude-code@2.1.358 --registry="${NPM_REGISTRY:-https://registry.npmjs.org}" \
 && (npm install -g @xai-official/grok --registry="${NPM_REGISTRY:-https://registry.npmjs.org}" || echo "[warn] @xai-official/grok pre-install skipped") \
 && npm cache clean --force

WORKDIR /app
COPY app /app

# Create persistent data directories with identical ownership and permissions.
# pnpm/npm caches live on the same /data volume as /data/workspaces so pnpm can
# hard-link packages across every worktree instead of copying across mounts.
RUN mkdir -p /data/workspaces /data/.pnpm-store /data/.npm-cache \
 && chmod 755 /data/workspaces /data/.pnpm-store /data/.npm-cache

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
    PNPM_STORE_DIR=/data/.pnpm-store \
    pnpm_config_store_dir=/data/.pnpm-store \
    npm_config_cache=/data/.npm-cache \
    ELECTRON_SKIP_BINARY_DOWNLOAD=1 \
    PYTHONUTF8=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    npm_config_registry=${NPM_REGISTRY} \
    pnpm_config_registry=${NPM_REGISTRY} \
    COREPACK_NPM_REGISTRY=${NPM_REGISTRY} \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0

EXPOSE 28731

CMD ["node", "/app/daemon/dist/index.js"]
