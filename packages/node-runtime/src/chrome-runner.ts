import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type {
  BrowserCdpDiscovery,
  BrowserChromeDetect,
  BrowserConnectionSource,
  BrowserMode,
  BrowserSession,
} from '@super-agent/protocol';

/* ============================================================
   CHROME DETECTION (host machine only — never downloads Chrome)
   ============================================================ */

export interface DetectChromeDeps {
  /** Override for tests; defaults to `process.platform`. */
  platform?: NodeJS.Platform;
  /** Override for tests; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Override for tests; defaults to `fs.existsSync`. Never fed real Windows paths on POSIX. */
  existsSync?: (candidate: string) => boolean;
}

const CHROME_NOT_FOUND_HINT =
  '未检测到本机 Chrome，请安装 Google Chrome 或设置 SUPER_AGENT_CHROME_PATH 环境变量';

/**
 * Probe the host for an existing Google Chrome / Chromium binary.
 *
 * Zero-kernel-bundling policy: this only *locates* an already-installed browser
 * and never downloads one. Detection order is env override → platform defaults.
 */
export function detectSystemChrome(deps: DetectChromeDeps = {}): BrowserChromeDetect {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const exists = deps.existsSync ?? fs.existsSync;

  const envPath = env.SUPER_AGENT_CHROME_PATH?.trim();
  if (envPath && exists(envPath)) {
    return { found: true, executablePath: envPath, source: 'env', hint: null };
  }

  const candidates: string[] = [];
  if (platform === 'win32') {
    const programFiles = env.ProgramFiles ?? 'C:\\Program Files';
    const programFilesX86 = env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
    const localAppData = env.LOCALAPPDATA;
    candidates.push(
      path.win32.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.win32.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    );
    if (localAppData) {
      candidates.push(path.win32.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    }
  } else if (platform === 'darwin') {
    candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
    const home = env.HOME;
    if (home) {
      candidates.push(
        path.posix.join(home, 'Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'),
      );
    }
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
    );
  }

  for (const candidate of candidates) {
    if (exists(candidate)) {
      return { found: true, executablePath: candidate, source: 'system', hint: null };
    }
  }

  return { found: false, executablePath: null, source: 'none', hint: CHROME_NOT_FOUND_HINT };
}

/* ============================================================
   LOCAL CDP VALIDATION & EXISTING CHROME DISCOVERY
   ============================================================ */

const ALLOWED_CDP_PROTOCOLS = new Set(['http:', 'https:', 'ws:', 'wss:']);
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

const CDP_DISCOVERY_NOT_FOUND_HINT =
  '未发现已开启远程调试的 Chrome。可在 Chrome 144+ 打开 chrome://inspect/#remote-debugging，或以 --remote-debugging-port=9222 启动 Chrome，或手动填写本地 CDP 地址。';

export interface CdpProbeResult {
  ok: boolean;
  browserVersion?: string | null;
}

export type CdpProbeFn = (
  cdpUrl: string,
  timeoutMs: number,
) => Promise<boolean | CdpProbeResult>;

export interface DiscoverExistingChromeDeps {
  /** Override for tests; defaults to `process.platform`. */
  platform?: NodeJS.Platform;
  /** Override for tests; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Override for tests; defaults to `os.homedir`. */
  homedir?: () => string;
  /** Override for tests; defaults to `fs.existsSync`. */
  exists?: (candidate: string) => boolean;
  /** Override for tests; defaults to `(p) => fs.readFileSync(p, 'utf8')`. */
  readFile?: (filePath: string) => string;
  /** Override CDP `/json/version` probe (tests). */
  probeCdp?: CdpProbeFn;
  /** Per-endpoint probe timeout in ms (default 1_000). */
  probeTimeoutMs?: number;
}

/**
 * Strictly validate that a CDP URL points to a local loopback endpoint using
 * `http:`, `https:`, `ws:`, or `wss:` (SSRF guard). Returns the normalized URL
 * without trailing slash(es).
 */
