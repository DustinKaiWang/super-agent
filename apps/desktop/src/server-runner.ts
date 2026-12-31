/**
 * Managed backend for the Super Agent desktop shell.
 *
 * Owns three responsibilities:
 *   1. Port allocation — prefer the fixed 4310, honor SUPER_AGENT_DESKTOP_PORT,
 *      otherwise fall back to any free loopback port (never disturbing an
 *      occupied port, e.g. an already-running Super Agent instance).
 *   2. Path resolution — dev mode runs `apps/server/dist/index.js` from the
 *      repo root with the system Node; packaged mode runs the same relative
 *      layout copied under `resources/backend/` with the portable
 *      `resources/runtime/node.exe`, so `apps/server` resolves static assets
 *      (apps/web/dist, harnesses/) without any code changes. `apps/server`
 *      resolves all shipped assets from `import.meta.url` / absolute env vars,
 *      so the packaged backend runs with a cwd outside the versioned install
 *      tree (otherwise descendants inherit a handle on `resources/backend`
 *      that blocks app upgrades with Win32 `ERROR_SHARING_VIOLATION`).
 *   3. Process lifecycle — spawn, readiness polling on /api/bootstrap, and
 *      graceful teardown of the whole child process tree on Windows.
 *
 * Kept free of any Electron imports so it is unit-testable with plain Node.
 */

import { spawn, ChildProcess, execFileSync, type StdioOptions } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_DESKTOP_PORT = 4310;
export const BOOTSTRAP_TIMEOUT_MS = 25_000;
export const DEFAULT_SERVER_LOG_MAX_BYTES = 2 * 1024 * 1024;
export const SERVER_LOG_ROTATED_SUFFIX = '.1';

/** Parse a port override from the environment; invalid values fall back. */
export function parsePreferredPort(
  raw: string | undefined,
  fallback: number = DEFAULT_DESKTOP_PORT,
): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 65535) return fallback;
  return value;
}

interface PortProbeResult {
  free: boolean;
  /** Error code from a failed bind (e.g. EADDRINUSE, EAFNOSUPPORT). */
  code?: string;
}

/** Error codes meaning the platform/interface cannot use that protocol stack. */
const IPV6_UNSUPPORTED_CODES = new Set(['EAFNOSUPPORT', 'EADDRNOTAVAIL']);

/** Bind-test a single host:port without disturbing any real listener. */
function probePort(port: number, host: string): Promise<PortProbeResult> {
  return new Promise((resolve) => {
    const server = net.createServer();
    let settled = false;
    const done = (result: PortProbeResult) => {
      if (settled) return;
      settled = true;
      server.close(() => resolve(result));
      // If the socket never bound, close() fires back immediately; if the
      // server already errored, close() may not invoke the callback at all.
      setTimeout(() => resolve(result), 250);
    };
    server.once('error', (error: NodeJS.ErrnoException) =>
      done({ free: false, code: error.code }),
    );
    server.listen({ port, host, exclusive: true }, () => done({ free: true }));
  });
}

/**
 * Bind-test a port on loopback without disturbing any real listener.
 *
 * The backend (`apps/server`) listens without an explicit host, so Node binds
 * the dual-stack IPv6 wildcard `::` (shown as `:::4310`). On Windows an IPv4
 * 127.0.0.1 probe can succeed even while `::` is occupied, so both stacks are
 * checked and the port counts as free only when every probe succeeds. Hosts
 * without IPv6 support (EAFNOSUPPORT / EADDRNOTAVAIL on the `::` probe) fall
 * back to the IPv4 result.
 */
export async function isPortFree(port: number, host = '127.0.0.1'): Promise<boolean> {
  const hosts = Array.from(new Set([host, '127.0.0.1', '::']));
  for (const candidate of hosts) {
    const result = await probePort(port, candidate);
    if (result.free) continue;
    if (
      candidate === '::' &&
      result.code !== undefined &&
      IPV6_UNSUPPORTED_CODES.has(result.code)
    ) {
      continue;
    }
    return false;
  }
  return true;
}

