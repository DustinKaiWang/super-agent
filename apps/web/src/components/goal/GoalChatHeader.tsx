import { useEffect, useMemo, useState } from 'react';
import type {
  GoalDetail,
  GoalEvent,
  HarnessEngine,
  NodeInfo,
  RoleRouteConfig,
  Session,
} from '@super-agent/protocol';
import type { GoalSummary } from '../../api.ts';
import { t, useLang } from '../../i18n/index.ts';
import type { RouteOptionHarnessLike } from '../../lib/operator-pool.ts';
import { ChipSelect } from '../ChipSelect.tsx';
import { CommanderEngineSwitcher } from '../CommanderEngineSwitcher.tsx';
import {
  canCommanderTakeover,
  canExtendGoalDuration,
  canHandBackToAuto,
  computePhaseProgress,
  computeRequiredCriteriaStats,
  formatGoalActiveBudget,
  formatGoalRecentTransitions,
  goalCanAbort,
  goalControlActionLabel,
  goalExtendDurationParams,
  goalHasReport,
  goalPrimaryControlAction,
  goalStatusLabel,
  goalStatusTone,
  isCommanderTakeover,
  type GoalControlAction,
  type GoalControlParams,
} from './goal-helpers.ts';
import './goal-chat-header.css';

/** Transition rows rendered in the collapsed drawer's left column. */
const TRANSITION_LIMIT = 12;

/** Compact status labels for a linked Operator session. */
const OPERATOR_STATUS_LABEL: Record<string, string> = {
  running: '运行中',
  queued: '待命',
  waiting_approval: '待审批',
  done: '已完成',
  merged: '已合并',
  failed: '执行异常',
  idle: '待命',
};

function operatorStatusTone(status: string): string {
  switch (status) {
    case 'running':
      return 'gch-tone-info';
    case 'waiting_approval':
      return 'gch-tone-warn';
    case 'done':
    case 'merged':
      return 'gch-tone-ok';
    case 'failed':
      return 'gch-tone-danger';
    case 'queued':
    case 'idle':
    default:
      return 'gch-tone-neutral';
  }
}

export interface GoalChatHeaderProps {
  goal: GoalSummary;
  detail: GoalDetail | null;
  goals: GoalSummary[];
  goalEvents?: GoalEvent[];
  goalOperators?: Session[];
  busyAction?: boolean;
  /** Optional Runner model/engine switcher props (reuses Commander pool). */
  runnerHarnesses?: readonly RouteOptionHarnessLike[];
  runnerNodes?: readonly NodeInfo[];
  runnerEngines?: readonly HarnessEngine[];
  runnerAllowedRoutes?: readonly RoleRouteConfig[];
  defaultRunnerHarnessId?: string | null;
  defaultRunnerModelId?: string | null;
  defaultRunnerCredentialId?: string | null;
  runnerNodeNameMap?: Record<string, string>;
  switchingRunnerEngine?: boolean;
  onSelectRunnerEngine?: (
    harnessId: string,
    modelId: string,
    credentialId: string,
  ) => Promise<void> | void;
  onManageRunnerPool?: () => void;
  onBackToCommander: () => void;
  onSelectGoal: (goalId: string) => void;
  onGoalAction: (
    goalId: string,
    action: GoalControlAction,
    params?: GoalControlParams,
  ) => Promise<void> | void;
  onOpenPlan: (goalId: string) => void;
  onOpenReport: (goalId: string) => void;
  onSelectOperator?: (sessionId: string) => void;
}

/**
 * Header for the first-class Goal conversation view: back entry, Goal switcher,
 * status badge, phase + criteria progress, plan/report entries, the single
 * primary control action with a two-step abort, and a collapsed drawer listing
 * recent transitions and linked Operators.
 */
