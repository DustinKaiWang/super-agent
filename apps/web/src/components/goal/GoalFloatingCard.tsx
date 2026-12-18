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
  computeRequiredCriteriaStats,
  defaultExpandedPhaseId,
  formatGoalElapsed,
  formatGoalPhaseProgress,
  formatGoalTokens,
  goalCanAbort,
  goalCriterionKindLabel,
  goalCriterionStatusIcon,
  goalCriterionStatusTone,
  goalDraftVersionKey,
  goalGateTypeLabel,
  goalPhaseStatusLabel,
  goalPhaseStatusTone,
  goalPrimaryControlAction,
  goalStatusLabel,
  goalStatusTone,
  goalTodoStatusIcon,
  goalTodoStatusTone,
  goalTokenTotal,
  groupCriteriaByPhase,
  isGoalActive,
  shouldAutoExpandDraftGoal,
  summarizeFloatingGoals,
  unassignedGoalTodos,
  type GoalControlAction,
} from './goal-helpers.ts';
import './goal-floating-card.css';

export interface GoalFloatingCardProps {
  goals: GoalSummary[];
  selectedGoalId: string | null;
  selectedGoalDetail: GoalDetail | null;
  loadingDetail?: boolean;
  /**
   * Retained for App.tsx wiring compatibility — the floating card no longer
   * renders a history/detail view (Wave 3B-1), so these are ignored internally.
   */
  historyOpen?: boolean;
  onHistoryOpenChange?: (open: boolean) => void;
  onSelectGoal: (goalId: string) => void;
  onGoalAction(goalId: string, action: GoalControlAction): Promise<void> | void;
  onOpenReport?: (goalId: string) => void;
}

/** Text longer than this (or containing a line break) gets an expand toggle. */
const EXPANDABLE_TEXT_THRESHOLD = 72;

function ExpandableText({ text, emphasis = false }: { text: string; emphasis?: boolean }) {
  const [open, setOpen] = useState(false);
  const clean = text.trim();
  if (!clean) return null;
  const collapsible =
    clean.length > EXPANDABLE_TEXT_THRESHOLD || clean.includes('\n');
  return (
    <div className="gfc-expand">
      <div
        className={`gfc-expand-text${emphasis ? ' gfc-objective' : ''}${
          open ? ' is-open' : ''
        }`}
      >
        {clean}
      </div>
      {collapsible && (
        <button
          type="button"
          className="gfc-expand-btn"
          aria-expanded={open}
          onClick={() => setOpen((current) => !current)}
        >
          {open ? t('收起') : t('展开')}
        </button>
      )}
    </div>
  );
}

