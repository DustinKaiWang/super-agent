import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  GoalCriterion,
  GoalDetail,
  GoalStatus,
  GoalTodo,
} from '@super-agent/protocol';
import type { GoalSummary } from '../../api.ts';
import { t, useLang } from '../../i18n/index.ts';
import {
  buildHistoryDetailMetrics,
  buildHistoryRowMeta,
  defaultExpandedPhaseId,
  formatGoalElapsed,
  formatGoalPhaseProgress,
  formatGoalTokens,
  goalCriterionStatusIcon,
  goalCriterionStatusTone,
  goalDraftVersionKey,
  goalFloatingAction,
  goalHistoryGoals,
  goalPhaseStatusLabel,
  goalStatusLabel,
  goalStatusTone,
  goalTodoStatusIcon,
  goalTodoStatusTone,
  goalTokenTotal,
  groupCriteriaByPhase,
  isGoalActive,
  shouldAutoExpandDraftGoal,
  summarizeFloatingGoals,
  truncateGoalText,
  unassignedGoalTodos,
} from './goal-helpers.ts';
import './goal-floating-card.css';

export interface GoalFloatingCardProps {
  goals: GoalSummary[];
  selectedGoalId: string | null;
  selectedGoalDetail: GoalDetail | null;
  loadingDetail?: boolean;
  historyOpen?: boolean;
  onHistoryOpenChange?: (open: boolean) => void;
  onSelectGoal: (goalId: string) => void;
  onGoalAction: (
    goalId: string,
    action: 'start' | 'pause' | 'resume' | 'merge' | 'abort',
  ) => Promise<void> | void;
}

type GoalAction = 'start' | 'pause' | 'resume' | 'merge' | 'abort';
type FloatingView = 'current' | 'history' | 'detail';

function TodoRows({ todos }: { todos: readonly GoalTodo[] }) {
  const ordered = [...todos].sort((a, b) => a.seq - b.seq);
  return (
    <ul className="gfc-todo-list">
      {ordered.map((todo) => (
        <li className="gfc-todo-row" key={todo.id}>
          <span
            className={`gfc-status-icon gfc-tone-${goalTodoStatusTone(todo.status)}`}
            aria-hidden="true"
          >
            {goalTodoStatusIcon(todo.status)}
          </span>
          <span className="gfc-ellipsis" title={todo.title}>
            {todo.title}
          </span>
        </li>
      ))}
    </ul>
  );
}

