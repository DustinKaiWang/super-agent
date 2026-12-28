/**
 * Centralized browser service.
 *
 * Owns the single local Chrome fleet (one isolated profile per project) and the
 * per-project `@playwright/mcp` clients that drive it over CDP. Remote nodes and
 * all harness engines reach this service through the internal REST bridge, so the
 * browser only ever lives on the control-plane host.
 *
 * Zero-kernel policy: this service only *detects* an existing Chrome/Chromium.
 * Downloading a Playwright Chromium is gated behind an explicit `confirm: true`
 * request and never happens implicitly when starting a session.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ChromeManager, detectSystemChrome } from '@super-agent/node-runtime';
import type {
  BrowserChromeDetect,
  BrowserMode,
  BrowserSession,
  WsServerMessage,
} from '@super-agent/protocol';

const require = createRequire(import.meta.url);

/** Full set of advanced `@playwright/mcp` capability modules. */
const BROWSER_MCP_CAPS = 'vision,storage,network,devtools,pdf,testing';

/**
 * Throwaway CDP endpoint used only to read `@playwright/mcp`'s static tool
 * catalog. `tools/list` never connects to CDP; the backend is created lazily on
 * the first `callTool`, so this cannot launch or download a browser.
 */
const SCHEMA_PROBE_CDP_URL = 'http://127.0.0.1:0';

const CHROME_UNAVAILABLE_MESSAGE =
  '未检测到本机 Chrome，请用户点击右侧栏 Chrome 按钮确认下载或安装 Chrome。';

/** Minimal MCP tool shape as surfaced to the REST bridge. */
export interface BrowserMcpTool {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

/** Narrow client surface so tests can inject a fake without a real subprocess. */
export interface BrowserMcpClientLike {
  listTools(): Promise<{ tools: BrowserMcpTool[] }>;
  callTool(params: { name: string; arguments?: Record<string, unknown> }): Promise<unknown>;
  close(): Promise<void>;
}

/** The Chrome lifecycle surface used by this service (ChromeManager satisfies it). */
export interface ChromeControllerLike {
  getState(projectId: string): BrowserSession;
  /** Optional live process/CDP revalidation; falls back to getState when absent. */
  refreshState?(projectId: string): Promise<BrowserSession>;
  start(projectId: string, opts?: { mode?: BrowserMode }): Promise<BrowserSession>;
  stop(projectId: string): Promise<BrowserSession>;
  switchMode(projectId: string, mode: BrowserMode): Promise<BrowserSession>;
  setTakeover(projectId: string, active: boolean): BrowserSession;
  disposeAll(): Promise<void>;
}

export type BrowserInstallStatus = 'idle' | 'downloading' | 'error';

export interface BrowserInstallState {
  status: BrowserInstallStatus;
  message: string | null;
}

export interface BrowserInstallResult {
  ok: true;
  chrome: BrowserChromeDetect;
  install: BrowserInstallState;
}

export interface BrowserServiceOptions {
  /** Root under which each project gets its own Chrome profile directory. */
  profilesRootDir: string;
  /**
   * Scratch directory handed to `@playwright/mcp` (cwd + `--output-dir`) so its
   * console logs and snapshot YAML never land in a project workspace. Defaults
   * to a sibling of `profilesRootDir`.
   */
  outputDir?: string;
  /** WS broadcast sink for `browser.session` updates. */
  broadcast: (msg: WsServerMessage) => void;
  /** Inject a pre-built manager (tests). Defaults to a real `ChromeManager`. */
  chromeManager?: ChromeControllerLike;
  /** Override detection (tests). Defaults to system + read-only Playwright cache probe. */
  detectChrome?: () => BrowserChromeDetect;
  /** Override the MCP client factory (tests). */
  createClient?: (cdpUrl: string) => Promise<BrowserMcpClientLike>;
}

interface ConnectionEntry {
  client: BrowserMcpClientLike;
  cdpUrl: string;
}

/** Tools that remain safe to call while a human is physically driving Chrome. */
const TAKEOVER_READONLY_TOOLS = new Set<string>([
  'browser_snapshot',
  'browser_find',
  'browser_take_screenshot',
  'browser_console_messages',
  'browser_network_requests',
  'browser_network_request',
  'browser_wait_for',
  'browser_route_list',
  'browser_cookie_list',
  'browser_storage_state',
]);

const TAKEOVER_BLOCK_MESSAGE =
  '当前浏览器正由用户【人工接管】中，页面写操作已暂停（你仍可调用 browser_snapshot / browser_take_screenshot / browser_console_messages 实时读取页面）；请等待用户操作完成并点【交回 Agent】后再继续。';

function mcpError(text: string): { isError: true; content: Array<{ type: 'text'; text: string }> } {
  return { isError: true, content: [{ type: 'text', text }] };
}

function sanitizedEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string') out[key] = value;
  }
  return out;
}