export function validateLocalCdpUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('CDP 地址不能为空');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`CDP 地址格式无效：${trimmed}`);
  }
  if (!ALLOWED_CDP_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(`CDP 地址协议不受支持：${parsed.protocol}（仅允许 http/https/ws/wss）`);
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!LOOPBACK_HOSTNAMES.has(hostname)) {
    throw new Error(`CDP 地址仅允许本机 loopback（127.0.0.1 / localhost / ::1），已拒绝：${parsed.hostname}`);
  }
  if (parsed.port !== '') {
    const portNum = Number(parsed.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      throw new Error(`CDP 地址端口非法：${parsed.port}（允许范围 1-65535）`);
    }
  }
  return parsed.toString().replace(/\/+$/, '');
}

/**
 * Parse a Chromium `DevToolsActivePort` file: line 1 is the TCP port
 * (`1..65535`), line 2 is the WebSocket path starting with `/`.
 */
export function parseDevToolsActivePort(
  content: string,
): { port: number; wsPath: string } | null {
  const lines = content.split(/\r?\n/);
  if (lines.length < 2) return null;
  const portRaw = lines[0].trim();
  const wsPath = lines[1].trim();
  if (!/^\d+$/.test(portRaw)) return null;
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (!wsPath.startsWith('/') || /\s/.test(wsPath)) return null;
  return { port, wsPath };
}

function toHttpProbeBaseUrl(cdpUrl: string): string {
  const parsed = new URL(cdpUrl);
  if (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') {
    const httpProto = parsed.protocol === 'wss:' ? 'https:' : 'http:';
    return `${httpProto}//${parsed.host}`;
  }
  return parsed.toString().replace(/\/+$/, '');
}

async function probeCdpVersion(cdpUrl: string, timeoutMs: number): Promise<CdpProbeResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const base = toHttpProbeBaseUrl(cdpUrl);
    const res = await fetch(base + '/json/version', { signal: controller.signal });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return { ok: false, browserVersion: null };
    }
    try {
      const data = (await res.json()) as { Browser?: unknown };
      const browserVersion = typeof data?.Browser === 'string' ? data.Browser : null;
      return { ok: true, browserVersion };
    } catch {
      return { ok: true, browserVersion: null };
    }
  } catch {
    return { ok: false, browserVersion: null };
  } finally {
    clearTimeout(timer);
  }
}

async function probeCdpEndpoint(cdpUrl: string, timeoutMs: number): Promise<boolean> {
  const result = await probeCdpVersion(cdpUrl, timeoutMs);
  return result.ok;
}

function normalizeProbeResult(res: boolean | CdpProbeResult): { ok: boolean; browserVersion: string | null } {
  if (typeof res === 'boolean') {
    return { ok: res, browserVersion: null };
  }
  return { ok: res.ok, browserVersion: res.browserVersion ?? null };
}

function getDevToolsActivePortCandidates(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  home: string,
): string[] {
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA;
    if (!localAppData) return [];
    return [
      path.win32.join(localAppData, 'Google', 'Chrome', 'User Data', 'DevToolsActivePort'),
      path.win32.join(localAppData, 'Google', 'Chrome Beta', 'User Data', 'DevToolsActivePort'),
      path.win32.join(localAppData, 'Google', 'Chrome SxS', 'User Data', 'DevToolsActivePort'),
      path.win32.join(localAppData, 'Microsoft', 'Edge', 'User Data', 'DevToolsActivePort'),
      path.win32.join(localAppData, 'Chromium', 'User Data', 'DevToolsActivePort'),
    ];
  }
  if (platform === 'darwin') {
    return [
      path.posix.join(home, 'Library', 'Application Support', 'Google', 'Chrome', 'DevToolsActivePort'),
      path.posix.join(home, 'Library', 'Application Support', 'Google', 'Chrome Beta', 'DevToolsActivePort'),
      path.posix.join(home, 'Library', 'Application Support', 'Google', 'Chrome Canary', 'DevToolsActivePort'),
      path.posix.join(home, 'Library', 'Application Support', 'Microsoft Edge', 'DevToolsActivePort'),
      path.posix.join(home, 'Library', 'Application Support', 'Chromium', 'DevToolsActivePort'),
    ];
  }
  return [
    path.posix.join(home, '.config', 'google-chrome', 'DevToolsActivePort'),
    path.posix.join(home, '.config', 'google-chrome-beta', 'DevToolsActivePort'),
    path.posix.join(home, '.config', 'chromium', 'DevToolsActivePort'),
    path.posix.join(home, '.config', 'microsoft-edge', 'DevToolsActivePort'),
  ];
}

