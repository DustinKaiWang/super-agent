import { exec } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { WebSocketServer, type WebSocket } from 'ws';
import { z } from 'zod';
import { HardwareSampler, HarnessManager, resolveBundledSkillsEnv } from '@super-agent/node-runtime';
import type {
  HarnessEvent,
  ImageAttachment,
  McpServerConfig,
  PermissionLevel,
  ProviderConfig,
  ReasoningEffort,
} from '@super-agent/protocol';
import { renderStatusHtml } from './status-ui.js';
import { WorkspaceSyncManager, type SyncInPayload } from './workspace-sync.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

type NodeRuntimeBridgeFilename = 'browser-mcp-bridge.js' | 'skill-mcp-bridge.js';

/**
 * Locate a compiled MCP bridge script shipped in `@super-agent/node-runtime`.
 *
 * The package is ESM-only, so `require.resolve` throws
 * `ERR_PACKAGE_PATH_NOT_EXPORTED` in packaged node deployments. Resolve via
 * Node 22 ESM first, then scan upwards for `node_modules` and fall back to the
 * monorepo-relative path for dev checkouts.
 */
function resolveNodeRuntimeBridge(filename: NodeRuntimeBridgeFilename): string | null {
  try {
    const entry = fileURLToPath(import.meta.resolve('@super-agent/node-runtime'));
    const candidate = path.join(path.dirname(entry), filename);
    if (fs.existsSync(candidate)) return candidate;
  } catch {
    // Fall through to filesystem scans if package resolution is unavailable.
  }

  let dir = __dirname;
  for (;;) {
    const candidate = path.join(
      dir,
      'node_modules',
      '@super-agent',
      'node-runtime',
      'dist',
      filename,
    );
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  const fallback = path.resolve(__dirname, '../../../packages/node-runtime/dist', filename);
  return fs.existsSync(fallback) ? fallback : null;
}

let cachedBrowserBridgePath: string | null | undefined;
let cachedSkillBridgePath: string | null | undefined;

/** Locate the compiled `browser-mcp-bridge.js` inside this node's node-runtime. */
function resolveLocalBrowserBridge(): string | null {
  if (cachedBrowserBridgePath !== undefined) return cachedBrowserBridgePath;
  cachedBrowserBridgePath = resolveNodeRuntimeBridge('browser-mcp-bridge.js');
  return cachedBrowserBridgePath;
}

/** Locate the compiled `skill-mcp-bridge.js` inside this node's node-runtime. */
function resolveLocalSkillBridge(): string | null {
  if (cachedSkillBridgePath !== undefined) return cachedSkillBridgePath;
  cachedSkillBridgePath = resolveNodeRuntimeBridge('skill-mcp-bridge.js');
  return cachedSkillBridgePath;
}

/**
 * Rewrite the control-plane's `browser` MCP server so a remote node can drive it
 * locally: point the command at this node's own Node binary and the bridge at the
 * local node-runtime build, and fill in a reachable control-plane URL when known.
 */
function rewriteRemoteMcpServers(
  servers: Record<string, McpServerConfig> | undefined,
): Record<string, McpServerConfig> | undefined {
  if (!servers || typeof servers !== 'object') return undefined;
  const out: Record<string, McpServerConfig> = { ...servers };
  const browser = out.browser;
  if (browser && typeof browser === 'object') {
    const env: Record<string, string> = { ...(browser.env ?? {}) };
    const controlUrl = process.env.SUPER_AGENT_CONTROL_URL || process.env.SUPER_AGENT_API_URL;
    if (controlUrl) {
      env.SUPER_AGENT_API_URL = controlUrl;
    } else if (!env.SUPER_AGENT_API_URL) {
      env.SUPER_AGENT_API_URL = 'http://127.0.0.1:4310';
    }
    const bridge = resolveLocalBrowserBridge();
    out.browser = {
      command: process.execPath,
      args: bridge ? [bridge] : (browser.args ?? []),
      env,
    };
  }
  const skills = out.skills;
  if (skills && typeof skills === 'object') {
    // Preserve user-configured vars (e.g. SUPER_AGENT_PROJECT_ID,
    // SUPER_AGENT_SKILL_ROLE) and point SUPER_AGENT_API_URL at a reachable
    // control plane so the local skill bridge can reach it.
    const env: Record<string, string> = { ...(skills.env ?? {}) };
    const controlUrl = process.env.SUPER_AGENT_CONTROL_URL || process.env.SUPER_AGENT_API_URL;
    if (controlUrl) {
      env.SUPER_AGENT_API_URL = controlUrl;
    } else if (!env.SUPER_AGENT_API_URL) {
      env.SUPER_AGENT_API_URL = 'http://127.0.0.1:4310';
    }
    const skillBridge = resolveLocalSkillBridge();
    out.skills = {
      command: process.execPath,
      args: skillBridge ? [skillBridge] : (skills.args ?? []),
      env,
    };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  const prefix = `${flag}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : undefined;
}

function defaultConfigDir(): string {
  if (process.env.NODE_CONFIG_DIR) return path.resolve(process.env.NODE_CONFIG_DIR);
  const arg = parseArg('--config-dir');
  if (arg) return path.resolve(arg);
  if (fs.existsSync('/data') && process.platform !== 'win32') return '/data/config';
  return path.join(os.homedir(), 'super-agent-node');
}

function defaultWorkDir(): string {
  // Windows: always stage under the OS temp dir; ignore any saved/env override.
  if (process.platform === 'win32') return path.join(os.tmpdir(), 'super-agent-node');
  if (process.env.NODE_WORK_DIR) return path.resolve(process.env.NODE_WORK_DIR);
  if (process.env.NODE_WORKDIR) return path.resolve(process.env.NODE_WORKDIR);
  const arg = parseArg('--workdir');
  if (arg) return path.resolve(arg);
  // win32 already returned above, so this branch is non-Windows only.
  if (fs.existsSync('/data')) return '/data/workspaces';
  return path.join(os.homedir(), 'super-agent-node');
}

function resolveHarnessesRoot(): string {
  const envDir = process.env.SUPER_AGENT_HARNESSES || parseArg('--harnesses');
  if (envDir && fs.existsSync(envDir)) return path.resolve(envDir);
  const candidates = [
    path.resolve(__dirname, '../harnesses'),
    path.resolve(__dirname, '../../harnesses'),
    path.resolve(__dirname, '../../../harnesses'),
    path.resolve(process.cwd(), 'harnesses'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return path.resolve(process.cwd(), 'harnesses');
}

function resolveAppVersion(): string {
  const envVersion = process.env.NODE_APP_VERSION?.trim();
  if (envVersion) return envVersion;
  try {
    const pkgPath = path.resolve(__dirname, '../package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
    if (pkg.version && pkg.version.trim()) return pkg.version.trim();
  } catch {
    // fallthrough
  }
  return 'unknown';
}

interface NodeDaemonConfig {
  nodeId: string;
  name: string;
  port: number;
  workDir: string;
}

const CONFIG_DIR = defaultConfigDir();
const CONFIG_FILE = path.join(CONFIG_DIR, 'node-config.json');
fs.mkdirSync(CONFIG_DIR, { recursive: true });

const DEFAULT_NODE_PORT = 28731;

function loadOrCreateConfig(): NodeDaemonConfig {
  const hostSlug = os.hostname().toLowerCase().replace(/[^a-z0-9-]/g, '-');
  const defaultId = `node-${hostSlug}`;
  let saved: Partial<NodeDaemonConfig> = {};
  if (fs.existsSync(CONFIG_FILE)) {
    try {
      saved = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) as Partial<NodeDaemonConfig>;
    } catch {
      saved = {};
    }
  }

  const cfg: NodeDaemonConfig = {
    nodeId: process.env.NODE_ID || parseArg('--id') || saved.nodeId || defaultId,
    name: process.env.NODE_NAME || parseArg('--name') || saved.name || os.hostname(),
    port: Number(process.env.NODE_PORT || parseArg('--port') || saved.port || DEFAULT_NODE_PORT),
    // workDir is always derived from the platform default; never restored from
    // saved config or changed remotely.
    workDir: defaultWorkDir(),
  };

  fs.mkdirSync(cfg.workDir, { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), 'utf8');
  return cfg;
}

const config = loadOrCreateConfig();
const APP_VERSION = resolveAppVersion();
const HARNESSES_ROOT = resolveHarnessesRoot();
const sampler = new HardwareSampler();
// Resolve bundled-skill paths on THIS node's filesystem only: the packaged
// node bundle ships its own `bundled-skills` + `node_modules`, so a path from
// the control plane (a different machine) is never used.
const harnessManager = new HarnessManager(HARNESSES_ROOT, {
  env: resolveBundledSkillsEnv({ entryDir: __dirname }),
});
const workspaceSync = new WorkspaceSyncManager();

const logs: string[] = [];
function log(msg: string): void {
  const line = `[${new Date().toLocaleTimeString()}] ${msg}`;
  logs.push(line);
  if (logs.length > 80) logs.shift();
  console.log(`[node-daemon] ${line}`);
}

const activeSessions = new Set<string>();
const controlClients = new Set<WebSocket>();

function broadcastControl(msg: Record<string, unknown>): void {
  const payload = JSON.stringify(msg);
  for (const ws of controlClients) {
    if (ws.readyState === ws.OPEN) {
      ws.send(payload);
    }
  }
}

harnessManager.on('event', ({ harnessId, event }: { harnessId: string; event: HarnessEvent }) => {
  if ('sessionId' in event && event.sessionId) {
    if (event.type === 'turn_completed' || event.type === 'error') {
      activeSessions.delete(event.sessionId);
      log(`Session ${event.sessionId} ${event.type}`);
    }
  }

  broadcastControl({ type: 'harness.event', harnessId, event });

  // Push live diff back to Control Plane after tool results and turn completion
  if (
    (event.type === 'tool_result' || event.type === 'turn_completed') &&
    'sessionId' in event &&
    event.sessionId
  ) {
    const sid = event.sessionId;
    const meta = workspaceSync.getSessionWorkspace(sid);
    if (meta) {
      void workspaceSync.computeSessionDiff(sid).then((diff) => {
        broadcastControl({ type: 'session.diff', sessionId: sid, branch: meta.branch, diff });
      });
    }
  }
});

harnessManager.on('stderr', ({ harnessId, text }: { harnessId: string; text: string }) => {
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    log(`[${harnessId}:stderr] ${line.slice(0, 220)}`);
  }
});

harnessManager.on('exit', ({ harnessId, code }: { harnessId: string; code: number | null }) => {
  log(`Harness ${harnessId} exited (code=${code})`);
});

const VIRTUAL_IFACE_RE =
  /clash|mihomo|sing-box|v2ray|tun\b|vmware|vmnet|virtualbox|vbox|vethernet|hyper-v|wsl|docker|br-|loopback|npcap/i;
const PREFERRED_IFACE_RE = /^(以太网|ethernet|wlan|wi-fi|en0|eth0)/i;

function listLanAddresses(port: number): Array<{ url: string; iface: string; primary: boolean }> {
  const out: Array<{ url: string; iface: string; primary: boolean; score: number }> = [];
  const ifaces = os.networkInterfaces();
  for (const [iface, list] of Object.entries(ifaces)) {
    for (const addr of list ?? []) {
      if (addr.family !== 'IPv4') continue;
      const ip = addr.address;
      const isFakeIp =
        addr.internal || ip.startsWith('198.18.') || ip.startsWith('198.19.') || ip.startsWith('169.254.');
      const isVirtual = isFakeIp || VIRTUAL_IFACE_RE.test(iface);
      const isPreferred = !isVirtual && PREFERRED_IFACE_RE.test(iface);
      out.push({
        url: `http://${ip}:${port}`,
        iface,
        primary: !isVirtual,
        score: isPreferred ? 0 : !isVirtual ? 1 : addr.internal ? 3 : 2,
      });
    }
  }
  out.sort((a, b) => a.score - b.score);
  return out.map(({ url, iface, primary }) => ({ url, iface, primary }));
}