function CriterionRows({
  criteria,
  expandedById,
  onToggle,
}: {
  criteria: readonly GoalCriterion[];
  expandedById: Readonly<Record<string, boolean>>;
  onToggle: (criterionId: string) => void;
}) {
  const ordered = [...criteria].sort((a, b) => a.seq - b.seq);
  return (
    <div className="gfc-criteria-list">
      {ordered.map((criterion) => {
        const hasDetail = Boolean(
          (criterion.kind === 'command' && criterion.command) ||
            criterion.lastOutputExcerpt,
        );
        const open = hasDetail && Boolean(expandedById[criterion.id]);
        return (
          <div className="gfc-criterion" key={criterion.id}>
            <button
              type="button"
              className="gfc-criterion-head"
              disabled={!hasDetail}
              aria-expanded={hasDetail ? open : undefined}
              onClick={hasDetail ? () => onToggle(criterion.id) : undefined}
            >
              <span
                className={`gfc-status-icon gfc-tone-${goalCriterionStatusTone(criterion.status)}`}
                aria-hidden="true"
              >
                {goalCriterionStatusIcon(criterion.status)}
              </span>
              <span
                className="gfc-criterion-title gfc-ellipsis"
                title={criterion.title}
              >
                {criterion.title}
              </span>
              {criterion.required && (
                <span className="gfc-required">{t('必填')}</span>
              )}
              {hasDetail && (
                <span className="gfc-caret" aria-hidden="true">
                  {open ? '▾' : '▸'}
                </span>
              )}
            </button>
            {open && (
              <div className="gfc-criterion-detail">
                {criterion.kind === 'command' && criterion.command && (
                  <div
                    className="gfc-criterion-command"
                    title={criterion.command}
                  >
                    {criterion.command}
                  </div>
                )}
                {criterion.lastOutputExcerpt && (
                  <div
                    className="gfc-criterion-output"
                    title={criterion.lastOutputExcerpt}
                  >
                    {truncateGoalText(criterion.lastOutputExcerpt, 320)}
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function GoalFloatingCard({
  goals,
  selectedGoalId,
  selectedGoalDetail,
  loadingDetail = false,
  historyOpen = false,
  onHistoryOpenChange,
  onSelectGoal,
  onGoalAction,
}: GoalFloatingCardProps) {
  useLang();
  const [expanded, setExpanded] = useState(false);
  const [view, setView] = useState<FloatingView>('current');
  const [historyDetailGoalId, setHistoryDetailGoalId] = useState<string | null>(null);
  const [phaseOverrides, setPhaseOverrides] = useState<Record<string, boolean>>({});
  const [openCriteria, setOpenCriteria] = useState<Record<string, boolean>>({});
  const [busyGoalId, setBusyGoalId] = useState<string | null>(null);
  const seenVersionKeyRef = useRef<string | null>(null);
  const dismissedVersionKeyRef = useRef<string | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);

  const summary = useMemo(() => summarizeFloatingGoals(goals), [goals]);
  const activeGoals = summary.activeGoals;
  const historyGoals = useMemo(() => goalHistoryGoals(goals), [goals]);
  const effectiveHistoryOpen = historyOpen;
  const historyDetailGoal = useMemo(
    () =>
      historyDetailGoalId
        ? historyGoals.find((goal) => goal.id === historyDetailGoalId) ?? null
        : null,
    [historyDetailGoalId, historyGoals],
  );
  const historyDetail =
    historyDetailGoal && selectedGoalDetail && selectedGoalDetail.id === historyDetailGoal.id
      ? selectedGoalDetail
      : null;
  const historyDetailSummary = historyDetail ?? historyDetailGoal;
  const historyDetailSummaryMeta = useMemo(
    () => (historyDetailGoal ? buildHistoryRowMeta(historyDetailGoal) : null),
    [historyDetailGoal],
  );
  const historyDetailStatus: GoalStatus = historyDetailSummary?.status ?? 'merged';
  const historyDetailTitle = historyDetailSummary?.title ?? '';
  const historyDetailObjective = (
    historyDetail?.objective ??
    historyDetailGoal?.objective ??
    ''
  ).trim();
  const historyDetailPausedReason = (
    historyDetail?.pauseReason ?? historyDetailGoal?.pauseReason ?? ''
  ).trim();
  const historyDetailShowPauseReason =
    (historyDetailStatus === 'paused' ||
      historyDetailStatus === 'waiting_human' ||
      historyDetailStatus === 'failed' ||
      historyDetailStatus === 'aborted') &&
    historyDetailPausedReason.length > 0;
  const historyDetailMetrics = useMemo(
    () =>
      historyDetail
        ? buildHistoryDetailMetrics({
            createdAt: historyDetail.createdAt,
            updatedAt: historyDetail.updatedAt,
            completedAt: historyDetail.completedAt,
            integrationBranch: historyDetail.integrationBranch,
            phases: historyDetail.phases,
            criteria: historyDetail.criteria,
            usageSummary: historyDetail.usageSummary,
          })
        : null,
    [historyDetail],
  );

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
  const action = goalFloatingAction(focusStatus);
  const draftVersionKey = goalDraftVersionKey(
    focusGoal ? (detail ?? focusGoal) : null,
  );

  const grouped = useMemo(
    () => groupCriteriaByPhase(detail?.phases ?? [], detail?.criteria ?? []),
    [detail?.phases, detail?.criteria],
  );
  const unassignedTodos = useMemo(
    () => unassignedGoalTodos(detail?.todos ?? [], detail?.phases ?? []),
    [detail?.todos, detail?.phases],
  );
  const defaultPhaseId = useMemo(
    () => defaultExpandedPhaseId(detail?.phases ?? []),
    [detail?.phases],
  );
  const historyPhases = historyDetail?.phases ?? [];
  const historyCriteria = historyDetail?.criteria ?? [];
  const historyTodos = historyDetail?.todos ?? [];
  const historyGrouped = useMemo(
    () => groupCriteriaByPhase(historyPhases, historyCriteria),
    [historyPhases, historyCriteria],
  );
  const historyUnassignedTodos = useMemo(
    () => unassignedGoalTodos(historyTodos, historyPhases),
    [historyTodos, historyPhases],
  );
  const historyDefaultPhaseId = useMemo(
    () => defaultExpandedPhaseId(historyPhases),
    [historyPhases],
  );
  const historyOverallPassed = historyGrouped.overallCriteria.filter(
    (criterion) => criterion.status === 'passed',
  ).length;
  const overallPassed = grouped.overallCriteria.filter(
    (criterion) => criterion.status === 'passed',
  ).length;

  const startedAt = detail?.createdAt ?? focusGoal?.createdAt ?? null;
  const completedAt = detail?.completedAt ?? focusGoal?.completedAt ?? null;
  const elapsedEnd =
    completedAt ??
    (focusGoal && !isGoalActive(focusStatus) ? focusGoal.updatedAt : null);
  const elapsedLabel = formatGoalElapsed(startedAt, elapsedEnd);
  const usageSummary = detail?.usageSummary ?? null;
  const tokenTotal = usageSummary ? goalTokenTotal(usageSummary) : 0;
  const branch = (
    detail?.integrationBranch ??
    focusGoal?.integrationBranch ??
    ''
  ).trim();
  const phaseProgressLabel = detail
    ? formatGoalPhaseProgress(detail.phases)
    : null;
  const objective = (detail?.objective || focusGoal?.objective || '').trim();
  const pauseReason = (detail?.pauseReason ?? focusGoal?.pauseReason ?? '').trim();
  const showPauseReason =
    (focusStatus === 'paused' ||
      focusStatus === 'waiting_human' ||
      focusStatus === 'failed') &&
    pauseReason.length > 0;

  const hasActive = activeGoals.length > 0;
  const effectiveView: FloatingView =
    activeGoals.length === 0
      ? effectiveHistoryOpen
        ? historyDetailGoal
          ? 'detail'
          : 'history'
        : 'current'
      : view === 'history' && historyGoals.length > 0
        ? 'history'
        : view === 'detail' && historyDetailGoal
          ? 'detail'
          : 'current';

  useEffect(() => {
    const shouldExpand = shouldAutoExpandDraftGoal({
      draftVersionKey,
      seenVersionKey: seenVersionKeyRef.current,
      dismissedVersionKey: dismissedVersionKeyRef.current,
    });
    if (draftVersionKey) seenVersionKeyRef.current = draftVersionKey;
    if (shouldExpand) {
      setView('current');
      setExpanded(true);
    }
  }, [draftVersionKey]);

  useEffect(() => {
    setPhaseOverrides({});
    setOpenCriteria({});
  }, [focusId]);

  useEffect(() => {
    if (historyDetailGoalId && !historyGoals.some((goal) => goal.id === historyDetailGoalId)) {
      setHistoryDetailGoalId(null);
      if (activeGoals.length > 0) setView('current');
    }
  }, [historyDetailGoalId, historyGoals, activeGoals.length]);

  useEffect(() => {
    if (!hasActive && !effectiveHistoryOpen) {
      setHistoryDetailGoalId(null);
      setView('current');
    }
  }, [hasActive, effectiveHistoryOpen]);

  const hadActiveRef = useRef(hasActive);
  useEffect(() => {
    if (hasActive && !hadActiveRef.current) {
      setView('current');
      setHistoryDetailGoalId(null);
    }
    hadActiveRef.current = hasActive;
  }, [hasActive]);

  const dismiss = () => {
    if (draftVersionKey) {
      dismissedVersionKeyRef.current = draftVersionKey;
    }
    setExpanded(false);
    setView('current');
    setHistoryDetailGoalId(null);
    onHistoryOpenChange?.(false);
  };

  useEffect(() => {
    if (!expanded && !effectiveHistoryOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') dismiss();
    };
    const handlePointerDown = (event: PointerEvent) => {
      const root = rootRef.current;
      if (!root) return;
      const target = event.target;
      if (target instanceof Node && root.contains(target)) return;
      if (
        target instanceof Element &&
        target.closest('[data-gfc-history-trigger="true"]')
      ) {
        return;
      }
      dismiss();
    };
    document.addEventListener('keydown', handleKeyDown);
    document.addEventListener('pointerdown', handlePointerDown, true);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('pointerdown', handlePointerDown, true);
    };
  }, [expanded, effectiveHistoryOpen, draftVersionKey]);

  const collapse = () => {
    dismiss();
  };

  const runAction = (goalId: string, nextAction: GoalAction) => {
    if (busyGoalId) return;
    setBusyGoalId(goalId);
    Promise.resolve(onGoalAction(goalId, nextAction))
      .catch(() => undefined)
      .finally(() =>
        setBusyGoalId((current) => (current === goalId ? null : current)),
      );
  };

  const togglePhase = (phaseId: string) => {
    setPhaseOverrides((current) => {
      const defaultOpen = phaseId === defaultPhaseId;
      const currentOpen = current[phaseId] ?? defaultOpen;
      return { ...current, [phaseId]: !currentOpen };
    });
  };

  const toggleHistoryPhase = (phaseId: string) => {
    setPhaseOverrides((current) => {
      const defaultOpen = phaseId === historyDefaultPhaseId;
      const currentOpen = current[phaseId] ?? defaultOpen;
      return { ...current, [phaseId]: !currentOpen };
    });
  };

  const toggleCriterion = (criterionId: string) => {
    setOpenCriteria((current) => ({
      ...current,
      [criterionId]: !current[criterionId],
    }));
  };

  const openCurrentView = () => {
    setView('current');
    setHistoryDetailGoalId(null);
    if (focusId && focusId !== selectedGoalId) onSelectGoal(focusId);
  };

  const openHistoryView = () => {
    setHistoryDetailGoalId(null);
    setView('history');
    setExpanded(true);
  };

  const openHistoryDetail = (goal: GoalSummary) => {
    setHistoryDetailGoalId(goal.id);
    setView('detail');
    setExpanded(true);
    setPhaseOverrides({});
    setOpenCriteria({});
    onSelectGoal(goal.id);
  };

  const backToHistory = () => {
    setHistoryDetailGoalId(null);
    setView('history');
    setExpanded(true);
  };

  const showHistoryPanel = !hasActive || expanded;
  const isCurrentView = effectiveView === 'current';
  const isHistoryView = effectiveView === 'history';
  const isDetailView = effectiveView === 'detail';

  if (!showHistoryPanel) {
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
            setView('current');
            setHistoryDetailGoalId(null);
            if (focusId) onSelectGoal(focusId);
            setExpanded(true);
          }}
        >
          <span
            className={`gfc-dot gfc-tone-${goalStatusTone(focusStatus)}`}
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

  if (!hasActive && !effectiveHistoryOpen) {
    return null;
  }

  return (
    <div
      ref={rootRef}
      className="gfc-root"
      role="region"
      aria-label={t('长程任务悬浮卡片')}
    >
      <div className="gfc-panel">
        {isCurrentView && (
          <>
            <div className="gfc-head">
              <div className="gfc-head-row">
                <span
                  className={`gfc-dot gfc-tone-${goalStatusTone(focusStatus)}`}
                  aria-hidden="true"
                />
                <span
                  className="gfc-head-title gfc-ellipsis"
                  title={focusTitle}
                >
                  {focusTitle}
                </span>
                {focusId && action && (
                  <button
                    type="button"
                    className="gfc-action-btn"
                    disabled={busyGoalId === focusId}
                    onClick={() => runAction(focusId, action.action)}
                  >
                    {action.label}
                  </button>
                )}
                <button
                  type="button"
                  className="gfc-icon-btn"
                  aria-label={t('收起')}
                  title={t('收起')}
                  onClick={collapse}
                >
                  ×
                </button>
              </div>

              <div className="gfc-head-row gfc-head-meta">
                <span className="gfc-badge">{goalStatusLabel(focusStatus)}</span>
                <span className="gfc-meta-item gfc-nums">
                  {t('耗时')} {elapsedLabel}
                </span>
                {usageSummary && tokenTotal > 0 && (
                  <>
                    <span className="gfc-sep" aria-hidden="true">·</span>
                    <span className="gfc-meta-item gfc-nums">
                      {t('Token')} {formatGoalTokens(tokenTotal)}
                    </span>
                  </>
                )}
                {branch && (
                  <span className="gfc-branch gfc-ellipsis" title={branch}>
                    {branch}
                  </span>
                )}
                {historyGoals.length > 0 && (
                  <button
                    type="button"
                    className="gfc-history-link"
                    onClick={openHistoryView}
                  >
                    {t('历史 ({n})', { n: historyGoals.length })}
                  </button>
                )}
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
                      onClick={() => {
                        setPhaseOverrides({});
                        setOpenCriteria({});
                        onSelectGoal(goal.id);
                      }}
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
          </>
        )}

        {isHistoryView && (
          <div className="gfc-head gfc-head-compact">
            {hasActive && (
              <button
                type="button"
                className="gfc-back-btn"
                onClick={openCurrentView}
              >
                {t('← 返回当前')}
              </button>
            )}
            <span className="gfc-head-title gfc-ellipsis" title={t('长程任务历史')}>
              {t('长程任务历史')}
            </span>
            <span className="gfc-count-badge gfc-nums">{historyGoals.length}</span>
            <button
              type="button"
              className="gfc-icon-btn"
              aria-label={t('收起')}
              title={t('收起')}
              onClick={collapse}
            >
              ×
            </button>
          </div>
        )}

        {isDetailView && historyDetailGoal && (
          <div className="gfc-head gfc-head-compact">
            <button
              type="button"
              className="gfc-back-btn"
              onClick={backToHistory}
            >
              {t('← 历史列表')}
            </button>
            <span
              className={`gfc-dot gfc-tone-${goalStatusTone(historyDetailStatus)}`}
              aria-hidden="true"
            />
            <span
              className="gfc-head-title gfc-ellipsis"
              title={historyDetailTitle}
            >
              {historyDetailTitle}
            </span>
            <button
              type="button"
              className="gfc-icon-btn"
              aria-label={t('收起')}
              title={t('收起')}
              onClick={collapse}
            >
              ×
            </button>
          </div>
        )}

        {isHistoryView && (
          <div className="gfc-body gfc-history-body">
            <div className="gfc-history-list">
              {historyGoals.map((goal) => {
                const meta = buildHistoryRowMeta(goal);
                return (
                  <button
                    key={goal.id}
                    type="button"
                    className="gfc-history-row"
                    onClick={() => openHistoryDetail(goal)}
                  >
                    <span className="gfc-history-main">
                      <span className="gfc-history-line">
                        <span
                          className={`gfc-dot gfc-tone-${goalStatusTone(goal.status)}`}
                          aria-hidden="true"
                        />
                        <span
                          className="gfc-history-title gfc-ellipsis"
                          title={goal.title}
                        >
                          {goal.title}
                        </span>
                        <span
                          className="gfc-status-pill"
                        >
                          {goalStatusLabel(goal.status)}
                        </span>
                      </span>
                      {(meta.date || meta.elapsed || meta.branch) && (
                        <span className="gfc-history-meta gfc-nums">
                          {meta.date && <span>{meta.date}</span>}
                          {meta.elapsed && (
                            <span>
                              {t('耗时')} {meta.elapsed}
                            </span>
                          )}
                          {meta.branch && (
                            <span className="gfc-history-branch" title={meta.branch}>
                              {meta.branch}
                            </span>
                          )}
                        </span>
                      )}
                    </span>
                    <span className="gfc-chevron" aria-hidden="true">›</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {isDetailView && historyDetailGoal && (
          <div className="gfc-body gfc-detail-body">
            {!historyDetail && loadingDetail ? (
              <div className="gfc-loading">{t('加载中…')}</div>
            ) : (
              <>
                {historyDetailSummary && (
                  <div className="gfc-detail-metrics gfc-nums">
                    <span className="gfc-badge">
                      {goalStatusLabel(historyDetailStatus)}
                    </span>
                    {(historyDetailMetrics?.date ?? historyDetailSummaryMeta?.date) && (
                      <span className="gfc-meta-item">
                        {historyDetailMetrics?.date ?? historyDetailSummaryMeta?.date}
                      </span>
                    )}
                    {(historyDetailMetrics?.elapsed ?? historyDetailSummaryMeta?.elapsed) && (
                      <span className="gfc-meta-item">
                        {t('耗时')}{' '}
                        {historyDetailMetrics?.elapsed ?? historyDetailSummaryMeta?.elapsed}
                      </span>
                    )}
                    {historyDetailMetrics?.phases && (
                      <span className="gfc-meta-item">
                        {t('阶段 {completed}/{total}', {
                          completed: historyDetailMetrics.phases.completed,
                          total: historyDetailMetrics.phases.total,
                        })}
                      </span>
                    )}
                    {historyDetailMetrics?.criteria && (
                      <span className="gfc-meta-item">
                        {t('验收 {passed}/{total}', {
                          passed: historyDetailMetrics.criteria.passed,
                          total: historyDetailMetrics.criteria.total,
                        })}
                      </span>
                    )}
                    {historyDetailMetrics?.tokens != null && (
                      <span className="gfc-meta-item">
                        {t('Token')} {formatGoalTokens(historyDetailMetrics.tokens)}
                      </span>
                    )}
                    {(historyDetailMetrics?.branch ?? historyDetailSummaryMeta?.branch) && (
                      <span
                        className="gfc-branch gfc-ellipsis"
                        title={historyDetailMetrics?.branch ?? historyDetailSummaryMeta?.branch ?? ''}
                      >
                        {historyDetailMetrics?.branch ?? historyDetailSummaryMeta?.branch}
                      </span>
                    )}
                  </div>
                )}

                {historyDetailObjective && (
                  <div
                    className="gfc-objective"
                    title={historyDetailObjective}
                  >
                    {historyDetailObjective}
                  </div>
                )}

                {historyDetailShowPauseReason && (
                  <div
                    className="gfc-pause-reason"
                    title={historyDetailPausedReason}
                  >
                    <span className="gfc-pause-label">{t('原因')}</span>
                    <span className="gfc-pause-text gfc-ellipsis">
                      {historyDetailPausedReason}
                    </span>
                  </div>
                )}

                {historyGrouped.groups.length > 0 && (
                  <div className="gfc-phase-list">
                    {historyGrouped.groups.map((group) => {
                      const open =
                        phaseOverrides[group.phase.id] ??
                        group.phase.id === historyDefaultPhaseId;
                      const phaseTodos = historyTodos.filter(
                        (todo) => todo.phaseId === group.phase.id,
                      );
                      const hasBody =
                        phaseTodos.length > 0 || group.criteria.length > 0;
                      return (
                        <section
                          className={`gfc-phase${open ? ' is-open' : ''}`}
                          key={group.phase.id}
                        >
                          <button
                            type="button"
                            className="gfc-phase-head"
                            aria-expanded={open}
                            onClick={() => toggleHistoryPhase(group.phase.id)}
                          >
                            <span className="gfc-caret" aria-hidden="true">
                              {open ? '▾' : '▸'}
                            </span>
                            <span className="gfc-phase-seq gfc-nums">
                              {t('阶段 {seq}', { seq: group.phase.seq + 1 })}
                            </span>
                            <span className="gfc-sep" aria-hidden="true">·</span>
                            <span
                              className="gfc-phase-title gfc-ellipsis"
                              title={group.phase.title}
                            >
                              {group.phase.title}
                            </span>
                            <span className="gfc-tag">
                              {goalPhaseStatusLabel(group.phase.status)}
                            </span>
                          </button>
                          {open && hasBody && (
                            <div className="gfc-phase-body">
                              {phaseTodos.length > 0 && (
                                <div className="gfc-block">
                                  <div className="gfc-block-head">
                                    <span className="gfc-block-title">
                                      {t('节点')}
                                    </span>
                                  </div>
                                  <TodoRows todos={phaseTodos} />
                                </div>
                              )}
                              {group.criteria.length > 0 && (
                                <div className="gfc-block">
                                  <div className="gfc-block-head">
                                    <span className="gfc-block-title">
                                      {t('验收')}
                                    </span>
                                    <span className="gfc-sep" aria-hidden="true">
                                      ·
                                    </span>
                                    <span className="gfc-block-meta">
                                      {group.phase.gateType === 'manual'
                                        ? t('人工验收')
                                        : t('自动门禁')}
                                    </span>
                                    <span className="gfc-sep" aria-hidden="true">
                                      ·
                                    </span>
                                    <span className="gfc-block-meta gfc-nums">
                                      {group.passedCount}/{group.totalCount}
                                    </span>
                                  </div>
                                  <CriterionRows
                                    criteria={group.criteria}
                                    expandedById={openCriteria}
                                    onToggle={toggleCriterion}
                                  />
                                </div>
                              )}
                            </div>
                          )}
                        </section>
                      );
                    })}
                  </div>
                )}

                {historyUnassignedTodos.length > 0 && (
                  <div className="gfc-block gfc-standalone-block">
                    <div className="gfc-block-head">
                      <span className="gfc-block-title">{t('节点')}</span>
                    </div>
                    <TodoRows todos={historyUnassignedTodos} />
                  </div>
                )}

                {historyGrouped.overallCriteria.length > 0 && (
                  <div className="gfc-block gfc-standalone-block">
                    <div className="gfc-block-head">
                      <span className="gfc-block-title">{t('验收')}</span>
                      <span className="gfc-sep" aria-hidden="true">·</span>
                      <span className="gfc-block-meta">{t('总体')}</span>
                      <span className="gfc-sep" aria-hidden="true">·</span>
                      <span className="gfc-block-meta gfc-nums">
                        {historyOverallPassed}/{historyGrouped.overallCriteria.length}
                      </span>
                    </div>
                    <CriterionRows
                      criteria={historyGrouped.overallCriteria}
                      expandedById={openCriteria}
                      onToggle={toggleCriterion}
                    />
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {isCurrentView && (
          <div className="gfc-body">
            {loadingDetail && !detail && (
              <div className="gfc-loading">{t('加载中…')}</div>
            )}
            {objective && (
              <div className="gfc-objective" title={objective || undefined}>
                {objective}
              </div>
            )}
            {showPauseReason && (
              <div className="gfc-pause-reason" title={pauseReason}>
                <span className="gfc-pause-label">{t('原因')}</span>
                <span className="gfc-pause-text gfc-ellipsis">
                  {pauseReason}
                </span>
              </div>
            )}
            {detail && grouped.groups.length > 0 && (
              <div className="gfc-phase-list">
                {grouped.groups.map((group) => {
                  const open =
                    phaseOverrides[group.phase.id] ??
                    group.phase.id === defaultPhaseId;
                  const phaseTodos = detail.todos.filter(
                    (todo) => todo.phaseId === group.phase.id,
                  );
                  const hasBody =
                    phaseTodos.length > 0 || group.criteria.length > 0;
                  return (
                    <section
                      className={`gfc-phase${open ? ' is-open' : ''}`}
                      key={group.phase.id}
                    >
                      <button
                        type="button"
                        className="gfc-phase-head"
                        aria-expanded={open}
                        onClick={() => togglePhase(group.phase.id)}
                      >
                        <span className="gfc-caret" aria-hidden="true">
                          {open ? '▾' : '▸'}
                        </span>
                        <span className="gfc-phase-seq gfc-nums">
                          {t('阶段 {seq}', { seq: group.phase.seq + 1 })}
                        </span>
                        <span className="gfc-sep" aria-hidden="true">·</span>
                        <span
                          className="gfc-phase-title gfc-ellipsis"
                          title={group.phase.title}
                        >
                          {group.phase.title}
                        </span>
                        <span className="gfc-tag">
                          {goalPhaseStatusLabel(group.phase.status)}
                        </span>
                      </button>
                      {open && hasBody && (
                        <div className="gfc-phase-body">
                          {phaseTodos.length > 0 && (
                            <div className="gfc-block">
                              <div className="gfc-block-head">
                                <span className="gfc-block-title">
                                  {t('节点')}
                                </span>
                              </div>
                              <TodoRows todos={phaseTodos} />
                            </div>
                          )}
                          {group.criteria.length > 0 && (
                            <div className="gfc-block">
                              <div className="gfc-block-head">
                                <span className="gfc-block-title">
                                  {t('验收')}
                                </span>
                                <span className="gfc-sep" aria-hidden="true">
                                  ·
                                </span>
                                <span className="gfc-block-meta">
                                  {group.phase.gateType === 'manual'
                                    ? t('人工验收')
                                    : t('自动门禁')}
                                </span>
                                <span className="gfc-sep" aria-hidden="true">
                                  ·
                                </span>
                                <span className="gfc-block-meta gfc-nums">
                                  {group.passedCount}/{group.totalCount}
                                </span>
                              </div>
                              <CriterionRows
                                criteria={group.criteria}
                                expandedById={openCriteria}
                                onToggle={toggleCriterion}
                              />
                            </div>
                          )}
                        </div>
                      )}
                    </section>
                  );
                })}
              </div>
            )}
            {detail && unassignedTodos.length > 0 && (
              <div className="gfc-block gfc-standalone-block">
                <div className="gfc-block-head">
                  <span className="gfc-block-title">{t('节点')}</span>
                </div>
                <TodoRows todos={unassignedTodos} />
              </div>
            )}
            {detail && grouped.overallCriteria.length > 0 && (
              <div className="gfc-block gfc-standalone-block">
                <div className="gfc-block-head">
                  <span className="gfc-block-title">{t('验收')}</span>
                  <span className="gfc-sep" aria-hidden="true">·</span>
                  <span className="gfc-block-meta">{t('总体')}</span>
                  <span className="gfc-sep" aria-hidden="true">·</span>
                  <span className="gfc-block-meta gfc-nums">
                    {overallPassed}/{grouped.overallCriteria.length}
                  </span>
                </div>
                <CriterionRows
                  criteria={grouped.overallCriteria}
                  expandedById={openCriteria}
                  onToggle={toggleCriterion}
                />
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
