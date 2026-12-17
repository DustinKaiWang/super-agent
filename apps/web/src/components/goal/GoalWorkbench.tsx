import { useEffect, useMemo, useState } from 'react';
import type {
  GoalCriterion,
  GoalDetail,
  GoalEvent,
  GoalPhase,
  GoalTodo,
} from '@super-agent/protocol';
import { api, type GoalControlInput } from '../../api.ts';
import { t, useLang } from '../../i18n/index.ts';
import {
  canMergeGoal,
  computeRequiredCriteriaStats,
  countActiveOperators,
  formatGoalBranch,
  formatGoalCost,
  formatGoalDateTime,
  formatGoalElapsed,
  formatGoalGuardrails,
  formatGoalPercent,
  formatGoalTokens,
  goalAttentionHint,
  goalAvailableActions,
  goalBanner,
  goalCriterionKindLabel,
  goalCriterionStatusLabel,
  goalCriterionStatusTone,
  goalEventKindLabel,
  goalEventKindTone,
  goalGateTypeLabel,
  goalPhaseStatusLabel,
  goalPhaseStatusTone,
  goalStatusLabel,
  goalStatusToneClass,
  goalTodoStatusLabel,
  goalTodoStatusTone,
  goalTokenTotal,
  groupCriteriaByPhase,
} from './goal-helpers.ts';

interface GoalWorkbenchProps {
  goal: GoalDetail | null;
  /** Read-only replay mode (used inside GoalHistoryModal). */
  readOnly?: boolean;
  events: GoalEvent[];
  onGoalChange: (goal: GoalDetail) => void;
  onRefreshEvents?: (goalId: string) => void;
  onOpenOperator: (sessionId: string) => void;
  onToast?: (message: string) => void;
  onCreateGoal?: () => void;
  onOpenHistory?: () => void;
}

type GoalTab = 'overview' | 'phases' | 'criteria' | 'logs';

interface EvidenceState {
  loading: boolean;
  content?: string;
  mimeType?: string;
  error?: string;
}

const TABS: Array<{ id: GoalTab; label: string }> = [
  { id: 'overview', label: '概览与方案' },
  { id: 'phases', label: '阶段与 Todo' },
  { id: 'criteria', label: '验收标准' },
  { id: 'logs', label: '执行日志' },
];

function isImageEvidence(mimeType: string | undefined, path: string): boolean {
  if (mimeType && mimeType.startsWith('image/')) return true;
  return /\.(png|jpe?g|gif|webp|bmp|svg)$/iu.test(path);
}

function evidenceImageSrc(content: string, mimeType: string | undefined): string {
  if (content.startsWith('data:') || content.startsWith('http://') || content.startsWith('https://')) {
    return content;
  }
  return `data:${mimeType || 'image/png'};base64,${content}`;
}

