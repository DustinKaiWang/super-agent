import type { HarnessEvent } from '@super-agent/protocol';

/**
 * Idle-phase reported when an Operator watchdog timer fires.
 * - `model`: no in-flight tool call, i.e. the turn is (supposed to be) waiting
 *   for the model to stream tokens.
 * - `tool`: at least one tool call is still open, so the longer tool timeout
 *   applies (long `pnpm test` / `docker build` runs must not be killed early).
 */
export type WatchdogPhase = 'model' | 'tool';

/** Payload delivered to `onTimeout` exactly once per armed session. */
export interface WatchdogTimeoutInfo {
  sessionId: string;
  phase: WatchdogPhase;
  /** The timeout that was exceeded, in milliseconds. */
  idleMs: number;
  /** Number of tool calls still open when the timer fired. */
  openTools: number;
}

export interface OperatorWatchdogOptions {
  /**
   * Idle timeout while waiting for the model / streaming output (no open tool
   * calls). `<= 0` disables the model-tier watchdog.
   * Defaults to `SUPER_AGENT_OPERATOR_IDLE_TIMEOUT_MS` or 300_000ms (5 min).
   */
  idleTimeoutMs?: number;
  /**
   * Idle timeout while at least one tool call is in flight. `<= 0` disables the
   * tool-tier watchdog.
   * Defaults to `SUPER_AGENT_OPERATOR_TOOL_IDLE_TIMEOUT_MS` or 900_000ms (15 min).
   */
  toolIdleTimeoutMs?: number;
  /** Invoked once when a timer fires; must not throw into the timer callback. */
  onTimeout: (info: WatchdogTimeoutInfo) => void;
}

export const OPERATOR_IDLE_TIMEOUT_ENV = 'SUPER_AGENT_OPERATOR_IDLE_TIMEOUT_MS';
export const OPERATOR_TOOL_IDLE_TIMEOUT_ENV = 'SUPER_AGENT_OPERATOR_TOOL_IDLE_TIMEOUT_MS';
export const DEFAULT_OPERATOR_IDLE_TIMEOUT_MS = 300_000;
export const DEFAULT_OPERATOR_TOOL_IDLE_TIMEOUT_MS = 900_000;

/**
 * Resolve one timeout tier: explicit constructor value wins, then a valid
 * numeric environment override, then the built-in default. Non-numeric env
 * values fall through to the default; `<= 0` is preserved (it disables a tier).
 */
function resolveTimeout(
  explicit: number | undefined,
  envKey: string,
  fallback: number,
): number {
  if (explicit !== undefined) return explicit;
  const raw = process.env[envKey];
  if (raw !== undefined && raw.trim() !== '') {
    const parsed = Number(raw.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

interface WatchdogState {
  openTools: number;
  timer: NodeJS.Timeout | null;
  fired: boolean;
}

/** Tool lifecycle event names, strictly matching `HarnessEvent['type']`. */
const TOOL_START_EVENT: HarnessEvent['type'] = 'tool_call';
const TOOL_END_EVENT: HarnessEvent['type'] = 'tool_result';

/**
 * Per-Operator idle-flow watchdog.
 *
 * Each armed Operator turn maintains a single timer. Streaming activity resets
 * it; opening a tool call switches to the (longer) tool timeout so legitimate
 * long-running commands are not killed, while still guaranteeing eventual
 * cancellation when the upstream stream silently hangs.
 *
 * The watchdog is intentionally transport-agnostic: it only tracks event types
 * and invokes `onTimeout`. Aborting the underlying execution and rewriting the
 * session state is the orchestrator's responsibility.
 */
export class OperatorWatchdog {
  private readonly idleTimeoutMs: number;
  private readonly toolIdleTimeoutMs: number;
  private readonly onTimeout: (info: WatchdogTimeoutInfo) => void;
  private readonly sessions = new Map<string, WatchdogState>();
  private disposed = false;

  constructor(options: OperatorWatchdogOptions) {
    this.idleTimeoutMs = resolveTimeout(
      options.idleTimeoutMs,
      OPERATOR_IDLE_TIMEOUT_ENV,
      DEFAULT_OPERATOR_IDLE_TIMEOUT_MS,
    );
    this.toolIdleTimeoutMs = resolveTimeout(
      options.toolIdleTimeoutMs,
      OPERATOR_TOOL_IDLE_TIMEOUT_ENV,
      DEFAULT_OPERATOR_TOOL_IDLE_TIMEOUT_MS,
    );
    this.onTimeout = options.onTimeout;
  }

  /** Arm (or re-arm) a session for a fresh turn: resets open-tool count + timer. */
  arm(sessionId: string): void {
    if (this.disposed) return;
    const existing = this.sessions.get(sessionId);
    if (existing?.timer) clearTimeout(existing.timer);
    const state: WatchdogState = { openTools: 0, timer: null, fired: false };
    this.sessions.set(sessionId, state);
    this.schedule(sessionId, state);
  }

  /**
   * Record a harness event for an armed session: tool starts/ends adjust the
   * open-tool count, every other streaming event just refreshes the timer.
   * Events for sessions that were never armed are ignored.
   */
  touch(sessionId: string, eventType: HarnessEvent['type']): void {
    if (this.disposed) return;
    const state = this.sessions.get(sessionId);
    if (!state || state.fired) return;
    if (eventType === TOOL_START_EVENT) {
      state.openTools += 1;
    } else if (eventType === TOOL_END_EVENT) {
      state.openTools = Math.max(0, state.openTools - 1);
    }
    this.schedule(sessionId, state);
  }

  /** Stop watching a session (turn completed, errored, stopped or deleted). */
  disarm(sessionId: string): void {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    if (state.timer) clearTimeout(state.timer);
    this.sessions.delete(sessionId);
  }

  /** Cancel every timer and drop all state (server shutdown). */
  dispose(): void {
    this.disposed = true;
    for (const state of this.sessions.values()) {
      if (state.timer) clearTimeout(state.timer);
    }
    this.sessions.clear();
  }

  private schedule(sessionId: string, state: WatchdogState): void {
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    const phase: WatchdogPhase = state.openTools > 0 ? 'tool' : 'model';
    const timeoutMs = phase === 'tool' ? this.toolIdleTimeoutMs : this.idleTimeoutMs;
    if (!(timeoutMs > 0)) return; // tier disabled
    const timer = setTimeout(() => this.fire(sessionId, state, phase, timeoutMs), timeoutMs);
    // Never keep the Node process alive just for a watchdog timer.
    timer.unref?.();
    state.timer = timer;
  }

  private fire(sessionId: string, state: WatchdogState, phase: WatchdogPhase, idleMs: number): void {
    if (state.fired) return; // idempotent: fire at most once per arm
    state.fired = true;
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    const openTools = state.openTools;
    this.sessions.delete(sessionId);
    try {
      this.onTimeout({ sessionId, phase, idleMs, openTools });
    } catch {
      // A consumer callback must never throw back into the timer callback.
    }
  }
}