function TodoRows({ todos }: { todos: readonly GoalTodo[] }) {
  const [openById, setOpenById] = useState<Record<string, boolean>>({});
  const ordered = useMemo(
    () => [...todos].sort((a, b) => a.seq - b.seq),
    [todos],
  );
  return (
    <ul className="gfc-todo-list">
      {ordered.map((todo) => {
        const detailText = (todo.detail ?? '').trim();
        const resultSummary = (todo.resultSummary ?? '').trim();
        const sessionId = (todo.operatorSessionId ?? '').trim();
        const hasMore = Boolean(detailText || resultSummary || sessionId);
        const open = hasMore && Boolean(openById[todo.id]);
        return (
          <li className="gfc-todo" key={todo.id}>
            <button
              type="button"
              className="gfc-todo-row"
              disabled={!hasMore}
              aria-expanded={hasMore ? open : undefined}
              onClick={
                hasMore
                  ? () =>
                      setOpenById((current) => ({
                        ...current,
                        [todo.id]: !current[todo.id],
                      }))
                  : undefined
              }
            >
              <span
                className={`gfc-status-icon gfc-tone-${goalTodoStatusTone(todo.status)}`}
                aria-hidden="true"
              >
                {goalTodoStatusIcon(todo.status)}
              </span>
              <span className="gfc-todo-title gfc-ellipsis" title={todo.title}>
                {todo.title}
              </span>
              {hasMore && (
                <span className="gfc-caret" aria-hidden="true">
                  {open ? '▾' : '▸'}
                </span>
              )}
            </button>
            {open && (
              <div className="gfc-row-detail">
                {detailText && <ExpandableText text={detailText} />}
                {resultSummary && (
                  <div className="gfc-row-detail-line">
                    <span className="gfc-row-detail-label">{t('结果')}</span>
                    <ExpandableText text={resultSummary} />
                  </div>
                )}
                {sessionId && (
                  <span className="gfc-session-tag gfc-mono" title={sessionId}>
                    {t('会话 {id}', { id: sessionId.slice(0, 8) })}
                  </span>
                )}
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function CriterionRows({ criteria }: { criteria: readonly GoalCriterion[] }) {
  const [openById, setOpenById] = useState<Record<string, boolean>>({});
  const ordered = useMemo(
    () => [...criteria].sort((a, b) => a.seq - b.seq),
    [criteria],
  );
  return (
    <div className="gfc-criteria-list">
      {ordered.map((criterion) => {
        const command = (criterion.command ?? '').trim();
        const outputExcerpt = (criterion.lastOutputExcerpt ?? '').trim();
        const evidencePath = (criterion.evidencePath ?? '').trim();
        const hasDetail = Boolean(command || outputExcerpt || evidencePath);
        const open = hasDetail && Boolean(openById[criterion.id]);
        return (
          <div className="gfc-criterion" key={criterion.id}>
            <button
              type="button"
              className="gfc-criterion-head"
              disabled={!hasDetail}
              aria-expanded={hasDetail ? open : undefined}
              onClick={
                hasDetail
                  ? () =>
                      setOpenById((current) => ({
                        ...current,
                        [criterion.id]: !current[criterion.id],
                      }))
                  : undefined
              }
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
              <span className="gfc-tag gfc-tag-quiet">
                {goalCriterionKindLabel(criterion.kind)}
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
              <div className="gfc-row-detail">
                {command && (
                  <div className="gfc-criterion-command gfc-mono" title={command}>
                    {command}
                  </div>
                )}
                {evidencePath && (
                  <div className="gfc-row-detail-line">
                    <span className="gfc-row-detail-label">{t('证据')}</span>
                    <span className="gfc-criterion-path gfc-mono" title={evidencePath}>
                      {evidencePath}
                    </span>
                  </div>
                )}
                {outputExcerpt && (
                  <div className="gfc-criterion-output gfc-mono">
                    <ExpandableText text={outputExcerpt} />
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
  onSelectGoal,
  onGoalAction,
  onOpenReport,
}: GoalFloatingCardProps) {
  useLang();
  const [expanded, setExpanded] = useState(false);
  const [phaseOverrides, setPhaseOverrides] = useState<Record<string, boolean>>({});
  const [planOpen, setPlanOpen] = useState(false);
  const [abortConfirm, setAbortConfirm] = useState(false);
  const [busyGoalId, setBusyGoalId] = useState<string | null>(null);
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
  const criteriaStats = useMemo(
    () => computeRequiredCriteriaStats(detail?.criteria ?? []),
    [detail?.criteria],
  );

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

  const nonGoals = useMemo(
    () => (detail?.nonGoals ?? []).map((item) => item.trim()).filter(Boolean),
    [detail?.nonGoals],
  );
  const assumptions = useMemo(
    () => (detail?.assumptions ?? []).map((item) => item.trim()).filter(Boolean),
    [detail?.assumptions],
  );
  const planMd = (detail?.planMd ?? '').trim();
  const hasBoundarySection =
    nonGoals.length > 0 || assumptions.length > 0 || planMd.length > 0;

  const baselineSha = (detail?.baseline?.commitSha ?? '').trim();
  const baselineShort = baselineSha ? baselineSha.slice(0, 7) : '';
  const hasOverviewMeta =
    Boolean(baselineShort) || criteriaStats.total > 0;

  const primaryAction = goalPrimaryControlAction(focusStatus, detail);
  const canAbort = goalCanAbort(focusStatus);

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
    setPhaseOverrides({});
    setPlanOpen(false);
    setAbortConfirm(false);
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

  const togglePhase = (phaseId: string) => {
    setPhaseOverrides((current) => {
      const defaultOpen = phaseId === defaultPhaseId;
      const currentOpen = current[phaseId] ?? defaultOpen;
      return { ...current, [phaseId]: !currentOpen };
    });
  };

  if (activeGoals.length === 0) return null;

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
              className={`gfc-dot gfc-tone-${goalStatusTone(focusStatus)}`}
              aria-hidden="true"
            />
            <span className="gfc-head-title gfc-ellipsis" title={focusTitle}>
              {focusTitle}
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
              <span className="gfc-branch gfc-mono gfc-ellipsis" title={branch}>
                {branch}
              </span>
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
          {loadingDetail && !detail && (
            <div className="gfc-loading">{t('加载中…')}</div>
          )}

          {objective && <ExpandableText text={objective} emphasis />}

          {showPauseReason && (
            <div className="gfc-pause-reason" title={pauseReason}>
              <span className="gfc-pause-label">{t('原因')}</span>
              <span className="gfc-pause-text">{pauseReason}</span>
            </div>
          )}

          {hasOverviewMeta && (
            <div className="gfc-overview-meta gfc-nums">
              {baselineShort && (
                <span className="gfc-meta-item" title={baselineSha}>
                  {t('基线 {sha}', { sha: baselineShort })}
                </span>
              )}
              {baselineShort && criteriaStats.total > 0 && (
                <span className="gfc-sep" aria-hidden="true">·</span>
              )}
              {criteriaStats.total > 0 && (
                <span className="gfc-meta-item">
                  {t('验收 {passed}/{total} 通过', {
                    passed: criteriaStats.passed,
                    total: criteriaStats.total,
                  })}
                </span>
              )}
            </div>
          )}

          {hasBoundarySection && (
            <section className="gfc-disclosure">
              <button
                type="button"
                className="gfc-disclosure-head"
                aria-expanded={planOpen}
                onClick={() => setPlanOpen((current) => !current)}
              >
                <span className="gfc-caret" aria-hidden="true">
                  {planOpen ? '▾' : '▸'}
                </span>
                <span className="gfc-disclosure-title">{t('边界与方案')}</span>
              </button>
              {planOpen && (
                <div className="gfc-disclosure-body">
                  {nonGoals.length > 0 && (
                    <div className="gfc-block">
                      <div className="gfc-block-head">
                        <span className="gfc-block-title">{t('红线')}</span>
                      </div>
                      <ul className="gfc-bullet-list">
                        {nonGoals.map((item, index) => (
                          <li key={`${index}-${item}`}>{item}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {assumptions.length > 0 && (
                    <div className="gfc-block">
                      <div className="gfc-block-head">
                        <span className="gfc-block-title">{t('假设')}</span>
                      </div>
                      <ul className="gfc-bullet-list">
                        {assumptions.map((item, index) => (
                          <li key={`${index}-${item}`}>{item}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {planMd && (
                    <div className="gfc-block">
                      <div className="gfc-block-head">
                        <span className="gfc-block-title">{t('方案')}</span>
                      </div>
                      <div className="gfc-plan-md">{planMd}</div>
                    </div>
                  )}
                </div>
              )}
            </section>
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
                const phaseObjective = (group.phase.objective ?? '').trim();
                const phaseSummary = (group.phase.summary ?? '').trim();
                const hasBody = Boolean(
                  phaseObjective ||
                    phaseSummary ||
                    phaseTodos.length > 0 ||
                    group.criteria.length > 0,
                );
                const tone = goalPhaseStatusTone(group.phase.status);
                return (
                  <section
                    className={`gfc-phase gfc-phase-tone-${tone}${
                      open ? ' is-open' : ''
                    }`}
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
                      <span
                        className="gfc-phase-title gfc-ellipsis"
                        title={group.phase.title}
                      >
                        {group.phase.title}
                      </span>
                      <span className={`gfc-tag gfc-tag-tone-${tone}`}>
                        {goalPhaseStatusLabel(group.phase.status)}
                      </span>
                      <span className="gfc-tag gfc-tag-quiet">
                        {goalGateTypeLabel(group.phase.gateType)}
                      </span>
                    </button>
                    {open && hasBody && (
                      <div className="gfc-phase-body">
                        {phaseObjective && (
                          <ExpandableText text={phaseObjective} />
                        )}
                        {phaseSummary && (
                          <div className="gfc-row-detail-line">
                            <span className="gfc-row-detail-label">
                              {t('阶段总结')}
                            </span>
                            <ExpandableText text={phaseSummary} />
                          </div>
                        )}
                        {phaseTodos.length > 0 && (
                          <div className="gfc-block">
                            <div className="gfc-block-head">
                              <span className="gfc-block-title">
                                {t('子任务')}
                              </span>
                            </div>
                            <TodoRows todos={phaseTodos} />
                          </div>
                        )}
                        {group.criteria.length > 0 && (
                          <div className="gfc-block">
                            <div className="gfc-block-head">
                              <span className="gfc-block-title">
                                {t('验收标准')}
                              </span>
                              <span className="gfc-sep" aria-hidden="true">
                                ·
                              </span>
                              <span className="gfc-block-meta gfc-nums">
                                {group.passedCount}/{group.totalCount}
                              </span>
                            </div>
                            <CriterionRows criteria={group.criteria} />
                          </div>
                        )}
                      </div>
                    )}
                  </section>
                );
              })}
            </div>
          )}

          {detail &&
            (unassignedTodos.length > 0 || grouped.overallCriteria.length > 0) && (
            <>
              {unassignedTodos.length > 0 && (
                <div className="gfc-block gfc-standalone-block">
                  <div className="gfc-block-head">
                    <span className="gfc-block-title">{t('子任务')}</span>
                    <span className="gfc-sep" aria-hidden="true">·</span>
                    <span className="gfc-block-meta">{t('其他')}</span>
                  </div>
                  <TodoRows todos={unassignedTodos} />
                </div>
              )}
              {grouped.overallCriteria.length > 0 && (
                <div className="gfc-block gfc-standalone-block">
                  <div className="gfc-block-head">
                    <span className="gfc-block-title">{t('验收标准')}</span>
                    <span className="gfc-sep" aria-hidden="true">·</span>
                    <span className="gfc-block-meta">{t('总体')}</span>
                    <span className="gfc-sep" aria-hidden="true">·</span>
                    <span className="gfc-block-meta gfc-nums">
                      {
                        grouped.overallCriteria.filter(
                          (criterion) => criterion.status === 'passed',
                        ).length
                      }
                      /{grouped.overallCriteria.length}
                    </span>
                  </div>
                  <CriterionRows criteria={grouped.overallCriteria} />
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
              disabled={!onOpenReport}
              onClick={() => onOpenReport?.(focusId)}
            >
              {t('查看报告')}
            </button>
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
