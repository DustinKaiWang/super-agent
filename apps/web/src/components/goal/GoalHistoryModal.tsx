import { Fragment, useEffect, useId, useMemo, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { GoalSummary } from '../../api.ts';
import { t, useLang } from '../../i18n/index.ts';
import { IconClose } from '../icons.tsx';
import {
  buildHistoryRowMeta,
  goalHistoryGoals,
  goalStatusLabel,
  goalStatusTone,
} from './goal-helpers.ts';
import './goal-history-modal.css';

export interface GoalHistoryModalProps {
  open: boolean;
  goals: readonly GoalSummary[];
  onOpenReport: (goalId: string) => void;
  onOpenPlan: (goalId: string) => void;
  onOpenGoalChat: (goalId: string) => void;
  onClose: () => void;
}

export interface GoalHistoryModalPanelProps {
  goals: readonly GoalSummary[];
  titleId?: string;
  onOpenReport: (goalId: string) => void;
  onOpenPlan: (goalId: string) => void;
  onOpenGoalChat: (goalId: string) => void;
  onClose: () => void;
}

/**
 * Presentational Goal history dialog content (separated from the portal shell
 * so SSR unit tests can render and inspect it without a DOM).
 */
export function GoalHistoryModalPanel({
  goals,
  titleId = 'ghm-title',
  onOpenReport,
  onOpenPlan,
  onOpenGoalChat,
  onClose,
}: GoalHistoryModalPanelProps) {
  useLang();
  const historyGoals = useMemo(() => goalHistoryGoals(goals), [goals]);

  const handleAction = (fn: (goalId: string) => void, goalId: string) => {
    onClose();
    fn(goalId);
  };

  return (
    <div
      className="ghm-dialog"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      tabIndex={-1}
    >
      <header className="ghm-header">
        <div className="ghm-head-left">
          <h2 className="ghm-title" id={titleId}>
            {t('长程任务历史')}
          </h2>
          {historyGoals.length > 0 && (
            <span className="ghm-count">{historyGoals.length}</span>
          )}
        </div>
        <button
          type="button"
          className="ghm-btn ghm-icon-btn"
          aria-label={t('关闭')}
          title={t('关闭 (Esc)')}
          onClick={onClose}
        >
          <IconClose size={14} />
        </button>
      </header>

      <div className="ghm-body">
        {historyGoals.length === 0 ? (
          <div className="ghm-empty" role="status">
            <div className="ghm-empty-title">{t('暂无历史长程任务')}</div>
            <div className="ghm-empty-detail">
              {t('已合入或已中止的长程任务会归档在这里。')}
            </div>
          </div>
        ) : (
          <ul className="ghm-list">
            {historyGoals.map((goal) => {
              const meta = buildHistoryRowMeta(goal);
              const metaParts: Array<{ key: string; node: ReactNode }> = [];
              if (meta.date) {
                metaParts.push({
                  key: 'date',
                  node: <span>{meta.date}</span>,
                });
              }
              if (meta.elapsed) {
                metaParts.push({
                  key: 'elapsed',
                  node: <span>{meta.elapsed}</span>,
                });
              }
              if (meta.branch) {
                metaParts.push({
                  key: 'branch',
                  node: (
                    <span className="ghm-meta-branch" title={meta.branch}>
                      {meta.branch}
                    </span>
                  ),
                });
              }

              return (
                <li className="ghm-item" key={goal.id}>
                  <div className="ghm-item-main">
                    <div className="ghm-item-head">
                      <span className={`ghm-badge ghm-tone-${goalStatusTone(goal.status)}`}>
                        {goalStatusLabel(goal.status)}
                      </span>
                      <span className="ghm-item-title" title={goal.title}>
                        {goal.title}
                      </span>
                    </div>
                    {metaParts.length > 0 && (
                      <div className="ghm-item-meta">
                        {metaParts.map((part, index) => (
                          <Fragment key={part.key}>
                            {index > 0 && (
                              <span className="ghm-meta-sep" aria-hidden="true">
                                ·
                              </span>
                            )}
                            {part.node}
                          </Fragment>
                        ))}
                      </div>
                    )}
                  </div>
                  <div className="ghm-item-actions">
                    <button
                      type="button"
                      className="ghm-btn"
                      onClick={() => handleAction(onOpenReport, goal.id)}
                    >
                      {t('查看报告')}
                    </button>
                    <button
                      type="button"
                      className="ghm-btn"
                      onClick={() => handleAction(onOpenPlan, goal.id)}
                    >
                      {t('查看计划')}
                    </button>
                    <button
                      type="button"
                      className="ghm-btn"
                      onClick={() => handleAction(onOpenGoalChat, goal.id)}
                    >
                      {t('进入对话')}
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}

/**
 * Lightweight modal listing terminal (`merged` / `aborted`) Goals for a project
 * with direct shortcuts to each Goal's report, plan and stitched chat view.
 */
export function GoalHistoryModal({
  open,
  goals,
  onOpenReport,
  onOpenPlan,
  onOpenGoalChat,
  onClose,
}: GoalHistoryModalProps) {
  useLang();
  const rawId = useId();
  const safeId = rawId.replace(/[^a-zA-Z0-9_-]/g, '');
  const titleId = `ghm-title-${safeId}`;

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <div
      className="ghm-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <GoalHistoryModalPanel
        goals={goals}
        titleId={titleId}
        onOpenReport={onOpenReport}
        onOpenPlan={onOpenPlan}
        onOpenGoalChat={onOpenGoalChat}
        onClose={onClose}
      />
    </div>,
    document.body,
  );
}