function getDiscoveredAdapterIds(): string[] {
  return harnessManager.listDiscovered().map((d) => d.manifest.id);
}

const app = new Hono();
app.use('*', cors());

/* ==================== LOCAL MINIMAL STATUS UI ==================== */

app.get('/', (c) => c.html(renderStatusHtml(APP_VERSION)));

app.get('/local/status', async (c) => {
  const specs = await sampler.collectSpecs(config.workDir);
  const metrics = await sampler.collectMetrics(activeSessions.size, config.workDir);
  return c.json({
    version: APP_VERSION,
    nodeId: config.nodeId,
    name: config.name,
    port: config.port,
    addresses: listLanAddresses(config.port),
    harnesses: getDiscoveredAdapterIds(),
    specs,
    metrics,
    activeTasks: activeSessions.size,
    connectedClients: controlClients.size,
    logs,
  });
});

app.post('/local/config', async (c) => {
  // Only basic identity fields may be changed remotely. workDir is fixed by
  // the platform default and token auth has been removed entirely.
  const body = z
    .object({
      name: z.string().optional(),
    })
    .parse(await c.req.json());

  if (body.name && body.name.trim()) {
    config.name = body.name.trim();
  }
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), 'utf8');
  log(`Updated config: name=${config.name}`);
  return c.json({ ok: true, name: config.name });
});

