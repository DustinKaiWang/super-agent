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

/**
 * Kinds of proactive anomalies detected while a turn is still running.
 * These are early warnings only — they never cancel the task by themselves.
 */
export type WatchdogAnomalyKind = 'consecutive_tool_failures' | 'tool_loop' | 'long_running';

type WatchdogAlertKey = WatchdogAnomalyKind | 'tool_loop:soft' | 'tool_loop:hard';

/** Payload delivered to `onAnomaly` at most once per rule per armed turn. */
export interface WatchdogAnomalyInfo {
  sessionId: string;
  kind: WatchdogAnomalyKind;
  /** Wall-clock time since the current turn was armed, in milliseconds. */
  elapsedMs: number;
  /** Total tool calls observed in the current turn. */
  toolCalls: number;
  /** Tool calls whose result carried `isError: true` in the current turn. */
  failedToolCalls: number;
  /** Current run of back-to-back failed tool calls (reset on success). */
  consecutiveFailures: number;
  /** Short human-readable Chinese description (≤ 120 chars). */
  detail: string;
}

/** Optional metadata attached to a `tool_result` touch. */
export interface WatchdogTouchMeta {
  /** `true` marks the tool result as a failure. */
  isError?: boolean;
  toolName?: string;
  summary?: string;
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
   * Defaults to `SUPER_AGENT_OPERATOR_TOOL_IDLE_TIMEOUT_MS` or 300_000ms (5 min,
   * same as the model tier): a silently hung tool must trip the breaker as
   * quickly as a hung model stream. Long builds still survive because any
   * streamed event (including tool progress) resets the timer.
   */
  toolIdleTimeoutMs?: number;
  /**
   * Number of back-to-back failed tool calls that raises a
   * `consecutive_tool_failures` anomaly. `<= 0` disables the rule.
   * Defaults to `SUPER_AGENT_OPERATOR_CONSECUTIVE_FAIL_THRESHOLD` or 6.
   */
  consecutiveFailThreshold?: number;
  /**
   * Tool-call count (with ≥ `consecutiveFailThreshold` failures) that raises a
   * `tool_loop` anomaly. `<= 0` disables the soft loop rule.
   * Defaults to `SUPER_AGENT_OPERATOR_TOOL_LOOP_CALLS` or 0 (disabled by default;
   * the patrol tracker's 250-call hard budget is the backstop).
   */
  toolLoopCalls?: number;
  /**
   * Absolute tool-call count that raises a `tool_loop` anomaly regardless of
   * failures. `<= 0` disables the hard loop rule.
   * Defaults to `SUPER_AGENT_OPERATOR_TOOL_LOOP_HARD_CALLS` or 0 (disabled by default).
   */
  toolLoopHardCalls?: number;
  /**
   * Wall-clock runtime after which an unfinished turn raises a `long_running`
   * anomaly. `<= 0` disables the rule.
   * Defaults to `SUPER_AGENT_OPERATOR_LONG_RUN_ALERT_MS` or 0 (disabled by default;
   * the patrol tracker's 45-minute hard budget is the backstop).
   */
  longRunAlertMs?: number;
  /** Invoked once when a timer fires; must not throw into the timer callback. */
  onTimeout: (info: WatchdogTimeoutInfo) => void;
  /**
   * Invoked at most once per anomaly kind per armed turn; wrapped in try/catch
   * so a throwing consumer can never break the watchdog or the harness loop.
   */
  onAnomaly?: (info: WatchdogAnomalyInfo) => void;
}