/** Ask the OS for an ephemeral port bound on `host`, then release it. */
function acquireEphemeralPort(host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen({ port: 0, host, exclusive: true }, () => {
      const address = server.address();
      const port =
        typeof address === 'object' && address !== null ? address.port : null;
      if (!port) {
        server.close();
        reject(new Error('failed to acquire an ephemeral loopback port'));
        return;
      }
      server.close(() => resolve(port));
    });
  });
}

/**
 * Return `preferred` when free on every loopback stack (IPv4 + IPv6), otherwise
 * ask the OS for an ephemeral free port and verify it across both stacks too.
 * Never attempts to communicate with the process that occupies the preferred
 * port.
 */
export async function pickAvailablePort(
  preferred: number,
  host = '127.0.0.1',
): Promise<number> {
  if (await isPortFree(preferred, host)) return preferred;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const candidate = await acquireEphemeralPort(host);
    if (await isPortFree(candidate, host)) return candidate;
  }
  throw new Error('failed to acquire an ephemeral loopback port');
}

export interface BackendPathOptions {
  /** Packaged (electron-builder) mode when true, repo dev mode otherwise. */
  packaged: boolean;
  /** `process.resourcesPath` in packaged mode; unused otherwise. */
  resourcesPath?: string;
  /** Repository root in dev mode (3 levels above apps/desktop/dist-electron). */
  repoRoot?: string;
  /**
   * Platform used to pick the portable Node runtime filename in packaged mode.
   * Defaults to `process.platform`; overridable so tests can cover both the
   * Windows (`node.exe`) and POSIX (`node`) layouts on any host.
   */
  platform?: NodeJS.Platform;
}

export interface BackendPaths {
  /** Entry script passed to the backend Node process. */
  entry: string;
  /** Node executable that runs the backend (system Node or portable Node 22+). */
  nodeExecutable: string;
  /** Directory the backend treats as its workspace root (repo root / backend/). */
  workspaceRoot: string;
  /** Directory holding the built web UI (resolved by apps/server unchanged). */
  webDistDir: string;
  harnessesRoot: string;
  /** Pre-built Linux node runtime dir for WSL2 stateless container workers. */
  linuxNodeAppDir: string;
  /** True when these paths describe the packaged `resources/backend` layout. */
  packaged?: boolean;
}

/**
 * Preserve the repository's relative layout so `apps/server` keeps resolving
 * `../../..` correctly:
 *   dev      → <repo>/apps/server/dist/index.js + <repo>/apps/web/dist
 *              + <repo>/deploy/super-agent-linux-node/app
 *   packaged → <resources>/backend/apps/server/dist/index.js
 *              + <resources>/backend/apps/web/dist
 *              + <resources>/backend/harnesses/
 *              + <resources>/backend/linux-node-app
 */
export function resolveBackendPaths(options: BackendPathOptions): BackendPaths {
  if (options.packaged && options.resourcesPath) {
    const backendRoot = path.join(options.resourcesPath, 'backend');
    // Windows ships the portable runtime as `node.exe`; macOS/Linux use `node`.
    const nodeBin = (options.platform ?? process.platform) === 'win32' ? 'node.exe' : 'node';
    return {
      entry: path.join(backendRoot, 'apps', 'server', 'dist', 'index.js'),
      nodeExecutable: path.join(options.resourcesPath, 'runtime', nodeBin),
      workspaceRoot: backendRoot,
      webDistDir: path.join(backendRoot, 'apps', 'web', 'dist'),
      harnessesRoot: path.join(backendRoot, 'harnesses'),
      linuxNodeAppDir: path.join(backendRoot, 'linux-node-app'),
      packaged: true,
    };
  }
  const repoRoot = options.repoRoot
    ? path.resolve(options.repoRoot)
    : process.cwd();
  return {
    entry: path.join(repoRoot, 'apps', 'server', 'dist', 'index.js'),
    nodeExecutable: process.execPath,
    workspaceRoot: repoRoot,
    webDistDir: path.join(repoRoot, 'apps', 'web', 'dist'),
    harnessesRoot: path.join(repoRoot, 'harnesses'),
    linuxNodeAppDir: path.join(repoRoot, 'deploy', 'super-agent-linux-node', 'app'),
    packaged: false,
  };
}