/* ==================== LOCAL GRACEFUL SHUTDOWN ==================== */

function isLoopbackRemote(addr: string | undefined | null): boolean {
  if (!addr) return false;
  const ip = addr.trim().replace(/^::ffff:/i, '').replace(/^\[|\]$/g, '').toLowerCase();
  return ip === '127.0.0.1' || ip === '::1';
}

function gracefulShutdown(reason: string): void {
  log(`Shutting down (${reason})`);
  clearInterval(hbTimer);
  harnessManager.disposeAll();
  if (httpServer) {
    httpServer.close(() => process.exit(0));
    // Fallback in case lingering connections block close()
    setTimeout(() => process.exit(0), 1500).unref();
  } else {
    process.exit(0);
  }
}

app.post('/local/shutdown', (c) => {
  // Trust only the TCP peer address; reject non-loopback callers
  const env = c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined;
  const remoteAddr = env?.incoming?.socket?.remoteAddress;
  if (!isLoopbackRemote(remoteAddr)) {
    log(`Rejected shutdown request from ${remoteAddr || 'unknown'}`);
    return c.json({ ok: false, error: 'Forbidden: local only' }, 403);
  }
  // Reply first, then clean up after the response has been flushed
  setTimeout(() => gracefulShutdown('local/shutdown'), 80);
  return c.json({ ok: true });
});

