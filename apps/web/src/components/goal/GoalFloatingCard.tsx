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
  computePhaseProgress,
  computeRequiredCriteriaStats,
  defaultExpandedPhaseId,
  formatGoalDateTime,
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
  onSelectGoal: (goalId: string) => void;
  onStartDraftInChat?: () => void;
  onOpenWorkbench?: (goalId: string) => void;
  onOpenHistory?: () => void;
  onGoalAction: (
    goalId: string,
    action: 'start' | 'pause' | 'resume' | 'merge' | 'abort',
  ) => Promise<void> | void;
}

type GoalAction = 'start' | 'pause' | 'resume' | 'merge' | 'abort';
type FloatingView = 'current' | 'history';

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
                    className="mono gfc-criterion-command"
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

function HistorySummary({ detail }: { detail: GoalDetail }) {
  const objective = detail.objective.trim();
  const phaseProgress = computePhaseProgress(detail.phases);
  const requiredStats = computeRequiredCriteriaStats(detail.criteria);
  const elapsed = formatGoalElapsed(
    detail.createdAt,
    detail.completedAt ?? detail.updatedAt,
  );
  const tokenTotal = goalTokenTotal(detail.usageSummary);
  return (
    <div className="gfc-history-detail">
      {objective && (
        <div className="gfc-history-objective" title={detail.objective}>
          {detail.objective}
        </div>
      )}
      <div className="gfc-history-metrics">
        <span>
          {t('耗时')} {elapsed}
        </span>
        <span className="gfc-sep" aria-hidden="true">·</span>
        <span>
          {t('Token')} {formatGoalTokens(tokenTotal)}
        </span>
        <span className="gfc-sep" aria-hidden="true">·</span>
        <span>
          {t('阶段')} {phaseProgress.completed}/{phaseProgress.total}
        </span>
        <span className="gfc-sep" aria-hidden="true">·</span>
        <span>
          {t('必填验收')} {requiredStats.passed}/{requiredStats.total}
        </span>
      </div>
    </div>
  );
}

