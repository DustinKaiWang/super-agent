import { useMemo, useState } from 'react';
import {
  DEFAULT_GOAL_GUARDRAILS,
  type CreateGoalInput,
  type GoalCriterionKind,
  type GoalDetail,
  type GoalDraftBlueprint,
  type GoalGateType,
  type HarnessConfig,
} from '@super-agent/protocol';
import { api } from '../../api.ts';
import { t, useLang } from '../../i18n/index.ts';
import { textToLines } from './goal-helpers.ts';

interface GoalCreateModalProps {
  projectId: string;
  projectDefaultBranch: string;
  harnesses: HarnessConfig[];
  onCreated: (goal: GoalDetail, started: boolean) => void;
  onClose: () => void;
}

interface PhaseRow {
  key: string;
  title: string;
  objective: string;
  gateType: GoalGateType;
}

interface CriterionRow {
  key: string;
  title: string;
  kind: GoalCriterionKind;
  command: string;
  required: boolean;
}

let rowSeq = 0;
function nextRowKey(prefix: string): string {
  rowSeq += 1;
  return `${prefix}-${rowSeq}`;
}

function newPhaseRow(): PhaseRow {
  return { key: nextRowKey('phase'), title: '', objective: '', gateType: 'auto' };
}

function newCriterionRow(): CriterionRow {
  return { key: nextRowKey('criterion'), title: '', kind: 'command', command: '', required: true };
}

function clampInt(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  const rounded = Math.round(value);
  if (rounded < min) return min;
  if (max !== undefined && rounded > max) return max;
  return rounded;
}