/**
 * Discover an already-running local Chrome/Chromium/Edge remote debugging
 * endpoint by scanning platform `DevToolsActivePort` files and falling back to
 * `http://127.0.0.1:9222`. Stale `DevToolsActivePort` files whose endpoint does
 * not respond are skipped.
 */
export async function discoverExistingChromeCdp(
  deps: DiscoverExistingChromeDeps = {},
): Promise<BrowserCdpDiscovery> {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const home = (deps.homedir ?? os.homedir)();
  const exists = deps.exists ?? fs.existsSync;
  const readFile = deps.readFile ?? ((filePath: string) => fs.readFileSync(filePath, 'utf8'));
  const probe = deps.probeCdp ?? probeCdpVersion;
  const timeoutMs = deps.probeTimeoutMs ?? 1_000;

  const candidates = getDevToolsActivePortCandidates(platform, env, home);
  for (const portFile of candidates) {
    if (!exists(portFile)) continue;
    let content: string;
    try {
      content = readFile(portFile);
    } catch {
      continue;
    }
    const parsed = parseDevToolsActivePort(content);
    if (!parsed) continue;
    const cdpUrl = `http://127.0.0.1:${parsed.port}`;
    const result = normalizeProbeResult(await probe(cdpUrl, timeoutMs));
    if (result.ok) {
      return {
        found: true,
        cdpUrl,
        source: 'devtools-active-port',
        portFile,
        browserVersion: result.browserVersion,
        hint: null,
      };
    }
  }

  const defaultUrl = 'http://127.0.0.1:9222';
  const fallback = normalizeProbeResult(await probe(defaultUrl, timeoutMs));
  if (fallback.ok) {
    return {
      found: true,
      cdpUrl: defaultUrl,
      source: 'default-port',
      portFile: null,
      browserVersion: fallback.browserVersion,
      hint: null,
    };
  }

  return {
    found: false,
    cdpUrl: null,
    source: 'none',
    portFile: null,
    browserVersion: null,
    hint: CDP_DISCOVERY_NOT_FOUND_HINT,
  };
}

/* ============================================================
   PROCESS LAUNCHER ABSTRACTION (injectable for hermetic tests)
   ============================================================ */

export interface LaunchContext {
  projectId: string;
  executablePath: string;
  args: string[];
  port: number;
  userDataDir: string;
  mode: BrowserMode;
}

export interface ChromeExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
}

/** Handle to a launched Chrome process, abstracted so tests can fake it. */
export interface ChromeProcessHandle {
  pid: number | null;
  /** Synchronous liveness check when the underlying process can report it. */
  isAlive?(): boolean;
  /** Register a one-shot-style listener for process exit. */
  onExit(listener: (info: ChromeExitInfo) => void): void;
  /** Resolves when the underlying process exits. */
  readonly exited: Promise<ChromeExitInfo>;
  /** Directly signal the single process (fallback when tree-kill is unavailable). */
  kill(signal?: NodeJS.Signals): void;
}

export interface ChromeLauncher {
  /** Pick a currently-free loopback TCP port. */
  allocatePort(): Promise<number>;
  /** Spawn the Chrome process; must not block on CDP readiness. */
  launch(ctx: LaunchContext): ChromeProcessHandle;
  /** Poll the CDP endpoint until ready or throw after `timeoutMs`. */
  waitForCdp(port: number, timeoutMs: number): Promise<void>;
  /** Kill the whole process tree rooted at `pid`. */
  killTree(pid: number | null, handle: ChromeProcessHandle): Promise<void>;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function findFreeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address && typeof address === 'object' && typeof address.port === 'number') {
        const port = address.port;
        server.close(() => resolve(port));
      } else {
        server.close(() => reject(new Error('无法分配本地调试端口')));
      }
    });
  });
}

async function waitForCdpReady(port: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const url = `http://127.0.0.1:${port}/json/version`;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // endpoint not up yet — keep polling
    }
    await delay(250);
  }
  throw new Error(`CDP 端点 ${url} 在 ${timeoutMs}ms 内未就绪`);
}