export function GoalWorkbench({
  goal,
  readOnly = false,
  events,
  onGoalChange,
  onRefreshEvents,
  onOpenOperator,
  onToast,
  onCreateGoal,
  onOpenHistory,
}: GoalWorkbenchProps) {
  useLang();

  const [activeTab, setActiveTab] = useState<GoalTab>('overview');
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [noteText, setNoteText] = useState('');
  const [pendingConfirm, setPendingConfirm] = useState<'abort' | 'merge' | null>(null);
  const [planDraft, setPlanDraft] = useState(goal?.planMd ?? '');
  const [expandedEvidenceId, setExpandedEvidenceId] = useState<string | null>(null);
  const [evidenceByCriterion, setEvidenceByCriterion] = useState<Record<string, EvidenceState>>({});
  const [logMode, setLogMode] = useState<'timeline' | 'ledger'>('timeline');
  const [ledgerMd, setLedgerMd] = useState<string | null>(null);
  const [ledgerLoading, setLedgerLoading] = useState(false);
  const [ledgerError, setLedgerError] = useState<string | null>(null);

  const goalId = goal?.id ?? '';

  useEffect(() => {
    setActiveTab('overview');
    setPlanDraft(goal?.planMd ?? '');
    setBusyAction(null);
    setActionError(null);
    setNoteText('');
    setPendingConfirm(null);
    setExpandedEvidenceId(null);
    setEvidenceByCriterion({});
    setLogMode('timeline');
    setLedgerMd(null);
    setLedgerError(null);
    setLedgerLoading(false);
    // Reset only when switching Goal, not on live updates of the same Goal.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [goalId]);

  useEffect(() => {
    setPlanDraft(goal?.planMd ?? '');
  }, [goal?.planMd]);

  const phases = useMemo<GoalPhase[]>(
    () => (goal ? [...goal.phases].sort((a, b) => a.seq - b.seq) : []),
    [goal],
  );
  const todos = useMemo<GoalTodo[]>(
    () => (goal ? [...goal.todos].sort((a, b) => a.seq - b.seq) : []),
    [goal],
  );
  const criteria = useMemo<GoalCriterion[]>(
    () => (goal ? [...goal.criteria].sort((a, b) => a.seq - b.seq) : []),
    [goal],
  );
  const sortedEvents = useMemo<GoalEvent[]>(
    () => [...events].sort((a, b) => a.seq - b.seq),
    [events],
  );

  if (!goal) {
    return (
      <div className="goal-workbench goal-workbench-empty">
        <div className="goal-empty">
          <div className="goal-empty-title">{t('当前项目没有进行中的长程目标')}</div>
          <div className="goal-empty-desc">
            {t('长程目标会按阶段自动派发 Operator，并在门禁与合入前等待人工确认。')}
          </div>
          <div className="goal-empty-actions">
            {!readOnly && onCreateGoal && (
              <button type="button" className="btn btn-primary btn-sm" onClick={onCreateGoal}>
                + {t('新建长程目标')}
              </button>
            )}
            {onOpenHistory && (
              <button type="button" className="btn btn-sm" onClick={onOpenHistory}>
                {t('查看历史')}
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  const notify = (message: string) => onToast?.(message);

  const runControl = async (
    action: GoalControlInput['action'],
    extra?: { note?: string; phaseId?: string },
  ) => {
    if (busyAction) return;
    setBusyAction(action);
    setActionError(null);
    setPendingConfirm(null);
    try {
      const res = await api.controlGoal(goal.id, { action, ...(extra ?? {}) });
      onGoalChange(res.goal);
      onRefreshEvents?.(goal.id);
      if (action === 'append_note') setNoteText('');
      notify(t('操作已提交'));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setActionError(msg);
      notify(msg);
    } finally {
      setBusyAction(null);
    }
  };

  const runMerge = async () => {
    if (busyAction) return;
    setBusyAction('merge');
    setActionError(null);
    setPendingConfirm(null);
    try {
      const res = await api.mergeGoal(goal.id);
      onGoalChange(res.goal);
      onRefreshEvents?.(goal.id);
      const target = res.merge?.targetBranch;
      notify(target ? t('已确认合入 {branch}', { branch: target }) : t('已确认合入默认分支'));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setActionError(msg);
      notify(msg);
    } finally {
      setBusyAction(null);
    }
  };

  const handleSavePlan = async () => {
    if (busyAction) return;
    setBusyAction('plan');
    setActionError(null);
    try {
      const res = await api.updateGoal(goal.id, { planMd: planDraft });
      onGoalChange(res.goal);
      notify(t('执行方案已保存'));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setActionError(msg);
      notify(msg);
    } finally {
      setBusyAction(null);
    }
  };

  const loadLedger = async () => {
    if (ledgerLoading) return;
    setLedgerLoading(true);
    setLedgerError(null);
    try {
      const res = await api.getGoalLedger(goal.id);
      setLedgerMd(res.ledgerMd ?? '');
    } catch (err) {
      setLedgerError(err instanceof Error ? err.message : String(err));
    } finally {
      setLedgerLoading(false);
    }
  };

  const switchLogMode = (mode: 'timeline' | 'ledger') => {
    setLogMode(mode);
    if (mode === 'ledger' && ledgerMd === null && !ledgerLoading) {
      void loadLedger();
    }
  };

  const toggleEvidence = async (criterion: GoalCriterion) => {
    const path = criterion.evidencePath;
    if (!path) return;
    if (expandedEvidenceId === criterion.id) {
      setExpandedEvidenceId(null);
      return;
    }
    setExpandedEvidenceId(criterion.id);
    if (evidenceByCriterion[criterion.id] && !evidenceByCriterion[criterion.id].error) return;
    setEvidenceByCriterion((prev) => ({ ...prev, [criterion.id]: { loading: true } }));
    try {
      const res = await api.getGoalEvidence(goal.id, path);
      setEvidenceByCriterion((prev) => ({
        ...prev,
        [criterion.id]: {
          loading: false,
          content: res.content,
          mimeType: res.mimeType,
        },
      }));
    } catch (err) {
      setEvidenceByCriterion((prev) => ({
        ...prev,
        [criterion.id]: {
          loading: false,
          error: err instanceof Error ? err.message : String(err),
        },
      }));
    }
  };

  const actions = goalAvailableActions(goal.status, goal.phases);
  const banner = goalBanner(goal);
  const hint = goalAttentionHint(goal);
  const usage = goal.usageSummary;
  const phaseProgress = phases.length;
  const criteriaStats = computeRequiredCriteriaStats(criteria);
  const mergeReady = canMergeGoal(goal);
  const unassignedTodos = todos.filter(
    (todo) => !todo.phaseId || !phases.some((phase) => phase.id === todo.phaseId),
  );

  const renderTodo = (todo: GoalTodo) => (
    <div className="goal-todo-row" key={todo.id}>
      <span className={`goal-badge goal-tone-${goalTodoStatusTone(todo.status)}`}>
        {goalTodoStatusLabel(todo.status)}
      </span>
      <div className="goal-todo-main">
        <div className="goal-todo-title-row">
          <span className="goal-todo-title" title={todo.title}>
            {todo.title}
          </span>
          {todo.operatorSessionId && (
            <button
              type="button"
              className="goal-link-btn mono"
              title={t('打开关联 Operator 视图：{id}', { id: todo.operatorSessionId })}
              onClick={() => onOpenOperator(todo.operatorSessionId!)}
            >
              {todo.operatorSessionId}
            </button>
          )}
        </div>
        {todo.detail && (
          <div className="goal-todo-detail" title={todo.detail}>
            {todo.detail}
          </div>
        )}
        {todo.resultSummary && (
          <div className="goal-todo-result" title={todo.resultSummary}>
            <span className="goal-todo-result-label">{t('结果')}</span>
            {todo.resultSummary}
          </div>
        )}
      </div>
    </div>
  );

  return (
    <div className="goal-workbench">
      <header className="goal-wb-header">
        <div className="goal-wb-title-row">
          <h1 className="goal-wb-title" title={goal.title}>
            {goal.title}
          </h1>
          <span className={`goal-badge ${goalStatusToneClass(goal.status)}`}>
            {goalStatusLabel(goal.status)}
          </span>
          <span
            className="goal-wb-branch"
            title={`${t('集成分支')}：${formatGoalBranch(goal.integrationBranch)} · ${t('基线分支')}：${formatGoalBranch(goal.baseBranch)}`}
          >
            <span className="goal-wb-branch-label">{t('集成分支')}</span>
            <span className="mono goal-wb-branch-name">{formatGoalBranch(goal.integrationBranch)}</span>
          </span>
        </div>

        {!readOnly && (
          <div className="goal-wb-actions">
            {actions.start && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={busyAction !== null}
                onClick={() => void runControl('start')}
              >
                {busyAction === 'start' ? t('启动中…') : t('启动')}
              </button>
            )}
            {actions.resume && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={busyAction !== null}
                onClick={() => void runControl('resume')}
              >
                {busyAction === 'resume' ? t('继续中…') : t('继续执行')}
              </button>
            )}
            {actions.pause && (
              <button
                type="button"
                className="btn btn-sm"
                disabled={busyAction !== null}
                onClick={() => void runControl('pause')}
              >
                {busyAction === 'pause' ? t('暂停中…') : t('暂停')}
              </button>
            )}
            {actions.approveGate && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={busyAction !== null}
                onClick={() =>
                  void runControl(
                    'approve_gate',
                    actions.waitingGatePhaseId ? { phaseId: actions.waitingGatePhaseId } : undefined,
                  )
                }
              >
                {busyAction === 'approve_gate' ? t('提交中…') : t('批准门禁')}
              </button>
            )}
            {actions.merge &&
              (pendingConfirm === 'merge' ? (
                <span className="goal-wb-confirm">
                  <span className="goal-wb-confirm-text">{t('确认合入默认分支？')}</span>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={busyAction !== null || !mergeReady}
                    onClick={() => void runMerge()}
                  >
                    {busyAction === 'merge' ? t('合入中…') : t('确认合入')}
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={busyAction !== null}
                    onClick={() => setPendingConfirm(null)}
                  >
                    {t('取消')}
                  </button>
                </span>
              ) : (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={busyAction !== null || !mergeReady}
                  title={
                    mergeReady
                      ? t('确认后将集成分支合入默认分支')
                      : t('必填验收尚未全部通过，暂不可合入')
                  }
                  onClick={() => setPendingConfirm('merge')}
                >
                  {t('确认合入默认分支')}
                </button>
              ))}
            {actions.abort &&
              (pendingConfirm === 'abort' ? (
                <span className="goal-wb-confirm">
                  <span className="goal-wb-confirm-text">{t('确认中止目标？')}</span>
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost-danger"
                    disabled={busyAction !== null}
                    onClick={() => void runControl('abort')}
                  >
                    {busyAction === 'abort' ? t('中止中…') : t('确认中止')}
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={busyAction !== null}
                    onClick={() => setPendingConfirm(null)}
                  >
                    {t('取消')}
                  </button>
                </span>
              ) : (
                <button
                  type="button"
                  className="btn btn-sm btn-ghost-danger"
                  disabled={busyAction !== null}
                  onClick={() => setPendingConfirm('abort')}
                >
                  {t('中止目标')}
                </button>
              ))}

            {actions.appendNote && (
              <div className="goal-wb-note">
                <input
                  className="note-input goal-note-input"
                  placeholder={t('追加说明给 Runner…')}
                  value={noteText}
                  onChange={(e) => setNoteText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
                    e.preventDefault();
                    const note = noteText.trim();
                    if (!note || busyAction) return;
                    void runControl('append_note', { note });
                  }}
                />
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={!noteText.trim() || busyAction !== null}
                  onClick={() => {
                    const note = noteText.trim();
                    if (!note) return;
                    void runControl('append_note', { note });
                  }}
                >
                  {busyAction === 'append_note' ? t('发送中…') : t('追加说明')}
                </button>
              </div>
            )}
          </div>
        )}

        {goal.status === 'merged' && (
          <div className="goal-wb-merged-meta">
            <span>{t('集成分支已确认合入')}</span>
            {goal.completedAt && (
              <span title={goal.completedAt}>{t('完成于 {time}', { time: formatGoalDateTime(goal.completedAt) })}</span>
            )}
          </div>
        )}

        {actionError && (
          <div className="goal-wb-action-error" role="alert" title={actionError}>
            {actionError}
          </div>
        )}
      </header>

      {banner && (
        <div className={`goal-wb-banner goal-tone-${banner.tone}`}>
          <div className="goal-wb-banner-head">
            <span className="goal-wb-banner-title">{banner.title}</span>
            <span className="goal-wb-banner-suggestion">{banner.suggestion}</span>
          </div>
          <div className="goal-wb-banner-detail" title={banner.detail || hint || undefined}>
            {banner.detail}
          </div>
        </div>
      )}

      <div className="goal-wb-tabs" role="tablist" aria-label={t('长程目标视图')}>
        {TABS.map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={activeTab === tab.id}
            className={`goal-wb-tab ${activeTab === tab.id ? 'active' : ''}`}
            onClick={() => setActiveTab(tab.id)}
          >
            {t(tab.label)}
          </button>
        ))}
      </div>

      <div className="goal-wb-body" role="tabpanel">
        {activeTab === 'overview' && (
          <>
            <section className="goal-section">
              <div className="goal-section-title">{t('目标（Objective）')}</div>
              <div className="goal-text-block" title={goal.objective}>
                {goal.objective?.trim() || '—'}
              </div>
            </section>

            <div className="goal-two-col">
              <section className="goal-section">
                <div className="goal-section-title">{t('非目标（Non-Goals）')}</div>
                {goal.nonGoals.length === 0 ? (
                  <div className="empty-note">{t('未设置非目标')}</div>
                ) : (
                  <ul className="goal-bullet-list">
                    {goal.nonGoals.map((item, idx) => (
                      <li key={idx} title={item}>
                        {item}
                      </li>
                    ))}
                  </ul>
                )}
              </section>
              <section className="goal-section">
                <div className="goal-section-title">{t('关键假设（Assumptions）')}</div>
                {goal.assumptions.length === 0 ? (
                  <div className="empty-note">{t('未设置关键假设')}</div>
                ) : (
                  <ul className="goal-bullet-list">
                    {goal.assumptions.map((item, idx) => (
                      <li key={idx} title={item}>
                        {item}
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </div>

            <section className="goal-section">
              <div className="goal-section-head">
                <div className="goal-section-title">{t('执行方案（planMd）')}</div>
                {!readOnly && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={busyAction !== null || planDraft === goal.planMd}
                    onClick={() => void handleSavePlan()}
                  >
                    {busyAction === 'plan' ? t('保存中…') : t('保存方案')}
                  </button>
                )}
              </div>
              {readOnly ? (
                <pre className="goal-plan-readonly">{goal.planMd?.trim() || '—'}</pre>
              ) : (
                <textarea
                  className="note-input goal-plan-textarea"
                  rows={8}
                  value={planDraft}
                  placeholder={t('填写执行方案（Markdown）')}
                  onChange={(e) => setPlanDraft(e.target.value)}
                />
              )}
            </section>

            <section className="goal-section">
              <div className="goal-section-head">
                <div className="goal-section-title">{t('预算与护栏消耗')}</div>
                <span className="goal-section-meta" title={formatGoalGuardrails(goal.guardrails)}>
                  {t('已运行 {elapsed}', {
                    elapsed: formatGoalElapsed(goal.createdAt, goal.completedAt),
                  })}
                </span>
              </div>
              <div className="goal-kpi-grid">
                <div className="goal-kpi-card">
                  <span className="goal-kpi-label">{t('派单数')}</span>
                  <span className="goal-kpi-value">
                    {usage.dispatchCount}
                    <span className="goal-kpi-unit"> / {goal.guardrails.maxDispatches}</span>
                  </span>
                  <span className="goal-kpi-sub" title={formatGoalGuardrails(goal.guardrails)}>
                    {formatGoalGuardrails(goal.guardrails)}
                  </span>
                </div>
                <div className="goal-kpi-card">
                  <span className="goal-kpi-label">{t('活跃 Operator')}</span>
                  <span className="goal-kpi-value">{countActiveOperators(todos)}</span>
                  <span className="goal-kpi-sub">
                    {t('并发上限 {n}', { n: goal.guardrails.maxConcurrentOperators })}
                  </span>
                </div>
                <div className="goal-kpi-card">
                  <span className="goal-kpi-label">{t('Token 合计')}</span>
                  <span className="goal-kpi-value">{formatGoalTokens(goalTokenTotal(usage))}</span>
                  <span className="goal-kpi-sub">
                    {t('输入 {input} · 输出 {output}', {
                      input: formatGoalTokens(usage.totalInputTokens),
                      output: formatGoalTokens(usage.totalOutputTokens),
                    })}
                  </span>
                </div>
                <div className="goal-kpi-card">
                  <span className="goal-kpi-label">{t('费用汇总')}</span>
                  <span className="goal-kpi-value">{formatGoalCost(usage.totalCostUsd)}</span>
                  <span className="goal-kpi-sub">
                    {usage.totalCostUsd === null
                      ? t('暂无费用数据')
                      : t('缓存读取 {tokens} tokens', {
                          tokens: formatGoalTokens(usage.totalCacheReadTokens),
                        })}
                  </span>
                </div>
              </div>
              <div className="goal-guardrail-summary">
                <span>{t('最大时长 {minutes} 分钟', { minutes: goal.guardrails.maxDurationMinutes })}</span>
                <span className="goal-meta-sep" aria-hidden="true">·</span>
                <span>{t('连续失败熔断 {n}', { n: goal.guardrails.consecutiveFailureLimit })}</span>
                <span className="goal-meta-sep" aria-hidden="true">·</span>
                <span>{t('合并策略：{policy}', { policy: t('验收全通过后由人工确认合入') })}</span>
              </div>
            </section>
          </>
        )}

        {activeTab === 'phases' && (
          <>
            <section className="goal-section">
              <div className="goal-section-head">
                <div className="goal-section-title">{t('阶段进度轨道')}</div>
                <span className="goal-section-meta">
                  {t('{done} / {total} 阶段完成', {
                    done: phases.filter((p) => p.status === 'done' || p.status === 'skipped').length,
                    total: phaseProgress,
                  })}
                </span>
              </div>
              {phases.length === 0 ? (
                <div className="empty-note">{t('尚未拆解阶段')}</div>
              ) : (
                <div className="goal-phase-track">
                  {phases.map((phase) => (
                    <div
                      key={phase.id}
                      className={`goal-phase-step goal-tone-${goalPhaseStatusTone(phase.status)}`}
                      title={`${phase.seq + 1}. ${phase.title} · ${goalPhaseStatusLabel(phase.status)}`}
                    >
                      <span className="goal-phase-step-seq">{phase.seq + 1}</span>
                      <span className="goal-phase-step-title">{phase.title}</span>
                      <span className="goal-phase-step-dot" aria-hidden="true" />
                    </div>
                  ))}
                </div>
              )}
            </section>

            {phases.length === 0 && unassignedTodos.length === 0 ? (
              <div className="empty-note">{t('暂无阶段与待办')}</div>
            ) : (
              <div className="goal-phase-list">
                {phases.map((phase) => {
                  const phaseTodos = todos.filter((todo) => todo.phaseId === phase.id);
                  const waitingGate = phase.status === 'waiting_gate';
                  return (
                    <div
                      key={phase.id}
                      className={`goal-phase-card ${waitingGate ? 'is-gate' : ''}`}
                    >
                      <div className="goal-phase-head">
                        <span className="goal-phase-seq">{phase.seq + 1}</span>
                        <span className="goal-phase-title" title={phase.title}>
                          {phase.title}
                        </span>
                        <span className={`goal-badge goal-tone-${goalPhaseStatusTone(phase.status)}`}>
                          {goalPhaseStatusLabel(phase.status)}
                        </span>
                        <span className="goal-phase-gate-type">
                          {goalGateTypeLabel(phase.gateType)}
                        </span>
                        {waitingGate && !readOnly && (
                          <button
                            type="button"
                            className="btn btn-primary btn-sm goal-gate-btn"
                            disabled={busyAction !== null}
                            onClick={() => void runControl('approve_gate', { phaseId: phase.id })}
                          >
                            {busyAction === 'approve_gate' ? t('提交中…') : t('批准门禁继续')}
                          </button>
                        )}
                      </div>
                      {phase.objective && (
                        <div className="goal-phase-objective" title={phase.objective}>
                          {phase.objective}
                        </div>
                      )}
                      {phase.summary && (
                        <div className="goal-phase-summary" title={phase.summary}>
                          {phase.summary}
                        </div>
                      )}
                      {phaseTodos.length === 0 ? (
                        <div className="goal-phase-empty">{t('暂无待办')}</div>
                      ) : (
                        <div className="goal-todo-list">{phaseTodos.map(renderTodo)}</div>
                      )}
                    </div>
                  );
                })}

                {unassignedTodos.length > 0 && (
                  <div className="goal-phase-card">
                    <div className="goal-phase-head">
                      <span className="goal-phase-title">{t('未归属阶段')}</span>
                      <span className="goal-badge goal-tone-neutral">
                        {unassignedTodos.length}
                      </span>
                    </div>
                    <div className="goal-todo-list">{unassignedTodos.map(renderTodo)}</div>
                  </div>
                )}
              </div>
            )}
          </>
        )}

        {activeTab === 'criteria' && (
          <>
            <section className="goal-section">
              <div className="goal-section-head">
                <div className="goal-section-title">{t('基线结果（Baseline）')}</div>
                {goal.baseline && (
                  <span className="goal-section-meta">
                    {goal.baseline.baseBranch} · {formatGoalDateTime(goal.baseline.capturedAt)}
                  </span>
                )}
              </div>
              {!goal.baseline ? (
                <div className="empty-note">{t('尚未采集基线结果')}</div>
              ) : (
                <div className="goal-baseline-card">
                  <div className="goal-baseline-meta">
                    <span className="mono goal-baseline-sha" title={goal.baseline.commitSha}>
                      {goal.baseline.commitSha}
                    </span>
                    <span>{t('基线分支')}</span>
                    <span className="mono" title={goal.baseline.baseBranch}>
                      {formatGoalBranch(goal.baseline.baseBranch)}
                    </span>
                  </div>
                  {goal.baseline.checks.length === 0 ? (
                    <div className="empty-note">{t('基线未执行检查')}</div>
                  ) : (
                    <div className="goal-baseline-checks">
                      {goal.baseline.checks.map((check, idx) => (
                        <div className="goal-baseline-check" key={idx}>
                          <span
                            className={`goal-badge goal-tone-${check.passed ? 'ok' : 'danger'}`}
                          >
                            {check.passed ? t('通过') : t('未通过')}
                          </span>
                          <div className="goal-baseline-check-main">
                            <div className="goal-baseline-check-title">
                              <span title={check.title}>{check.title}</span>
                              <span className="goal-baseline-exit">
                                exit {check.exitCode}
                              </span>
                            </div>
                            <div className="mono goal-baseline-command" title={check.command}>
                              {check.command}
                            </div>
                            {check.outputExcerpt && (
                              <pre
                                className="goal-output-excerpt"
                                title={check.outputExcerpt}
                              >
                                {check.outputExcerpt}
                              </pre>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </section>

            <section className="goal-section">
              <div className="goal-section-head">
                <div className="goal-section-title">{t('验收标准（Criteria）')}</div>
                <span className="goal-section-meta">
                  {t('必填通过 {passed}/{total} · {percent}', {
                    passed: criteriaStats.passed,
                    total: criteriaStats.total,
                    percent: formatGoalPercent(
                      criteriaStats.total === 0
                        ? 0
                        : (criteriaStats.passed / criteriaStats.total) * 100,
                    ),
                  })}
                </span>
              </div>
              {criteria.length === 0 ? (
                <div className="empty-note">{t('尚未设置验收标准')}</div>
              ) : (
                (() => {
                  const grouped = groupCriteriaByPhase(goal.phases, criteria);
                  const sections = grouped.groups.map((group) => ({
                    id: group.phase.id,
                    title: `P${group.phase.seq + 1} · ${group.phase.title}`,
                    meta: `${goalPhaseStatusLabel(group.phase.status)} · ${goalGateTypeLabel(group.phase.gateType)} · ${t(
                      '通过 {passed}/{total}',
                      { passed: group.passedCount, total: group.totalCount },
                    )}`,
                    items: group.criteria,
                  }));
                  if (grouped.overallCriteria.length > 0) {
                    const overallStats = computeRequiredCriteriaStats(
                      grouped.overallCriteria,
                    );
                    sections.push({
                      id: 'overall-phase',
                      title: t('总体门槛'),
                      meta: t('通过 {passed}/{total}', {
                        passed: overallStats.passed,
                        total: overallStats.total,
                      }),
                      items: grouped.overallCriteria,
                    });
                  }
                  return sections.map((section) => (
                    <div className="goal-criteria-group" key={section.id}>
                      <div className="goal-criteria-group-head">
                        <span className="goal-criteria-group-title">{section.title}</span>
                        <span className="goal-section-meta">{section.meta}</span>
                      </div>
                      <div className="goal-criteria-list">
                        {section.items.map((criterion) => {
                          const evidence = evidenceByCriterion[criterion.id];
                          const expanded = expandedEvidenceId === criterion.id;
                          return (
                            <div className="goal-criterion-card" key={criterion.id}>
                        <div className="goal-criterion-head">
                          <span
                            className={`goal-badge goal-tone-${goalCriterionStatusTone(criterion.status)}`}
                          >
                            {goalCriterionStatusLabel(criterion.status)}
                          </span>
                          <span className="goal-criterion-title" title={criterion.title}>
                            {criterion.title}
                          </span>
                          {criterion.required && (
                            <span className="goal-required-tag">{t('必填')}</span>
                          )}
                          <span className="goal-criterion-kind">
                            {goalCriterionKindLabel(criterion.kind)}
                          </span>
                          {criterion.evidencePath && (
                            <button
                              type="button"
                              className="btn btn-mini"
                              onClick={() => void toggleEvidence(criterion)}
                            >
                              {expanded ? t('收起证据') : t('查看证据')}
                            </button>
                          )}
                        </div>
                        {criterion.command && (
                          <div className="mono goal-criterion-command" title={criterion.command}>
                            {criterion.command}
                          </div>
                        )}
                        {criterion.evidencePath && (
                          <div
                            className="mono goal-criterion-evidence-path"
                            title={criterion.evidencePath}
                          >
                            {criterion.evidencePath}
                          </div>
                        )}
                        {criterion.lastOutputExcerpt && (
                          <pre
                            className="goal-output-excerpt"
                            title={criterion.lastOutputExcerpt}
                          >
                            {criterion.lastOutputExcerpt}
                          </pre>
                        )}
                        {criterion.verifiedAt && (
                          <div className="goal-criterion-time">
                            {t('验证于 {time}', {
                              time: formatGoalDateTime(criterion.verifiedAt),
                            })}
                          </div>
                        )}
                        {expanded && (
                          <div className="goal-evidence-box">
                            {evidence?.loading && (
                              <span className="empty-note">{t('加载证据中…')}</span>
                            )}
                            {evidence?.error && (
                              <div className="modal-error">{evidence.error}</div>
                            )}
                            {!evidence?.loading &&
                              !evidence?.error &&
                              evidence?.content !== undefined &&
                              (isImageEvidence(
                                evidence.mimeType,
                                criterion.evidencePath ?? '',
                              ) ? (
                                <img
                                  className="goal-evidence-image"
                                  alt={criterion.title}
                                  src={evidenceImageSrc(evidence.content, evidence.mimeType)}
                                />
                              ) : (
                                <pre className="goal-evidence-pre">{evidence.content}</pre>
                              ))}
                          </div>
                        )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ));
                })()
              )}
            </section>
          </>
        )}

        {activeTab === 'logs' && (
          <section className="goal-section goal-logs-section">
            <div className="goal-section-head">
              <div className="goal-section-title">{t('执行日志')}</div>
              <div className="goal-log-mode" role="tablist" aria-label={t('日志视图')}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={logMode === 'timeline'}
                  className={`goal-log-mode-btn ${logMode === 'timeline' ? 'active' : ''}`}
                  onClick={() => switchLogMode('timeline')}
                >
                  {t('时间线')}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={logMode === 'ledger'}
                  className={`goal-log-mode-btn ${logMode === 'ledger' ? 'active' : ''}`}
                  onClick={() => switchLogMode('ledger')}
                >
                  ledger.md
                </button>
              </div>
            </div>

            {logMode === 'timeline' ? (
              sortedEvents.length === 0 ? (
                <div className="empty-note">{t('暂无执行日志')}</div>
              ) : (
                <div className="goal-event-list">
                  {sortedEvents.map((event) => (
                    <div className="goal-event-row" key={event.id}>
                      <div className="goal-event-seq">#{event.seq}</div>
                      <div className="goal-event-main">
                        <div className="goal-event-head">
                          <span
                            className={`goal-badge goal-tone-${goalEventKindTone(event.kind)}`}
                          >
                            {goalEventKindLabel(event.kind)}
                          </span>
                          <span className="goal-event-summary" title={event.summary}>
                            {event.summary}
                          </span>
                        </div>
                        <div className="goal-event-meta">
                          <span className="goal-event-actor" title={event.actor}>
                            {event.actor}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span title={event.createdAt}>
                            {formatGoalDateTime(event.createdAt)}
                          </span>
                          {event.payload && Object.keys(event.payload).length > 0 && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span
                                className="goal-event-payload"
                                title={JSON.stringify(event.payload)}
                              >
                                {t('详情')}
                              </span>
                            </>
                          )}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )
            ) : (
              <div className="goal-ledger-wrap">
                <div className="goal-ledger-head">
                  <span className="goal-section-meta">
                    {t('只读 · 服务端投影的 ledger.md')}
                  </span>
                  <button
                    type="button"
                    className="btn btn-mini"
                    disabled={ledgerLoading}
                    onClick={() => void loadLedger()}
                  >
                    {ledgerLoading ? t('刷新中…') : t('刷新')}
                  </button>
                </div>
                {ledgerLoading && ledgerMd === null ? (
                  <div className="empty-note">{t('加载 ledger.md 中…')}</div>
                ) : ledgerError ? (
                  <div className="modal-error">{ledgerError}</div>
                ) : (
                  <pre className="goal-ledger-pre">{ledgerMd?.trim() || t('暂无 ledger.md')}</pre>
                )}
              </div>
            )}
          </section>
        )}
      </div>
    </div>
  );
}
