import { useEffect, useMemo, useRef, useState } from 'react';
import type { GoalDetail, GoalEvent, GoalStatus } from '@super-agent/protocol';
import type { GoalSummary } from '../../api.ts';
import { t, useLang } from '../../i18n/index.ts';
import {
  computeGoalActivitySummary,
  formatGoalActivityPulse,
  formatGoalElapsed,
  formatGoalPhaseProgress,
  formatGoalRecentTransitions,
  formatGoalTokens,
  goalActivitySummary,
  goalCanAbort,
  goalCurrentPhase,
  goalDraftVersionKey,
  goalHasReport,
  goalPhaseStatusLabel,
  goalPhaseStatusTone,
  goalPrimaryControlAction,
  goalStatusLabel,
  goalStatusTone,
  goalTokenTotal,
  isGoalActive,
  resolveGoalAlertBanner,
  shouldAutoExpandDraftGoal,
  summarizeFloatingGoals,
  type GoalActivityOperatorInput,
  type GoalControlAction,
} from './goal-helpers.ts';
import './goal-floating-card.css';

/** Relative "last active" label refresh cadence while a goal is running. */
const ACTIVITY_TICK_MS = 15_000;
/** Transitions kept in the HUD micro-log. */
const TRANSITION_LIMIT = 5;

export interface GoalFloatingCardProps {
  goals: GoalSummary[];
  selectedGoalId: string | null;
  selectedGoalDetail: GoalDetail | null;
  loadingDetail?: boolean;
  onSelectGoal: (goalId: string) => void;
  onGoalAction(goalId: string, action: GoalControlAction): Promise<void> | void;
  onOpenReport?: (goalId: string) => void;
  onOpenPlan?: (goalId: string) => void;
  /** Open the Runner execution modal for the focused goal. */
  onOpenRunner?: (goalId: string) => void;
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
  onOpenRunner,
  goalEvents,
  goalOperators,
  onSelectOperator,
}: GoalFloatingCardProps) {
  useLang();
  const [expanded, setExpanded] = useState(false);
  const [abortConfirm, setAbortConfirm] = useState(false);
  const [busyGoalId, setBusyGoalId] = useState<string | null>(null);
  const [transitionsOpen, setTransitionsOpen] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const seenVersionKeyRef = useRef<string | null>(null);
  const dismissedVersionKeyRef = useRef<string | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);

  const summary = useMemo(() => summarizeFloatingGoals(goals), [goals]);
  const activeGoals = summary.activeGoals;

  const focusGoal =
    activeGoals.find((goal) => goal.id === selectedGoalId) ??
    activeGoals[0] ??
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

  const startedAt = detail?.createdAt ?? focusGoal?.createdAt ?? null;
  const completedAt = detail?.completedAt ?? focusGoal?.completedAt ?? null;
  const elapsedEnd =
    completedAt ??
    (focusGoal && !isGoalActive(focusStatus) ? focusGoal.updatedAt : null);
  const elapsedLabel = formatGoalElapsed(startedAt, elapsedEnd);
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

  const primaryAction = goalPrimaryControlAction(focusStatus, detail);
  const canAbort = goalCanAbort(focusStatus);
  const alert = resolveGoalAlertBanner(focusGoal, detail);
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
    setTransitionsOpen(false);
  }, [focusId]);

  useEffect(() => {
    if (!canAbort) setAbortConfirm(false);
  }, [canAbort]);

  const dismiss = () => {
    if (draftVersionKey) {
      dismissedVersionKeyRef.current = draftVersionKey;
    }
    setExpanded(false);
  };

  useEffect(() => {
    if (!expanded) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') dismiss();
    };
    const handlePointerDown = (event: PointerEvent) => {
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
  }, [expanded, draftVersionKey]);

  const runAction = (goalId: string, nextAction: GoalControlAction) => {
    if (busyGoalId) return;
    setBusyGoalId(goalId);
    Promise.resolve(onGoalAction(goalId, nextAction))
      .catch(() => undefined)
      .finally(() =>
        setBusyGoalId((current) => (current === goalId ? null : current)),
      );
  };

  if (activeGoals.length === 0) return null;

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
          <span className="gfc-pill-meta gfc-nums">
            {t('耗时')} {elapsedLabel}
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
            <span
              className={`gfc-dot gfc-tone-${goalStatusTone(focusStatus)}${liveDotClass}`}
              aria-hidden="true"
            />
            <span className="gfc-head-title gfc-ellipsis" title={focusTitle}>
              {focusTitle}
            </span>
            <span
              className={`gfc-badge gfc-badge-tone-${goalStatusTone(focusStatus)}`}
            >
              {goalStatusLabel(focusStatus)}
            </span>
            <button
              type="button"
              className="gfc-icon-btn"
              aria-label={t('收起')}
              title={t('收起')}
              onClick={dismiss}
            >
              ×
            </button>
          </div>
        </div>

        {activeGoals.length > 1 && (
          <div className="gfc-switcher" role="tablist" aria-label={t('切换任务')}>
            {activeGoals.map((goal) => {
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
                  <span
                    className={`gfc-pulse gfc-tone-${pulse.tone}`}
                    title={t('最近活动时间：{time}', {
                      time: liveActivity.lastActivityAt ?? '—',
                    })}
                  >
                    <span className="gfc-pulse-dot" aria-hidden="true" />
                    <span className="gfc-pulse-text gfc-nums">{pulse.text}</span>
                  </span>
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
                  title={t('查看 Runner 执行过程')}
                  disabled={!onOpenRunner}
                  onClick={() => onOpenRunner?.(focusId)}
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
                    title={activity.text}
                  >
                    {activity.text}
                  </span>
                </div>
              )}
              {transitions.length > 0 && (
                <div className="gfc-transitions">
                  <div className="gfc-transitions-head">
                    <span className="gfc-transitions-title">{t('最新流转')}</span>
                    {transitions.length > 1 && (
                      <button
                        type="button"
                        className="gfc-transitions-toggle"
                        aria-expanded={transitionsOpen}
                        onClick={() => setTransitionsOpen((open) => !open)}
                      >
                        {transitionsOpen
                          ? t('收起')
                          : t('展开 {n} 条', { n: transitions.length })}
                      </button>
                    )}
                  </div>
                  <ul className="gfc-transition-list">
                    {(transitionsOpen
                      ? transitions
                      : transitions.slice(0, 1)
                    ).map((item) => (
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
            {primaryAction && (
              <button
                type="button"
                className="gfc-action-btn"
                disabled={busyGoalId === focusId}
                onClick={() => runAction(focusId, primaryAction.action)}
              >
                {primaryAction.label}
              </button>
            )}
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
            {showReportButton && (
              <button
                type="button"
                className="gfc-ghost-btn"
                disabled={!onOpenRunner}
                title={t('查看 Runner 执行过程')}
                onClick={() => onOpenRunner?.(focusId)}
              >
                {t('执行过程')}
              </button>
            )}
            <span className="gfc-actionbar-spacer" aria-hidden="true" />
            {canAbort && !abortConfirm && (
              <button
                type="button"
                className="gfc-danger-btn"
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
                  className="gfc-danger-btn is-armed"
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
          </div>
        )}
      </div>
    </div>
  );
}