function isPathInside(parent: string, child: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isResourcesBackendRoot(dir: string): boolean {
  const parts = path.resolve(dir).split(/[\\/]+/).filter(Boolean);
  const last = parts[parts.length - 1]?.toLowerCase();
  const prev = parts[parts.length - 2]?.toLowerCase();
  return last === 'backend' && prev === 'resources';
}

function isPackagedBackendPaths(paths: BackendPaths): boolean {
  if (paths.packaged === false) return false;
  return paths.packaged === true || isResourcesBackendRoot(paths.workspaceRoot);
}

/**
 * Resolve the cwd handed to the backend `node.exe`.
 *
 * Dev mode keeps `paths.workspaceRoot` (repo root). Packaged mode must never
 * run with a cwd inside `<install>/resources/backend` (or the enclosing app
 * directory): the backend and every descendant that inherits its cwd hold a
 * directory handle on the versioned install tree, which makes Windows fail
 * the next upgrade replacement with `ERROR_SHARING_VIOLATION` (error 32).
 * Use the caller-provided stable dir (e.g. Electron `userData`) or fall back
 * to `os.tmpdir()`; both are outside the install tree. An explicit packaged
 * cwd that still resolves inside the install tree is rejected as well.
 */
export function resolveServerCwd(paths: BackendPaths, serverCwd?: string): string {
  const explicit = serverCwd?.trim();
  if (!isPackagedBackendPaths(paths)) {
    return explicit ? path.resolve(explicit) : paths.workspaceRoot;
  }
  const workspaceRoot = path.resolve(paths.workspaceRoot);
  const resourcesRoot = path.dirname(workspaceRoot);
  const appRoot = path.dirname(resourcesRoot);
  const forbiddenRoots = [workspaceRoot, resourcesRoot, appRoot];
  if (explicit) {
    const resolved = path.resolve(explicit);
    if (!forbiddenRoots.some((root) => isPathInside(root, resolved))) {
      return resolved;
    }
  }
  return os.tmpdir();
}

export function assertBackendReady(paths: BackendPaths): void {
  if (!fs.existsSync(paths.entry)) {
    throw new Error(
      `backend entry missing: ${paths.entry} (build @super-agent/server first)`,
    );
  }
}

export function buildServerEnv(
  port: number,
  masterKey?: string,
  linuxNodeAppDir?: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PORT: String(port),
    // Desktop bundles ship Python harness adapters; keep their I/O UTF-8.
    PYTHONUTF8: '1',
    ...(masterKey ? { SUPER_AGENT_MASTER_KEY: masterKey } : {}),
  };
  if (
    !env.SUPER_AGENT_LINUX_NODE_APP_DIR?.trim() &&
    linuxNodeAppDir &&
    fs.existsSync(linuxNodeAppDir)
  ) {
    env.SUPER_AGENT_LINUX_NODE_APP_DIR = linuxNodeAppDir;
  }
  return env;
}

export function buildServerUrl(port: number, host = '127.0.0.1'): string {
  return `http://${host}:${port}`;
}

/**
 * Investigate a server log awaiting rotation: when the file exceeds `maxBytes`,
 * move it to `<logFilePath>.1` (overwriting any previous archive) so the new
 * run starts a fresh log while the previous tail stays available for diagnosis.
 */
