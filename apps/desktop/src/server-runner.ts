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
 *      (apps/web/dist, harnesses/) without any code changes.
 *   3. Process lifecycle — spawn, readiness polling on /api/bootstrap, and
 *      graceful teardown of the whole child process tree on Windows.
 *
 * Kept free of any Electron imports so it is unit-testable with plain Node.
 */

import { spawn, ChildProcess, execFileSync, type StdioOptions } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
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

/** Bind-test a host:port on loopback without disturbing any real listener. */
export function isPortFree(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    let settled = false;
    const done = (free: boolean) => {
      if (settled) return;
      settled = true;
      server.close(() => resolve(free));
      // If the socket never bound, close() fires back immediately; if the
      // server already errored, close() may not invoke the callback at all.
      setTimeout(() => resolve(free), 250);
    };
    server.once('error', () => done(false));
    server.listen({ port, host, exclusive: true }, () => done(true));
  });
}

/**
 * Return `preferred` when free, otherwise ask the OS for an ephemeral free
 * port on the same host. Never attempts to communicate with the process that
 * occupies the preferred port.
 */
export async function pickAvailablePort(
  preferred: number,
  host = '127.0.0.1',
): Promise<number> {
  if (await isPortFree(preferred, host)) return preferred;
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
  };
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

  let child: ChildProcess;
  try {
    child = spawn(options.paths.nodeExecutable, [options.paths.entry], {
      cwd: options.paths.workspaceRoot,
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
}

/**
 * Poll `GET /api/bootstrap` until it returns HTTP 200 or the timeout elapses.
 */
export async function waitForBootstrap(
  url: string,
  options: BootstrapProbeOptions = {},
): Promise<void> {
  const intervalMs = options.intervalMs ?? 500;
  const timeoutMs = options.timeoutMs ?? BOOTSTRAP_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? fetch;
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    try {
      const response = await fetchImpl(new URL('/api/bootstrap', url).toString(), {
        signal: AbortSignal.timeout(intervalMs),
      });
      if (response.status === 200) return;
    } catch {
      // backend not accepting connections yet — keep polling
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `backend bootstrap timeout after ${Math.round(timeoutMs / 1000)}s at ${url}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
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
