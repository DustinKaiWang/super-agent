import {
  computeGoalActiveElapsedMs,
  DEFAULT_GOAL_DURATION_MINUTES,
  DEFAULT_GOAL_EXTEND_MINUTES,
  isActiveGoalStatus,
  type GoalCriterion,
  type GoalCriterionKind,
  type GoalCriterionStatus,
  type GoalDetail,
  type GoalEvent,
  type GoalEventKind,
  type GoalGuardrails,
  type GoalPhase,
  type GoalPhaseStatus,
  type GoalStatus,
  type GoalTodo,
  type GoalTodoStatus,
  type GoalUsageSummary,
} from '@super-agent/protocol';
import { t } from '../../i18n/index.ts';
import type { GoalSummary } from '../../api.ts';

/* ============================================================
   STATUS / TONE / LABELS
   ============================================================ */

export type GoalTone = 'neutral' | 'info' | 'warn' | 'ok' | 'danger';

export function goalStatusTone(status: GoalStatus): GoalTone {
  switch (status) {
    case 'running':
      return 'info';
    case 'paused':
    case 'waiting_human':
      return 'warn';
    case 'ready_to_merge':
    case 'merged':
      return 'ok';
    case 'failed':
      return 'danger';
    case 'draft':
    case 'aborted':
    default:
      return 'neutral';
  }
}

/** Low-saturation tone class shared by badges and panels (`.goal-tone-*`). */
export function goalStatusToneClass(status: GoalStatus): string {
  return `goal-tone-${goalStatusTone(status)}`;
}

export function goalStatusLabel(status: GoalStatus): string {
  switch (status) {
    case 'draft':
      return t('草稿');
    case 'running':
      return t('执行中');
    case 'paused':
      return t('已暂停');
    case 'waiting_human':
      return t('待人工确认');
    case 'ready_to_merge':
      return t('待合入');
    case 'merged':
      return t('已合入');
    case 'aborted':
      return t('已中止');
    case 'failed':
      return t('失败');
  }
}

export function isGoalActive(status: GoalStatus): boolean {
  return isActiveGoalStatus(status);
}

/** States that explicitly need a human decision before execution can continue. */
export function needsHumanDecision(status: GoalStatus): boolean {
  return status === 'waiting_human' || status === 'ready_to_merge';
}

export function goalPhaseStatusLabel(status: GoalPhaseStatus): string {
  switch (status) {
    case 'pending':
      return t('待开始');
    case 'running':
      return t('执行中');
    case 'waiting_gate':
      return t('等待门禁');
    case 'done':
      return t('已完成');
    case 'skipped':
      return t('已跳过');
  }
}

export function goalPhaseStatusTone(status: GoalPhaseStatus): GoalTone {
  switch (status) {
    case 'running':
      return 'info';
    case 'waiting_gate':
      return 'warn';
    case 'done':
      return 'ok';
    case 'pending':
    case 'skipped':
    default:
      return 'neutral';
  }
}

export function goalGateTypeLabel(gateType: 'auto' | 'manual'): string {
  return gateType === 'manual' ? t('人工门禁') : t('自动门禁');
}

export function goalTodoStatusLabel(status: GoalTodoStatus): string {
  switch (status) {
    case 'pending':
      return t('待处理');
    case 'in_progress':
      return t('进行中');
    case 'blocked':
      return t('受阻');
    case 'done':
      return t('已完成');
    case 'skipped':
      return t('已跳过');
  }
}

export function goalTodoStatusTone(status: GoalTodoStatus): GoalTone {
  switch (status) {
    case 'in_progress':
      return 'info';
    case 'blocked':
      return 'warn';
    case 'done':
      return 'ok';
    case 'pending':
    case 'skipped':
    default:
      return 'neutral';
  }
}

export function goalCriterionStatusLabel(status: GoalCriterionStatus): string {
  switch (status) {
    case 'pending':
      return t('待验证');
    case 'passed':
      return t('已通过');
    case 'failed':
      return t('未通过');
  }
}

export function goalCriterionStatusTone(status: GoalCriterionStatus): GoalTone {
  if (status === 'passed') return 'ok';
  if (status === 'failed') return 'danger';
  return 'neutral';
}

export function goalCriterionKindLabel(kind: GoalCriterionKind): string {
  switch (kind) {
    case 'command':
      return t('命令');
    case 'artifact':
      return t('产物');
    case 'manual':
      return t('人工');
    case 'agent':
    default:
      return t('自由验收');
  }
}

export function goalEventKindLabel(kind: GoalEventKind): string {
  switch (kind) {
    case 'created':
      return t('已创建');
    case 'started':
      return t('已启动');
    case 'phase_changed':
      return t('阶段变更');
    case 'todo_updated':
      return t('待办更新');
    case 'criterion_verified':
      return t('验收验证');
    case 'handover':
      return t('上下文交接');
    case 'paused':
      return t('已暂停');
    case 'resumed':
      return t('已继续');
    case 'escalated':
      return t('需人工处理');
    case 'merged':
      return t('已合入');
    case 'aborted':
      return t('已中止');
    case 'patrol_healed':
      return t('巡查自愈');
    case 'patrol_escalated':
      return t('巡查升级');
    case 'guardrail_extended':
      return t('已延长时长');
    case 'commander_takeover':
      return t('Commander 已接手');
  }
}

export function goalEventActorLabel(actor: string): string {
  if (actor === 'patrol') return t('巡查官');
  if (actor === 'commander') return t('Commander');
  return actor;
}

export function goalEventKindTone(kind: GoalEventKind): GoalTone {
  switch (kind) {
    case 'criterion_verified':
      return 'ok';
    case 'escalated':
      return 'warn';
    case 'aborted':
      return 'danger';
    case 'merged':
      return 'ok';
    case 'started':
    case 'resumed':
    case 'phase_changed':
    case 'todo_updated':
      return 'info';
    case 'handover':
      return 'warn';
    case 'patrol_escalated':
      return 'warn';
    case 'patrol_healed':
      return 'info';
    case 'guardrail_extended':
      return 'info';
    case 'commander_takeover':
      return 'warn';
    case 'created':
    case 'paused':
    default:
      return 'neutral';
  }
}

/* ============================================================
   PROGRESS & GATES
   ============================================================ */