export function rotateServerLogIfNeeded(
  logFilePath: string,
  maxBytes: number = DEFAULT_SERVER_LOG_MAX_BYTES,
): boolean {
  try {
    const stat = fs.statSync(logFilePath);
    if (stat.size <= maxBytes) return false;
    const rotated = `${logFilePath}${SERVER_LOG_ROTATED_SUFFIX}`;
    try {
      fs.rmSync(rotated, { force: true });
    } catch {
      // ignore — rename will overwrite below when possible
    }
    fs.renameSync(logFilePath, rotated);
    return true;
  } catch {
    return false;
  }
}

/**
 * Open (creating parent dirs) an append-only file descriptor for backend
 * stdout/stderr, rotating an oversized previous log first.
 */
export function openServerLogFd(
  logFilePath: string,
  maxBytes: number = DEFAULT_SERVER_LOG_MAX_BYTES,
): number {
  fs.mkdirSync(path.dirname(logFilePath), { recursive: true });
  rotateServerLogIfNeeded(logFilePath, maxBytes);
  return fs.openSync(logFilePath, 'a');
}

export interface StartServerOptions {
  paths: BackendPaths;
  port: number;
  env?: NodeJS.ProcessEnv;
  stdio?: 'inherit' | 'ignore' | 'pipe';
  /**
   * Stable working directory for the backend process. Packaged mode should
   * pass a directory outside the install tree (e.g. Electron `userData`);
   * dev mode defaults to `paths.workspaceRoot` and packaged mode defaults to
   * `os.tmpdir()`. Missing directories are created before spawning.
   */
  serverCwd?: string;
  /**
   * When set, backend stdout/stderr are redirected to this log file (instead
   * of `stdio`), with startup rotation at `logMaxBytes`. The descriptor is
   * closed as soon as the child exits so it never blocks shutdown.
   */
  logFilePath?: string;
  logMaxBytes?: number;
}

export function startServer(options: StartServerOptions): ChildProcess {
  const env: NodeJS.ProcessEnv = {
    ...(options.env ?? buildServerEnv(options.port)),
  };
  if (
    !env.SUPER_AGENT_LINUX_NODE_APP_DIR?.trim() &&
    options.paths.linuxNodeAppDir &&
    fs.existsSync(options.paths.linuxNodeAppDir)
  ) {
    env.SUPER_AGENT_LINUX_NODE_APP_DIR = options.paths.linuxNodeAppDir;
  }

  let stdio: StdioOptions = options.stdio ?? 'inherit';
  let logFd: number | null = null;
  if (options.logFilePath) {
    try {
      logFd = openServerLogFd(options.logFilePath, options.logMaxBytes);
      stdio = ['ignore', logFd, logFd];
    } catch {
      // Log redirection must never prevent the backend from starting.
      logFd = null;
      stdio = 'ignore';
    }
  }

  const closeLogFd = (): void => {
    if (logFd === null) return;
    const fd = logFd;
    logFd = null;
    try {
      fs.closeSync(fd);
    } catch {
      // already closed
    }
  };

  let serverCwd = resolveServerCwd(options.paths, options.serverCwd);
  try {
    fs.mkdirSync(serverCwd, { recursive: true });
  } catch (error) {
    const fallback = os.tmpdir();
    if (path.resolve(serverCwd) === path.resolve(fallback)) throw error;
    console.warn(
      `[desktop] failed to create backend cwd ${serverCwd}, falling back to ${fallback}:`,
      error,
    );
    serverCwd = fallback;
  }

  let child: ChildProcess;
  try {
    child = spawn(options.paths.nodeExecutable, [options.paths.entry], {
      cwd: serverCwd,
      env,
      stdio,
      windowsHide: true,
      // On POSIX, make the backend its own process-group leader so
      // `stopServerTree` can synchronously signal the whole tree; on Windows
      // `taskkill /T` walks the tree by PID, so detached is unnecessary.
      detached: process.platform !== 'win32',
    });
  } catch (error) {
    closeLogFd();
    throw error;
  }
  if (logFd !== null) {
    child.once('exit', closeLogFd);
    child.once('error', closeLogFd);
  }
  return child;
}

