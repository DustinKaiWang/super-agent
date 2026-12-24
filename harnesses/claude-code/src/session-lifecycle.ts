import { execFile, spawn, type ChildProcess } from 'node:child_process';

/** Default grace period between graceful termination and forced process-tree kill. */
export const DEFAULT_CANCEL_GRACE_MS = 2_500;

/** Minimal SDK stream handle returned by `@anthropic-ai/claude-agent-sdk` `query()`. */
export interface SdkStreamHandle {
  interrupt?: () => Promise<unknown> | unknown;
  close?: () => Promise<unknown> | unknown;
  return?: (value?: unknown) => Promise<unknown> | unknown;
}

/** Minimal child-process contract needed for reliable cancellation & tests. */
export interface TrackedChildProcess {
  pid?: number;
  exitCode?: number | null;
  killed?: boolean;
  kill: (signal?: NodeJS.Signals | number) => boolean;
  once?: (event: 'exit' | 'error', listener: (...args: unknown[]) => void) => unknown;
}

export interface SessionTurnEntry {
  readonly sessionId: string;
  readonly abortController: AbortController;
  stream: SdkStreamHandle | null;
  child: TrackedChildProcess | null;
  killTimer: NodeJS.Timeout | null;
  cancelled: boolean;
}

export interface TerminationDeps {
  platform?: NodeJS.Platform;
  graceMs?: number;
  killProcessGroup?: (pid: number, signal: NodeJS.Signals) => void;
  forceKillWindowsTree?: (pid: number) => void;
  setTimeoutFn?: typeof setTimeout;
  clearTimeoutFn?: typeof clearTimeout;
}

function defaultKillProcessGroup(pid: number, signal: NodeJS.Signals): void {
  process.kill(-pid, signal);
}

function defaultForceKillWindowsTree(pid: number): void {
  try {
    const killer = execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {
      // Ignore errors if the process exited concurrently.
    });
    killer.unref?.();
  } catch {
    // Ignore spawn errors when taskkill is unavailable.
  }
}

function isChildAlive(child: TrackedChildProcess): boolean {
  return child.exitCode === null || child.exitCode === undefined;
}

const terminatingChildren = new WeakSet<TrackedChildProcess>();

/**
 * Gracefully terminate a spawned child process (and its process group on POSIX),
 * then escalate to a forced process-tree kill after `graceMs` if it has not exited.
 */
export function terminateProcessTree(
  child: TrackedChildProcess,
  deps: TerminationDeps = {},
): NodeJS.Timeout | null {
  const platform = deps.platform ?? process.platform;
  const graceMs = deps.graceMs ?? DEFAULT_CANCEL_GRACE_MS;
  const killProcessGroup = deps.killProcessGroup ?? defaultKillProcessGroup;
  const forceKillWindowsTree = deps.forceKillWindowsTree ?? defaultForceKillWindowsTree;
  const setTimeoutFn = deps.setTimeoutFn ?? setTimeout;
  const clearTimeoutFn = deps.clearTimeoutFn ?? clearTimeout;

  if (!isChildAlive(child) || terminatingChildren.has(child)) return null;
  terminatingChildren.add(child);

  const tryGracefulKill = () => {
    if (platform !== 'win32' && typeof child.pid === 'number' && child.pid > 0) {
      try {
        killProcessGroup(child.pid, 'SIGTERM');
        return;
      } catch {
        // Fall back to direct child kill when child is not a process-group leader.
      }
    }
    try {
      child.kill('SIGTERM');
    } catch {
      // Ignore ESRCH / already-exited errors.
    }
  };

  tryGracefulKill();

  let timer: NodeJS.Timeout | null = null;
  const clear = () => {
    if (timer) {
      clearTimeoutFn(timer);
      timer = null;
    }
  };

  child.once?.('exit', clear);
  child.once?.('error', clear);

  timer = setTimeoutFn(() => {
    timer = null;
    if (!isChildAlive(child)) return;
    if (platform === 'win32') {
      if (typeof child.pid === 'number' && child.pid > 0) {
        forceKillWindowsTree(child.pid);
      }
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore already-exited errors.
      }
      return;
    }
    if (typeof child.pid === 'number' && child.pid > 0) {
      try {
        killProcessGroup(child.pid, 'SIGKILL');
        return;
      } catch {
        // Fall back to direct child SIGKILL.
      }
    }
    try {
      child.kill('SIGKILL');
    } catch {
      // Ignore ESRCH / already-exited errors.
    }
  }, graceMs);
  timer.unref?.();

  return timer;
}

function invokeStreamTeardown(stream: SdkStreamHandle | null): void {
  if (!stream) return;
  if (typeof stream.interrupt === 'function') {
    try {
      const res = stream.interrupt();
      if (res && typeof (res as Promise<unknown>).catch === 'function') {
        void (res as Promise<unknown>).catch(() => {});
      }
    } catch {
      // Best effort: never block cancel on a broken control channel.
    }
  }
  if (typeof stream.close === 'function') {
    try {
      const res = stream.close();
      if (res && typeof (res as Promise<unknown>).catch === 'function') {
        void (res as Promise<unknown>).catch(() => {});
      }
    } catch {
      // Best effort.
    }
  }
  if (typeof stream.return === 'function') {
    try {
      const res = stream.return();
      if (res && typeof (res as Promise<unknown>).catch === 'function') {
        void (res as Promise<unknown>).catch(() => {});
      }
    } catch {
      // Best effort.
    }
  }
}