export interface GoalProgress {
  /** Completed items (done + skipped). */
  completed: number;
  total: number;
  /** 0–100, rounded; 0 when there is nothing to measure. */
  percent: number;
  /** Compact `completed/total` label. */
  label: string;
}

function buildProgress(completed: number, total: number): GoalProgress {
  const safeTotal = Math.max(0, Math.floor(total));
  const safeCompleted = Math.max(0, Math.min(Math.floor(completed), safeTotal));
  const percent = safeTotal === 0 ? 0 : Math.round((safeCompleted / safeTotal) * 100);
  return { completed: safeCompleted, total: safeTotal, percent, label: `${safeCompleted}/${safeTotal}` };
}

export function computePhaseProgress(phases: readonly GoalPhase[]): GoalProgress {
  return buildProgress(
    phases.filter((p) => p.status === 'done' || p.status === 'skipped').length,
    phases.length,
  );
}

export function computeTodoProgress(todos: readonly GoalTodo[]): GoalProgress {
  return buildProgress(
    todos.filter((todo) => todo.status === 'done' || todo.status === 'skipped').length,
    todos.length,
  );
}

export interface RequiredCriteriaStats {
  passed: number;
  failed: number;
  pending: number;
  total: number;
  /** True when every required criterion has passed (vacuously true when none are required). */
  allPassed: boolean;
}

/** Required-criteria pass statistics (optional criteria do not gate merging). */
export function computeRequiredCriteriaStats(
  criteria: readonly GoalCriterion[],
): RequiredCriteriaStats {
  const required = criteria.filter((c) => c.required);
  const passed = required.filter((c) => c.status === 'passed').length;
  const failed = required.filter((c) => c.status === 'failed').length;
  const pending = required.length - passed - failed;
  return {
    passed,
    failed,
    pending,
    total: required.length,
    allPassed: required.every((c) => c.status === 'passed'),
  };
}

export function allRequiredCriteriaPassed(criteria: readonly GoalCriterion[]): boolean {
  return computeRequiredCriteriaStats(criteria).allPassed;
}

/** Whether the Goal is ready for a human-confirmed merge into its target branch. */
export function canMergeGoal(
  goal: Pick<GoalDetail, 'status'> & { criteria?: readonly GoalCriterion[] },
): boolean {
  if (goal.status !== 'ready_to_merge') return false;
  return allRequiredCriteriaPassed(goal.criteria ?? []);
}

export interface GoalActionVisibility {
  start: boolean;
  pause: boolean;
  resume: boolean;
  abort: boolean;
  approveGate: boolean;
  merge: boolean;
  appendNote: boolean;
  /** Phase currently waiting at a gate, if any (used as `approve_gate` target). */
  waitingGatePhaseId: string | null;
}

export function findWaitingGatePhase(phases: readonly GoalPhase[]): GoalPhase | null {
  return phases.find((phase) => phase.status === 'waiting_gate') ?? null;
}

export function goalAvailableActions(
  status: GoalStatus,
  phases: readonly GoalPhase[] = [],
): GoalActionVisibility {
  const waitingGatePhase = findWaitingGatePhase(phases);
  const base: GoalActionVisibility = {
    start: false,
    pause: false,
    resume: false,
    abort: false,
    approveGate: false,
    merge: false,
    appendNote: false,
    waitingGatePhaseId: waitingGatePhase?.id ?? null,
  };
  switch (status) {
    case 'draft':
      return { ...base, start: true, abort: true, appendNote: true };
    case 'running':
      return { ...base, pause: true, abort: true, appendNote: true };
    case 'paused':
      return { ...base, resume: true, abort: true, appendNote: true };
    case 'waiting_human':
      return { ...base, approveGate: true, abort: true, appendNote: true };
    case 'ready_to_merge':
      return { ...base, merge: true, abort: true, appendNote: true };
    default:
      return base;
  }
}

export interface GoalBanner {
  tone: GoalTone;
  title: string;
  detail: string;
  suggestion: string;
}

/** Banner copy for states requiring user awareness/action (null otherwise). */
export function goalBanner(
  goal: Pick<GoalDetail, 'status' | 'pauseReason'> & {
    phases?: readonly GoalPhase[];
    criteria?: readonly GoalCriterion[];
  },
): GoalBanner | null {
  const reason = goal.pauseReason?.trim();
  // A Commander takeover is a deliberate hand-off, not a problem to solve: the
  // banner states who is driving instead of asking the user to unblock it.
  if (isCommanderTakeover(goal)) {
    return {
      tone: 'info',
      title: t('Commander 已接手'),
      detail: t('Commander 正在直接驱动该目标，自动执行已让位'),
      suggestion: t('可随时交回自动执行，或延长时长上限'),
    };
  }
  switch (goal.status) {
    case 'waiting_human': {
      const gate = findWaitingGatePhase(goal.phases ?? []);
      const detail = reason || (gate ? t('阶段「{title}」正在等待人工门禁确认', { title: gate.title }) : t('目标需要人工确认后才能继续执行'));
      return {
        tone: 'warn',
        title: t('等待人工确认'),
        detail,
        suggestion: t('请批准门禁，或追加说明后继续 / 中止目标'),
      };
    }
    case 'paused':
      return {
        tone: 'warn',
        title: t('目标已暂停'),
        detail: reason || t('执行已暂停，等待人工继续'),
        suggestion: t('继续执行，或追加说明后继续 / 中止目标'),
      };
    case 'ready_to_merge': {
      const stats = computeRequiredCriteriaStats(goal.criteria ?? []);
      const detail =
        reason ||
        (stats.total > 0
          ? t('必填验收已通过 {passed}/{total}，等待人工确认合入默认分支', {
              passed: stats.passed,
              total: stats.total,
            })
          : t('阶段已全部完成，等待人工确认合入默认分支'));
      return {
        tone: 'ok',
        title: t('可以合入'),
        detail,
        suggestion: t('请检查验收证据并确认合入默认分支，或继续观察后再决定'),
      };
    }
    case 'failed':
      return {
        tone: 'danger',
        title: t('目标执行失败'),
        detail: reason || t('目标执行过程中出现失败，已停止自动推进'),
        suggestion: t('请查看执行日志与验收结果，必要时中止并重新创建目标'),
      };
    default:
      return null;
  }
}