export interface BootstrapProbeOptions {
  intervalMs?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** Optional managed backend child process; aborts polling immediately on exit/error. */
  child?: ChildProcess | null;
  /** Optional callback returning an error summary if the child already exited before polling. */
  getEarlyExitError?: () => string | null | undefined;
  /** Optional signal to cancel bootstrap polling early. */
  signal?: AbortSignal;
  /** Optional backend log file path included in early-exit error messages. */
  logFilePath?: string;
  /** Maximum bytes read from the end of `logFilePath` for early-exit summaries. */
  logTailBytes?: number;
}

export class BackendEarlyExitError extends Error {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly logFilePath?: string;
  readonly logSummary?: string;

  constructor(
    message: string,
    details: {
      code?: number | null;
      signal?: NodeJS.Signals | null;
      logFilePath?: string;
      logSummary?: string;
      cause?: unknown;
    } = {},
  ) {
    super(message, details.cause !== undefined ? { cause: details.cause } : undefined);
    this.name = 'BackendEarlyExitError';
    this.code = details.code ?? null;
    this.signal = details.signal ?? null;
    this.logFilePath = details.logFilePath;
    this.logSummary = details.logSummary;
  }
}

const DEFAULT_LOG_TAIL_BYTES = 4096;
const DEFAULT_LOG_TAIL_LINES = 8;