/** Resolve the `@playwright/mcp` CLI entry; package exports only expose `./package.json`. */
function resolvePlaywrightMcpCli(): string {
  const pkgPath = require.resolve('@playwright/mcp/package.json');
  return path.join(path.dirname(pkgPath), 'cli.js');
}

/** Resolve a `playwright-core`/`playwright` CLI able to `install chromium`. */
function resolvePlaywrightCoreCli(): string | null {
  const candidates: string[] = [];
  try {
    const mcpPkg = require.resolve('@playwright/mcp/package.json');
    const mcpRequire = createRequire(mcpPkg);
    candidates.push(path.join(path.dirname(mcpRequire.resolve('playwright-core')), 'cli.js'));
    candidates.push(path.join(path.dirname(mcpRequire.resolve('playwright')), 'cli.js'));
  } catch {
    // fall through to top-level resolution
  }
  try {
    candidates.push(path.join(path.dirname(require.resolve('playwright-core')), 'cli.js'));
  } catch {
    // ignore
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/** Playwright cache root (read-only probe; never downloads). */
function playwrightCacheRoots(): string[] {
  const envPath = process.env.PLAYWRIGHT_BROWSERS_PATH?.trim();
  const roots: string[] = [];
  if (envPath && envPath !== '0') roots.push(envPath);
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA;
    if (localAppData) roots.push(path.join(localAppData, 'ms-playwright'));
  } else if (process.platform === 'darwin') {
    roots.push(path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright'));
  } else {
    roots.push(path.join(os.homedir(), '.cache', 'ms-playwright'));
  }
  return roots;
}

/** Relative executable paths inside a `chromium-<revision>` cache directory. */
function chromiumExecCandidates(dir: string): string[] {
  if (process.platform === 'win32') {
    return [
      path.join(dir, 'chrome-win', 'chrome.exe'),
      path.join(dir, 'chrome-win64', 'chrome.exe'),
    ];
  }
  if (process.platform === 'darwin') {
    return [
      path.join(dir, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
      path.join(dir, 'chrome-mac-arm64', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
    ];
  }
  return [path.join(dir, 'chrome-linux', 'chrome'), path.join(dir, 'chrome-linux64', 'chrome')];
}

/** Read-only probe for a previously user-confirmed Chromium in the Playwright cache. */
function findCachedChromium(): string | null {
  for (const root of playwrightCacheRoots()) {
    if (!root || !fs.existsSync(root)) continue;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    const revisions = entries
      .filter((entry) => entry.isDirectory() && entry.name.startsWith('chromium-'))
      .map((entry) => entry.name)
      .sort()
      .reverse();
    for (const revision of revisions) {
      for (const candidate of chromiumExecCandidates(path.join(root, revision))) {
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }
  return null;
}

export class BrowserService {
  private readonly chromeManager: ChromeControllerLike;
  private readonly broadcast: (msg: WsServerMessage) => void;
  private readonly detectChrome: () => BrowserChromeDetect;
  private readonly createClient: (cdpUrl: string) => Promise<BrowserMcpClientLike>;
  private readonly outputDir: string;

  private readonly connections = new Map<string, ConnectionEntry>();
  private readonly queues = new Map<string, Promise<unknown>>();
  private cachedTools: BrowserMcpTool[] | null = null;
  private installState: BrowserInstallState = { status: 'idle', message: null };

  constructor(options: BrowserServiceOptions) {
    this.broadcast = options.broadcast;
    this.outputDir =
      options.outputDir ?? path.join(path.dirname(options.profilesRootDir), 'playwright-mcp-output');
    this.detectChrome = options.detectChrome ?? (() => this.probeChrome());
    this.createClient = options.createClient ?? ((cdpUrl) => this.connectRealClient(cdpUrl));

    if (options.chromeManager) {
      this.chromeManager = options.chromeManager;
    } else {
      const manager = new ChromeManager({
        profilesRootDir: options.profilesRootDir,
        detectChrome: this.detectChrome,
        onStateChange: (session) => this.handleStateChange(session),
      });
      this.chromeManager = manager;
    }
  }

  /* ---------------- lifecycle / state ---------------- */

  getSession(projectId: string): BrowserSession {
    return this.chromeManager.getState(projectId);
  }

  /** Revalidate process + CDP liveness before returning the session snapshot. */
  async refreshSession(projectId: string): Promise<BrowserSession> {
    const session = this.chromeManager.refreshState
      ? await this.chromeManager.refreshState(projectId)
      : this.chromeManager.getState(projectId);
    if (session.status === 'closed') await this.closeConnection(projectId);
    return session;
  }

  getInstallState(): BrowserInstallState {
    return { ...this.installState };
  }

  isActive(projectId: string): boolean {
    const status = this.chromeManager.getState(projectId).status;
    return status === 'running' || status === 'takeover';
  }

  /** Whether a usable local Chrome/Chromium exists (detection only; no download). */
  isAvailable(): boolean {
    return this.detectChrome().found;
  }

  detect(): BrowserChromeDetect {
    return this.detectChrome();
  }

  async start(projectId: string, mode?: BrowserMode): Promise<BrowserSession> {
    return this.chromeManager.start(projectId, mode ? { mode } : {});
  }

  async stop(projectId: string): Promise<BrowserSession> {
    return this.chromeManager.stop(projectId);
  }

  async setMode(projectId: string, mode: BrowserMode): Promise<BrowserSession> {
    return this.chromeManager.switchMode(projectId, mode);
  }

  setTakeover(projectId: string, active: boolean): BrowserSession {
    return this.chromeManager.setTakeover(projectId, active);
  }

  /* ---------------- explicit, user-confirmed download ---------------- */

  async installChromium(opts: { confirm: boolean }): Promise<BrowserInstallResult> {
    if (opts.confirm !== true) {
      throw new Error('下载 Chromium 需要用户明确确认（confirm: true）。');
    }
    if (this.installState.status === 'downloading') {
      throw new Error('Chromium 正在下载中，请稍候。');
    }

    const cli = resolvePlaywrightCoreCli();
    if (!cli) {
      this.installState = { status: 'error', message: '未找到 playwright-core CLI，无法下载 Chromium。' };
      throw new Error(this.installState.message!);
    }

    this.installState = { status: 'downloading', message: '正在下载 Chromium…' };
    try {
      await this.runInstall(cli);
      const chrome = this.detectChrome();
      this.installState = chrome.found
        ? { status: 'idle', message: null }
        : { status: 'error', message: '下载完成但未检测到 Chromium 可执行文件。' };
      return { ok: true, chrome, install: this.getInstallState() };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.installState = { status: 'error', message };
      throw new Error(message);
    }
  }

  private runInstall(cli: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      // Remove the skip flag ONLY for this explicit user-confirmed subprocess.
      const env = sanitizedEnv(process.env);
      delete env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD;
      const child = spawn(process.execPath, [cli, 'install', 'chromium'], {
        env,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.once('error', (err) => reject(err));
      child.once('exit', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`Chromium 下载失败（exit code ${code ?? 'null'}）。`));
      });
    });
  }

  /* ---------------- MCP client management ---------------- */

  async listTools(projectId: string): Promise<BrowserMcpTool[]> {
    const session = this.chromeManager.getState(projectId);
    if (session.status !== 'closed' && session.cdpUrl) {
      const entry = await this.ensureConnection(projectId);
      const result = await entry.client.listTools();
      this.cachedTools = result.tools ?? [];
      return this.cachedTools.map((tool) => this.decorateTool(tool));
    }

    // A closed session must still expose its tools so a new session can discover
    // them, but listing tools is not a reason to keep a hidden Chrome resident.
    // Prefer the catalog captured from a real connection, then fall back to a
    // throwaway `@playwright/mcp` process (static schema only, no CDP connect).
    if (this.cachedTools) {
      return this.cachedTools.map((tool) => this.decorateTool(tool));
    }
    if (!this.isAvailable()) {
      throw new Error(CHROME_UNAVAILABLE_MESSAGE);
    }
    const probe = await this.createClient(SCHEMA_PROBE_CDP_URL);
    try {
      const result = await probe.listTools();
      this.cachedTools = result.tools ?? [];
    } finally {
      await probe.close().catch(() => undefined);
    }
    return this.cachedTools.map((tool) => this.decorateTool(tool));
  }

  async callTool(
    projectId: string,
    name: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    return this.enqueue(projectId, async () => {
      let session = this.chromeManager.getState(projectId);
      if (session.status === 'closed' || !session.cdpUrl) {
        if (!this.isAvailable()) {
          return mcpError(CHROME_UNAVAILABLE_MESSAGE);
        }
        // Lazy headless start: only a real tool call pays for a Chrome process.
        try {
          await this.chromeManager.start(projectId, { mode: 'headless' });
        } catch (err) {
          return mcpError(
            `浏览器工具调用失败：${err instanceof Error ? err.message : String(err)}`,
          );
        }
        session = this.chromeManager.getState(projectId);
        if (session.status === 'closed' || !session.cdpUrl) {
          return mcpError('浏览器启动失败，请点击右侧栏 Chrome 按钮手动启动后重试。');
        }
      }
      if (session.status === 'takeover' && !isTakeoverAllowed(name, args)) {
        return mcpError(TAKEOVER_BLOCK_MESSAGE);
      }
      try {
        const entry = await this.ensureConnection(projectId);
        return await entry.client.callTool({ name, arguments: args });
      } catch (err) {
        return mcpError(`浏览器工具调用失败：${err instanceof Error ? err.message : String(err)}`);
      }
    });
  }

  async disposeAll(): Promise<void> {
    const ids = [...this.connections.keys()];
    await Promise.all(ids.map((id) => this.closeConnection(id)));
    await this.chromeManager.disposeAll();
  }

  /* ---------------- internals ---------------- */

  private probeChrome(): BrowserChromeDetect {
    const system = detectSystemChrome();
    if (system.found) return system;
    const cached = findCachedChromium();
    if (cached) {
      return {
        found: true,
        executablePath: cached,
        source: 'system',
        hint: `使用 Playwright 缓存中已下载的 Chromium：${cached}`,
      };
    }
    return system;
  }

  private handleStateChange(session: BrowserSession): void {
    try {
      this.broadcast({ type: 'browser.session', session });
    } catch {
      // broadcasting is best-effort
    }
    if (session.status === 'closed') {
      void this.closeConnection(session.projectId);
    }
  }

  private decorateTool(tool: BrowserMcpTool): BrowserMcpTool {
    if (typeof tool.name === 'string' && tool.name.includes('click_xy')) {
      const hint = '（优先使用 browser_snapshot + browser_click，仅 Canvas/无语义元素再用坐标点击）';
      const description = typeof tool.description === 'string' ? tool.description : '';
      return { ...tool, description: `${description}${hint}` };
    }
    return tool;
  }

  private async ensureConnection(projectId: string): Promise<ConnectionEntry> {
    const session = this.chromeManager.getState(projectId);
    if (session.status === 'closed' || !session.cdpUrl) {
      throw new Error('浏览器未开启，无法建立 MCP 连接。');
    }

    const existing = this.connections.get(projectId);
    if (existing && existing.cdpUrl === session.cdpUrl) return existing;
    if (existing) {
      // CDP endpoint changed (headed/headless switch or restart): reconnect transparently.
      await this.closeConnection(projectId);
    }

    const client = await this.createClient(session.cdpUrl);
    const entry: ConnectionEntry = { client, cdpUrl: session.cdpUrl };
    this.connections.set(projectId, entry);
    return entry;
  }

  private async closeConnection(projectId: string): Promise<void> {
    const entry = this.connections.get(projectId);
    if (!entry) return;
    this.connections.delete(projectId);
    try {
      await entry.client.close();
    } catch {
      // already gone
    }
  }

  private async connectRealClient(cdpUrl: string): Promise<BrowserMcpClientLike> {
    const env = sanitizedEnv(process.env);
    env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD = '1';
    // `@playwright/mcp` writes console logs / snapshot YAML into its CWD unless
    // told otherwise; pin both to our scratch dir so project workspaces stay clean.
    fs.mkdirSync(this.outputDir, { recursive: true });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        resolvePlaywrightMcpCli(),
        '--cdp-endpoint',
        cdpUrl,
        '--caps',
        BROWSER_MCP_CAPS,
        '--output-dir',
        this.outputDir,
      ],
      cwd: this.outputDir,
      env,
      stderr: 'ignore',
    });
    const client = new Client({ name: 'super-agent-browser', version: '0.1.0' }, { capabilities: {} });
    await client.connect(transport);
    return {
      listTools: () => client.listTools(),
      callTool: (params) => client.callTool(params),
      close: () => client.close(),
    };
  }

  private enqueue<T>(projectId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(projectId) ?? Promise.resolve();
    // Run the next task regardless of whether the previous one resolved or rejected.
    const next = previous.then(task, task);
    this.queues.set(
      projectId,
      next.then(
        () => undefined,
        () => undefined,
      ),
    );
    return next;
  }
}

function isTakeoverAllowed(name: string, args: Record<string, unknown>): boolean {
  if (TAKEOVER_READONLY_TOOLS.has(name)) return true;
  if (name === 'browser_tabs' && args && args.action === 'list') return true;
  return false;
}