export function GoalChatHeader({
  goal,
  detail,
  goals,
  goalEvents,
  goalOperators,
  busyAction,
  runnerHarnesses,
  runnerNodes,
  runnerEngines,
  runnerAllowedRoutes,
  defaultRunnerHarnessId,
  defaultRunnerModelId,
  defaultRunnerCredentialId,
  runnerNodeNameMap,
  switchingRunnerEngine,
  onSelectRunnerEngine,
  onManageRunnerPool,
  onBackToCommander,
  onSelectGoal,
  onGoalAction,
  onOpenPlan,
  onOpenReport,
  onSelectOperator,
}: GoalChatHeaderProps) {
  useLang();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [confirmAbort, setConfirmAbort] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  // The active clock only moves while the Goal runs; a 15s heartbeat is enough
  // to keep the "活跃 x / 上限 y" label honest without re-fetching anything.
  useEffect(() => {
    setNowMs(Date.now());
    if (goal.status !== 'running') return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, [goal.status, goal.id]);

  // A new Goal always starts from a clean drawer/confirm state.
  useEffect(() => {
    setDrawerOpen(false);
    setConfirmAbort(false);
  }, [goal.id]);

  const phases = detail?.phases ?? [];
  const phaseProgress = useMemo(() => computePhaseProgress(phases), [phases]);
  const criteriaStats = useMemo(
    () => computeRequiredCriteriaStats(detail?.criteria ?? []),
    [detail?.criteria],
  );
  const transitions = useMemo(
    () => formatGoalRecentTransitions(goalEvents ?? [], TRANSITION_LIMIT),
    [goalEvents],
  );
  const operators = goalOperators ?? [];

  const primaryAction = goalPrimaryControlAction(
    goal.status,
    detail,
    detail?.baseBranch ?? goal.baseBranch,
  );
  const canAbort = goalCanAbort(goal.status);
  const statusTone = goalStatusTone(goal.status);
  const statusLabel = goalStatusLabel(goal.status);
  const controlGoal = {
    status: goal.status,
    pauseReason: detail?.pauseReason ?? goal.pauseReason ?? null,
  };
  const commanderTookOver = isCommanderTakeover(controlGoal);
  const showExtend = canExtendGoalDuration(goal.status);
  const showTakeover = canCommanderTakeover(controlGoal);
  const showHandBack = canHandBackToAuto(controlGoal);
  const budgetLabel = formatGoalActiveBudget(detail ?? goal, nowMs);

  const runAction = (action: GoalControlAction, params?: GoalControlParams): void => {
    void onGoalAction(goal.id, action, params);
  };

  const handlePrimary = (): void => {
    if (!primaryAction || busyAction) return;
    setConfirmAbort(false);
    runAction(primaryAction.action);
  };

  const handleAbortConfirm = (): void => {
    setConfirmAbort(false);
    if (busyAction) return;
    runAction('abort');
  };

  return (
    <header className="gch-root">
      <div className="gch-bar">
        <div className="gch-left">
          <button
            type="button"
            className="gch-back"
            onClick={onBackToCommander}
            title={t('返回主对话')}
          >
            <span aria-hidden="true">←</span>
            <span>{t('返回主对话')}</span>
          </button>

          {goals.length > 1 ? (
            <div className="gch-switcher">
              <ChipSelect
                value={goal.id}
                options={goals.map((item) => ({
                  value: item.id,
                  label: item.title || item.id,
                }))}
                onChange={(nextId) => {
                  if (nextId !== goal.id) onSelectGoal(nextId);
                }}
                menuTitle={t('共 {n} 个任务', { n: goals.length })}
                title={goal.title}
                className="gch-ellipsis"
              />
            </div>
          ) : (
            <span className="gch-title gch-ellipsis" title={goal.title}>
              {goal.title}
            </span>
          )}

          <span
            className={`gch-status gch-tone-${statusTone}`}
            title={statusLabel}
          >
            {statusLabel}
          </span>

          {commanderTookOver && (
            <span className="gch-status gch-tone-info" title={t('Commander 正在直接驱动该目标')}>
              {t('Commander 已接手')}
            </span>
          )}
        </div>

        <div className="gch-meta">
          {budgetLabel && (
            <span
              className="gch-phase-label gch-nums"
              title={t('活跃运行耗时（不含暂停与休眠）')}
            >
              {budgetLabel}
            </span>
          )}

          {phaseProgress.total > 0 && (
            <span
              className="gch-phase"
              title={`${t('阶段进度')} ${phaseProgress.label}`}
            >
              <span className="gch-phase-label gch-nums">
                {t('阶段 {current}/{total}', {
                  current: phaseProgress.completed,
                  total: phaseProgress.total,
                })}
              </span>
              <span className="gch-progress" aria-hidden="true">
                <span
                  className="gch-progress-fill"
                  style={{ width: `${phaseProgress.percent}%` }}
                />
              </span>
            </span>
          )}

          <button
            type="button"
            className="gch-criteria"
            data-done={criteriaStats.allPassed && criteriaStats.total > 0}
            onClick={() => onOpenPlan(goal.id)}
            title={t('验收 {passed}/{total}', {
              passed: criteriaStats.passed,
              total: criteriaStats.total,
            })}
          >
            {t('验收 {passed}/{total}', {
              passed: criteriaStats.passed,
              total: criteriaStats.total,
            })}
          </button>
        </div>

        <div className="gch-actions">
          {runnerHarnesses && onSelectRunnerEngine && (
            <CommanderEngineSwitcher
              className="gch-runner-switcher"
              harnesses={runnerHarnesses}
              nodes={runnerNodes}
              engines={runnerEngines}
              allowedRoutes={runnerAllowedRoutes}
              defaultHarnessId={defaultRunnerHarnessId}
              defaultModelId={defaultRunnerModelId}
              defaultCredentialId={defaultRunnerCredentialId}
              currentHarnessId={
                detail?.runnerHarnessId || goal.runnerHarnessId || defaultRunnerHarnessId || ''
              }
              currentModelId={
                detail?.runnerModelId || goal.runnerModelId || defaultRunnerModelId || ''
              }
              nodeNameMap={runnerNodeNameMap}
              prefix="Runner"
              title={t('当前长程任务')}
              align="end"
              disabled={Boolean(busyAction || switchingRunnerEngine)}
              onSelect={(harnessId, modelId, credentialId) => {
                void onSelectRunnerEngine(harnessId, modelId, credentialId);
              }}
              onManagePool={onManageRunnerPool}
            />
          )}

          <button
            type="button"
            className="gch-btn"
            onClick={() => onOpenPlan(goal.id)}
            title={t('查看计划')}
          >
            {t('查看计划')}
          </button>

          {goalHasReport(goal.status) && (
            <button
              type="button"
              className="gch-btn"
              onClick={() => onOpenReport(goal.id)}
              title={t('查看报告')}
            >
              {t('查看报告')}
            </button>
          )}

          <button
            type="button"
            className="gch-btn"
            aria-expanded={drawerOpen}
            onClick={() => setDrawerOpen((open) => !open)}
            title={t('流转与子任务')}
          >
            <span>{t('流转与子任务')}</span>
            {operators.length > 0 && (
              <span className="gch-count gch-nums">{operators.length}</span>
            )}
          </button>

          {primaryAction && !showHandBack && (
            <button
              type="button"
              className="gch-btn gch-btn-primary"
              onClick={handlePrimary}
              disabled={busyAction}
              title={primaryAction.label}
            >
              {primaryAction.label}
            </button>
          )}

          {showHandBack && (
            <button
              type="button"
              className="gch-btn gch-btn-primary"
              onClick={() => runAction('resume')}
              disabled={busyAction}
              title={t('交回 Runner 自动执行')}
            >
              {t('交回自动执行')}
            </button>
          )}

          {showExtend && (
            <button
              type="button"
              className="gch-btn"
              onClick={() =>
                runAction(
                  'extend_duration',
                  // Extending a Commander-driven Goal must not wake the Runner.
                  goalExtendDurationParams(
                    commanderTookOver ? { wakeup: false } : undefined,
                  ),
                )
              }
              disabled={busyAction}
              title={t('延长时长上限并继续执行，不打断当前运行')}
            >
              {goalControlActionLabel('extend_duration')}
            </button>
          )}

          {showTakeover && (
            <button
              type="button"
              className="gch-btn"
              onClick={() => runAction('takeover')}
              disabled={busyAction}
              title={t('由 Commander 直接驱动该目标')}
            >
              {goalControlActionLabel('takeover')}
            </button>
          )}

          {canAbort &&
            (confirmAbort ? (
              <span className="gch-confirm">
                <button
                  type="button"
                  className="gch-btn gch-btn-danger"
                  onClick={handleAbortConfirm}
                  disabled={busyAction}
                  title={t('确认终止')}
                >
                  {t('确认终止')}
                </button>
                <button
                  type="button"
                  className="gch-btn"
                  onClick={() => setConfirmAbort(false)}
                  title={t('取消')}
                >
                  {t('取消')}
                </button>
              </span>
            ) : (
              <button
                type="button"
                className="gch-btn gch-btn-danger"
                onClick={() => setConfirmAbort(true)}
                disabled={busyAction}
                title={t('终止')}
              >
                {t('终止')}
              </button>
            ))}
        </div>
      </div>

      {drawerOpen && (
        <div className="gch-drawer">
          <div className="gch-drawer-col">
            <p className="gch-drawer-title">{t('Goal 状态流转')}</p>
            {transitions.length === 0 ? (
              <p className="gch-empty">{t('暂无流转记录')}</p>
            ) : (
              <ul className="gch-list">
                {transitions.map((item) => (
                  <li key={item.id} className="gch-transition">
                    <span className="gch-transition-time gch-nums">
                      {item.timeLabel}
                    </span>
                    <span
                      className={`gch-transition-kind gch-tone-${item.tone}`}
                    >
                      {item.kindLabel}
                    </span>
                    <span
                      className="gch-transition-text gch-ellipsis"
                      title={item.summary}
                    >
                      {item.summary}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="gch-drawer-col">
            <p className="gch-drawer-title">{t('关联 Operator')}</p>
            {operators.length === 0 ? (
              <p className="gch-empty">{t('暂无关联 Operator')}</p>
            ) : (
              <ul className="gch-list">
                {operators.map((op) => {
                  const label = op.title || op.id;
                  return (
                    <li key={op.id}>
                      <button
                        type="button"
                        className="gch-operator"
                        onClick={() => onSelectOperator?.(op.id)}
                        disabled={!onSelectOperator}
                        title={op.branch ? `${label} · ${op.branch}` : label}
                      >
                        <span className="gch-operator-title gch-ellipsis">
                          {label}
                        </span>
                        <span
                          className={`gch-operator-status ${operatorStatusTone(op.status)}`}
                        >
                          {t(OPERATOR_STATUS_LABEL[op.status] ?? '待命')}
                        </span>
                        {op.branch && (
                          <span className="gch-operator-branch gch-ellipsis">
                            {op.branch}
                          </span>
                        )}
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      )}
    </header>
  );
}