/** One-line sidebar/workbench hint for states needing light attention. */
export function goalAttentionHint(
  goal: Pick<GoalDetail, 'status' | 'pauseReason'> & { phases?: readonly GoalPhase[] },
): string | null {
  const banner = goalBanner(goal);
  if (!banner) return null;
  return banner.detail;
}

/* ============================================================
   ALERT BANNER (Runner failure / needs human)
   ============================================================ */

export interface GoalAlertBanner {
  tone: 'danger' | 'warn';
  /** i18n source key for the compact alert title. */
  titleKey: string;
  /** Single-source detail line (Runner error > pauseReason); may be empty. */
  body: string;
}

type GoalAlertFocus = Pick<GoalSummary, 'status' | 'pauseReason'>;

type GoalAlertDetail = Pick<GoalDetail, 'runnerStatus' | 'runnerError' | 'pauseReason'>;

/**
 * High-signal HUD alert for Runner failures and states that genuinely need a
 * human. Returns null for ordinary progress and for user-initiated pauses
 * (`paused` without a Runner error) so the HUD never nags the user.
 */
export function resolveGoalAlertBanner(
  focusGoal: GoalAlertFocus | null | undefined,
  detail: GoalAlertDetail | null | undefined,
): GoalAlertBanner | null {
  const status = focusGoal?.status ?? null;
  const runnerFailed = detail?.runnerStatus === 'failed';
  const runnerError = detail?.runnerError?.trim() ?? '';
  if (
    !runnerFailed &&
    status !== 'waiting_human' &&
    status !== 'failed' &&
    !runnerError
  ) {
    return null;
  }
  const pauseReason =
    detail?.pauseReason?.trim() || focusGoal?.pauseReason?.trim() || '';
  // A Commander takeover is an intentional state, so the HUD shows the
  // takeover badge instead of nagging with an intervention alert.
  if (
    pauseReason === COMMANDER_TAKEOVER_PAUSE_REASON &&
    !runnerFailed &&
    status !== 'failed'
  ) {
    return null;
  }
  return {
    tone: runnerFailed || status === 'failed' ? 'danger' : 'warn',
    titleKey: runnerFailed ? 'Runner 异常' : '需人工介入',
    body: runnerError || pauseReason,
  };
}


/* ============================================================
   USAGE / ACTIVE OPERATOR HELPERS
   ============================================================ */

export function countActiveOperators(todos: readonly GoalTodo[]): number {
  const ids = new Set<string>();
  for (const todo of todos) {
    if (todo.status !== 'in_progress') continue;
    if (todo.operatorSessionId) ids.add(todo.operatorSessionId);
  }
  return ids.size;
}

export function goalTokenTotal(usage?: GoalUsageSummary | null): number {
  if (!usage) return 0;
  return (
    Math.max(0, usage.totalInputTokens ?? 0) +
    Math.max(0, usage.totalOutputTokens ?? 0) +
    Math.max(0, usage.totalCacheReadTokens ?? 0)
  );
}

/* ============================================================
   FORMATTERS
   ============================================================ */

/** Branch name for mono chips; empty strings degrade to an em dash. */
export function formatGoalBranch(branch?: string | null): string {
  const trimmed = (branch ?? '').trim();
  return trimmed || '—';
}

export function formatGoalGuardrails(guardrails: GoalGuardrails): string {
  return t('并发 {concurrency} · 派单 {dispatches} · 时长 {minutes} 分钟 · 连败熔断 {failures}', {
    concurrency: guardrails.maxConcurrentOperators,
    dispatches: guardrails.maxDispatches,
    minutes: guardrails.maxDurationMinutes,
    failures: guardrails.consecutiveFailureLimit,
  });
}