export function GoalCreateModal({
  projectId,
  projectDefaultBranch,
  harnesses,
  onCreated,
  onClose,
}: GoalCreateModalProps) {
  useLang();

  const [brief, setBrief] = useState('');
  const [drafting, setDrafting] = useState(false);
  const [draftError, setDraftError] = useState<string | null>(null);

  const [title, setTitle] = useState('');
  const [objective, setObjective] = useState('');
  const [nonGoalsText, setNonGoalsText] = useState('');
  const [assumptionsText, setAssumptionsText] = useState('');
  const [planMd, setPlanMd] = useState('');
  const [phases, setPhases] = useState<PhaseRow[]>(() => [newPhaseRow()]);
  const [criteria, setCriteria] = useState<CriterionRow[]>(() => [newCriterionRow()]);

  const [baseBranch, setBaseBranch] = useState(projectDefaultBranch || 'main');
  const [maxConcurrentOperators, setMaxConcurrentOperators] = useState(
    DEFAULT_GOAL_GUARDRAILS.maxConcurrentOperators,
  );
  const [maxDispatches, setMaxDispatches] = useState(DEFAULT_GOAL_GUARDRAILS.maxDispatches);
  const [maxDurationMinutes, setMaxDurationMinutes] = useState(
    DEFAULT_GOAL_GUARDRAILS.maxDurationMinutes,
  );
  const [consecutiveFailureLimit, setConsecutiveFailureLimit] = useState(
    DEFAULT_GOAL_GUARDRAILS.consecutiveFailureLimit,
  );
  const [runnerHarnessId, setRunnerHarnessId] = useState('');
  const [runnerModelId, setRunnerModelId] = useState('');

  const [submitting, setSubmitting] = useState<'draft' | 'start' | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const runnerHarnesses = useMemo(
    () => harnesses.filter((h) => h.enabled && h.models.length > 0),
    [harnesses],
  );
  const selectedHarness = runnerHarnesses.find((h) => h.id === runnerHarnessId) ?? null;
  const runnerModels = selectedHarness?.models.filter((m) => m.enabled) ?? [];

  const applyDraft = (draft: GoalDraftBlueprint) => {
    setTitle(draft.title ?? '');
    setObjective(draft.objective ?? '');
    setNonGoalsText((draft.nonGoals ?? []).join('\n'));
    setAssumptionsText((draft.assumptions ?? []).join('\n'));
    setPlanMd(draft.planMd ?? '');
    if (draft.phases && draft.phases.length > 0) {
      setPhases(
        draft.phases.map((p) => ({
          key: nextRowKey('phase'),
          title: p.title ?? '',
          objective: p.objective ?? '',
          gateType: p.gateType ?? 'auto',
        })),
      );
    }
    if (draft.criteria && draft.criteria.length > 0) {
      setCriteria(
        draft.criteria.map((c) => ({
          key: nextRowKey('criterion'),
          title: c.title ?? '',
          kind: c.kind ?? 'command',
          command: c.command ?? '',
          required: c.required ?? true,
        })),
      );
    }
  };

  const handleDraft = async () => {
    const prompt = brief.trim();
    if (!prompt) {
      setDraftError(t('请先输入一句话目标描述'));
      return;
    }
    setDrafting(true);
    setDraftError(null);
    try {
      const res = await api.draftProjectGoal(projectId, {
        prompt,
        ...(baseBranch.trim() ? { baseBranch: baseBranch.trim() } : {}),
      });
      applyDraft(res.draft);
    } catch (err) {
      setDraftError(err instanceof Error ? err.message : String(err));
    } finally {
      setDrafting(false);
    }
  };

  const buildInput = (autoStart: boolean): CreateGoalInput & { autoStart: boolean } => {
    const cleanPhases = phases
      .filter((p) => p.title.trim())
      .map((p) => ({
        title: p.title.trim(),
        objective: p.objective.trim(),
        gateType: p.gateType,
      }));
    const cleanCriteria = criteria
      .filter((c) => c.title.trim())
      .map((c) => ({
        title: c.title.trim(),
        kind: c.kind,
        ...(c.command.trim() ? { command: c.command.trim() } : {}),
        required: c.required,
      }));
    return {
      title: title.trim(),
      objective: objective.trim(),
      nonGoals: textToLines(nonGoalsText),
      assumptions: textToLines(assumptionsText),
      planMd,
      phases: cleanPhases,
      criteria: cleanCriteria,
      baseBranch: baseBranch.trim() || projectDefaultBranch || 'main',
      runnerHarnessId: runnerHarnessId || null,
      runnerModelId: runnerModelId || null,
      guardrails: {
        maxConcurrentOperators: clampInt(
          maxConcurrentOperators,
          1,
          6,
          DEFAULT_GOAL_GUARDRAILS.maxConcurrentOperators,
        ),
        maxDispatches: clampInt(
          maxDispatches,
          1,
          100000,
          DEFAULT_GOAL_GUARDRAILS.maxDispatches,
        ),
        maxDurationMinutes: clampInt(
          maxDurationMinutes,
          5,
          1000000,
          DEFAULT_GOAL_GUARDRAILS.maxDurationMinutes,
        ),
        consecutiveFailureLimit: clampInt(
          consecutiveFailureLimit,
          1,
          10,
          DEFAULT_GOAL_GUARDRAILS.consecutiveFailureLimit,
        ),
        maxCostUsd: null,
      },
      mergePolicy: 'verify_then_human_merge',
      autoStart,
    };
  };

  const handleSubmit = async (autoStart: boolean) => {
    if (submitting) return;
    if (!title.trim()) {
      setFormError(t('请填写目标标题'));
      return;
    }
    setSubmitting(autoStart ? 'start' : 'draft');
    setFormError(null);
    try {
      const res = await api.createProjectGoal(projectId, buildInput(autoStart));
      onCreated(res.goal, autoStart);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(null);
    }
  };

  const updatePhase = (key: string, patch: Partial<PhaseRow>) => {
    setPhases((list) => list.map((p) => (p.key === key ? { ...p, ...patch } : p)));
  };

  const updateCriterion = (key: string, patch: Partial<CriterionRow>) => {
    setCriteria((list) => list.map((c) => (c.key === key ? { ...c, ...patch } : c)));
  };

  return (
    <div className="backdrop" onClick={onClose}>
      <div className="modal goal-create-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <span>{t('新建长程目标')}</span>
          <button type="button" className="icon-btn" onClick={onClose} title={t('关闭')}>
            ✕
          </button>
        </div>

        <div className="modal-body">
          <div className="goal-brief-block">
            <div className="field">
              <label>{t('一句话目标描述')}</label>
              <div className="goal-brief-row">
                <textarea
                  className="note-input goal-brief-input"
                  rows={2}
                  placeholder={t('例如：为调度面板补齐长程任务状态展示与人工门禁审批')}
                  value={brief}
                  onChange={(e) => {
                    setBrief(e.target.value);
                    setDraftError(null);
                  }}
                />
                <button
                  type="button"
                  className="btn btn-sm goal-draft-btn"
                  disabled={drafting || !brief.trim()}
                  onClick={() => void handleDraft()}
                >
                  {drafting ? t('起草中…') : t('AI 起草方案')}
                </button>
              </div>
              <span className="goal-field-hint">
                {t('AI 将根据描述起草 6 要素方案并回填，可在下方继续手动修改')}
              </span>
            </div>
            {draftError && <div className="modal-error">{draftError}</div>}
          </div>

          <section className="goal-form-section">
            <div className="goal-form-section-head">
              <span className="goal-form-section-index">1</span>
              <span>{t('标题与目标')}</span>
            </div>
            <div className="field">
              <label>{t('标题')}</label>
              <input
                className="note-input"
                placeholder={t('给这个长程目标起个名字')}
                value={title}
                onChange={(e) => {
                  setTitle(e.target.value);
                  setFormError(null);
                }}
              />
            </div>
            <div className="field">
              <label>{t('目标（Objective）')}</label>
              <textarea
                className="note-input goal-form-textarea"
                rows={3}
                placeholder={t('描述最终要达成的结果与验收边界')}
                value={objective}
                onChange={(e) => setObjective(e.target.value)}
              />
            </div>
            <div className="field">
              <label>{t('非目标（Non-Goals，每行一条）')}</label>
              <textarea
                className="note-input goal-form-textarea"
                rows={2}
                placeholder={t('明确本次不做的事项，避免范围蔓延')}
                value={nonGoalsText}
                onChange={(e) => setNonGoalsText(e.target.value)}
              />
            </div>
          </section>

          <section className="goal-form-section">
            <div className="goal-form-section-head">
              <span className="goal-form-section-index">2</span>
              <span>{t('关键假设与执行方案')}</span>
            </div>
            <div className="field">
              <label>{t('关键假设（Assumptions，每行一条）')}</label>
              <textarea
                className="note-input goal-form-textarea"
                rows={2}
                placeholder={t('列出方案成立所依赖的前提假设')}
                value={assumptionsText}
                onChange={(e) => setAssumptionsText(e.target.value)}
              />
            </div>
            <div className="field">
              <label>{t('执行方案（planMd）')}</label>
              <textarea
                className="note-input goal-form-textarea goal-plan-input"
                rows={4}
                placeholder={t('支持 Markdown，说明总体步骤、分工与风险控制')}
                value={planMd}
                onChange={(e) => setPlanMd(e.target.value)}
              />
            </div>
          </section>

          <section className="goal-form-section">
            <div className="goal-form-section-head">
              <span className="goal-form-section-index">3</span>
              <span>{t('阶段拆解（Phases）')}</span>
              <button
                type="button"
                className="btn btn-mini goal-inline-add"
                onClick={() => setPhases((list) => [...list, newPhaseRow()])}
              >
                + {t('添加阶段')}
              </button>
            </div>
            {phases.length === 0 ? (
              <div className="empty-note">{t('未设置阶段，可稍后补充或由 Runner 自动拆解')}</div>
            ) : (
              <div className="goal-edit-list">
                {phases.map((phase, idx) => (
                  <div className="goal-edit-row goal-phase-edit" key={phase.key}>
                    <input
                      className="note-input"
                      placeholder={t('阶段 {n} 标题', { n: idx + 1 })}
                      value={phase.title}
                      onChange={(e) => updatePhase(phase.key, { title: e.target.value })}
                    />
                    <input
                      className="note-input"
                      placeholder={t('阶段目标')}
                      value={phase.objective}
                      onChange={(e) => updatePhase(phase.key, { objective: e.target.value })}
                    />
                    <select
                      className="select-chip goal-row-select"
                      value={phase.gateType}
                      title={t('门禁类型')}
                      onChange={(e) =>
                        updatePhase(phase.key, { gateType: e.target.value as GoalGateType })
                      }
                    >
                      <option value="auto">{t('自动门禁')}</option>
                      <option value="manual">{t('人工门禁')}</option>
                    </select>
                    <button
                      type="button"
                      className="goal-row-remove"
                      title={t('删除阶段')}
                      aria-label={t('删除阶段')}
                      onClick={() => setPhases((list) => list.filter((p) => p.key !== phase.key))}
                    >
                      ✕
                    </button>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="goal-form-section">
            <div className="goal-form-section-head">
              <span className="goal-form-section-index">4</span>
              <span>{t('验收标准（Criteria）')}</span>
              <button
                type="button"
                className="btn btn-mini goal-inline-add"
                onClick={() => setCriteria((list) => [...list, newCriterionRow()])}
              >
                + {t('添加验收项')}
              </button>
            </div>
            {criteria.length === 0 ? (
              <div className="empty-note">{t('未设置验收标准')}</div>
            ) : (
              <div className="goal-edit-list">
                {criteria.map((criterion) => (
                  <div className="goal-edit-row goal-criterion-edit" key={criterion.key}>
                    <input
                      className="note-input"
                      placeholder={t('验收项标题')}
                      value={criterion.title}
                      onChange={(e) => updateCriterion(criterion.key, { title: e.target.value })}
                    />
                    <select
                      className="select-chip goal-row-select"
                      value={criterion.kind}
                      title={t('验收类型')}
                      onChange={(e) =>
                        updateCriterion(criterion.key, { kind: e.target.value as GoalCriterionKind })
                      }
                    >
                      <option value="command">{t('命令')}</option>
                      <option value="artifact">{t('产物')}</option>
                      <option value="manual">{t('人工')}</option>
                    </select>
                    <input
                      className="note-input mono"
                      placeholder={
                        criterion.kind === 'manual' ? t('人工确认无需命令') : t('验证命令 / 产物路径')
                      }
                      disabled={criterion.kind === 'manual'}
                      value={criterion.command}
                      onChange={(e) => updateCriterion(criterion.key, { command: e.target.value })}
                    />
                    <label className="goal-required-toggle" title={t('必填验收项')}>
                      <input
                        type="checkbox"
                        checked={criterion.required}
                        onChange={(e) =>
                          updateCriterion(criterion.key, { required: e.target.checked })
                        }
                      />
                      <span>{t('必填')}</span>
                    </label>
                    <button
                      type="button"
                      className="goal-row-remove"
                      title={t('删除验收项')}
                      aria-label={t('删除验收项')}
                      onClick={() =>
                        setCriteria((list) => list.filter((c) => c.key !== criterion.key))
                      }
                    >
                      ✕
                    </button>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="goal-form-section">
            <div className="goal-form-section-head">
              <span className="goal-form-section-index">5</span>
              <span>{t('分支与合并策略')}</span>
            </div>
            <div className="field">
              <label>{t('基线分支（baseBranch）')}</label>
              <input
                className="note-input mono"
                placeholder={projectDefaultBranch || 'main'}
                value={baseBranch}
                onChange={(e) => setBaseBranch(e.target.value)}
              />
            </div>
            <div className="goal-readonly-note">
              <span className="goal-readonly-label">{t('合并策略')}</span>
              <span>{t('验收全通过后由人工确认合入')}</span>
            </div>
          </section>

          <section className="goal-form-section">
            <div className="goal-form-section-head">
              <span className="goal-form-section-index">6</span>
              <span>{t('护栏与运行参数')}</span>
            </div>
            <div className="goal-guardrail-grid">
              <div className="field">
                <label>{t('最大并发 Operator')}</label>
                <input
                  className="note-input"
                  type="number"
                  min={1}
                  max={6}
                  value={maxConcurrentOperators}
                  onChange={(e) => setMaxConcurrentOperators(Number(e.target.value))}
                />
              </div>
              <div className="field">
                <label>{t('最大派单数')}</label>
                <input
                  className="note-input"
                  type="number"
                  min={1}
                  value={maxDispatches}
                  onChange={(e) => setMaxDispatches(Number(e.target.value))}
                />
              </div>
              <div className="field">
                <label>{t('最大时长（分钟）')}</label>
                <input
                  className="note-input"
                  type="number"
                  min={5}
                  value={maxDurationMinutes}
                  onChange={(e) => setMaxDurationMinutes(Number(e.target.value))}
                />
              </div>
              <div className="field">
                <label>{t('连续失败熔断阈值')}</label>
                <input
                  className="note-input"
                  type="number"
                  min={1}
                  max={10}
                  value={consecutiveFailureLimit}
                  onChange={(e) => setConsecutiveFailureLimit(Number(e.target.value))}
                />
              </div>
            </div>
            <div className="goal-runner-grid">
              <div className="field">
                <label>{t('Runner Harness（可选）')}</label>
                <select
                  className="select-chip goal-row-select"
                  value={runnerHarnessId}
                  onChange={(e) => {
                    setRunnerHarnessId(e.target.value);
                    setRunnerModelId('');
                  }}
                >
                  <option value="">{t('使用默认配置')}</option>
                  {runnerHarnesses.map((h) => (
                    <option key={h.id} value={h.id}>
                      {h.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label>{t('Runner Model（可选）')}</label>
                <select
                  className="select-chip goal-row-select"
                  value={runnerModelId}
                  disabled={!selectedHarness}
                  onChange={(e) => setRunnerModelId(e.target.value)}
                >
                  <option value="">{t('使用默认模型')}</option>
                  {runnerModels.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          </section>

          {formError && <div className="modal-error">{formError}</div>}
        </div>

        <div className="modal-foot goal-create-foot">
          <div className="goal-create-foot-actions">
            <button
              type="button"
              className="btn btn-sm"
              onClick={onClose}
              disabled={submitting !== null}
            >
              {t('取消')}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => void handleSubmit(false)}
              disabled={submitting !== null || !title.trim()}
            >
              {submitting === 'draft' ? t('保存中…') : t('保存草稿')}
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => void handleSubmit(true)}
              disabled={submitting !== null || !title.trim()}
            >
              {submitting === 'start' ? t('创建中…') : t('创建并启动')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
