import { useEffect, useMemo, useState } from 'react';
import type {
  HarnessConfig,
  NodeInfo,
  PermissionLevel,
  Session,
  WorkspaceRepo,
  WorkspaceType,
} from '@super-agent/protocol';
import { api } from '../api.ts';
import { t, useLang } from '../i18n/index.ts';
import { stripModeSuffix } from '../lib/engine-label.ts';

interface NewOperatorModalProps {
  projectId: string;
  harnesses: HarnessConfig[];
  nodes: NodeInfo[];
  workspaceType?: WorkspaceType;
  repos?: WorkspaceRepo[];
  onCreated: (session: Session, started: boolean) => void;
  onClose: () => void;
}

const PERMISSION_OPTIONS: Array<{ value: PermissionLevel; label: string }> = [
  { value: 'workspace-auto', label: '工作区自动' },
  { value: 'read-only', label: '只读' },
  { value: 'full-auto', label: '全自动' },
];

function onlineNodes(nodes: NodeInfo[]): NodeInfo[] {
  return nodes.filter((n) => n.enabled && n.status === 'online');
}

/** Pick the online node currently running the fewest tasks. */
function pickDefaultNode(candidates: NodeInfo[]): string {
  return candidates.reduce<NodeInfo | null>((best, node) => {
    if (!best) return node;
    return node.metrics.activeOperators < best.metrics.activeOperators ? node : best;
  }, null)?.id ?? '';
}

/** Human-readable load: `空闲` when no task is running, else `运行 N`. */
function nodeLoadText(node: NodeInfo): string {
  return node.metrics.activeOperators > 0 ? t('运行 {n}', { n: node.metrics.activeOperators }) : t('空闲');
}

function engineBadge(h: HarnessConfig) {
  if (h.availability === 'unavailable') {
    return (
      <span className="badge danger new-operator-badge" title={h.unavailableReason ? t(h.unavailableReason) : undefined}>
        {t('不可用')}
      </span>
    );
  }
  return <span className="badge done new-operator-badge">{t('可用')}</span>;
}

function engineSubLine(h: HarnessConfig): string {
  if (h.availability === 'unavailable') {
    return h.unavailableReason ? t(h.unavailableReason) : t('无可用在线节点');
  }
  const cred = h.credentialName?.trim();
  const nodeText = h.nodeId ? t('已绑定节点') : t('未绑定节点');
  return cred ? `${cred} · ${nodeText}` : nodeText;
}