/** Compact duration: `45s`, `12m`, `2h 5m`, `3d 4h`. */
export function formatGoalDurationMs(rawMs: number): string {
  if (!Number.isFinite(rawMs)) return '—';
  const ms = Math.max(0, rawMs);
  const totalSeconds = Math.floor(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const totalHours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (totalHours < 24) return minutes > 0 ? `${totalHours}h ${minutes}m` : `${totalHours}h`;
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
}

/* ============================================================
   ACTIVE ELAPSED CLOCK / DURATION GUARDRAIL / TAKEOVER
   ============================================================ */

/** `pauseReason` the control plane writes when the Commander takes a Goal over. */
export const COMMANDER_TAKEOVER_PAUSE_REASON = 'commander_takeover';

/** Minutes one 「延长 +6h」 click adds to the duration guardrail. */
export const GOAL_EXTEND_MINUTES = DEFAULT_GOAL_EXTEND_MINUTES;

/**
 * Minimum shape the active-elapsed clock needs. Every field is optional so a
 * legacy row (or a `GoalSummary` that never carried the active fields) still
 * renders through the wall-clock fallback instead of `—`.
 */
export interface GoalActiveClockInput {
  status?: GoalStatus;
  activeElapsedMs?: number | null;
  activeStartedAt?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  completedAt?: string | null;
  guardrails?: { maxDurationMinutes?: number | null } | null;
}

/** Whether the Goal is currently driven directly by the Commander. */
export function isCommanderTakeover(
  goal: { pauseReason?: string | null } | null | undefined,
): boolean {
  return (goal?.pauseReason ?? '').trim() === COMMANDER_TAKEOVER_PAUSE_REASON;
}

/** Human label for a raw `pauseReason`; unknown reasons pass through untouched. */
export function goalPauseReasonLabel(reason?: string | null): string {
  const clean = (reason ?? '').trim();
  if (clean === COMMANDER_TAKEOVER_PAUSE_REASON) return t('Commander 已接手');
  return clean;
}

function hasActiveClock(goal: GoalActiveClockInput): boolean {
  return (
    typeof goal.activeElapsedMs === 'number' ||
    typeof goal.activeStartedAt === 'string'
  );
}

/**
 * Active (running-only) elapsed milliseconds of a Goal: paused / waiting_human /
 * hibernating time is never counted, so the clock freezes instead of racing
 * along with the wall clock.
 *
 * Returns `null` when nothing usable is available. Rows that predate the active
 * clock (no `activeElapsedMs` / `activeStartedAt`) fall back to wall-clock
 * `createdAt → completedAt | updatedAt | now`, which keeps old data readable
 * without pretending it is exact.
 */
export function goalActiveElapsedMs(
  goal: GoalActiveClockInput | null | undefined,
  nowMs: number = Date.now(),
): number | null {
  if (!goal) return null;
  if (goal.status && hasActiveClock(goal)) {
    return computeGoalActiveElapsedMs(
      {
        status: goal.status,
        activeElapsedMs: goal.activeElapsedMs ?? 0,
        activeStartedAt: goal.activeStartedAt ?? null,
      },
      nowMs,
    );
  }
  const start = Date.parse(goal.createdAt ?? '');
  if (!Number.isFinite(start)) return null;
  const closedAt = goal.completedAt?.trim() || null;
  const parkedAt = goal.status && goal.status !== 'running' ? goal.updatedAt ?? null : null;
  const endIso = closedAt ?? parkedAt;
  const end = endIso ? Date.parse(endIso) : nowMs;
  if (!Number.isFinite(end)) return null;
  return Math.max(0, end - start);
}

/** Duration guardrail in minutes; missing / invalid values use the 12h default. */
export function goalDurationLimitMinutes(
  goal: Pick<GoalActiveClockInput, 'guardrails'> | null | undefined,
): number {
  const raw = goal?.guardrails?.maxDurationMinutes;
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0
    ? Math.trunc(raw)
    : DEFAULT_GOAL_DURATION_MINUTES;
}

/**
 * Elapsed label for a Goal. Accepts either a Goal-like object (active clock,
 * `nowMs` as second argument) or the legacy `(startIso, endIso)` pair, so old
 * call sites and tests keep working.
 */
export function formatGoalElapsed(
  goal: GoalActiveClockInput | string | null | undefined,
  nowOrEnd?: number | string | null,
): string {
  if (goal === null || goal === undefined || typeof goal === 'string') {
    const start = Date.parse(goal ?? '');
    if (!Number.isFinite(start)) return '—';
    const end =
      typeof nowOrEnd === 'string' && nowOrEnd ? Date.parse(nowOrEnd) : Date.now();
    if (!Number.isFinite(end)) return '—';
    return formatGoalDurationMs(end - start);
  }
  const nowMs =
    typeof nowOrEnd === 'number' && Number.isFinite(nowOrEnd) ? nowOrEnd : Date.now();
  const ms = goalActiveElapsedMs(goal, nowMs);
  return ms === null ? '—' : formatGoalDurationMs(ms);
}

/** `活跃 1h 12m / 12h` — active elapsed against the duration guardrail. */
export function formatGoalActiveBudget(
  goal: GoalActiveClockInput | null | undefined,
  nowMs: number = Date.now(),
): string | null {
  const ms = goalActiveElapsedMs(goal, nowMs);
  if (ms === null) return null;
  const limitMs = goalDurationLimitMinutes(goal) * 60_000;
  return t('活跃 {elapsed} / {limit}', {
    elapsed: formatGoalDurationMs(ms),
    limit: formatGoalDurationMs(limitMs),
  });
}

/** Control actions the web console can dispatch (protocol actions + `start`). */
export type GoalControlAction =
  | 'start'
  | 'pause'
  | 'resume'
  | 'approve_gate'
  | 'merge'
  | 'abort'
  | 'extend_duration'
  | 'takeover';

/** Extra body fields of `POST /api/goals/:id/control` for extend / takeover. */
export interface GoalControlParams {
  extraMinutes?: number;
  maxDurationMinutes?: number;
  wakeup?: boolean;
}

export function goalControlActionLabel(action: GoalControlAction): string {
  switch (action) {
    case 'start':
      return t('启动');
    case 'pause':
      return t('停止');
    case 'resume':
      return t('继续');
    case 'approve_gate':
      return t('通过门禁');
    case 'merge':
      return t('合入');
    case 'abort':
      return t('终止');
    case 'extend_duration':
      return t('延长 +{hours}h', { hours: Math.round(DEFAULT_GOAL_EXTEND_MINUTES / 60) });
    case 'takeover':
      return t('Commander 接手');
  }
}

/**
 * Body of one 「延长 +6h」 click: add 6h and wake a parked Goal back up.
 * `wakeup: false` keeps a Commander-driven Goal in the Commander's hands.
 */
export function goalExtendDurationParams(
  overrides?: GoalControlParams,
): GoalControlParams {
  return { extraMinutes: DEFAULT_GOAL_EXTEND_MINUTES, wakeup: true, ...overrides };
}

/** Extending is always safe: running Goals keep running, parked ones wake up. */
export function canExtendGoalDuration(status: GoalStatus): boolean {
  return status === 'running' || status === 'paused' || status === 'waiting_human';
}

/** Takeover is offered for every state that can still make progress. */
export function canCommanderTakeover(
  goal: { status: GoalStatus; pauseReason?: string | null } | null | undefined,
): boolean {
  if (!goal || isCommanderTakeover(goal)) return false;
  switch (goal.status) {
    case 'running':
    case 'paused':
    case 'waiting_human':
    case 'ready_to_merge':
      return true;
    default:
      return false;
  }
}

/** While the Commander drives the Goal, the only offered control is handing it back. */
export function canHandBackToAuto(
  goal: { pauseReason?: string | null } | null | undefined,
): boolean {
  return isCommanderTakeover(goal);
}

/** Compact token count: `0`, `950`, `1.2k`, `3.4M`. */
export function formatGoalTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  const n = Math.round(value);
  if (n < 1000) return String(n);
  if (n < 1_000_000) {
    const k = n / 1000;
    if (k >= 999.5) return '1.0M';
    return `${k >= 100 ? Math.round(k) : k.toFixed(1)}k`;
  }
  const m = n / 1_000_000;
  return `${m >= 100 ? Math.round(m) : m.toFixed(1)}M`;
}

/** Cost label; null/undefined/NaN degrade to `—`. */
export function formatGoalCost(usd?: number | null): string {
  if (usd === null || usd === undefined) return '—';
  if (!Number.isFinite(usd) || usd < 0) return '—';
  if (usd === 0) return '$0.00';
  if (usd < 0.01) return '<$0.01';
  return `$${usd.toFixed(2)}`;
}

