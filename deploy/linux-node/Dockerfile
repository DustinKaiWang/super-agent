FROM node:24-bookworm-slim AS builder

WORKDIR /src
RUN corepack enable && corepack prepare pnpm@10.6.5 --activate

# Copy ONLY workspace configs + minimal node-daemon packages (NO apps/server, NO apps/web!)
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/protocol/package.json packages/protocol/
COPY packages/node-runtime/package.json packages/node-runtime/
COPY apps/node-daemon/package.json apps/node-daemon/
COPY harnesses/claude-code/package.json harnesses/claude-code/

RUN pnpm install --frozen-lockfile --filter @super-agent/node-daemon... --filter @super-agent/harness-claude-code...

COPY packages/protocol packages/protocol
COPY packages/node-runtime packages/node-runtime
COPY apps/node-daemon apps/node-daemon
COPY harnesses harnesses

RUN pnpm --filter @super-agent/protocol run build \
 && pnpm --filter @super-agent/node-runtime run build \
 && pnpm --filter @super-agent/node-daemon run build \
 && pnpm --filter @super-agent/harness-claude-code run build

RUN pnpm --filter @super-agent/node-daemon deploy --legacy --prod /app/daemon \
 && pnpm --filter @super-agent/harness-claude-code deploy --legacy --prod /app/harnesses/claude-code \
 && cp -r /src/harnesses/antigravity /app/harnesses/antigravity \
 && cp -r /src/harnesses/codex /app/harnesses/codex \
 && cp -r /src/harnesses/deepseek /app/harnesses/deepseek

FROM node:24-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    git python3 ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --from=builder /app /app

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