export const OPERATOR_IDLE_TIMEOUT_ENV = 'SUPER_AGENT_OPERATOR_IDLE_TIMEOUT_MS';
export const OPERATOR_TOOL_IDLE_TIMEOUT_ENV = 'SUPER_AGENT_OPERATOR_TOOL_IDLE_TIMEOUT_MS';
export const OPERATOR_CONSECUTIVE_FAIL_THRESHOLD_ENV = 'SUPER_AGENT_OPERATOR_CONSECUTIVE_FAIL_THRESHOLD';
export const OPERATOR_TOOL_LOOP_CALLS_ENV = 'SUPER_AGENT_OPERATOR_TOOL_LOOP_CALLS';
export const OPERATOR_TOOL_LOOP_HARD_CALLS_ENV = 'SUPER_AGENT_OPERATOR_TOOL_LOOP_HARD_CALLS';
export const OPERATOR_LONG_RUN_ALERT_MS_ENV = 'SUPER_AGENT_OPERATOR_LONG_RUN_ALERT_MS';
export const DEFAULT_OPERATOR_IDLE_TIMEOUT_MS = 300_000;
export const DEFAULT_OPERATOR_TOOL_IDLE_TIMEOUT_MS = 300_000;
export const DEFAULT_CONSECUTIVE_FAIL_THRESHOLD = 6;
export const DEFAULT_TOOL_LOOP_CALLS = 0;
export const DEFAULT_TOOL_LOOP_HARD_CALLS = 0;
export const DEFAULT_LONG_RUN_ALERT_MS = 0;

/**
 * Resolve one numeric knob: explicit constructor value wins, then a valid
 * numeric environment override, then the built-in default. Non-numeric env
 * values fall through to the default; `<= 0` is preserved (it disables a rule).
 */
function resolveThreshold(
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
  /** Wall-clock timestamp of the current `arm` (ms epoch). */
  armedAt: number;
  /** Total tool calls observed in the current turn. */
  toolCalls: number;
  /** Failed (`isError: true`) tool results observed in the current turn. */
  failedToolCalls: number;
  /** Current run of back-to-back failed tool calls. */
  consecutiveFailures: number;
  /** Alert rule keys already reported in the current turn (dedup). */
  alertedKeys: Set<WatchdogAlertKey>;
  /** Wall-clock long-run alert timer for the current turn. */
  longRunTimer: NodeJS.Timeout | null;
}

/** Tool lifecycle event names, strictly matching `HarnessEvent['type']`. */
const TOOL_START_EVENT: HarnessEvent['type'] = 'tool_call';
const TOOL_END_EVENT: HarnessEvent['type'] = 'tool_result';

/**
 * Per-Operator idle-flow watchdog with proactive anomaly detection.
 *
 * Each armed Operator turn maintains a single idle timer plus O(1) counters.
 * Streaming activity resets the idle timer; opening a tool call switches to the
 * tool tier (same 5-minute default as the model tier) so legitimate long-running
 * commands keep running while streaming progress, while still guaranteeing
 * eventual cancellation when the upstream stream silently hangs.
 *
 * On top of the idle tiers, per-turn counters catch Operator misbehaviour early
 * (consecutive tool failures, tool-call loops, abnormally long runs) and report
 * them through `onAnomaly` — deduplicated per rule, never throwing, and never
 * cancelling the task by themselves (that decision stays with the orchestrator).
 *
 * The watchdog is intentionally transport-agnostic: it only tracks event types
 * and invokes the callbacks. Aborting the underlying execution and rewriting
 * the session state is the orchestrator's responsibility.
 */
export class OperatorWatchdog {
  private readonly idleTimeoutMs: number;
  private readonly toolIdleTimeoutMs: number;
  private readonly consecutiveFailThreshold: number;
  private readonly toolLoopCalls: number;
  private readonly toolLoopHardCalls: number;
  private readonly longRunAlertMs: number;
  private readonly onTimeout: (info: WatchdogTimeoutInfo) => void;
  private readonly onAnomaly?: (info: WatchdogAnomalyInfo) => void;
  private readonly sessions = new Map<string, WatchdogState>();
  private disposed = false;