export function NewOperatorModal({
  projectId,
  harnesses,
  nodes,
  workspaceType,
  repos,
  onCreated,
  onClose,
}: NewOperatorModalProps) {
  useLang();
  // Only engines that actually have allowlisted pool models (`enabled === true`)
  // are selectable for manual Operator dispatch.
  const enabledHarnesses = useMemo(
    () => harnesses.filter((h) => h.enabled && h.models.some((m) => m.enabled)),
    [harnesses],
  );
  const online = useMemo(() => onlineNodes(nodes), [nodes]);

  const initialHarness = useMemo(() => {
    return (
      enabledHarnesses.find((h) => h.availability === 'available') ??
      enabledHarnesses[0] ??
      null
    );
  }, [enabledHarnesses]);

  const [harnessId, setHarnessId] = useState(initialHarness?.id ?? '');
  const [modelId, setModelId] = useState(() => {
    const models = initialHarness?.models.filter((m) => m.enabled) ?? [];
    return models[0]?.id ?? '';
  });
  const [nodeId, setNodeId] = useState(() => initialHarness?.nodeId || pickDefaultNode(online));
  const [permissionLevel, setPermissionLevel] = useState<PermissionLevel>('workspace-auto');
  const [repoId, setRepoId] = useState(() => repos?.[0]?.repoId ?? '');
  const [title, setTitle] = useState('');
  const [prompt, setPrompt] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setRepoId((current) => {
      if (current && repos?.some((repo) => repo.repoId === current)) return current;
      return repos?.[0]?.repoId ?? '';
    });
  }, [repos]);

  const selectedHarness = enabledHarnesses.find((h) => h.id === harnessId) ?? null;
  const enabledModels = selectedHarness?.models.filter((m) => m.enabled) ?? [];
  const boundNodeId = selectedHarness?.nodeId ?? '';
  const boundNode = boundNodeId ? nodes.find((n) => n.id === boundNodeId) ?? null : null;
  const lockedNode = boundNodeId !== '';
  const repoList = repos ?? [];
  const isMultiGit = workspaceType === 'multi-git';
  const isNoGit = workspaceType === 'no-git';
  const needsRepoSelect = isMultiGit && permissionLevel !== 'read-only';
  const selectedRepoId =
    repoList.find((repo) => repo.repoId === repoId)?.repoId ?? repoList[0]?.repoId ?? '';
  const canSubmit =
    Boolean(selectedHarness) &&
    selectedHarness?.availability !== 'unavailable' &&
    Boolean(nodeId) &&
    !submitting &&
    !(needsRepoSelect && (!repoList.length || !selectedRepoId));

  const selectHarness = (h: HarnessConfig) => {
    if (h.availability === 'unavailable') return;
    setHarnessId(h.id);
    const models = h.models.filter((m) => m.enabled);
    setModelId(models[0]?.id ?? '');
    setNodeId(h.nodeId || pickDefaultNode(online));
    setError(null);
  };

  const handleSubmit = async () => {
    if (!selectedHarness || submitting) return;
    if (!nodeId) {
      setError(t('请选择运行节点'));
      return;
    }
    if (needsRepoSelect && (!repoList.length || !selectedRepoId)) {
      setError(t('请选择目标子仓库'));
      return;
    }
    setSubmitting(true);
    setError(null);
    const trimmedTitle = title.trim();
    const trimmedPrompt = prompt.trim();
    const workspaceFields: { repoId?: string; writeAccess?: 'readonly' | 'write' } = {};
    if (permissionLevel === 'read-only' && (isMultiGit || isNoGit)) {
      workspaceFields.writeAccess = 'readonly';
    } else if (isNoGit) {
      workspaceFields.writeAccess = 'write';
    } else if (isMultiGit) {
      workspaceFields.repoId = selectedRepoId;
      workspaceFields.writeAccess = 'write';
    }
    try {
      const res = await api.createOperator(projectId, {
        harnessId: selectedHarness.id,
        nodeId,
        permissionLevel,
        ...(enabledModels.length > 0 && modelId ? { modelId } : {}),
        ...(trimmedTitle ? { title: trimmedTitle } : {}),
        ...(trimmedPrompt ? { prompt: trimmedPrompt } : {}),
        ...workspaceFields,
      });
      onCreated(res.session, trimmedPrompt.length > 0);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="backdrop" onClick={onClose}>
      <div className="modal new-operator-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <span>{t('新建 Operator')}</span>
          <button className="icon-btn" onClick={onClose} title={t('关闭')}>
            ✕
          </button>
        </div>
        <div className="modal-body">
          <div className="field">
            <label>{t('引擎')}</label>
            {enabledHarnesses.length === 0 ? (
              <div className="empty-note">
                {t('请先在 设置 → Operator 配置 中添加可用模型')}
              </div>
            ) : (
              <div className="engine-option-list">
                {enabledHarnesses.map((h) => {
                  const disabled = h.availability === 'unavailable';
                  const selected = h.id === harnessId;
                  return (
                    <button
                      type="button"
                      key={h.id}
                      className={`engine-option ${selected ? 'selected' : ''}`}
                      disabled={disabled}
                      title={h.availability === 'unavailable' ? (h.unavailableReason ? t(h.unavailableReason) : undefined) : stripModeSuffix(h.name)}
                      onClick={() => selectHarness(h)}
                    >
                      <span className="engine-option-head">
                        <span className="engine-option-name">{stripModeSuffix(h.name)}</span>
                        {engineBadge(h)}
                      </span>
                      <span className="engine-option-sub mono">{engineSubLine(h)}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className="new-operator-grid-row">
            <div className="field">
              <label>{t('模型')}</label>
              {selectedHarness && enabledModels.length > 0 ? (
                <select className="select-chip new-operator-select" value={modelId} onChange={(e) => setModelId(e.target.value)}>
                  {enabledModels.map((m) => {
                    const cred = m.credentialName?.trim() || selectedHarness.credentialName?.trim();
                    return (
                      <option key={m.id} value={m.id}>
                        {cred ? `${m.name} · ${cred}` : m.name}
                      </option>
                    );
                  })}
                </select>
              ) : (
                <span className="empty-note">{t('请先在 设置 → Operator 配置 中添加可用模型')}</span>
              )}
            </div>

            <div className="field">
              <label>{t('运行节点')}</label>
              {lockedNode ? (
                <div className="new-operator-locked-node mono" title={boundNodeId}>
                  {boundNode ? `${boundNode.name} · ${nodeLoadText(boundNode)}` : boundNodeId}
                  <span className="empty-note">{t('（已绑定）')}</span>
                </div>
              ) : online.length === 0 ? (
                <span className="empty-note">{t('暂无在线节点')}</span>
              ) : (
                <select className="select-chip new-operator-select" value={nodeId} onChange={(e) => setNodeId(e.target.value)}>
                  {online.map((n) => (
                    <option key={n.id} value={n.id}>
                      {n.name} · {nodeLoadText(n)}
                    </option>
                  ))}
                </select>
              )}
            </div>
          </div>

          <div className="field">
            <label>{t('权限级别')}</label>
            <div className="seg-group">
              {PERMISSION_OPTIONS.map((opt) => (
                <button
                  type="button"
                  key={opt.value}
                  className={`seg-btn ${permissionLevel === opt.value ? 'active' : ''}`}
                  onClick={() => setPermissionLevel(opt.value)}
                >
                  {t(opt.label)}
                </button>
              ))}
            </div>
            {isNoGit && permissionLevel !== 'read-only' && (
              <div className="empty-note">
                {t('无 Git 工作区写任务将在本机串行执行，并自动创建外置影子快照支持回滚')}
              </div>
            )}
          </div>

          {needsRepoSelect && (
            <div className="field">
              <label htmlFor="new-operator-repo-select">{t('目标子仓库')}</label>
              {repoList.length === 0 ? (
                <span className="empty-note">{t('尚未发现子仓库，无法派发写任务')}</span>
              ) : (
                <select
                  id="new-operator-repo-select"
                  className="select-chip new-operator-select"
                  value={selectedRepoId}
                  onChange={(e) => setRepoId(e.target.value)}
                >
                  {repoList.map((repo) => (
                    <option key={repo.repoId} value={repo.repoId}>
                      {repo.relPath || '.'} · {repo.defaultBranch || 'main'}
                    </option>
                  ))}
                </select>
              )}
            </div>
          )}

          <div className="field">
            <label>{t('任务标题（可选）')}</label>
            <input
              className="note-input"
              placeholder={t('留空自动从首条消息生成')}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </div>

          <div className="field">
            <label>{t('初始指令（可选）')}</label>
            <textarea
              className="note-input new-operator-prompt"
              rows={3}
              placeholder={t('可选：填写后创建即开始执行；留空则直接进入空白 Operator 对话')}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
            />
          </div>

          {error && <div className="modal-error">{error}</div>}
        </div>
        <div className="modal-foot">
          <button className="btn btn-sm" onClick={onClose} disabled={submitting}>
            {t('取消')}
          </button>
          <button className="btn btn-primary btn-sm" disabled={!canSubmit} onClick={() => void handleSubmit()}>
            {submitting ? t('创建中…') : prompt.trim() ? t('创建并启动') : t('创建并进入')}
          </button>
        </div>
      </div>
    </div>
  );
}