function createDefaultLauncher(): ChromeLauncher {
  return {
    allocatePort: findFreeLoopbackPort,

    launch(ctx: LaunchContext): ChromeProcessHandle {
      const child = spawn(ctx.executablePath, ctx.args, {
        stdio: 'ignore',
        windowsHide: ctx.mode === 'headless',
        detached: process.platform !== 'win32',
      });

      const listeners: Array<(info: ChromeExitInfo) => void> = [];
      let resolveExited!: (info: ChromeExitInfo) => void;
      const exited = new Promise<ChromeExitInfo>((resolve) => {
        resolveExited = resolve;
      });
      let exitedInfo: ChromeExitInfo | null = null;
      const finish = (info: ChromeExitInfo) => {
        if (exitedInfo) return;
        exitedInfo = info;
        resolveExited(info);
        for (const listener of listeners) listener(info);
      };
      child.once('exit', (code, signal) => finish({ code, signal }));
      child.once('error', () => finish({ code: null, signal: null }));

      return {
        pid: child.pid ?? null,
        exited,
        isAlive() {
          return (
            exitedInfo === null &&
            child.pid != null &&
            child.exitCode === null &&
            child.signalCode === null &&
            !child.killed
          );
        },
        onExit(listener) {
          listeners.push(listener);
        },
        kill(signal) {
          try {
            child.kill(signal ?? 'SIGKILL');
          } catch {
            // process already gone
          }
        },
      };
    },

    waitForCdp: waitForCdpReady,

    async killTree(pid, handle) {
      if (pid != null && process.platform === 'win32') {
        await new Promise<void>((resolve) => {
          const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
          killer.once('exit', () => resolve());
          killer.once('error', () => resolve());
        });
      } else if (pid != null) {
        try {
          // Negative pid targets the detached process group.
          process.kill(-pid, 'SIGKILL');
        } catch {
          handle.kill('SIGKILL');
        }
      } else {
        handle.kill('SIGKILL');
      }

      await Promise.race([handle.exited, delay(3000)]).catch(() => undefined);
    },
  };
}

/* ============================================================
   CHROME MANAGER (per-project hosted Chrome lifecycle)
   ============================================================ */

export interface ChromeManagerOptions {
  /** Root directory under which each project gets an isolated profile dir. */
  profilesRootDir: string;
  /** Broadcast whenever a session's state changes. */
  onStateChange?: (session: BrowserSession) => void;
  /** Override detection (tests). */
  detectChrome?: () => BrowserChromeDetect;
  /** Override process/port primitives (tests). */
  launcher?: ChromeLauncher;
  /** Override profile-dir creation (tests). Defaults to `fs.mkdirSync(..., { recursive: true })`. */
  ensureUserDataDir?: (dir: string) => void;
  /** CDP readiness timeout in ms (default 10_000). */
  cdpTimeoutMs?: number;
  /** CDP liveness probe timeout in ms (default 1_000). */
  cdpProbeTimeoutMs?: number;
  /** Override CDP liveness probing (tests). */
  probeCdp?: (cdpUrl: string, timeoutMs: number) => Promise<boolean>;
  /** Override existing Chrome CDP discovery (tests). */
  discoverCdp?: () => Promise<BrowserCdpDiscovery>;
}

type InternalStatus = 'closed' | 'running' | 'takeover';

interface ManagedChrome {
  mode: BrowserMode;
  status: InternalStatus;
  connectionSource: BrowserConnectionSource;
  cdpUrl: string | null;
  pid: number | null;
  userDataDir: string | null;
  lastError: string | null;
  handle: ChromeProcessHandle | null;
  port: number | null;
  /** Set while the process is being killed on purpose so exit handlers stand down. */
  expectedExit: boolean;
  /** Serializes concurrent start() calls for the same project. */
  startPromise: Promise<BrowserSession> | null;
  devtoolsMcpEnabled: boolean;
  devtoolsMcpStatus: 'off' | 'ready' | 'error';
  devtoolsMcpError: string | null;
  updatedAt: string;
}

function nowIso(): string {
  return new Date().toISOString();
}

function isHandleAlive(handle: ChromeProcessHandle): boolean {
  try {
    return handle.isAlive ? handle.isAlive() : true;
  } catch {
    return false;
  }
}

/** Map an arbitrary project id onto a safe single-segment directory name. */
function safeProjectDirName(projectId: string): string {
  const cleaned = projectId
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/^[._]+/, '_')
    .slice(0, 120);
  return cleaned.length > 0 ? cleaned : 'project';
}