/* ==================== CONTROL PLANE API ==================== */

app.get('/api/info', async (c) => {
  const specs = await sampler.collectSpecs(config.workDir);
  const metrics = await sampler.collectMetrics(activeSessions.size, config.workDir);
  return c.json({
    nodeId: config.nodeId,
    name: config.name,
    workDir: config.workDir,
    specs,
    metrics,
    harnesses: getDiscoveredAdapterIds(),
    activeTasks: activeSessions.size,
  });
});

app.post('/api/probe', async (c) => {
  const body = z
    .object({
      harnessId: z.string().min(1),
      provider: z
        .object({
          mode: z.enum(['sdk', 'cli']).optional(),
          cliPath: z.string().optional(),
          baseUrl: z.string().optional(),
          apiKey: z.string().optional(),
          customHeaders: z.string().optional(),
          fixAnthropicUsage: z.boolean().optional(),
          autoCompactTokens: z.number().int().positive().optional(),
        })
        .optional(),
    })
    .parse(await c.req.json());
  try {
    const res = await harnessManager.probe(body.harnessId, body.provider);
    return c.json(res);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.post('/api/workspaces/:projectId/sync-in', async (c) => {
  const projectId = c.req.param('projectId');
  const payload = (await c.req.json()) as SyncInPayload;
  const repoKey = typeof payload.repoKey === 'string' ? payload.repoKey : undefined;
  try {
    const meta = await workspaceSync.syncIn(config.workDir, projectId, { ...payload, repoKey });
    const repoLabel = repoKey?.trim() ? ` [repo=${repoKey.trim()}]` : '';
    log(`Synced workspace ${projectId}/${payload.sessionId}${repoLabel} (${meta.mode}) -> ${meta.worktreePath}`);
    return c.json({
      ok: true,
      mode: meta.mode,
      cwd: meta.worktreePath,
      branch: meta.branch,
      baseBranch: meta.baseBranch,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log(`Sync-in error (${projectId}): ${msg}`);
    return c.json({ error: msg }, 400);
  }
});

app.get('/api/workspaces/:sessionId/diff', async (c) => {
  const sid = c.req.param('sessionId');
  const diff = await workspaceSync.computeSessionDiff(sid);
  const meta = workspaceSync.getSessionWorkspace(sid);
  return c.json({ branch: meta?.branch ?? 'main', diff });
});

app.post('/api/workspaces/:sessionId/export-changes', async (c) => {
  const sid = c.req.param('sessionId');
  try {
    const res = await workspaceSync.exportChanges(sid);
    log(`Exported changes for ${sid} (${res.diff.length} files changed)`);
    return c.json(res);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

/* ==================== START SERVER + CONTROL WEBSOCKET ==================== */

const httpServer = serve(
  {
    fetch: app.fetch,
    hostname: '0.0.0.0',
    port: config.port,
  },
  (info) => {
    log(`Node "${config.name}" (${config.nodeId}) listening on http://0.0.0.0:${info.port}`);
    log(`Status UI:  http://127.0.0.1:${info.port}`);
    const primaryUrls = listLanAddresses(info.port)
      .filter((a) => a.primary)
      .map((a) => `${a.url} (${a.iface})`);
    log(`LAN URLs:   ${primaryUrls.join(', ') || `http://127.0.0.1:${info.port}`}`);
    log(`Harnesses:  ${getDiscoveredAdapterIds().join(', ') || '(none)'}`);

    if (process.env.NODE_OPEN_BROWSER === '1' && process.platform === 'win32') {
      exec(`start "" "http://127.0.0.1:${info.port}"`, { windowsHide: true });
    }
  },
);

const wss = new WebSocketServer({ server: httpServer as never, path: '/ws/control' });

wss.on('connection', (ws) => {
  // Token auth removed: all connecting control planes are accepted.
  controlClients.add(ws);
  log(`Control Plane connected (${controlClients.size} active)`);

  // Send immediate heartbeat on connect
  void (async () => {
    const specs = await sampler.collectSpecs(config.workDir);
    const metrics = await sampler.collectMetrics(activeSessions.size, config.workDir);
    ws.send(
      JSON.stringify({
        type: 'heartbeat',
        nodeId: config.nodeId,
        name: config.name,
        specs,
        metrics,
        harnesses: getDiscoveredAdapterIds(),
        workDir: config.workDir,
      }),
    );
  })();

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
      if (msg.type === 'run_turn') {
        const sessionId = String(msg.sessionId || '');
        const harnessId = String(msg.harnessId || '');
        const meta = workspaceSync.getSessionWorkspace(sessionId);
        const rawCwd = meta?.worktreePath || String(msg.cwd || '');
        const cwd = rawCwd && fs.existsSync(rawCwd) ? rawCwd : config.workDir;

        // Stage any transferred image attachments into temp storage
        const rawAttachments = Array.isArray(msg.attachments)
          ? (msg.attachments as Array<ImageAttachment & { dataBase64?: string }>)
          : [];
        const stagedAttachments: ImageAttachment[] = [];
        if (rawAttachments.length > 0) {
          const attDir = path.join(os.tmpdir(), 'super-agent-node-att', sessionId.replace(/[^a-zA-Z0-9._-]/g, '_'));
          fs.mkdirSync(attDir, { recursive: true });
          for (const a of rawAttachments) {
            if (a.dataBase64) {
              const ext = a.mimeType.includes('jpeg')
                ? 'jpg'
                : a.mimeType.includes('webp')
                  ? 'webp'
                  : a.mimeType.includes('gif')
                    ? 'gif'
                    : 'png';
              const fp = path.join(attDir, `${a.id}.${ext}`);
              fs.writeFileSync(fp, Buffer.from(a.dataBase64, 'base64'));
              stagedAttachments.push({ id: a.id, name: a.name, mimeType: a.mimeType, url: a.url, filePath: fp });
            }
          }
        }

        activeSessions.add(sessionId);
        log(`Running turn: session=${sessionId}, engine=${harnessId}, model=${String(msg.model || '')}`);

        // Unified thinking intensity: forward only valid non-`auto` values; the
        // adapter ignores `undefined`/`'auto'` and never injects a limit.
        const rawEffort = msg.reasoningEffort;
        const reasoningEffort: ReasoningEffort | undefined =
          rawEffort === 'low' || rawEffort === 'medium' || rawEffort === 'high' || rawEffort === 'max'
            ? rawEffort
            : undefined;

        harnessManager.runTurn({
          harnessId,
          sessionId,
          providerSessionId: (msg.providerSessionId as string | null | undefined) ?? null,
          model: String(msg.model || ''),
          cwd,
          permissionLevel: (msg.permissionLevel as PermissionLevel) || 'workspace-auto',
          reasoningEffort,
          provider: msg.provider as ProviderConfig | undefined,
          systemAppend: typeof msg.systemAppend === 'string' ? msg.systemAppend : undefined,
          mcpServers: rewriteRemoteMcpServers(
            msg.mcpServers && typeof msg.mcpServers === 'object'
              ? (msg.mcpServers as Record<string, McpServerConfig>)
              : undefined,
          ),
          prompt: String(msg.prompt || ''),
          attachments: stagedAttachments.length > 0 ? stagedAttachments : undefined,
        });
      } else if (msg.type === 'cancel') {
        const sessionId = String(msg.sessionId || '');
        const harnessId = String(msg.harnessId || '');
        activeSessions.delete(sessionId);
        harnessManager.cancelSession(harnessId, sessionId);
        log(`Canceled session ${sessionId}`);
      } else if (msg.type === 'compact_session') {
        const sessionId = String(msg.sessionId || '');
        const harnessId = String(msg.harnessId || '');
        const reqId = String(msg.reqId || '');
        const meta = workspaceSync.getSessionWorkspace(sessionId);
        const rawCwd =
          meta?.worktreePath ||
          (typeof msg.cwd === 'string' && msg.cwd.trim() ? msg.cwd.trim() : '');
        const cwd = rawCwd && fs.existsSync(rawCwd) ? rawCwd : config.workDir;
        log(`Compacting session ${sessionId} via ${harnessId}`);
        void harnessManager
          .compactSession({
            harnessId,
            sessionId,
            providerSessionId: String(msg.providerSessionId || ''),
            model: String(msg.model || ''),
            cwd,
            permissionLevel: (msg.permissionLevel as PermissionLevel) || 'workspace-auto',
            provider: msg.provider as ProviderConfig | undefined,
            customInstructions:
              typeof msg.customInstructions === 'string' ? msg.customInstructions : undefined,
          })
          .then((event) => {
            broadcastControl({ type: 'harness.event', harnessId, event });
            log(`Compacted session ${sessionId}`);
          })
          .catch((err) => {
            broadcastControl({
              type: 'harness.event',
              harnessId,
              event: {
                type: 'error',
                sessionId,
                reqId,
                code: 'COMPACT_FAILED',
                message: err instanceof Error ? err.message : String(err),
              },
            });
            log(`Compact failed for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`);
          });
      } else if (msg.type === 'approval_response') {
        harnessManager.respondApproval(
          String(msg.harnessId || ''),
          String(msg.sessionId || ''),
          String(msg.approvalId || ''),
          msg.decision as 'allow' | 'allow_session' | 'deny',
        );
      }
    } catch (err) {
      log(`WS message error: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  ws.on('close', () => {
    controlClients.delete(ws);
    log(`Control Plane disconnected (${controlClients.size} active)`);
  });
});

// 5s hardware heartbeat to all connected Control Planes
const hbTimer = setInterval(() => {
  if (controlClients.size === 0) return;
  void (async () => {
    const specs = await sampler.collectSpecs(config.workDir);
    const metrics = await sampler.collectMetrics(activeSessions.size, config.workDir);
    broadcastControl({
      type: 'heartbeat',
      nodeId: config.nodeId,
      name: config.name,
      specs,
      metrics,
      harnesses: getDiscoveredAdapterIds(),
      workDir: config.workDir,
    });
  })();
}, 5000);

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