  constructor(options: OperatorWatchdogOptions) {
    this.idleTimeoutMs = resolveThreshold(
      options.idleTimeoutMs,
      OPERATOR_IDLE_TIMEOUT_ENV,
      DEFAULT_OPERATOR_IDLE_TIMEOUT_MS,
    );
    this.toolIdleTimeoutMs = resolveThreshold(
      options.toolIdleTimeoutMs,
      OPERATOR_TOOL_IDLE_TIMEOUT_ENV,
      DEFAULT_OPERATOR_TOOL_IDLE_TIMEOUT_MS,
    );
    this.consecutiveFailThreshold = resolveThreshold(
      options.consecutiveFailThreshold,
      OPERATOR_CONSECUTIVE_FAIL_THRESHOLD_ENV,
      DEFAULT_CONSECUTIVE_FAIL_THRESHOLD,
    );
    this.toolLoopCalls = resolveThreshold(
      options.toolLoopCalls,
      OPERATOR_TOOL_LOOP_CALLS_ENV,
      DEFAULT_TOOL_LOOP_CALLS,
    );
    this.toolLoopHardCalls = resolveThreshold(
      options.toolLoopHardCalls,
      OPERATOR_TOOL_LOOP_HARD_CALLS_ENV,
      DEFAULT_TOOL_LOOP_HARD_CALLS,
    );
    this.longRunAlertMs = resolveThreshold(
      options.longRunAlertMs,
      OPERATOR_LONG_RUN_ALERT_MS_ENV,
      DEFAULT_LONG_RUN_ALERT_MS,
    );
    this.onTimeout = options.onTimeout;
    this.onAnomaly = options.onAnomaly;
  }

  /** Arm (or re-arm) a session for a fresh turn: resets all counters + timers. */
  arm(sessionId: string): void {
    if (this.disposed) return;
    const existing = this.sessions.get(sessionId);
    if (existing?.timer) clearTimeout(existing.timer);
    if (existing?.longRunTimer) this.clearLongRunTimer(existing);
    const state: WatchdogState = {
      openTools: 0,
      timer: null,
      fired: false,
      armedAt: Date.now(),
      toolCalls: 0,
      failedToolCalls: 0,
      consecutiveFailures: 0,
      alertedKeys: new Set<WatchdogAlertKey>(),
      longRunTimer: null,
    };
    this.sessions.set(sessionId, state);
    this.schedule(sessionId, state);
    this.scheduleLongRun(sessionId, state);
  }

  /**
   * Record a harness event for an armed session: tool starts/ends adjust the
   * open-tool count and the anomaly counters, every other streaming event just
   * refreshes the timer. Events for sessions that were never armed are ignored.
   * The optional `meta` (used with `tool_result`) marks failed tool results.
   */
  touch(sessionId: string, eventType: HarnessEvent['type'], meta?: WatchdogTouchMeta): void {
    if (this.disposed) return;
    const state = this.sessions.get(sessionId);
    if (!state || state.fired) return;
    if (eventType === TOOL_START_EVENT) {
      state.openTools += 1;
      state.toolCalls += 1;
      // Hard loop rule: an absolute cap on tool calls within one turn.
      if (this.toolLoopHardCalls > 0 && state.toolCalls >= this.toolLoopHardCalls) {
        this.emitAnomaly(sessionId, state, 'tool_loop', 'tool_loop:hard');
      } else if (
        this.toolLoopCalls > 0 &&
        this.consecutiveFailThreshold > 0 &&
        state.toolCalls >= this.toolLoopCalls &&
        state.failedToolCalls >= this.consecutiveFailThreshold
      ) {
        // Soft loop rule: many calls combined with many failures.
        this.emitAnomaly(sessionId, state, 'tool_loop', 'tool_loop:soft');
      }
    } else if (eventType === TOOL_END_EVENT) {
      state.openTools = Math.max(0, state.openTools - 1);
      if (meta?.isError === true) {
        state.failedToolCalls += 1;
        state.consecutiveFailures += 1;
        if (
          this.consecutiveFailThreshold > 0 &&
          state.consecutiveFailures >= this.consecutiveFailThreshold
        ) {
          this.emitAnomaly(sessionId, state, 'consecutive_tool_failures');
        }
        if (this.reachesToolLoop(state)) {
          this.emitAnomaly(sessionId, state, 'tool_loop', 'tool_loop:soft');
        }
      } else {
        // A successful (or unmarked) result breaks the failure streak.
        state.consecutiveFailures = 0;
      }
    }
    this.schedule(sessionId, state);
  }

