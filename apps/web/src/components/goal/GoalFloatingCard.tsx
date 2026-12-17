import { useEffect, useMemo, useRef, useState } from 'react';
import type { GoalCriterion, GoalDetail, GoalStatus } from '@super-agent/protocol';
import type { GoalSummary } from '../../api.ts';
import { t, useLang } from '../../i18n/index.ts';
import {
  computeRequiredCriteriaStats,
  formatGoalBranch,
  formatGoalPercent,
  goalCriterionKindLabel,
  goalCriterionStatusLabel,
  goalCriterionStatusTone,
  goalGateTypeLabel,
  goalPhaseStatusLabel,
  goalPhaseStatusTone,
  goalDraftVersionKey,
  goalStatusLabel,
  goalStatusToneClass,
  groupCriteriaByPhase,
  shouldAutoExpandDraftGoal,
  summarizeFloatingGoals,
  truncateGoalText,
} from './goal-helpers.ts';
import './goal-floating-card.css';

export interface GoalFloatingCardProps {
  goals: GoalSummary[];
  selectedGoalId: string | null;
  selectedGoalDetail: GoalDetail | null;
  loadingDetail?: boolean;
  onSelectGoal: (goalId: string) => void;
  onStartDraftInChat: () => void;
  onOpenWorkbench: (goalId: string) => void;
  onOpenHistory: () => void;
  onGoalAction: (
    goalId: string,
    action: 'start' | 'pause' | 'resume' | 'merge' | 'abort',
  ) => Promise<void> | void;
}

type GoalAction = 'start' | 'pause' | 'resume' | 'merge' | 'abort';

function statusDotTone(status: GoalStatus): string {
  switch (status) {
    case 'running':
      return 'info';
    case 'waiting_human':
    case 'paused':
      return 'warn';
    case 'ready_to_merge':
    case 'merged':
      return 'ok';
    case 'failed':
      return 'danger';
    default:
      return 'neutral';
  }
}

function primaryActionFor(
  status: GoalStatus,
): { action: GoalAction; label: string } | null {
  switch (status) {
    case 'draft':
      return { action: 'start', label: t('启动执行') };
    case 'running':
      return { action: 'pause', label: t('暂停') };
    case 'paused':
      return { action: 'resume', label: t('继续') };
    case 'ready_to_merge':
      return { action: 'merge', label: t('确认合入') };
    default:
      return null;
  }
}