/** Build the Chrome command-line args for a hosted instance. */
export function buildChromeArgs(opts: { port: number; userDataDir: string; mode: BrowserMode }): string[] {
  const args = [
    `--remote-debugging-port=${opts.port}`,
    '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${opts.userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
  ];
  if (opts.mode === 'headless') {
    args.push('--headless=new');
  }
  return args;
}

export class ChromeManager {
  private readonly profilesRootDir: string;
  private readonly onStateChange?: (session: BrowserSession) => void;
  private readonly detectChrome: () => BrowserChromeDetect;
  private readonly launcher: ChromeLauncher;
  private readonly ensureUserDataDir: (dir: string) => void;
  private readonly cdpTimeoutMs: number;
  private readonly cdpProbeTimeoutMs: number;
  private readonly probeCdp: (cdpUrl: string, timeoutMs: number) => Promise<boolean>;
  private readonly discoverCdp: () => Promise<BrowserCdpDiscovery>;
  private readonly sessions = new Map<string, ManagedChrome>();

  constructor(options: ChromeManagerOptions) {
    this.profilesRootDir = options.profilesRootDir;
    this.onStateChange = options.onStateChange;
    this.detectChrome = options.detectChrome ?? (() => detectSystemChrome());
    this.launcher = options.launcher ?? createDefaultLauncher();
    this.ensureUserDataDir =
      options.ensureUserDataDir ?? ((dir) => fs.mkdirSync(dir, { recursive: true }));
    this.cdpTimeoutMs = options.cdpTimeoutMs ?? 10_000;
    this.cdpProbeTimeoutMs = options.cdpProbeTimeoutMs ?? 1_000;
    this.probeCdp = options.probeCdp ?? probeCdpEndpoint;
    this.discoverCdp =
      options.discoverCdp ??
      (() => discoverExistingChromeCdp({ probeTimeoutMs: this.cdpProbeTimeoutMs }));
  }

  /** Current snapshot for a project (a never-started project reads as closed). */
  getState(projectId: string): BrowserSession {
    this.reconcileProcess(projectId);
    return this.toSession(projectId);
  }

  listStates(): BrowserSession[] {
    const ids = [...this.sessions.keys()];
    for (const projectId of ids) this.reconcileProcess(projectId);
    return ids.map((projectId) => this.toSession(projectId));
  }

  /**
   * Authoritative liveness check used by the HTTP state endpoint: verifies the
   * managed process and probes the local CDP endpoint with a short timeout.
   * For attached external Chrome sessions, only probes CDP reachability and
   * never kills the external browser.
   */
  async refreshState(projectId: string): Promise<BrowserSession> {
    this.reconcileProcess(projectId);
    const rec = this.sessions.get(projectId);
    if (!rec || rec.status === 'closed' || !rec.cdpUrl) return this.toSession(projectId);

    const cdpUrl = rec.cdpUrl;
    const isAttached = rec.connectionSource === 'attached';
    const probeTarget = isAttached ? toHttpProbeBaseUrl(cdpUrl) : cdpUrl;
    const alive = await this.probeCdp(probeTarget, this.cdpProbeTimeoutMs);
    if (this.sessions.get(projectId) !== rec || rec.cdpUrl !== cdpUrl) {
      return this.toSession(projectId);
    }
    if (isAttached) {
      if (rec.connectionSource !== 'attached') return this.toSession(projectId);
      if (!alive) {
        this.clearAttached(rec, '外部 Chrome 调试端点无响应，已断开连接');
        this.emit(projectId);
      }
      return this.toSession(projectId);
    }
    if (!rec.handle) return this.toSession(projectId);
    if (!alive) {
      this.markStopped(rec, 'Chrome 调试端点无响应，已标记为未运行', true);
      this.emit(projectId);
    }
    return this.toSession(projectId);
  }

