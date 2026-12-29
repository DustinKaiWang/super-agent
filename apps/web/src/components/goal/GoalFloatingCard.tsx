import { useEffect, useMemo, useRef, useState } from 'react';
import type { GoalDetail, GoalEvent, GoalStatus } from '@super-agent/protocol';
import type { GoalSummary } from '../../api.ts';
import { t, useLang } from '../../i18n/index.ts';
import {
  canCommanderTakeover,
  canExtendGoalDuration,
  canHandBackToAuto,
  computeGoalActivitySummary,
  formatGoalActiveBudget,
  formatGoalActivityPulse,
  formatGoalElapsed,
  formatGoalPhaseProgress,
  formatGoalRecentTransitions,
  formatGoalTokens,
  goalActivitySummary,
  goalCanAbort,
  goalControlActionLabel,
  goalCurrentPhase,
  goalDraftVersionKey,
  goalExtendDurationParams,
  goalHasReport,
  goalPhaseStatusLabel,
  goalPhaseStatusTone,
  goalPrimaryControlAction,
  goalStatusLabel,
  goalStatusTone,
  goalTokenTotal,
  isCommanderTakeover,
  resolveGoalAlertBanner,
  selectVisibleGoals,
  shouldAutoExpandDraftGoal,
  type GoalActivityOperatorInput,
  type GoalControlAction,
  type GoalControlParams,
} from './goal-helpers.ts';
import './goal-floating-card.css';

/** Relative "last active" label refresh cadence while a goal is running. */
const ACTIVITY_TICK_MS = 15_000;
/** Only the newest transition is surfaced in the single-line HUD summary. */
const TRANSITION_LIMIT = 1;
/** localStorage flag: a pinned card stays expanded and ignores auto-collapse. */
const PIN_STORAGE_KEY = 'super-agent:goal-floating-pinned';

