import { useEffect, useRef, useState } from 'react';
import type { GoalDetail, GoalEvent } from '@super-agent/protocol';
import { api, type GoalSummary } from '../../api.ts';
import { t, useLang } from '../../i18n/index.ts';
import { GoalWorkbench } from './GoalWorkbench.tsx';
import {
  formatGoalBranch,
  formatGoalDateTime,
  goalStatusLabel,
  goalStatusToneClass,
} from './goal-helpers.ts';

interface GoalHistoryModalProps {
  projectId: string;
  onClose: () => void;
  onOpenOperator: (sessionId: string) => void;
  onToast?: (message: string) => void;
}

export function GoalHistoryModal({
  projectId,
  onClose,
  onOpenOperator,
  onToast,
}: GoalHistoryModalProps) {
  useLang();

  const [goals, setGoals] = useState<GoalSummary[]>([]);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);

  const [selectedGoal, setSelectedGoal] = useState<GoalDetail | null>(null);
  const [selectedEvents, setSelectedEvents] = useState<GoalEvent[]>([]);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const detailSeqRef = useRef(0);

  useEffect(() => {
    let cancelled = false;
    setListLoading(true);
    setListError(null);
    void api
      .listProjectGoals(projectId)
      .then((res) => {
        if (cancelled) return;
        setGoals(res.goals ?? []);
      })
      .catch((err) => {
        if (cancelled) return;
        setListError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setListLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  const openGoalDetail = async (goalId: string) => {
    detailSeqRef.current += 1;
    const seq = detailSeqRef.current;
    setDetailLoading(true);
    setDetailError(null);
    setSelectedGoal(null);
    setSelectedEvents([]);
    try {
      const [detailRes, eventsRes] = await Promise.all([
        api.getGoalDetail(goalId),
        api.getGoalEvents(goalId, 200).catch(() => ({ events: [] as GoalEvent[] })),
      ]);
      if (detailSeqRef.current !== seq) return;
      setSelectedGoal(detailRes.goal);
      setSelectedEvents(eventsRes.events ?? []);
    } catch (err) {
      if (detailSeqRef.current !== seq) return;
      setDetailError(err instanceof Error ? err.message : String(err));
    } finally {
      if (detailSeqRef.current === seq) setDetailLoading(false);
    }
  };

  const backToList = () => {
    detailSeqRef.current += 1;
    setSelectedGoal(null);
    setSelectedEvents([]);
    setDetailError(null);
    setDetailLoading(false);
  };

  const inDetail = selectedGoal !== null || detailLoading || detailError !== null;

  return (
    <div className="backdrop" onClick={onClose}>
      <div
        className={`modal goal-history-modal ${inDetail ? 'has-detail' : ''}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-head">
          <span>{inDetail ? t('目标回溯（只读）') : t('长程目标历史')}</span>
          <div className="goal-history-head-actions">
            {inDetail && (
              <button type="button" className="btn btn-mini" onClick={backToList}>
                ← {t('返回列表')}
              </button>
            )}
            <button type="button" className="icon-btn" onClick={onClose} title={t('关闭')}>
              ✕
            </button>
          </div>
        </div>

        <div className={`modal-body ${inDetail ? 'is-detail' : ''}`}>
          {inDetail ? (
            detailLoading ? (
              <div className="empty-note goal-history-note">{t('加载目标详情中…')}</div>
            ) : detailError ? (
              <div className="goal-history-detail-state">
                <div className="modal-error">{detailError}</div>
                <button type="button" className="btn btn-sm" onClick={backToList}>
                  {t('返回列表')}
                </button>
              </div>
            ) : selectedGoal ? (
              <div className="goal-history-detail">
                <GoalWorkbench
                  goal={selectedGoal}
                  readOnly
                  events={selectedEvents}
                  onGoalChange={setSelectedGoal}
                  onOpenOperator={onOpenOperator}
                  onToast={onToast}
                />
              </div>
            ) : null
          ) : listLoading ? (
            <div className="empty-note goal-history-note">{t('加载历史目标中…')}</div>
          ) : listError ? (
            <div className="modal-error">{listError}</div>
          ) : goals.length === 0 ? (
            <div className="empty-note goal-history-note">{t('当前项目还没有长程目标记录')}</div>
          ) : (
            <div className="goal-history-list">
              {goals.map((goal) => (
                <div
                  key={goal.id}
                  className="goal-history-row"
                  role="button"
                  tabIndex={0}
                  title={goal.title}
                  onClick={() => void openGoalDetail(goal.id)}
                  onKeyDown={(e) => {
                    if (e.key !== 'Enter' && e.key !== ' ') return;
                    e.preventDefault();
                    void openGoalDetail(goal.id);
                  }}
                >
                  <div className="goal-history-row-main">
                    <div className="goal-history-row-top">
                      <span className="goal-history-title" title={goal.title}>
                        {goal.title}
                      </span>
                      <span className={`goal-badge ${goalStatusToneClass(goal.status)}`}>
                        {goalStatusLabel(goal.status)}
                      </span>
                    </div>
                    {goal.objective && (
                      <div className="goal-history-objective" title={goal.objective}>
                        {goal.objective}
                      </div>
                    )}
                    <div className="goal-history-meta">
                      <span className="mono" title={goal.baseBranch}>
                        {formatGoalBranch(goal.baseBranch)}
                      </span>
                      {goal.integrationBranch && (
                        <>
                          <span className="goal-meta-sep" aria-hidden="true">·</span>
                          <span className="mono" title={goal.integrationBranch}>
                            {formatGoalBranch(goal.integrationBranch)}
                          </span>
                        </>
                      )}
                      <span className="goal-meta-sep" aria-hidden="true">·</span>
                      <span title={goal.updatedAt}>{formatGoalDateTime(goal.updatedAt)}</span>
                    </div>
                  </div>
                  <span className="goal-history-open">{t('查看')} →</span>
                </div>
              ))}
            </div>
          )}
        </div>

        {!inDetail && (
          <div className="modal-foot">
            <button type="button" className="btn btn-sm" onClick={onClose}>
              {t('关闭')}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