/** Whether a Goal Chat status supports the 「发送并继续」 (`resume: true`) shortcut. */
export function isGoalChatResumable(status: GoalStatus | null | undefined): boolean {
  return status === 'paused' || status === 'waiting_human' || status === 'failed';
}

/** Concise composer guidance shown below the Goal Chat input for non-running states. */
export function goalChatComposerHint(status: GoalStatus | null | undefined): string | null {
  switch (status) {
    case 'paused':
    case 'waiting_human':
    case 'failed':
      return t('直聊 Goal Runner（保持当前状态）');
    case 'ready_to_merge':
      return t('直聊 Goal Runner（保持待合并状态）');
    case 'draft':
    case 'merged':
    case 'aborted':
      return t('直聊 Goal Runner（讨论 / 复盘，不改变目标状态）');
    case 'running':
    default:
      return null;
  }
}

/** Local `YYYY-MM-DD HH:mm` timestamp; invalid values degrade to `—`. */
export function formatGoalDateTime(iso?: string | null): string {
  const ms = Date.parse(iso ?? '');
  if (!Number.isFinite(ms)) return '—';
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Local `MM-DD` short date; invalid values return null so callers can omit them. */
export function formatGoalShortDate(iso?: string | null): string | null {
  const ms = Date.parse(iso ?? '');
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function formatGoalPercent(percent: number): string {
  if (!Number.isFinite(percent)) return '0%';
  return `${Math.max(0, Math.min(100, Math.round(percent)))}%`;
}

/** Split a textarea value into trimmed non-empty lines (used for list fields). */
export function textToLines(text: string): string[] {
  return text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
}

/** Single-line text truncation with `…` (keeps full value available via title). */
export function truncateGoalText(text: string, max = 80): string {
  const clean = (text ?? '').replace(/\s+/gu, ' ').trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, Math.max(0, max - 1))}…`;
}

/* ============================================================
   PHASE CRITERIA GROUPING / FLOATING GOAL SUMMARY
   ============================================================ */

export interface PhaseCriteriaGroup {
  phase: GoalPhase;
  criteria: GoalCriterion[];
  passedCount: number;
  totalCount: number;
}

export interface GoalCriteriaGroups {
  groups: PhaseCriteriaGroup[];
  overallCriteria: GoalCriterion[];
}

/** Group criteria by phase (ordered by `phase.seq`); unmatched / null phaseId goes to overall. */
export function groupCriteriaByPhase(
  phases: readonly GoalPhase[],
  criteria: readonly GoalCriterion[],
): GoalCriteriaGroups {
  const sortedPhases = [...phases].sort((a, b) => a.seq - b.seq);
  const sortedCriteria = [...criteria].sort((a, b) => a.seq - b.seq);
  const phaseIds = new Set(sortedPhases.map((p) => p.id));
  const groups: PhaseCriteriaGroup[] = sortedPhases.map((phase) => {
    const items = sortedCriteria.filter((c) => c.phaseId === phase.id);
    return {
      phase,
      criteria: items,
      passedCount: items.filter((c) => c.status === 'passed').length,
      totalCount: items.length,
    };
  });
  const overallCriteria = sortedCriteria.filter(
    (c) => !c.phaseId || !phaseIds.has(c.phaseId),
  );
  return { groups, overallCriteria };
}

export interface FloatingGoalsSummary {
  activeGoals: GoalSummary[];
  historyCount: number;
  runningCount: number;
  attentionCount: number;
}

const TERMINAL_GOAL_STATUSES: readonly string[] = [
  'merged',
  'aborted',
  'failed',
  'completed',
  'cancelled',
];

/** Stable identity for one draft revision: `goalId@updatedAt` (null for non-drafts). */
export function goalDraftVersionKey(
  goal: { id: string; status: GoalStatus; updatedAt?: string | null } | null | undefined,
): string | null {
  if (!goal || goal.status !== 'draft') return null;
  return `${goal.id}@${goal.updatedAt ?? ''}`;
}

export interface DraftAutoExpandInput {
  /** Version key of the draft currently in focus (`goalDraftVersionKey`). */
  draftVersionKey: string | null;
  /** Version key that already triggered an auto-expand. */
  seenVersionKey: string | null;
  /** Version key the user manually collapsed — never force it open again. */
  dismissedVersionKey: string | null;
}

/**
 * Whether the floating card should pop open on its own: a brand-new draft, or a
 * draft whose `updatedAt` moved to a new revision the user has not collapsed.
 */
export function shouldAutoExpandDraftGoal(input: DraftAutoExpandInput): boolean {
  const { draftVersionKey, seenVersionKey, dismissedVersionKey } = input;
  if (!draftVersionKey) return false;
  if (draftVersionKey === dismissedVersionKey) return false;
  return draftVersionKey !== seenVersionKey;
}

/**
 * Goals the floating card surfaces: everything except terminal `merged` and
 * `aborted` states (aligned with server-side `listActiveGoals`). Ordered so the
 * ones needing attention come first — active execution/decision states, then
 * parked states, then `failed`; ties broken by most recently updated.
 */
export function selectVisibleGoals<
  T extends { id?: string; status: GoalStatus; updatedAt?: string | null },
>(
  goals: readonly T[],
  detailOverride?: { id: string; status: GoalStatus } | null,
): T[] {
  return goals
    .filter((goal) => {
      const effectiveStatus =
        detailOverride && goal.id !== undefined && goal.id === detailOverride.id
          ? detailOverride.status
          : goal.status;
      return effectiveStatus !== 'aborted' && effectiveStatus !== 'merged';
    })
    .map((goal, index) => {
      const effectiveStatus =
        detailOverride && goal.id !== undefined && goal.id === detailOverride.id
          ? detailOverride.status
          : goal.status;
      return { goal, index, rank: goalVisibilityRank(effectiveStatus) };
    })
    .sort((a, b) => {
      if (a.rank !== b.rank) return a.rank - b.rank;
      const diff = timestampOf(b.goal.updatedAt) - timestampOf(a.goal.updatedAt);
      if (diff !== 0) return diff;
      return a.index - b.index;
    })
    .map((entry) => entry.goal);
}

function timestampOf(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/** 0 = live / needs a human now, 1 = parked, 2 = failed. */
function goalVisibilityRank(status: GoalStatus): number {
  switch (status) {
    case 'running':
    case 'waiting_human':
    case 'ready_to_merge':
      return 0;
    case 'paused':
    case 'draft':
      return 1;
    case 'failed':
    default:
      return 2;
  }
}

/** Split goals into active vs history, and count running / attention-needing ones. */
export function summarizeFloatingGoals(
  goals: readonly GoalSummary[],
): FloatingGoalsSummary {
  const activeGoals: GoalSummary[] = [];
  let historyCount = 0;
  let runningCount = 0;
  let attentionCount = 0;
  for (const goal of goals) {
    if (TERMINAL_GOAL_STATUSES.includes(goal.status)) {
      historyCount += 1;
      continue;
    }
    activeGoals.push(goal);
    if (goal.status === 'running') runningCount += 1;
    if (goal.status === 'waiting_human' || goal.status === 'ready_to_merge') {
      attentionCount += 1;
    }
  }
  return { activeGoals, historyCount, runningCount, attentionCount };
}


/** Terminal goals shown in the floating card's lightweight history view. */
export function goalHistoryGoals(goals: readonly GoalSummary[]): GoalSummary[] {
  return goals.filter((goal) => TERMINAL_GOAL_STATUSES.includes(goal.status));
}

type GoalHistorySummaryFields = Pick<
  GoalSummary,
  'createdAt' | 'updatedAt' | 'completedAt' | 'integrationBranch'
>;

export interface GoalHistoryRowMeta {
  date: string | null;
  elapsed: string | null;
  branch: string | null;
}

/** Compact history-row metadata sourced only from real `GoalSummary` fields. */
export function buildHistoryRowMeta(goal: GoalHistorySummaryFields): GoalHistoryRowMeta {
  const endIso = goal.completedAt?.trim() || goal.updatedAt;
  const elapsed = formatGoalElapsed(goal.createdAt, endIso);
  return {
    date: formatGoalShortDate(endIso),
    elapsed: elapsed === '—' ? null : elapsed,
    branch: (goal.integrationBranch ?? '').trim() || null,
  };
}

export interface GoalHistoryDetailMetrics {
  date: string | null;
  elapsed: string | null;
  phases: { completed: number; total: number } | null;
  criteria: { passed: number; total: number } | null;
  tokens: number | null;
  branch: string | null;
}

type GoalHistoryDetailFields = GoalHistorySummaryFields & {
  phases: readonly GoalPhase[];
  criteria: readonly GoalCriterion[];
  usageSummary: GoalUsageSummary;
};

/** Read-only detail metrics with invalid/zero values removed. */
export function buildHistoryDetailMetrics(
  detail: GoalHistoryDetailFields,
): GoalHistoryDetailMetrics {
  const endIso = detail.completedAt?.trim() || detail.updatedAt;
  const elapsed = formatGoalElapsed(detail.createdAt, endIso);
  const phaseProgress = computePhaseProgress(detail.phases);
  const criterionStats = computeRequiredCriteriaStats(detail.criteria);
  const tokenTotal = goalTokenTotal(detail.usageSummary);
  return {
    date: formatGoalShortDate(endIso),
    elapsed: elapsed === '—' ? null : elapsed,
    phases:
      phaseProgress.total > 0
        ? { completed: phaseProgress.completed, total: phaseProgress.total }
        : null,
    criteria:
      criterionStats.total > 0
        ? { passed: criterionStats.passed, total: criterionStats.total }
        : null,
    tokens: tokenTotal > 0 ? tokenTotal : null,
    branch: (detail.integrationBranch ?? '').trim() || null,
  };
}

/** Compact pill progress label, e.g. `阶段 1/2`; null when there are no phases. */
export function formatGoalPhaseProgress(phases: readonly GoalPhase[]): string | null {
  if (phases.length === 0) return null;
  const completed = phases.filter(
    (phase) => phase.status === 'done' || phase.status === 'skipped',
  ).length;
  const current = Math.min(completed + 1, phases.length);
  return t('阶段 {current}/{total}', { current, total: phases.length });
}

/**
 * Phase that starts expanded in the HUD: running / waiting_gate first, else the
 * first unfinished phase; null when every phase is done or skipped.
 */
export function defaultExpandedPhaseId(phases: readonly GoalPhase[]): string | null {
  const ordered = [...phases].sort((a, b) => a.seq - b.seq);
  const active = ordered.find(
    (phase) => phase.status === 'running' || phase.status === 'waiting_gate',
  );
  if (active) return active.id;
  const unfinished = ordered.find(
    (phase) => phase.status !== 'done' && phase.status !== 'skipped',
  );
  return unfinished?.id ?? null;
}

/** One-glyph status icon for a compact todo row. */
export function goalTodoStatusIcon(status: GoalTodoStatus): string {
  switch (status) {
    case 'done':
    case 'skipped':
      return '✓';
    case 'in_progress':
      return '●';
    case 'blocked':
      return '✕';
    case 'pending':
    default:
      return '○';
  }
}

/** One-glyph status icon for an acceptance criterion row. */
export function goalCriterionStatusIcon(status: GoalCriterionStatus): string {
  switch (status) {
    case 'passed':
      return '✓';
    case 'failed':
      return '✕';
    case 'pending':
    default:
      return '○';
  }
}

/** Todos without a phase or pointing at a phase that no longer exists. */
export function unassignedGoalTodos(
  todos: readonly GoalTodo[],
  phases: readonly GoalPhase[],
): GoalTodo[] {
  const phaseIds = new Set(phases.map((phase) => phase.id));
  return [...todos]
    .filter((todo) => !todo.phaseId || !phaseIds.has(todo.phaseId))
    .sort((a, b) => a.seq - b.seq);
}

export interface GoalFloatingAction {
  action: 'pause' | 'resume';
  label: string;
}

/** The single header action: Stop while running, Continue while paused; null otherwise. */
export function goalFloatingAction(status: GoalStatus): GoalFloatingAction | null {
  if (status === 'running') return { action: 'pause', label: t('停止') };
  if (status === 'paused') return { action: 'resume', label: t('继续') };
  return null;
}

/* ============================================================
   PRIMARY CONTROL ACTION / ABORT VISIBILITY
   ============================================================ */

/**
 * Control actions the floating card can dispatch. Superset of the protocol
 * `GoalControlAction` (adds `start`), because launching a draft is a controller
 * concern that the card surfaces as the primary button. See
 * {@link GoalControlAction} for the full list including `extend_duration` /
 * `takeover`.
 */
export interface GoalPrimaryControlAction {
  action: GoalControlAction;
  label: string;
}

/**
 * The single primary button shown for a Goal, derived from its status (and the
 * loaded detail, which tells whether a phase is actually waiting at a gate).
 * Terminal goals have no primary action.
 */
/** Minimum detail needed to pick the primary control action. */
export interface GoalPrimaryControlDetailInput extends Pick<GoalDetail, 'phases'> {
  baseBranch?: string | null;
}

function normalizeBranchName(branch: string | null | undefined): string | null {
  const clean = (branch ?? '').trim();
  return clean === '' ? null : clean;
}

export function goalPrimaryControlAction(
  status: GoalStatus,
  detail?: GoalPrimaryControlDetailInput | string | null,
  baseBranch?: string | null,
): GoalPrimaryControlAction | null {
  const phases = typeof detail === 'string' ? null : (detail?.phases ?? null);
  const branch =
    normalizeBranchName(baseBranch) ??
    normalizeBranchName(typeof detail === 'string' ? detail : detail?.baseBranch);
  switch (status) {
    case 'draft':
      return { action: 'start', label: t('启动') };
    case 'running':
      return { action: 'pause', label: t('停止') };
    case 'paused':
    case 'failed':
      return { action: 'resume', label: t('继续') };
    case 'waiting_human': {
      const waitingGate = (phases ?? []).some(
        (phase) => phase.status === 'waiting_gate',
      );
      return waitingGate
        ? { action: 'approve_gate', label: t('通过门禁') }
        : { action: 'resume', label: t('继续') };
    }
    case 'ready_to_merge':
      return {
        action: 'merge',
        label: branch ? t('合入 {branch}', { branch }) : t('合入工作分支'),
      };
    case 'merged':
    case 'aborted':
    default:
      return null;
  }
}

/**
 * The phase the HUD points at: running / waiting_gate first, else the first
 * unfinished phase, else the last phase. Null only when there are no phases.
 */
export function goalCurrentPhase(phases: readonly GoalPhase[]): GoalPhase | null {
  const ordered = [...phases].sort((a, b) => a.seq - b.seq);
  if (ordered.length === 0) return null;
  return (
    ordered.find(
      (phase) => phase.status === 'running' || phase.status === 'waiting_gate',
    ) ??
    ordered.find(
      (phase) => phase.status !== 'done' && phase.status !== 'skipped',
    ) ??
    ordered[ordered.length - 1]
  );
}

export interface GoalActivityInput {
  status: GoalStatus;
  pauseReason?: string | null;
  phases?: readonly GoalPhase[];
  todos?: readonly GoalTodo[];
  criteria?: readonly GoalCriterion[];
}

export interface GoalActivitySummary {
  tone: GoalTone;
  /** Always non-empty: the HUD renders this as its single "what now" line. */
  text: string;
}

/**
 * One-line "what is it doing right now": pause reason > gate wait > in-progress
 * todo > required-criteria tally > status label. Never returns empty text.
 */
export function goalActivitySummary(input: GoalActivityInput): GoalActivitySummary {
  const { status, pauseReason, phases = [], todos = [], criteria = [] } = input;

  const reason = (pauseReason ?? '').trim();
  if (reason === COMMANDER_TAKEOVER_PAUSE_REASON) {
    return { tone: 'info', text: t('Commander 已接手') };
  }
  if (reason) return { tone: 'warn', text: reason };

  const current = goalCurrentPhase(phases);
  if (current && current.status === 'waiting_gate') {
    return {
      tone: 'warn',
      text: t('等待门禁确认：{title}', { title: current.title }),
    };
  }

  const activeTodo =
    todos.find((todo) => todo.status === 'in_progress') ??
    todos.find((todo) => todo.status === 'blocked');
  if (activeTodo) {
    return {
      tone: activeTodo.status === 'blocked' ? 'warn' : 'info',
      text: activeTodo.title,
    };
  }

  const stats = computeRequiredCriteriaStats(criteria);
  if (stats.total > 0) {
    return {
      tone: stats.failed > 0 ? 'danger' : stats.allPassed ? 'ok' : 'neutral',
      text: t('验收 {passed}/{total} 通过', {
        passed: stats.passed,
        total: stats.total,
      }),
    };
  }

  return { tone: goalStatusTone(status), text: goalStatusLabel(status) };
}

/**
 * Whether the HUD should expose its report entry: a draft goal has not run yet,
 * so there is no report to read and the button would only mislead.
 */
export function goalHasReport(status: GoalStatus): boolean {
  return status !== 'draft';
}

/**
 * `abort` stays reachable for every non-terminal status (draft, running,
 * paused, waiting_human / blocked, ready_to_merge, failed, ...). Only the two
 * terminal states — merged and aborted — can no longer be aborted.
 */
export function goalCanAbort(status: GoalStatus): boolean {
  switch (status) {
    case 'merged':
    case 'aborted':
      return false;
    default:
      return true;
  }
}

/* ============================================================
   LIVE ACTIVITY PULSE (operator liveness + recent transitions)
   ============================================================ */

/** A running Operator counts as silent once nothing happened for this long. */
export const GOAL_ACTIVITY_STALE_MS = 2 * 60 * 1000;

/** Running Operators listed inline in the HUD before collapsing into `+N`. */
export const GOAL_ACTIVITY_OPERATOR_LIMIT = 2;

/**
 * Structural Operator shape the HUD needs. Kept structural on purpose: the
 * web bundle must not depend on `@super-agent/protocol`'s Session schema, and
 * `liveProgress` is only present on server `inspect_operator` payloads.
 */
export interface GoalActivityOperatorInput {
  id: string;
  title?: string | null;
  status?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  liveProgress?: { lastActivityAt?: string | null } | null;
}

export interface GoalLiveOperator {
  id: string;
  title: string;
  /** Effective last-activity instant (ISO) for this Operator. */
  lastActivityAt: string | null;
}

export interface GoalLiveActivityInput {
  goalUpdatedAt?: string | null;
  events?: readonly GoalEvent[] | null;
  operators?: readonly GoalActivityOperatorInput[] | null;
  /** Injectable clock so the summary stays a pure function in tests. */
  nowMs?: number;
}

export interface GoalLiveActivitySummary {
  /** Most recent sign of life across the goal row, its events and live Operators. */
  lastActivityAt: string | null;
  /** The same instant in epoch ms; null when nothing is timetabled yet. */
  lastActivityMs: number | null;
  /** Nothing happened for more than `GOAL_ACTIVITY_STALE_MS`. */
  isStale: boolean;
  /** Up to `GOAL_ACTIVITY_OPERATOR_LIMIT` running Operators, freshest first. */
  liveOperators: GoalLiveOperator[];
  /** Total running Operators (may exceed `liveOperators.length`). */
  runningOperatorCount: number;
  /** `runningOperatorCount - liveOperators.length`. */
  overflowCount: number;
}

function parseGoalIsoMs(value?: string | null): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** Effective last-activity instant for one Operator, preferring live progress. */
function operatorLastActivity(op: GoalActivityOperatorInput): {
  iso: string | null;
  ms: number | null;
} {
  const candidates = [op.liveProgress?.lastActivityAt, op.updatedAt, op.createdAt];
  for (const candidate of candidates) {
    const ms = parseGoalIsoMs(candidate);
    if (ms !== null) return { iso: new Date(ms).toISOString(), ms };
  }
  return { iso: null, ms: null };
}

/**
 * Combine the goal row, its event stream and the Operators it spawned into a
 * single "is this thing actually alive" snapshot for the HUD pulse.
 */
export function computeGoalActivitySummary(
  input: GoalLiveActivityInput,
): GoalLiveActivitySummary {
  const { goalUpdatedAt, events = [], operators = [], nowMs = Date.now() } = input;

  let lastActivityMs: number | null = null;
  const consider = (value?: string | null) => {
    const ms = parseGoalIsoMs(value);
    if (ms !== null && (lastActivityMs === null || ms > lastActivityMs)) {
      lastActivityMs = ms;
    }
  };
  consider(goalUpdatedAt);

  let latestEventMs: number | null = null;
  for (const ev of events ?? []) {
    const ms = parseGoalIsoMs(ev.createdAt);
    if (ms !== null && (latestEventMs === null || ms > latestEventMs)) {
      latestEventMs = ms;
    }
  }
  if (latestEventMs !== null) {
    lastActivityMs =
      lastActivityMs === null ? latestEventMs : Math.max(lastActivityMs, latestEventMs);
  }

  const running = (operators ?? [])
    .filter((op) => op.status === 'running')
    .map((op) => {
      const { iso, ms } = operatorLastActivity(op);
      return { id: op.id, title: (op.title ?? '').trim() || op.id, iso, ms };
    })
    .sort((a, b) => (b.ms ?? -Infinity) - (a.ms ?? -Infinity));

  for (const op of running) {
    if (op.ms !== null && (lastActivityMs === null || op.ms > lastActivityMs)) {
      lastActivityMs = op.ms;
    }
  }

  const liveOperators = running
    .slice(0, GOAL_ACTIVITY_OPERATOR_LIMIT)
    .map((op) => ({ id: op.id, title: op.title, lastActivityAt: op.iso }));

  return {
    lastActivityAt: lastActivityMs === null ? null : new Date(lastActivityMs).toISOString(),
    lastActivityMs,
    isStale: lastActivityMs !== null && nowMs - lastActivityMs > GOAL_ACTIVITY_STALE_MS,
    liveOperators,
    runningOperatorCount: running.length,
    overflowCount: Math.max(0, running.length - liveOperators.length),
  };
}

export interface GoalActivityPulse {
  tone: GoalTone;
  text: string;
}

/** Relative "heartbeat" label rendered next to the current phase. */
export function formatGoalActivityPulse(
  lastActivityMs: number | null,
  nowMs: number = Date.now(),
): GoalActivityPulse {
  if (lastActivityMs === null || !Number.isFinite(lastActivityMs)) {
    return { tone: 'neutral', text: t('暂无活动') };
  }
  const delta = Math.max(0, nowMs - lastActivityMs);
  const seconds = Math.floor(delta / 1000);
  if (seconds < 5) return { tone: 'ok', text: t('刚刚活跃') };
  if (delta < 60 * 1000) return { tone: 'ok', text: t('{n}s 前活跃', { n: seconds }) };
  const minutes = Math.floor(seconds / 60);
  if (delta <= GOAL_ACTIVITY_STALE_MS) {
    return { tone: 'ok', text: t('{n}m 前活跃', { n: minutes }) };
  }
  return { tone: 'warn', text: t('已静默 {n}m', { n: minutes }) };
}

export interface GoalTransitionItem {
  id: string;
  kind: GoalEventKind;
  tone: GoalTone;
  kindLabel: string;
  summary: string;
  /** Local `HH:MM` stamp, or `—` when the timestamp is unusable. */
  timeLabel: string;
}

/** Newest-first compact transition log (`HH:MM` + short summary) for the HUD. */
export function formatGoalRecentTransitions(
  events: readonly GoalEvent[] | null | undefined,
  limit = 5,
): GoalTransitionItem[] {
  const max = Math.max(0, Math.floor(limit));
  if (max === 0) return [];
  return [...(events ?? [])]
    .sort((a, b) => b.seq - a.seq)
    .slice(0, max)
    .map((ev) => {
      const ms = parseGoalIsoMs(ev.createdAt);
      let timeLabel = '—';
      if (ms !== null) {
        const date = new Date(ms);
        timeLabel = `${String(date.getHours()).padStart(2, '0')}:${String(
          date.getMinutes(),
        ).padStart(2, '0')}`;
      }
      return {
        id: ev.id,
        kind: ev.kind,
        tone: goalEventKindTone(ev.kind),
        kindLabel: goalEventKindLabel(ev.kind),
        summary: truncateGoalText(ev.summary, 60),
        timeLabel,
      };
    });
}