function readPinned(): boolean {
  try {
    return window.localStorage.getItem(PIN_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function writePinned(pinned: boolean): void {
  try {
    if (pinned) window.localStorage.setItem(PIN_STORAGE_KEY, '1');
    else window.localStorage.removeItem(PIN_STORAGE_KEY);
  } catch {
    // Storage unavailable (private mode): the pin state stays in memory only.
  }
}

export interface GoalFloatingCardProps {
  goals: GoalSummary[];
  selectedGoalId: string | null;
  selectedGoalDetail: GoalDetail | null;
  loadingDetail?: boolean;
  onSelectGoal: (goalId: string) => void;
  onGoalAction(
    goalId: string,
    action: GoalControlAction,
    params?: GoalControlParams,
  ): Promise<void> | void;
  onOpenReport?: (goalId: string) => void;
  onOpenPlan?: (goalId: string) => void;
  /** Open the Goal conversation (chat) for the focused goal. */
  onOpenGoalChat?: (goalId: string) => void;
  /** Legacy entry point kept for back-compat: used when `onOpenGoalChat` is absent. */
  onOpenRunner?: (goalId: string) => void;
  /** Render nothing (card suppressed by the host layout). */
  hidden?: boolean;
  /** Transition log for the focused goal (newest entries rendered last). */
  goalEvents?: GoalEvent[];
  /** Operators belonging to the focused goal; only running ones are surfaced. */
  goalOperators?: GoalActivityOperatorInput[];
  /** Jump to an Operator row from the live-activity strip. */
  onSelectOperator?: (operatorId: string) => void;
}

/**
 * Minimal read-only execution HUD: title + overall status, the current phase
 * strip with a compact step indicator, one line of live activity, and the
 * control actions. Everything else (plan, todos, criteria) lives behind the
 * plan/report modals.
 */
export function GoalFloatingCard({
  goals,
  selectedGoalId,
  selectedGoalDetail,
  loadingDetail = false,
  onSelectGoal,
  onGoalAction,
  onOpenReport,
  onOpenPlan,
  onOpenGoalChat,
  onOpenRunner,
  hidden = false,
  goalEvents,
  goalOperators,
  onSelectOperator,
}: GoalFloatingCardProps) {
  useLang();
  const [expanded, setExpanded] = useState(() => readPinned());
  const [pinned, setPinned] = useState(() => readPinned());
  const [abortConfirm, setAbortConfirm] = useState(false);
  const [busyGoalId, setBusyGoalId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const seenVersionKeyRef = useRef<string | null>(null);
  const dismissedVersionKeyRef = useRef<string | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);

  // Terminal goals (`merged` / `aborted`) live in history; only active/pending ones stay visible.
  // Pass `selectedGoalDetail` so a freshly merged/aborted detail evicts a stale summary row.
  const visibleGoals = useMemo(
    () => selectVisibleGoals(goals, selectedGoalDetail),
    [goals, selectedGoalDetail],
  );

  const focusGoal =
    visibleGoals.find((goal) => goal.id === selectedGoalId) ??
    visibleGoals[0] ??
    null;
  const detail =
    focusGoal && selectedGoalDetail && selectedGoalDetail.id === focusGoal.id
      ? selectedGoalDetail
      : null;
  const focusStatus: GoalStatus = detail?.status ?? focusGoal?.status ?? 'draft';
  const focusId = focusGoal?.id ?? null;
  const focusTitle = detail?.title ?? focusGoal?.title ?? '';
  const draftVersionKey = goalDraftVersionKey(
    focusGoal ? (detail ?? focusGoal) : null,
  );

  const phases = useMemo(
    () => [...(detail?.phases ?? [])].sort((a, b) => a.seq - b.seq),
    [detail?.phases],
  );
  const currentPhase = useMemo(() => goalCurrentPhase(phases), [phases]);

  // Active clock: paused / waiting_human time never counts, so the elapsed
  // label freezes instead of racing along with the wall clock.
  const clockGoal = detail ?? focusGoal;
  const elapsedLabel = formatGoalElapsed(clockGoal, nowMs);
  const budgetLabel = formatGoalActiveBudget(clockGoal, nowMs);
  const usageSummary = detail?.usageSummary ?? null;
  const tokenTotal = usageSummary ? goalTokenTotal(usageSummary) : 0;
  const phaseProgressLabel = detail
    ? formatGoalPhaseProgress(detail.phases)
    : null;

  const activity = useMemo(
    () =>
      goalActivitySummary({
        status: focusStatus,
        pauseReason: detail?.pauseReason ?? focusGoal?.pauseReason ?? null,
        phases: detail?.phases ?? [],
        todos: detail?.todos ?? [],
        criteria: detail?.criteria ?? [],
      }),
    [
      focusStatus,
      detail?.pauseReason,
      focusGoal?.pauseReason,
      detail?.phases,
      detail?.todos,
      detail?.criteria,
    ],
  );

  // Lightweight 15s heartbeat so "last active" counts up without a re-fetch.
  useEffect(() => {
    setNowMs(Date.now());
    if (focusStatus !== 'running') return;
    const timer = window.setInterval(() => setNowMs(Date.now()), ACTIVITY_TICK_MS);
    return () => window.clearInterval(timer);
  }, [focusStatus, focusId]);

  const liveActivity = useMemo(
    () =>
      computeGoalActivitySummary({
        goalUpdatedAt: detail?.updatedAt ?? focusGoal?.updatedAt ?? null,
        events: goalEvents ?? [],
        operators: goalOperators ?? [],
        nowMs,
      }),
    [detail?.updatedAt, focusGoal?.updatedAt, goalEvents, goalOperators, nowMs],
  );
  const pulse = useMemo(
    () => formatGoalActivityPulse(liveActivity.lastActivityMs, nowMs),
    [liveActivity.lastActivityMs, nowMs],
  );

  const activeTodo = useMemo(
    () =>
      (detail?.todos ?? []).find((todo) => todo.status === 'in_progress') ?? null,
    [detail?.todos],
  );
  const schedulingLabel = activeTodo?.title ?? currentPhase?.title ?? activity.text;

  const transitions = useMemo(
    () => formatGoalRecentTransitions(goalEvents, TRANSITION_LIMIT),
    [goalEvents],
  );

  // Merge CTA names the real target branch, falling back to the `dev` default.
  const baseBranch = detail?.baseBranch ?? focusGoal?.baseBranch ?? null;
  const primaryAction = goalPrimaryControlAction(
    focusStatus,
    detail,
    focusStatus === 'ready_to_merge' ? baseBranch || 'dev' : baseBranch,
  );
  const openGoalChat = onOpenGoalChat ?? onOpenRunner;
  const canAbort = goalCanAbort(focusStatus);
  const isTerminal = focusStatus === 'merged' || focusStatus === 'aborted';
  // Extend / takeover / hand-back: the escape hatches that keep a long Goal
  // from bouncing between "extend" and "hand over" forever.
  const controlGoal = {
    status: focusStatus,
    pauseReason: detail?.pauseReason ?? focusGoal?.pauseReason ?? null,
  };
  const commanderTookOver = isCommanderTakeover(controlGoal);
  const showExtend = canExtendGoalDuration(focusStatus);
  const showTakeover = canCommanderTakeover(controlGoal);
  const showHandBack = canHandBackToAuto(controlGoal);
  const alert = resolveGoalAlertBanner(focusGoal, detail);
  // The alert banner already surfaces the raw pause/block code; don't repeat
  // the exact same code again on the activity line right below it.
  const activityText =
    alert?.body && activity.text === alert.body
      ? goalStatusLabel(focusStatus)
      : activity.text;
  // A draft goal has no report yet: hide the report entry until it starts
  // running so users are not pointed at an empty report.
  const showReportButton = goalHasReport(focusStatus);

  useEffect(() => {
    const shouldExpand = shouldAutoExpandDraftGoal({
      draftVersionKey,
      seenVersionKey: seenVersionKeyRef.current,
      dismissedVersionKey: dismissedVersionKeyRef.current,
    });
    if (draftVersionKey) seenVersionKeyRef.current = draftVersionKey;
    if (shouldExpand) setExpanded(true);
  }, [draftVersionKey]);

  useEffect(() => {
    setAbortConfirm(false);
    setActionError(null);
  }, [focusId]);

  // A pinned card always starts expanded and only folds on an explicit unpin / ×.
  useEffect(() => {
    if (pinned) setExpanded(true);
  }, [pinned]);

  useEffect(() => {
    if (!canAbort) setAbortConfirm(false);
  }, [canAbort]);

  const dismiss = () => {
    if (draftVersionKey) {
      dismissedVersionKeyRef.current = draftVersionKey;
    }
    if (pinned) {
      setPinned(false);
      writePinned(false);
    }
    setExpanded(false);
  };

  const togglePin = () => {
    const next = !pinned;
    setPinned(next);
    writePinned(next);
    if (next) setExpanded(true);
  };

  useEffect(() => {
    if (!expanded) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !pinned) dismiss();
    };
    const handlePointerDown = (event: PointerEvent) => {
      if (pinned) return;
      const root = rootRef.current;
      if (!root) return;
      const target = event.target;
      if (target instanceof Node && root.contains(target)) return;
      dismiss();
    };
    document.addEventListener('keydown', handleKeyDown);
    document.addEventListener('pointerdown', handlePointerDown, true);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('pointerdown', handlePointerDown, true);
    };
  }, [expanded, draftVersionKey, pinned]);

  const runAction = (
    goalId: string,
    nextAction: GoalControlAction,
    params?: GoalControlParams,
  ) => {
    if (busyGoalId) return;
    setBusyGoalId(goalId);
    setActionError(null);
    Promise.resolve()
      .then(() => onGoalAction(goalId, nextAction, params))
      .catch((err) => {
        const message =
          err instanceof Error ? err.message : String(err ?? t('操作失败'));
        setActionError(message || t('操作失败'));
      })
      .finally(() =>
        setBusyGoalId((current) => (current === goalId ? null : current)),
      );
  };

  if (hidden || visibleGoals.length === 0) return null;

  const liveDotClass = focusStatus === 'running' ? ' gfc-dot-live' : '';

  if (!expanded) {
    return (
      <div
        ref={rootRef}
        className="gfc-root"
        role="region"
        aria-label={t('长程任务悬浮卡片')}
      >
        <button
          type="button"
          className="gfc-pill"
          title={focusTitle}
          onClick={() => {
            if (focusId) onSelectGoal(focusId);
            setExpanded(true);
          }}
        >
          <span
            className={`gfc-dot gfc-tone-${goalStatusTone(focusStatus)}${liveDotClass}`}
            aria-hidden="true"
          />
          <span className="gfc-pill-title gfc-ellipsis" title={focusTitle}>
            {focusTitle}
          </span>
          {phaseProgressLabel && (
            <span className="gfc-pill-meta gfc-nums">{phaseProgressLabel}</span>
          )}
          <span
            className="gfc-pill-meta gfc-nums"
            title={t('活跃运行耗时（不含暂停与休眠）')}
          >
            {budgetLabel ?? elapsedLabel}
          </span>
          {usageSummary && tokenTotal > 0 && (
            <span className="gfc-pill-meta gfc-nums">
              {t('Token')} {formatGoalTokens(tokenTotal)}
            </span>
          )}
          <span className="gfc-caret" aria-hidden="true">▸</span>
        </button>
      </div>
    );
  }

  const currentPhaseIndex = currentPhase
    ? phases.findIndex((phase) => phase.id === currentPhase.id)
    : -1;

  return (
    <div
      ref={rootRef}
      className="gfc-root"
      role="region"
      aria-label={t('长程任务悬浮卡片')}
    >
      <div className="gfc-panel">
        <div className="gfc-head">
          <div className="gfc-head-row">
            <div className="gfc-head-main">
              <span
                className={`gfc-dot gfc-tone-${goalStatusTone(focusStatus)}${liveDotClass}`}
                aria-hidden="true"
              />
              <span className="gfc-head-title gfc-ellipsis" title={focusTitle}>
                {focusTitle}
              </span>
            </div>
            <div className="gfc-head-actions">
              <button
                type="button"
                className={`gfc-icon-btn${pinned ? ' is-pinned' : ''}`}
                aria-label={pinned ? t('取消固定') : t('固定')}
                aria-pressed={pinned}
                title={pinned ? t('取消固定') : t('固定')}
                onClick={togglePin}
              >
                <span aria-hidden="true">📌</span>
              </button>
              <button
                type="button"
                className="gfc-icon-btn"
                aria-label={t('收起')}
                title={pinned ? t('取消固定并收起浮窗') : t('收起浮窗')}
                onClick={dismiss}
              >
                ×
              </button>
            </div>
          </div>
          <div className="gfc-head-badges">
            <span
              className={`gfc-badge gfc-badge-tone-${goalStatusTone(focusStatus)}`}
            >
              {goalStatusLabel(focusStatus)}
            </span>
            {commanderTookOver && (
              <span className="gfc-badge gfc-badge-tone-info">
                {t('Commander 已接手')}
              </span>
            )}
            {budgetLabel && (
              <span
                className="gfc-pill-meta gfc-nums"
                title={t('活跃运行耗时（不含暂停与休眠）')}
              >
                {budgetLabel}
              </span>
            )}
            {visibleGoals.length > 1 && (
              <span
                className="gfc-badge gfc-nums"
                title={t('共 {n} 个任务', { n: visibleGoals.length })}
              >
                {visibleGoals.length}
              </span>
            )}
          </div>
        </div>

        {visibleGoals.length > 1 && (
          <div className="gfc-switcher" role="tablist" aria-label={t('切换任务')}>
            {visibleGoals.map((goal) => {
              const selected = goal.id === focusId;
              return (
                <button
                  key={goal.id}
                  type="button"
                  className={`gfc-goal-chip${selected ? ' is-selected' : ''}`}
                  title={goal.title}
                  aria-pressed={selected}
                  onClick={() => onSelectGoal(goal.id)}
                >
                  <span
                    className={`gfc-dot gfc-tone-${goalStatusTone(goal.status)}`}
                    aria-hidden="true"
                  />
                  <span className="gfc-ellipsis">{goal.title}</span>
                </button>
              );
            })}
          </div>
        )}

        <div className="gfc-body">
          {actionError && (
            <div className="gfc-alert is-danger" role="alert">
              <div className="gfc-alert-head">
                <span className="gfc-alert-title">{t('操作失败')}</span>
                <button
                  type="button"
                  className="gfc-icon-btn gfc-alert-dismiss"
                  aria-label={t('关闭')}
                  title={t('关闭')}
                  onClick={() => setActionError(null)}
                >
                  ×
                </button>
              </div>
              <span className="gfc-alert-text" title={actionError}>
                {actionError}
              </span>
            </div>
          )}
          {loadingDetail && !detail ? (
            <div className="gfc-loading">{t('加载中…')}</div>
          ) : (
            <>
              {alert && (
                <div
                  className={`gfc-alert ${
                    alert.tone === 'danger' ? 'is-danger' : 'is-warn'
                  }`}
                  role="status"
                >
                  <span className="gfc-alert-title">{t(alert.titleKey)}</span>
                  {alert.body && (
                    <span className="gfc-alert-text" title={alert.body}>
                      {alert.body}
                    </span>
                  )}
                </div>
              )}
              {currentPhase && (
                <div className="gfc-phasebar">
                  <span className="gfc-phasebar-seq gfc-nums">
                    {t('阶段 {current}/{total}', {
                      current: currentPhaseIndex + 1,
                      total: phases.length,
                    })}
                  </span>
                  <span
                    className="gfc-phasebar-title gfc-ellipsis"
                    title={currentPhase.title}
                  >
                    {currentPhase.title}
                  </span>
                  {focusStatus === 'running' && (
                    <span
                      className={`gfc-pulse gfc-tone-${pulse.tone}`}
                      title={t('最近活动时间：{time}', {
                        time: liveActivity.lastActivityAt ?? '—',
                      })}
                    >
                      <span className="gfc-pulse-dot" aria-hidden="true" />
                      <span className="gfc-pulse-text gfc-nums">{pulse.text}</span>
                    </span>
                  )}
                </div>
              )}
              {phases.length > 0 && (
                <div className="gfc-steps" aria-hidden="true">
                  {phases.map((phase) => {
                    const tone = goalPhaseStatusTone(phase.status);
                    const current = phase.id === currentPhase?.id;
                    const settled =
                      phase.status === 'done' || phase.status === 'skipped';
                    const flowing =
                      current && phase.status === 'running' && focusStatus === 'running';
                    return (
                      <span
                        key={phase.id}
                        className={`gfc-step gfc-step-tone-${tone}${
                          current ? ' is-current' : ''
                        }${settled ? ' is-settled' : ''}${
                          flowing ? ' is-flowing' : ''
                        }`}
                        title={`${phase.title} · ${goalPhaseStatusLabel(phase.status)}`}
                      />
                    );
                  })}
                </div>
              )}
              {liveActivity.liveOperators.length > 0 ? (
                <div className="gfc-live-ops">
                  {liveActivity.liveOperators.map((op) => (
                    <button
                      key={op.id}
                      type="button"
                      className="gfc-live-op"
                      title={op.title}
                      disabled={!onSelectOperator}
                      onClick={() => onSelectOperator?.(op.id)}
                    >
                      <span
                        className="gfc-dot gfc-dot-live gfc-tone-info"
                        aria-hidden="true"
                      />
                      <span className="gfc-live-op-title gfc-ellipsis">
                        {op.title}
                      </span>
                    </button>
                  ))}
                  {liveActivity.overflowCount > 0 && (
                    <span
                      className="gfc-live-more gfc-nums"
                      title={t('另有 {n} 个运行中的 Operator', {
                        n: liveActivity.overflowCount,
                      })}
                    >
                      +{liveActivity.overflowCount}
                    </span>
                  )}
                </div>
              ) : focusStatus === 'running' ? (
                <button
                  type="button"
                  className="gfc-activity gfc-activity-btn gfc-tone-info"
                  title={t('进入对话')}
                  disabled={!openGoalChat}
                  onClick={() => openGoalChat?.(focusId)}
                >
                  <span className="gfc-dot gfc-dot-live" aria-hidden="true" />
                  <span
                    className="gfc-activity-text gfc-ellipsis"
                    title={schedulingLabel}
                  >
                    {t('调度中 · {name}', { name: schedulingLabel })}
                  </span>
                </button>
              ) : (
                <div className={`gfc-activity gfc-tone-${activity.tone}`}>
                  <span className="gfc-dot" aria-hidden="true" />
                  <span
                    className="gfc-activity-text gfc-ellipsis"
                    title={activityText}
                  >
                    {activityText}
                  </span>
                </div>
              )}
              {transitions.length > 0 && (
                <div className="gfc-transitions">
                  <div className="gfc-transitions-head">
                    <span className="gfc-transitions-title">{t('最新流转')}</span>
                  </div>
                  <ul className="gfc-transition-list">
                    {transitions.slice(0, TRANSITION_LIMIT).map((item) => (
                      <li key={item.id} className="gfc-transition">
                        <span className="gfc-transition-time gfc-nums">
                          {item.timeLabel}
                        </span>
                        <span
                          className={`gfc-transition-kind gfc-tone-${item.tone}`}
                        >
                          {item.kindLabel}
                        </span>
                        <span
                          className="gfc-transition-text gfc-ellipsis"
                          title={item.summary}
                        >
                          {item.summary}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </>
          )}
        </div>

        {focusId && (
          <div className="gfc-actionbar">
            {primaryAction && !showHandBack && (
              <button
                type="button"
                className="gfc-action-btn"
                disabled={busyGoalId === focusId}
                onClick={() => runAction(focusId, primaryAction.action)}
              >
                {primaryAction.label}
              </button>
            )}
            {showExtend && (
              <button
                type="button"
                className="gfc-ghost-btn"
                disabled={busyGoalId === focusId}
                title={t('延长时长上限并继续执行，不打断当前运行')}
                onClick={() =>
                  runAction(
                    focusId,
                    'extend_duration',
                    // A Commander-driven Goal is extended in place: waking it
                    // would hand it straight back to the Runner.
                    goalExtendDurationParams(
                      commanderTookOver ? { wakeup: false } : undefined,
                    ),
                  )
                }
              >
                {goalControlActionLabel('extend_duration')}
              </button>
            )}
            {showTakeover && (
              <button
                type="button"
                className="gfc-ghost-btn"
                disabled={busyGoalId === focusId}
                title={t('由 Commander 直接驱动该目标')}
                onClick={() => runAction(focusId, 'takeover')}
              >
                {goalControlActionLabel('takeover')}
              </button>
            )}
            {showHandBack && (
              <button
                type="button"
                className="gfc-action-btn"
                disabled={busyGoalId === focusId}
                title={t('交回 Runner 自动执行')}
                onClick={() => runAction(focusId, 'resume')}
              >
                {t('交回自动执行')}
              </button>
            )}
            <button
              type="button"
              className="gfc-ghost-btn"
              disabled={!openGoalChat}
              title={t('进入对话')}
              onClick={() => openGoalChat?.(focusId)}
            >
              {t('进入对话')}
            </button>
            <button
              type="button"
              className="gfc-ghost-btn"
              disabled={!onOpenPlan}
              title={t('查看计划')}
              onClick={() => onOpenPlan?.(focusId)}
            >
              {t('查看计划')}
            </button>
            {showReportButton && (
              <button
                type="button"
                className="gfc-ghost-btn"
                disabled={!onOpenReport}
                title={t('查看报告')}
                onClick={() => onOpenReport?.(focusId)}
              >
                {t('查看报告')}
              </button>
            )}
            {canAbort && !abortConfirm && (
              <button
                type="button"
                className="gfc-danger-btn gfc-actionbar-abort"
                disabled={busyGoalId === focusId}
                onClick={() => setAbortConfirm(true)}
              >
                {t('终止')}
              </button>
            )}
            {canAbort && abortConfirm && (
              <>
                <button
                  type="button"
                  className="gfc-danger-btn is-armed gfc-actionbar-abort"
                  disabled={busyGoalId === focusId}
                  onClick={() => {
                    setAbortConfirm(false);
                    runAction(focusId, 'abort');
                  }}
                >
                  {t('确认终止')}
                </button>
                <button
                  type="button"
                  className="gfc-ghost-btn"
                  onClick={() => setAbortConfirm(false)}
                >
                  {t('取消')}
                </button>
              </>
            )}
            {isTerminal && (
              <button
                type="button"
                className="gfc-ghost-btn gfc-actionbar-abort"
                title={t('收起浮窗')}
                onClick={dismiss}
              >
                {t('关闭')}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