  /**
   * Attach to an already-running local Chrome instance via explicit loopback
   * `cdpUrl` or automatic discovery (`autoConnect`).
   */
  async attach(
    projectId: string,
    opts: { autoConnect?: boolean; cdpUrl?: string } = {},
  ): Promise<BrowserSession> {
    const rawCdpUrl = opts.cdpUrl?.trim();
    let targetCdpUrl: string;

    if (rawCdpUrl) {
      targetCdpUrl = validateLocalCdpUrl(rawCdpUrl);
      const probeTarget = toHttpProbeBaseUrl(targetCdpUrl);
      const reachable = await this.probeCdp(probeTarget, this.cdpProbeTimeoutMs);
      if (!reachable) {
        throw new Error(`无法连接到本地 CDP 端点：${targetCdpUrl}`);
      }
    } else if (opts.autoConnect === false) {
      throw new Error('请提供本地 CDP 地址或启用自动发现');
    } else {
      const discovered = await this.discoverCdp();
      if (!discovered.found || !discovered.cdpUrl) {
        throw new Error(discovered.hint ?? CDP_DISCOVERY_NOT_FOUND_HINT);
      }
      targetCdpUrl = validateLocalCdpUrl(discovered.cdpUrl);
    }

    this.reconcileProcess(projectId);
    const existing = this.sessions.get(projectId);
    if (existing?.startPromise) {
      await existing.startPromise.catch(() => undefined);
    }

    this.reconcileProcess(projectId);
    let rec = this.sessions.get(projectId);
    if (rec && rec.connectionSource === 'managed' && rec.handle && rec.status !== 'closed') {
      rec.expectedExit = true;
      await this.safeKillTree(rec);
      rec.handle = null;
      rec.pid = null;
      rec.cdpUrl = null;
      rec.port = null;
      rec.expectedExit = false;
    }

    if (!rec) {
      rec = {
        mode: 'headed',
        status: 'running',
        connectionSource: 'attached',
        cdpUrl: targetCdpUrl,
        pid: null,
        userDataDir: null,
        lastError: null,
        handle: null,
        port: null,
        expectedExit: false,
        startPromise: null,
        devtoolsMcpEnabled: false,
        devtoolsMcpStatus: 'off',
        devtoolsMcpError: null,
        updatedAt: nowIso(),
      };
      this.sessions.set(projectId, rec);
    } else {
      rec.mode = 'headed';
      rec.status = 'running';
      rec.connectionSource = 'attached';
      rec.cdpUrl = targetCdpUrl;
      rec.pid = null;
      rec.userDataDir = null;
      rec.lastError = null;
      rec.handle = null;
      rec.port = null;
      rec.expectedExit = false;
      rec.updatedAt = nowIso();
    }

    this.emit(projectId);
    return this.toSession(projectId);
  }

  /**
   * Start Chrome for a project. Idempotent when already running in the same
   * mode; delegates to `switchMode` when a different mode is requested.
   */
  async start(projectId: string, opts: { mode?: BrowserMode } = {}): Promise<BrowserSession> {
    const mode = opts.mode ?? 'headed';
    this.reconcileProcess(projectId);
    const existing = this.sessions.get(projectId);

    if (existing?.startPromise) {
      await existing.startPromise.catch(() => undefined);
    }

    this.reconcileProcess(projectId);
    const current = this.sessions.get(projectId);
    if (current && current.status !== 'closed') {
      if (current.connectionSource === 'attached') {
        if (current.mode === mode) return this.toSession(projectId);
        return this.switchMode(projectId, mode);
      }
      if (current.handle) {
        if (current.mode === mode) return this.toSession(projectId);
        return this.switchMode(projectId, mode);
      }
    }

    return this.launch(projectId, mode);
  }

  /**
   * Switch headed/headless while reusing the project's profile directory so
   * login state survives. Old tree is cleanly terminated first to release the
   * profile lock; a previous `takeover` is cleared back to `running`.
   */
  async switchMode(projectId: string, mode: BrowserMode): Promise<BrowserSession> {
    this.reconcileProcess(projectId);
    const rec = this.sessions.get(projectId);
    if (rec && rec.connectionSource === 'attached' && rec.status !== 'closed') {
      throw new Error('当前为附着外部 Chrome 模式，不支持切换有头/无头；请先断开连接');
    }
    if (!rec || !rec.handle || rec.status === 'closed') {
      return this.launch(projectId, mode);
    }
    if (rec.mode === mode && rec.status === 'running') {
      return this.toSession(projectId);
    }

    rec.expectedExit = true;
    await this.safeKillTree(rec);
    rec.handle = null;
    rec.pid = null;
    rec.cdpUrl = null;
    rec.port = null;
    rec.status = 'closed';
    rec.expectedExit = false;
    rec.updatedAt = nowIso();

    return this.launch(projectId, mode);
  }