/**
 * Tracks active turn controllers, SDK query streams, and spawned child
 * processes so `cancel` (and `COMPACTION_LOOP` aborts) reliably terminate the
 * underlying CLI process tree without leaking handles or clobbering newer turns.
 */
export class SessionLifecycleRegistry {
  private readonly entries = new Map<string, SessionTurnEntry>();
  private readonly deps: TerminationDeps;

  constructor(deps: TerminationDeps = {}) {
    this.deps = deps;
  }

  register(sessionId: string): SessionTurnEntry {
    const existing = this.entries.get(sessionId);
    if (existing) {
      this.cancelEntry(existing);
    }
    const entry: SessionTurnEntry = {
      sessionId,
      abortController: new AbortController(),
      stream: null,
      child: null,
      killTimer: null,
      cancelled: false,
    };
    this.entries.set(sessionId, entry);
    return entry;
  }

  attachStream(entry: SessionTurnEntry, stream: SdkStreamHandle): void {
    entry.stream = stream;
    if (entry.cancelled) {
      invokeStreamTeardown(stream);
    }
  }

  attachChild(entry: SessionTurnEntry, child: TrackedChildProcess): void {
    entry.child = child;
    if (entry.cancelled && !entry.killTimer) {
      entry.killTimer = terminateProcessTree(child, this.deps);
    }
  }

  /** Cancel the active turn for `sessionId` (idempotent). */
  cancel(sessionId: string, expectedEntry?: SessionTurnEntry): boolean {
    const entry = expectedEntry ?? this.entries.get(sessionId);
    if (!entry) return false;
    this.cancelEntry(entry);
    return true;
  }

  private cancelEntry(entry: SessionTurnEntry): void {
    if (entry.cancelled) return;
    entry.cancelled = true;
    try {
      entry.abortController.abort();
    } catch {
      // Best effort.
    }
    invokeStreamTeardown(entry.stream);
    if (entry.child && !entry.killTimer) {
      entry.killTimer = terminateProcessTree(entry.child, this.deps);
    }
  }

  /**
   * Release references for `entry`. Only removes the session map entry when
   * `entry` is still the current turn for `sessionId`.
   */
  cleanup(sessionId: string, entry: SessionTurnEntry): void {
    const clearTimeoutFn = this.deps.clearTimeoutFn ?? clearTimeout;
    const keepEscalationTimer =
      entry.cancelled && entry.child !== null && isChildAlive(entry.child);
    if (entry.killTimer && !keepEscalationTimer) {
      clearTimeoutFn(entry.killTimer);
      entry.killTimer = null;
    }
    entry.stream = null;
    entry.child = null;
    if (this.entries.get(sessionId) === entry) {
      this.entries.delete(sessionId);
    }
  }

  has(sessionId: string): boolean {
    return this.entries.has(sessionId);
  }
}

export interface SpawnClaudeOptionsLike {
  command: string;
  args: string[];
  cwd?: string;
  env: Record<string, string | undefined>;
  signal: AbortSignal;
}

/**
 * Spawn the Claude Code CLI in its own process group on POSIX (so cancel can
 * kill both `claude` and any `Bash`/subagent children it spawned) and forward
 * stderr chunks to `onStderr` to match the SDK's default transport contract.
 */
export function spawnTrackedClaudeProcess(
  spawnOptions: SpawnClaudeOptionsLike,
  onChild: (child: ChildProcess) => void,
  onStderr?: (data: string) => void,
): {
  stdin: ChildProcess['stdin'];
  stdout: ChildProcess['stdout'];
  readonly killed: boolean;
  readonly exitCode: number | null;
  kill: (signal?: NodeJS.Signals | number) => boolean;
  on: ChildProcess['on'];
  once: ChildProcess['once'];
  off: ChildProcess['off'];
} {
  const { command, args, cwd, env, signal } = spawnOptions;
  const stderrMode = env.DEBUG_CLAUDE_AGENT_SDK || onStderr ? 'pipe' : 'ignore';
  const childProcess = spawn(command, args, {
    cwd,
    stdio: ['pipe', 'pipe', stderrMode],
    env: env as NodeJS.ProcessEnv,
    windowsHide: true,
    // Create a dedicated process group on POSIX so terminateProcessTree can
    // signal `-pid` and clean up tool subprocesses spawned by claude-cli.
    detached: process.platform !== 'win32',
  });

  if (stderrMode === 'pipe' && childProcess.stderr && onStderr) {
    childProcess.stderr.on('data', (data: Buffer | string) => {
      onStderr(data.toString());
    });
  }

  // Mirror SDK's spawnOptions.signal abort semantics via terminateProcessTree
  // rather than passing `signal` to spawn(), which would bypass POSIX `-pid`
  // process-group termination and grace-period escalation.
  const onAbort = () => {
    terminateProcessTree(childProcess);
  };
  if (signal.aborted) {
    onAbort();
  } else {
    signal.addEventListener('abort', onAbort, { once: true });
    const removeAbortListener = () => {
      signal.removeEventListener('abort', onAbort);
    };
    childProcess.once('exit', removeAbortListener);
    childProcess.once('error', removeAbortListener);
  }

  onChild(childProcess);

  return {
    stdin: childProcess.stdin,
    stdout: childProcess.stdout,
    get killed() {
      return childProcess.killed;
    },
    get exitCode() {
      return childProcess.exitCode;
    },
    kill: childProcess.kill.bind(childProcess),
    on: childProcess.on.bind(childProcess),
    once: childProcess.once.bind(childProcess),
    off: childProcess.off.bind(childProcess),
  };
}