  /** Stop watching a session (turn completed, errored, stopped or deleted). */
  disarm(sessionId: string): void {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    if (state.timer) clearTimeout(state.timer);
    this.clearLongRunTimer(state);
    this.sessions.delete(sessionId);
  }

  /** Cancel every timer and drop all state (server shutdown). */
  dispose(): void {
    this.disposed = true;
    for (const state of this.sessions.values()) {
      if (state.timer) clearTimeout(state.timer);
      this.clearLongRunTimer(state);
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
    this.clearLongRunTimer(state);
    const openTools = state.openTools;
    this.sessions.delete(sessionId);
    try {
      this.onTimeout({ sessionId, phase, idleMs, openTools });
    } catch {
      // A consumer callback must never throw back into the timer callback.
    }
  }

  /** Soft tool-loop rule shared by the `tool_call` and `tool_result` paths. */
  private reachesToolLoop(state: WatchdogState): boolean {
    if (this.toolLoopCalls <= 0 || this.consecutiveFailThreshold <= 0) return false;
    return (
      state.toolCalls >= this.toolLoopCalls &&
      state.failedToolCalls >= this.consecutiveFailThreshold
    );
  }

  private scheduleLongRun(sessionId: string, state: WatchdogState): void {
    if (!(this.longRunAlertMs > 0)) return; // rule disabled
    const timer = setTimeout(() => {
      state.longRunTimer = null;
      if (state.fired || this.disposed) return;
      if (!this.sessions.has(sessionId) || this.sessions.get(sessionId) !== state) return;
      this.emitAnomaly(sessionId, state, 'long_running');
    }, this.longRunAlertMs);
    // Never keep the Node process alive just for an alert timer.
    timer.unref?.();
    state.longRunTimer = timer;
  }

  private clearLongRunTimer(state: WatchdogState): void {
    if (state.longRunTimer) {
      clearTimeout(state.longRunTimer);
      state.longRunTimer = null;
    }
  }

  /** Report one anomaly at most once per rule per armed turn; never throws. */
  private emitAnomaly(
    sessionId: string,
    state: WatchdogState,
    kind: WatchdogAnomalyKind,
    alertKey: WatchdogAlertKey = kind,
  ): void {
    if (state.alertedKeys.has(alertKey)) return;
    state.alertedKeys.add(alertKey);
    if (!this.onAnomaly) return;
    const elapsedMs = Math.max(0, Date.now() - state.armedAt);
    let detail: string;
    if (kind === 'consecutive_tool_failures') {
      detail = `连续 ${state.consecutiveFailures} 次工具调用失败（本轮累计 ${state.failedToolCalls} 次失败 / ${state.toolCalls} 次调用），疑似执行跑偏。`;
    } else if (kind === 'tool_loop') {
      detail = `本轮工具调用已达 ${state.toolCalls} 次（失败 ${state.failedToolCalls} 次），疑似死循环。`;
    } else {
      detail = `本轮已运行 ${Math.round(elapsedMs / 1000)} 秒仍未结束，超时长跑预警。`;
    }
    try {
      this.onAnomaly({
        sessionId,
        kind,
        elapsedMs,
        toolCalls: state.toolCalls,
        failedToolCalls: state.failedToolCalls,
        consecutiveFailures: state.consecutiveFailures,
        detail,
      });
    } catch {
      // A consumer callback must never throw back into the harness loop.
    }
  }
}