function CriteriaList({ criteria }: { criteria: readonly GoalCriterion[] }) {
  return (
    <div className="gfc-criteria-list">
      {criteria.map((criterion) => (
        <div
          className={`gfc-criterion goal-tone-${goalCriterionStatusTone(criterion.status)}`}
          key={criterion.id}
        >
          <div className="gfc-criterion-head">
            <span className="gfc-criterion-status">
              {goalCriterionStatusLabel(criterion.status)}
            </span>
            <span className="gfc-criterion-title gfc-ellipsis" title={criterion.title}>
              {criterion.title}
            </span>
            {criterion.required && <span className="gfc-required-tag">{t('必需')}</span>}
            <span className="gfc-criterion-kind">
              {goalCriterionKindLabel(criterion.kind)}
            </span>
          </div>
          {criterion.kind === 'command' && criterion.command && (
            <div
              className="mono gfc-criterion-command gfc-ellipsis"
              title={criterion.command}
            >
              {criterion.command}
            </div>
          )}
          {criterion.lastOutputExcerpt && (
            <div
              className="gfc-criterion-output gfc-ellipsis"
              title={criterion.lastOutputExcerpt}
            >
              {truncateGoalText(criterion.lastOutputExcerpt, 120)}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

export function GoalFloatingCard({
  goals,
  selectedGoalId,
  selectedGoalDetail,
  loadingDetail = false,
  onSelectGoal,
  onStartDraftInChat,
  onOpenWorkbench,
  onOpenHistory,
  onGoalAction,
}: GoalFloatingCardProps) {
  useLang();
  const [expanded, setExpanded] = useState(false);
  const [busyGoalId, setBusyGoalId] = useState<string | null>(null);
  const seenVersionKeyRef = useRef<string | null>(null);
  const dismissedVersionKeyRef = useRef<string | null>(null);

  const summary = useMemo(() => summarizeFloatingGoals(goals), [goals]);
  const activeGoals = summary.activeGoals;
  const selectedSummary =
    activeGoals.find((goal) => goal.id === selectedGoalId) ??
    goals.find((goal) => goal.id === selectedGoalId) ??
    activeGoals[0] ??
    null;
  const detail = selectedGoalDetail;
  const focusStatus: GoalStatus = detail?.status ?? selectedSummary?.status ?? 'draft';
  const focusId = detail?.id ?? selectedSummary?.id ?? null;
  const focusTitle = detail?.title ?? selectedSummary?.title ?? t('未选择任务');
  const integrationBranch =
    detail?.integrationBranch ?? selectedSummary?.integrationBranch ?? null;
  const criteria = detail?.criteria ?? [];
  const criteriaStats = useMemo(
    () => computeRequiredCriteriaStats(criteria),
    [criteria],
  );
  const grouped = useMemo(
    () => groupCriteriaByPhase(detail?.phases ?? [], criteria),
    [detail?.phases, criteria],
  );
  const orderedPhases = useMemo(
    () => [...(detail?.phases ?? [])].sort((a, b) => a.seq - b.seq),
    [detail?.phases],
  );
  const donePhases = orderedPhases.filter(
    (phase) => phase.status === 'done' || phase.status === 'skipped',
  ).length;
  const currentPhaseLabel =
    orderedPhases.length > 0
      ? `P${Math.min(donePhases + 1, orderedPhases.length)}`
      : null;
  const criteriaLabel = detail
    ? t('验收 {passed}/{total}', {
        passed: criteriaStats.passed,
        total: criteriaStats.total,
      })
    : null;
  const attention = summary.attentionCount > 0;
  const primaryAction = primaryActionFor(focusStatus);
  const isDraft = focusStatus === 'draft';
  const draftSource = detail ?? selectedSummary;
  const draftVersionKey = goalDraftVersionKey(draftSource);

  // Auto-open for a brand-new draft revision (e.g. sketched from chat) unless the
  // user already collapsed that exact revision.
  useEffect(() => {
    const shouldExpand = shouldAutoExpandDraftGoal({
      draftVersionKey,
      seenVersionKey: seenVersionKeyRef.current,
      dismissedVersionKey: dismissedVersionKeyRef.current,
    });
    if (draftVersionKey) seenVersionKeyRef.current = draftVersionKey;
    if (shouldExpand) setExpanded(true);
  }, [draftVersionKey]);

  const runAction = (goalId: string, action: GoalAction) => {
    if (busyGoalId) return;
    setBusyGoalId(goalId);
    Promise.resolve(onGoalAction(goalId, action))
      .catch(() => undefined)
      .finally(() =>
        setBusyGoalId((current) => (current === goalId ? null : current)),
      );
  };

  if (!expanded) {
    return (
      <div
        className="gfc-root gfc-collapsed"
        role="region"
        aria-label={t('长程任务悬浮卡片')}
      >
        <div className="gfc-pill">
          {activeGoals.length === 0 ? (
            <>
              <span className="gfc-pill-title">{t('长程任务')}</span>
              <button type="button" className="gfc-chip-btn" onClick={onStartDraftInChat}>
                {t('+ 对话创建')}
              </button>
              {summary.historyCount > 0 && (
                <button type="button" className="gfc-chip-btn" onClick={onOpenHistory}>
                  {t('历史')}
                </button>
              )}
            </>
          ) : (
            <>
              <span
                className={`gfc-dot goal-tone-${statusDotTone(focusStatus)}`}
                aria-hidden="true"
              />
              <button
                type="button"
                className="gfc-pill-main"
                title={focusTitle}
                onClick={() => {
                  if (focusId) onSelectGoal(focusId);
                  setExpanded(true);
                }}
              >
                <span className="gfc-pill-title gfc-ellipsis">{focusTitle}</span>
                {activeGoals.length > 1 && (
                  <span className="gfc-badge">
                    {t('共 {count} 个', { count: activeGoals.length })}
                  </span>
                )}
              </button>
              {(currentPhaseLabel || criteriaLabel) && (
                <span className="gfc-pill-progress">
                  {currentPhaseLabel && orderedPhases.length > 0 &&
                    `${currentPhaseLabel}/${orderedPhases.length}`}
                  {currentPhaseLabel && orderedPhases.length > 0 && criteriaLabel && ' · '}
                  {criteriaLabel}
                </span>
              )}
              {attention && (
                <span
                  className="gfc-attention-dot"
                  title={t('{count} 个任务待关注', { count: summary.attentionCount })}
                  aria-label={t('{count} 个任务待关注', { count: summary.attentionCount })}
                />
              )}
              <button
                type="button"
                className="gfc-chip-btn"
                onClick={() => setExpanded(true)}
                aria-label={t('展开长程任务面板')}
              >
                {t('展开')}
              </button>
            </>
          )}
        </div>
      </div>
    );
  }

  return (
    <div
      className="gfc-root gfc-expanded"
      role="region"
      aria-label={t('长程任务悬浮卡片')}
    >
      <div className="gfc-panel">
        <div className="gfc-topbar">
          <div className="gfc-topbar-chips">
            {activeGoals.length >= 2 &&
              activeGoals.map((goal) => (
                <button
                  key={goal.id}
                  type="button"
                  className={`gfc-goal-chip${goal.id === focusId ? ' is-selected' : ''}`}
                  title={goal.title}
                  onClick={() => onSelectGoal(goal.id)}
                >
                  <span
                    className={`gfc-dot goal-tone-${statusDotTone(goal.status)}`}
                    aria-hidden="true"
                  />
                  <span className="gfc-ellipsis">{goal.title}</span>
                </button>
              ))}
          </div>
          <div className="gfc-topbar-actions">
            <button type="button" className="gfc-chip-btn" onClick={onStartDraftInChat}>
              {t('+ 对话创建')}
            </button>
            <button type="button" className="gfc-chip-btn" onClick={onOpenHistory}>
              {t('历史')}
              {summary.historyCount > 0 && (
                <span className="gfc-count">{summary.historyCount}</span>
              )}
            </button>
            <button
              type="button"
              className="gfc-chip-btn"
              onClick={() => {
                dismissedVersionKeyRef.current = draftVersionKey;
                setExpanded(false);
              }}
            >
              {t('收起')}
            </button>
          </div>
        </div>

        <div className="gfc-body">
          {loadingDetail && <div className="gfc-note">{t('加载任务详情中…')}</div>}
          {!detail && !loadingDetail && (
            <div className="gfc-note">
              {activeGoals.length === 0
                ? t('暂无进行中的长程任务，可在对话中直接创建。')
                : t('选择任务后查看详情')}
            </div>
          )}
          {detail && (
            <>
              <section className="gfc-summary">
                <div className="gfc-summary-head">
                  <span className="gfc-summary-title gfc-ellipsis" title={detail.title}>
                    {detail.title}
                  </span>
                  <span className={`goal-badge ${goalStatusToneClass(focusStatus)}`}>
                    {goalStatusLabel(focusStatus)}
                  </span>
                </div>
                {detail.objective && (
                  <div
                    className={`gfc-objective${isDraft ? ' gfc-objective-draft' : ''}`}
                    title={detail.objective}
                  >
                    {isDraft
                      ? detail.objective
                      : truncateGoalText(detail.objective, 240)}
                  </div>
                )}
                <div className="gfc-meta-row">
                  <span className="gfc-meta-label">{t('集成分支')}</span>
                  <span
                    className="mono gfc-ellipsis"
                    title={integrationBranch ?? ''}
                  >
                    {formatGoalBranch(integrationBranch)}
                  </span>
                </div>
                <div className="gfc-meta-row">
                  <span className="gfc-meta-label">{t('总验收')}</span>
                  <span className="gfc-ellipsis">
                    {t('必填通过 {passed}/{total}', {
                      passed: criteriaStats.passed,
                      total: criteriaStats.total,
                    })}
                    {' · '}
                    {formatGoalPercent(
                      criteriaStats.total === 0
                        ? 0
                        : (criteriaStats.passed / criteriaStats.total) * 100,
                    )}
                  </span>
                </div>
              </section>

              {isDraft && (
                <div className="gfc-note gfc-draft-hint">
                  {t('可在左侧对话继续调整，确认后点击启动')}
                </div>
              )}

              {detail.nonGoals.length > 0 && (
                <section className="gfc-phase gfc-nongoals">
                  <div className="gfc-phase-head">
                    <span className="gfc-phase-title">
                      {t('红线约束（Non-Goals）')}
                    </span>
                  </div>
                  <ul className="gfc-nongoals-list">
                    {detail.nonGoals.map((item, idx) => (
                      <li key={`${idx}-${item}`} title={item}>
                        {truncateGoalText(item, 160)}
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              {grouped.groups.length === 0 && grouped.overallCriteria.length === 0 && (
                <div className="gfc-note">{t('尚未设置阶段与验收标准')}</div>
              )}

              {grouped.groups.map((group) => (
                <section className="gfc-phase" key={group.phase.id}>
                  <div className="gfc-phase-head">
                    <span className="gfc-phase-seq">P{group.phase.seq + 1}</span>
                    <span
                      className="gfc-phase-title gfc-ellipsis"
                      title={group.phase.title}
                    >
                      {group.phase.title}
                    </span>
                    <span
                      className={`goal-badge goal-tone-${goalPhaseStatusTone(group.phase.status)}`}
                    >
                      {goalPhaseStatusLabel(group.phase.status)}
                    </span>
                    <span className="gfc-phase-gate">
                      {goalGateTypeLabel(group.phase.gateType)}
                    </span>
                    <span className="gfc-phase-count">
                      {t('通过 {passed}/{total}', {
                        passed: group.passedCount,
                        total: group.totalCount,
                      })}
                    </span>
                  </div>
                  {group.phase.objective && (
                    <div
                      className="gfc-phase-objective gfc-ellipsis"
                      title={group.phase.objective}
                    >
                      {truncateGoalText(group.phase.objective, 180)}
                    </div>
                  )}
                  {group.criteria.length === 0 ? (
                    <div className="gfc-note gfc-note-inline">
                      {t('该阶段暂无验收标准')}
                    </div>
                  ) : (
                    <CriteriaList criteria={group.criteria} />
                  )}
                </section>
              ))}

              {grouped.overallCriteria.length > 0 && (
                <section className="gfc-phase">
                  <div className="gfc-phase-head">
                    <span className="gfc-phase-title">{t('总体门槛')}</span>
                  </div>
                  <CriteriaList criteria={grouped.overallCriteria} />
                </section>
              )}
            </>
          )}
        </div>

        <div className="gfc-footer">
          {focusStatus === 'waiting_human' && (
            <span className="gfc-waiting-hint">{t('待人工处理')}</span>
          )}
          {focusId && primaryAction && (
            <button
              type="button"
              className="btn gfc-primary-btn"
              disabled={busyGoalId === focusId}
              onClick={() => runAction(focusId, primaryAction.action)}
            >
              {busyGoalId === focusId ? t('处理中…') : primaryAction.label}
            </button>
          )}
          {focusId && focusStatus === 'waiting_human' && (
            <button
              type="button"
              className="btn gfc-primary-btn gfc-warn-btn"
              onClick={() => onOpenWorkbench(focusId)}
            >
              {t('去处理')}
            </button>
          )}
          {focusId && isDraft && (
            <button
              type="button"
              className="btn gfc-secondary-btn gfc-abort-btn"
              disabled={busyGoalId === focusId}
              onClick={() => runAction(focusId, 'abort')}
            >
              {busyGoalId === focusId ? t('处理中…') : t('取消草稿')}
            </button>
          )}
          <button
            type="button"
            className="btn gfc-secondary-btn"
            disabled={!focusId}
            onClick={() => {
              if (focusId) onOpenWorkbench(focusId);
            }}
          >
            {t('完整工作台')}
          </button>
        </div>
      </div>
    </div>
  );
}