  /** Enter/exit human takeover. Only valid while Chrome is running. */
  setTakeover(projectId: string, active: boolean): BrowserSession {
    this.reconcileProcess(projectId);
    const rec = this.sessions.get(projectId);
    if (
      !rec ||
      rec.status === 'closed' ||
      (rec.connectionSource !== 'attached' && !rec.handle)
    ) {
      throw new Error('浏览器未运行，无法设置人工接管');
    }
    rec.status = active ? 'takeover' : 'running';
    rec.updatedAt = nowIso();
    this.emit(projectId);
    return this.toSession(projectId);
  }

  /**
   * Tree-kill a managed Chrome process and return to `closed`.
   * For attached external Chrome sessions, only clears local state and never
   * terminates the external browser process.
   */
  async stop(projectId: string): Promise<BrowserSession> {
    this.reconcileProcess(projectId);
    const rec = this.sessions.get(projectId);
    if (!rec) {
      return this.toSession(projectId);
    }
    if (rec.connectionSource === 'attached') {
      this.clearAttached(rec, null);
      this.emit(projectId);
      return this.toSession(projectId);
    }
    if (!rec.handle || rec.status === 'closed') {
      rec.status = 'closed';
      rec.handle = null;
      rec.pid = null;
      rec.cdpUrl = null;
      rec.port = null;
      rec.lastError = null;
      rec.updatedAt = nowIso();
      return this.toSession(projectId);
    }

    rec.expectedExit = true;
    await this.safeKillTree(rec);
    rec.handle = null;
    rec.pid = null;
    rec.cdpUrl = null;
    rec.port = null;
    rec.status = 'closed';
    rec.expectedExit = false;
    rec.lastError = null;
    rec.updatedAt = nowIso();
    this.emit(projectId);
    return this.toSession(projectId);
  }

  /** Terminate every managed Chrome process tree. */
  async disposeAll(): Promise<void> {
    const ids = [...this.sessions.keys()];
    await Promise.all(ids.map((id) => this.stop(id).catch(() => undefined)));
  }

  /* ---------------- internals ---------------- */

  private async launch(projectId: string, mode: BrowserMode): Promise<BrowserSession> {
    const userDataDir = path.join(this.profilesRootDir, safeProjectDirName(projectId));
    const rec: ManagedChrome = this.sessions.get(projectId) ?? {
      mode,
      status: 'closed',
      connectionSource: 'managed',
      cdpUrl: null,
      pid: null,
      userDataDir,
      lastError: null,
      handle: null,
      port: null,
      expectedExit: false,
      startPromise: null,
      devtoolsMcpEnabled: false,
      devtoolsMcpStatus: 'off',
      devtoolsMcpError: null,
      updatedAt: nowIso(),
    };
    rec.mode = mode;
    rec.connectionSource = 'managed';
    rec.userDataDir = userDataDir;
    rec.status = 'closed';
    rec.cdpUrl = null;
    rec.pid = null;
    rec.lastError = null;
    rec.handle = null;
    rec.port = null;
    rec.expectedExit = false;
    this.sessions.set(projectId, rec);

    const run = (async (): Promise<BrowserSession> => {
      let port: number | null = null;
      try {
        const detect = this.detectChrome();
        if (!detect.found || !detect.executablePath) {
          throw new Error(detect.hint ?? CHROME_NOT_FOUND_HINT);
        }
        const executablePath = detect.executablePath;
        this.ensureUserDataDir(userDataDir);
        port = await this.launcher.allocatePort();
        const args = buildChromeArgs({ port, userDataDir, mode });
        const handle = this.launcher.launch({
          projectId,
          executablePath,
          args,
          port,
          userDataDir,
          mode,
        });

        rec.handle = handle;
        rec.pid = handle.pid;
        rec.port = port;
        rec.cdpUrl = 'http://127.0.0.1:' + port;
        this.attachExitHandler(projectId, rec, handle);

        await this.launcher.waitForCdp(port, this.cdpTimeoutMs);
        if (rec.handle !== handle || !isHandleAlive(handle)) {
          throw new Error('Chrome 进程已退出');
        }
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        rec.expectedExit = true;
        await this.safeKillTree(rec);
        rec.handle = null;
        rec.pid = null;
        rec.cdpUrl = null;
        rec.port = null;
        rec.status = 'closed';
        rec.expectedExit = false;
        rec.lastError =
          port != null
            ? '启动本机 Chrome 失败：调试端口 ' + port + ' 未就绪（' + reason + '）'
            : '启动本机 Chrome 失败：' + reason;
        rec.updatedAt = nowIso();
        this.emit(projectId);
        throw new Error(rec.lastError);
      }

      rec.status = 'running';
      rec.lastError = null;
      rec.updatedAt = nowIso();
      this.emit(projectId);
      return this.toSession(projectId);
    })();

    rec.startPromise = run;
    try {
      return await run;
    } finally {
      if (rec.startPromise === run) rec.startPromise = null;
    }
  }