function readLogTailSummary(
  logFilePath: string | undefined,
  maxBytes: number = DEFAULT_LOG_TAIL_BYTES,
  maxLines: number = DEFAULT_LOG_TAIL_LINES,
): string | undefined {
  if (!logFilePath) return undefined;
  let fd: number | null = null;
  try {
    fd = fs.openSync(logFilePath, 'r');
    const stat = fs.fstatSync(fd);
    if (stat.size <= 0) return undefined;
    const readLength = Math.min(stat.size, Math.max(256, maxBytes));
    const buffer = Buffer.alloc(readLength);
    fs.readSync(fd, buffer, 0, readLength, stat.size - readLength);
    const text = buffer.toString('utf8').replace(/\r\n/g, '\n');
    const lines = text
      .split('\n')
      .map((line) => line.trimEnd())
      .filter((line) => line.trim().length > 0);
    if (lines.length === 0) return undefined;
    return lines.slice(-maxLines).join('\n');
  } catch {
    return undefined;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function buildEarlyExitError(options: {
  code?: number | null;
  signal?: NodeJS.Signals | null;
  error?: Error;
  summary?: string;
  logFilePath?: string;
  logTailBytes?: number;
}): BackendEarlyExitError {
  const statusText = options.error
    ? `error=${options.error.message}`
    : options.signal
      ? `signal=${options.signal}`
      : options.code !== undefined && options.code !== null
        ? `code=${options.code}`
        : options.summary || 'unknown';
  const logSummary = readLogTailSummary(options.logFilePath, options.logTailBytes);
  const parts = [`backend exited early before ready (${statusText})`];
  if (logSummary) {
    parts.push(`last log output:\n${logSummary}`);
  } else if (options.summary && options.summary !== statusText) {
    parts.push(options.summary);
  }
  if (options.logFilePath) {
    parts.push(`log: ${options.logFilePath}`);
  }
  return new BackendEarlyExitError(parts.join('\n'), {
    code: options.code ?? null,
    signal: options.signal ?? null,
    logFilePath: options.logFilePath,
    logSummary,
    cause: options.error,
  });
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Poll `GET /api/bootstrap` until it returns HTTP 200, the child exits early,
 * or the timeout elapses.
 */
export async function waitForBootstrap(
  url: string,
  options: BootstrapProbeOptions = {},
): Promise<void> {
  const intervalMs = options.intervalMs ?? 500;
  const timeoutMs = options.timeoutMs ?? BOOTSTRAP_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? fetch;
  const deadline = Date.now() + timeoutMs;

  const checkEarlyExit = (): BackendEarlyExitError | null => {
    const callbackError = options.getEarlyExitError?.();
    if (callbackError) {
      return buildEarlyExitError({
        summary: callbackError,
        logFilePath: options.logFilePath,
        logTailBytes: options.logTailBytes,
      });
    }
    const child = options.child;
    if (child && (child.exitCode !== null || child.signalCode !== null)) {
      return buildEarlyExitError({
        code: child.exitCode,
        signal: child.signalCode,
        logFilePath: options.logFilePath,
        logTailBytes: options.logTailBytes,
      });
    }
    return null;
  };

  const immediateExit = checkEarlyExit();
  if (immediateExit) throw immediateExit;
  if (options.signal?.aborted) {
    throw new Error(`backend bootstrap aborted at ${url}`);
  }

  const abortController = new AbortController();
  let earlyFailure: Error | null = null;

  const onExternalAbort = (): void => {
    if (!earlyFailure) {
      earlyFailure = new Error(`backend bootstrap aborted at ${url}`);
    }
    abortController.abort();
  };
  const onChildExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    if (!earlyFailure) {
      earlyFailure = buildEarlyExitError({
        code,
        signal,
        logFilePath: options.logFilePath,
        logTailBytes: options.logTailBytes,
      });
    }
    abortController.abort();
  };
  const onChildError = (error: Error): void => {
    if (!earlyFailure) {
      earlyFailure = buildEarlyExitError({
        error,
        logFilePath: options.logFilePath,
        logTailBytes: options.logTailBytes,
      });
    }
    abortController.abort();
  };

  options.signal?.addEventListener('abort', onExternalAbort, { once: true });
  options.child?.once('exit', onChildExit);
  options.child?.once('error', onChildError);

  try {
    for (;;) {
      const pendingExit = earlyFailure ?? checkEarlyExit();
      if (pendingExit) throw pendingExit;

      try {
        const probeSignal = AbortSignal.any([
          AbortSignal.timeout(intervalMs),
          abortController.signal,
        ]);
        const response = await fetchImpl(new URL('/api/bootstrap', url).toString(), {
          signal: probeSignal,
        });
        if (response.status === 200) return;
      } catch {
        // backend not accepting connections yet — check early exit before retrying
      }

      const postProbeExit = earlyFailure ?? checkEarlyExit();
      if (postProbeExit) throw postProbeExit;

      if (Date.now() >= deadline) {
        throw new Error(
          `backend bootstrap timeout after ${Math.round(timeoutMs / 1000)}s at ${url}`,
        );
      }
      await sleepAbortable(intervalMs, abortController.signal);
    }
  } finally {
    options.signal?.removeEventListener('abort', onExternalAbort);
    options.child?.removeListener('exit', onChildExit);
    options.child?.removeListener('error', onChildError);
  }
}

/**
 * Synchronously tear down the backend process tree before returning.
 *
 * Electron may exit immediately after `before-quit`, so the cleanup must not
 * rely on timers or pending I/O callbacks: the previous implementation armed
 * an async `setTimeout(taskkill, 3000)` fallback that never fired on quit,
 * leaving orphaned `node.exe` processes behind (and locking files on disk).
 *
 * Windows: graceful `child.kill()` first, then a blocking
 * `taskkill /PID <pid> /T /F` that walks the whole tree (backend + harness
 * grandchildren) before we return. Errors are swallowed — "process not found"
 * simply means it already exited.
 *
 * POSIX: graceful `child.kill()`, then a synchronous SIGKILL against the
 * backend's process group (the backend is spawned `detached` so the group
 * covers its whole subtree).
 */
export function stopServerTree(child: ChildProcess, timeoutMs = 3_000): void {
  if (!child.pid || child.exitCode !== null) return;
  const pid = child.pid;
  try {
    child.kill();
  } catch {
    /* already gone */
  }
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: timeoutMs,
      });
    } catch {
      /* process tree already exited */
    }
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    /* already gone */
  }
}
