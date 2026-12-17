import type { GoalDetail } from '@super-agent/protocol';
import { t, useLang } from '../../i18n/index.ts';
import {
  computePhaseProgress,
  computeTodoProgress,
  goalAttentionHint,
  goalStatusLabel,
  goalStatusToneClass,
  isGoalActive,
} from './goal-helpers.ts';

interface SidebarGoalCardProps {
  /** The project's single active Goal (`draft|running|paused|waiting_human|ready_to_merge`). */
  activeGoal: GoalDetail | null;
  /** True while the Goal workbench view is open. */
  isActive: boolean;
  canCreate?: boolean;
  onOpenGoal: () => void;
  onCreateGoal: () => void;
  onOpenHistory: () => void;
}

function HistoryIcon() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
      <path d="M3 3v5h5" />
      <path d="M12 7v5l3 2" />
    </svg>
  );
}

/**
 * Sidebar entry for the project's single active long-running Goal.
 * Sits between the Commander card and the Operators list. When no Goal is
 * active it collapses to one quiet line (create + history).
 */
export function SidebarGoalCard({
  activeGoal,
  isActive,
  canCreate = true,
  onOpenGoal,
  onCreateGoal,
  onOpenHistory,
}: SidebarGoalCardProps) {
  useLang();
  const goal = activeGoal && isGoalActive(activeGoal.status) ? activeGoal : null;

  if (!goal) {
    return (
      <section className="sidebar-goal" aria-label={t('长程目标')}>
        <div className="goal-side-empty">
          <button
            type="button"
            className="goal-side-create"
            disabled={!canCreate}
            title={canCreate ? t('新建长程目标') : t('请先选择项目')}
            onClick={onCreateGoal}
          >
            <span className="goal-side-plus" aria-hidden="true">+</span>
            <span>{t('新建长程目标')}</span>
          </button>
          <button
            type="button"
            className="goal-side-history-btn"
            title={t('查看历史长程目标')}
            aria-label={t('查看历史长程目标')}
            onClick={onOpenHistory}
          >
            <HistoryIcon />
            <span>{t('历史')}</span>
          </button>
        </div>
      </section>
    );
  }

  const phaseProgress = computePhaseProgress(goal.phases ?? []);
  const todoProgress = computeTodoProgress(goal.todos ?? []);
  const hint = goalAttentionHint(goal);

  return (
    <section className="sidebar-goal" aria-label={t('长程目标')}>
      <div
        className={`goal-side-card ${isActive ? 'active' : ''}`}
        role="button"
        tabIndex={0}
        title={goal.title}
        onClick={onOpenGoal}
        onKeyDown={(e) => {
          if (e.key !== 'Enter' && e.key !== ' ') return;
          e.preventDefault();
          onOpenGoal();
        }}
      >
        <div className="goal-side-top">
          <span className="goal-side-title" title={goal.title}>
            {goal.title}
          </span>
          <span className={`goal-badge ${goalStatusToneClass(goal.status)}`}>
            {goalStatusLabel(goal.status)}
          </span>
          <button
            type="button"
            className="goal-side-history-btn goal-side-history-icon"
            title={t('查看历史长程目标')}
            aria-label={t('查看历史长程目标')}
            onClick={(e) => {
              e.stopPropagation();
              onOpenHistory();
            }}
          >
            <HistoryIcon />
          </button>
        </div>

        <div className="goal-side-meters">
          <div className="goal-side-meter">
            <div className="goal-side-meter-head">
              <span>{t('阶段')}</span>
              <span>{phaseProgress.label}</span>
            </div>
            <div
              className="goal-progress-track"
              role="progressbar"
              aria-label={t('阶段进度')}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={phaseProgress.percent}
            >
              <span style={{ width: `${phaseProgress.percent}%` }} />
            </div>
          </div>
          <div className="goal-side-meter">
            <div className="goal-side-meter-head">
              <span>{t('待办')}</span>
              <span>{todoProgress.label}</span>
            </div>
            <div
              className="goal-progress-track"
              role="progressbar"
              aria-label={t('待办进度')}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={todoProgress.percent}
            >
              <span style={{ width: `${todoProgress.percent}%` }} />
            </div>
          </div>
        </div>

        {hint && (
          <div className="goal-side-hint" title={hint}>
            {hint}
          </div>
        )}
      </div>
    </section>
  );
}