  private reconcileProcess(projectId: string): void {
    const rec = this.sessions.get(projectId);
    if (!rec || rec.status === 'closed' || rec.connectionSource === 'attached' || !rec.handle) {
      return;
    }
    if (isHandleAlive(rec.handle)) return;
    this.markStopped(rec, 'Chrome 进程已退出', false);
    this.emit(projectId);
  }

  private clearAttached(rec: ManagedChrome, lastError: string | null): void {
    rec.status = 'closed';
    rec.connectionSource = 'managed';
    rec.cdpUrl = null;
    rec.pid = null;
    rec.port = null;
    rec.handle = null;
    rec.userDataDir = null;
    rec.expectedExit = false;
    rec.lastError = lastError;
    rec.updatedAt = nowIso();
  }

  private markStopped(rec: ManagedChrome, lastError: string | null, killProcess: boolean): void {
    rec.expectedExit = true;
    if (killProcess && rec.handle) void this.safeKillTree(rec);
    rec.handle = null;
    rec.pid = null;
    rec.cdpUrl = null;
    rec.port = null;
    rec.status = 'closed';
    rec.expectedExit = false;
    rec.lastError = lastError;
    rec.updatedAt = nowIso();
  }

  private attachExitHandler(projectId: string, rec: ManagedChrome, handle: ChromeProcessHandle): void {
    handle.onExit((info) => {
      // Ignore stale handles from a previous mode/instance.
      if (rec.handle !== handle) return;
      // Intentional kill (stop/switchMode) — the caller already updates state.
      if (rec.expectedExit) return;

      rec.handle = null;
      rec.pid = null;
      rec.cdpUrl = null;
      rec.port = null;
      rec.status = 'closed';
      // `exit code 0` with no signal means the user closed the browser window
      // normally. That is not an error and must not surface red text.
      const normalClose = info.code === 0 && !info.signal;
      rec.lastError = normalClose
        ? null
        : info.code != null
          ? `Chrome 进程意外退出（exit code ${info.code}）`
          : 'Chrome 进程意外退出';
      rec.updatedAt = nowIso();
      this.emit(projectId);
    });
  }

  private async safeKillTree(rec: ManagedChrome): Promise<void> {
    const handle = rec.handle;
    if (!handle) return;
    try {
      await this.launcher.killTree(handle.pid, handle);
    } catch {
      // best-effort; state is still reset by the caller
    }
  }

  private emit(projectId: string): void {
    if (!this.onStateChange) return;
    this.onStateChange(this.toSession(projectId));
  }

  private toSession(projectId: string): BrowserSession {
    const rec = this.sessions.get(projectId);
    if (!rec) {
      return {
        projectId,
        status: 'closed',
        mode: 'headed',
        cdpUrl: null,
        pid: null,
        userDataDir: null,
        chrome: this.detectChrome(),
        updatedAt: nowIso(),
        lastError: null,
        connectionSource: 'managed',
        devtoolsMcpEnabled: false,
        devtoolsMcpStatus: 'off',
        devtoolsMcpError: null,
      };
    }

    const isOpen = rec.status !== 'closed';
    return {
      projectId,
      status: rec.status,
      mode: rec.mode,
      cdpUrl: isOpen ? rec.cdpUrl : null,
      pid: isOpen ? rec.pid : null,
      userDataDir: rec.userDataDir,
      chrome: this.detectChrome(),
      updatedAt: rec.updatedAt,
      lastError: rec.lastError,
      connectionSource: rec.connectionSource,
      devtoolsMcpEnabled: rec.devtoolsMcpEnabled,
      devtoolsMcpStatus: rec.devtoolsMcpStatus,
      devtoolsMcpError: rec.devtoolsMcpError,
    };
  }
}