export function GoalFloatingCard({
  goals,
  selectedGoalId,
  selectedGoalDetail,
  loadingDetail = false,
  onSelectGoal,
  onGoalAction,
}: GoalFloatingCardProps) {
  useLang();
  const [expanded, setExpanded] = useState(false);
  const [view, setView] = useState<FloatingView>('current');
  const [phaseOverrides, setPhaseOverrides] = useState<Record<string, boolean>>({});
  const [openCriteria, setOpenCriteria] = useState<Record<string, boolean>>({});
  const [busyGoalId, setBusyGoalId] = useState<string | null>(null);
  const seenVersionKeyRef = useRef<string | null>(null);
  const dismissedVersionKeyRef = useRef<string | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);

  const summary = useMemo(() => summarizeFloatingGoals(goals), [goals]);
  const activeGoals = summary.activeGoals;
  const historyGoals = useMemo(() => goalHistoryGoals(goals), [goals]);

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
  const hasCurrent = Boolean(focusGoal);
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

  const effectiveView: FloatingView =
    historyGoals.length === 0
      ? 'current'
      : activeGoals.length === 0
        ? 'history'
        : view;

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
    if (!expanded) return;
    const dismiss = () => {
      if (draftVersionKey) {
        dismissedVersionKeyRef.current = draftVersionKey;
      }
      setExpanded(false);
    };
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

  const collapse = () => {
    if (draftVersionKey) {
      dismissedVersionKeyRef.current = draftVersionKey;
    }
    setExpanded(false);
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

  const toggleCriterion = (criterionId: string) => {
    setOpenCriteria((current) => ({
      ...current,
      [criterionId]: !current[criterionId],
    }));
  };

  const openCurrentView = () => {
    setView('current');
    if (focusId && focusId !== selectedGoalId) onSelectGoal(focusId);
  };

  if (activeGoals.length === 0 && historyGoals.length === 0) {
    return null;
  }

  if (!expanded) {
    if (activeGoals.length === 0) {
      return (
        <div
          ref={rootRef}
          className="gfc-root gfc-collapsed"
          role="region"
          aria-label={t('长程任务悬浮卡片')}
        >
          <button
            type="button"
            className="gfc-pill"
            onClick={() => {
              setView('history');
              setExpanded(true);
            }}
          >
            <span className="gfc-pill-title">
              {t('历史')} ({historyGoals.length})
            </span>
            <span className="gfc-caret" aria-hidden="true">▸</span>
          </button>
        </div>
      );
    }

    return (
      <div
        ref={rootRef}
        className="gfc-root gfc-collapsed"
        role="region"
        aria-label={t('长程任务悬浮卡片')}
      >
        <button
          type="button"
          className="gfc-pill"
          title={focusTitle}
          onClick={() => {
            setView('current');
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

  const headerDotTone = hasCurrent ? goalStatusTone(focusStatus) : 'neutral';
  const headerTitle = hasCurrent ? focusTitle : t('历史');

  return (
    <div
      ref={rootRef}
      className="gfc-root gfc-expanded"
      role="region"
      aria-label={t('长程任务悬浮卡片')}
    >
      <div className="gfc-panel">
        <div className="gfc-head">
          <div className="gfc-head-row">
            <span
              className={`gfc-dot gfc-tone-${headerDotTone}`}
              aria-hidden="true"
            />
            <span
              className="gfc-head-title gfc-ellipsis"
              title={headerTitle}
            >
              {headerTitle}
            </span>
            {hasCurrent && focusId && action && (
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
            {hasCurrent ? (
              <>
                <span className="gfc-badge">{goalStatusLabel(focusStatus)}</span>
                <span className="gfc-meta-item gfc-nums">
                  {t('耗时')} {elapsedLabel}
                </span>
                {usageSummary && (
                  <>
                    <span className="gfc-sep" aria-hidden="true">·</span>
                    <span className="gfc-meta-item gfc-nums">
                      {t('Token')} {formatGoalTokens(tokenTotal)}
                    </span>
                  </>
                )}
                {branch && (
                  <span className="mono gfc-branch gfc-ellipsis" title={branch}>
                    {branch}
                  </span>
                )}
              </>
            ) : (
              <span className="gfc-badge">
                {t('历史')} ({historyGoals.length})
              </span>
            )}
            {historyGoals.length > 0 && (
              <div className="gfc-view-switch">
                <button
                  type="button"
                  className={`gfc-switch-btn${effectiveView === 'current' ? ' is-active' : ''}`}
                  disabled={activeGoals.length === 0}
                  onClick={openCurrentView}
                >
                  {t('当前')}
                </button>
                <span className="gfc-switch-sep" aria-hidden="true">|</span>
                <button
                  type="button"
                  className={`gfc-switch-btn${effectiveView === 'history' ? ' is-active' : ''}`}
                  onClick={() => setView('history')}
                >
                  {t('历史')}({historyGoals.length})
                </button>
              </div>
            )}
          </div>
        </div>

        {activeGoals.length > 1 && effectiveView === 'current' && (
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

        <div className="gfc-body">
          {effectiveView === 'history' ? (
            <div className="gfc-history-list">
              {historyGoals.map((goal) => {
                const selected = selectedGoalId === goal.id;
                const goalDetail =
                  selectedGoalDetail && selectedGoalDetail.id === goal.id
                    ? selectedGoalDetail
                    : null;
                const dateText = formatGoalDateTime(
                  goal.completedAt ?? goal.updatedAt,
                ).slice(0, 10);
                return (
                  <div
                    className={`gfc-history-item${selected ? ' is-open' : ''}`}
                    key={goal.id}
                  >
                    <button
                      type="button"
                      className="gfc-history-row"
                      aria-expanded={selected}
                      onClick={() => onSelectGoal(goal.id)}
                    >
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
                      <span className="gfc-history-status">
                        {goalStatusLabel(goal.status)}
                      </span>
                      <span className="gfc-history-date gfc-nums">
                        {dateText}
                      </span>
                    </button>
                    {selected &&
                      (goalDetail ? (
                        <HistorySummary detail={goalDetail} />
                      ) : (
                        <div className="gfc-history-loading">
                          {t('加载中…')}
                        </div>
                      ))}
                  </div>
                );
              })}
            </div>
          ) : (
            <>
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
            </>
          )}
        </div>
      </div>
    </div>
  );
}