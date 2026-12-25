import { useState } from 'react';
import { createPortal } from 'react-dom';
import type {
  CredentialAdapterId,
  CredentialModel,
  CredentialNodeStatus,
  CredentialPublic,
} from '@super-agent/protocol';
import {
  createSubscriptionCredential,
  discoverSubscriptionModels,
  mergeSubscriptionModels,
  refreshSubscriptionCredentialModels,
  updateCredential,
} from '../../lib/credentials-api.ts';
import { t, useLang } from '../../i18n/index.ts';
import {
  ADAPTER_META,
  ALL_ADAPTER_IDS,
  errorText,
  isNodeOffline,
} from './credential-ui-helpers.ts';

export interface SubscriptionCredentialModalProps {
  credential: CredentialPublic | null;
  nodes: readonly CredentialNodeStatus[];
  onClose: () => void;
  onSaved: (credential: CredentialPublic) => void;
}

export function SubscriptionCredentialModal({
  credential,
  nodes,
  onClose,
  onSaved,
}: SubscriptionCredentialModalProps) {
  useLang();
  const editing = Boolean(credential);
  const sub = credential?.subscription;

  const [selectedNodeId, setSelectedNodeId] = useState<string>(
    sub?.nodeId ?? nodes.find((n) => !isNodeOffline(n))?.nodeId ?? nodes[0]?.nodeId ?? '',
  );
  const [adapterId, setAdapterId] = useState<CredentialAdapterId>(
    sub?.adapterId ?? 'antigravity',
  );
  const [name, setName] = useState<string>(credential?.name ?? '');
  const [models, setModels] = useState<CredentialModel[]>(() =>
    (credential?.models ?? []).map((m) => ({ ...m, protocols: [...m.protocols] })),
  );
  const [newModelId, setNewModelId] = useState('');
  const [refreshingModels, setRefreshingModels] = useState(false);
  const [refreshFeedback, setRefreshFeedback] = useState<{ kind: 'ok' | 'warn'; text: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const selectedNode = nodes.find((n) => n.nodeId === selectedNodeId);
  const effectiveName =
    name.trim() ||
    (selectedNode
      ? `${ADAPTER_META[adapterId].label} · ${selectedNode.nodeName}`
      : ADAPTER_META[adapterId].label);

  const handleAddModel = () => {
    const id = newModelId.trim();
    if (!id) return;
    if (models.some((m) => m.id === id)) {
      setNewModelId('');
      return;
    }
    setModels((prev) => [
      ...prev,
      {
        id,
        name: id,
        protocols: [],
        defaultPerm: 'workspace-auto',
        enabled: true,
      },
    ]);
    setNewModelId('');
  };

  const handleRefreshModels = async () => {
    if (refreshingModels) return;
    if (!selectedNodeId) {
      setRefreshFeedback({ kind: 'warn', text: t('请先选择所属节点') });
      return;
    }
    setRefreshingModels(true);
    setRefreshFeedback(null);
    try {
      const res =
        editing && credential
          ? await refreshSubscriptionCredentialModels(credential.id, { save: false })
          : await discoverSubscriptionModels({
              adapterId,
              nodeId: selectedNodeId,
            });
      if (!res.ok) {
        setRefreshFeedback({
          kind: 'warn',
          text: res.error || t('节点离线或暂不支持自动探测模型列表，仍可手动输入添加'),
        });
        return;
      }
      const merged = mergeSubscriptionModels(models, res.models ?? []);
      setModels(merged.models);
      setRefreshFeedback({
        kind: 'ok',
        text:
          merged.added > 0
            ? t('已发现 {total} 个模型，新增 {added} 个（默认关闭，保留已有开关）', {
                total: res.models.length,
                added: merged.added,
              })
            : t('模型列表已是最新（共 {total} 个，已保留现有开关）', {
                total: res.models.length,
              }),
      });
    } catch (err) {
      setRefreshFeedback({ kind: 'warn', text: errorText(err) });
    } finally {
      setRefreshingModels(false);
    }
  };

  const handleSave = async () => {
    if (!editing && !selectedNodeId) {
      setSaveError(t('请选择订阅所在节点'));
      return;
    }
    setSaving(true);
    setSaveError(null);
    try {
      const saved = editing && credential
        ? await updateCredential(credential.id, {
            name: effectiveName,
            models,
          })
        : await createSubscriptionCredential({
            name: effectiveName,
            adapterId,
            nodeId: selectedNodeId,
            ...(selectedNode?.nodeName ? { nodeName: selectedNode.nodeName } : {}),
            models,
            enabled: true,
          });
      onSaved(saved);
    } catch (err) {
      setSaveError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  return createPortal(
    <div className="cv-backdrop" onClick={onClose}>
      <div
        className="cv-modal cv-modal-sm"
        role="dialog"
        aria-modal="true"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="cv-modal-head">
          <div className="cv-modal-head-text">
            <span className="cv-modal-title">
              {editing ? t('编辑节点订阅') : t('新增节点订阅')}
            </span>
            <span className="cv-modal-sub">
              {t('登记本机或远端节点已登录的 CLI 订阅；节点离线时保留卡片并可随时删除')}
            </span>
          </div>
          <button type="button" className="icon-btn" title={t('关闭')} onClick={onClose}>
            ✕
          </button>
        </div>

        <div className="cv-modal-body">
          <div className="cv-field">
            <label className="cv-field-label">{t('凭据名称')}</label>
            <input
              type="text"
              className="cv-input"
              value={name}
              placeholder={
                selectedNode
                  ? `${ADAPTER_META[adapterId].label} · ${selectedNode.nodeName}`
                  : t('例如：本机 Codex 订阅')
              }
              onChange={(e) => setName(e.target.value)}
            />
          </div>

          <div className="cv-section">
            <div className="cv-section-title">{t('所属节点')}</div>
            {editing ? (
              <div className="cv-hint">
                <span className="cv-badge">
                  <span
                    className={`cv-status-dot${
                      sub && !isNodeOffline(selectedNode) ? ' is-online' : ''
                    }`}
                    aria-hidden="true"
                  />
                  {sub?.nodeName || selectedNode?.nodeName || sub?.nodeId}
                </span>
              </div>
            ) : nodes.length === 0 ? (
              <div className="cv-hint">{t('暂无已知节点')}</div>
            ) : (
              <div className="cv-opt-grid">
                {nodes.map((node) => {
                  const offline = isNodeOffline(node);
                  const selected = selectedNodeId === node.nodeId;
                  return (
                    <div
                      key={node.nodeId}
                      className={`cv-opt-card${selected ? ' is-selected' : ''}${
                        offline ? ' is-offline' : ''
                      }`}
                      onClick={() => setSelectedNodeId(node.nodeId)}
                    >
                      <div className="cv-opt-row">
                        <label className="cv-opt-left" onClick={(e) => e.stopPropagation()}>
                          <input
                            type="radio"
                            name="sub-node"
                            checked={selected}
                            onChange={() => setSelectedNodeId(node.nodeId)}
                          />
                          <span
                            className={`cv-status-dot${offline ? '' : ' is-online'}`}
                            aria-hidden="true"
                          />
                          <span className="cv-opt-name" title={node.nodeName || node.nodeId}>
                            {node.nodeName || node.nodeId}
                          </span>
                        </label>
                        <span className={`cv-badge${offline ? ' cv-badge-offline' : ''}`}>
                          {offline ? t('离线') : t('在线')}
                        </span>
                      </div>
                      <span className="cv-opt-sub">
                        {offline ? t('节点离线（仍可预登记）') : t('在线')}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="cv-section">
            <div className="cv-section-title">{t('绑定 Harness')}</div>
            {editing ? (
              <div className="cv-hint">
                <span className="cv-badge">{ADAPTER_META[adapterId].label}</span>
              </div>
            ) : (
              <div className="cv-opt-grid">
                {ALL_ADAPTER_IDS.map((id) => {
                  const selected = adapterId === id;
                  const cliOk = selectedNode?.cliReady?.[id];
                  const badge =
                    cliOk === true
                      ? t('CLI 就绪')
                      : cliOk === false
                        ? t('未检测到')
                        : t('待检测');
                  return (
                    <div
                      key={id}
                      className={`cv-opt-card${selected ? ' is-selected' : ''}`}
                      onClick={() => setAdapterId(id)}
                    >
                      <div className="cv-opt-row">
                        <label className="cv-opt-left" onClick={(e) => e.stopPropagation()}>
                          <input
                            type="radio"
                            name="sub-adapter"
                            checked={selected}
                            onChange={() => setAdapterId(id)}
                          />
                          <span className="cv-opt-name">{ADAPTER_META[id].label}</span>
                        </label>
                        <span className={`cv-badge${cliOk === true ? '' : ' cv-badge-muted'}`}>
                          {badge}
                        </span>
                      </div>
                      <span className="cv-opt-sub">
                        {selectedNode
                          ? t('节点：{node}', { node: selectedNode.nodeName })
                          : t('请选择节点')}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="cv-section">
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '8px',
                marginBottom: '6px',
              }}
            >
              <div className="cv-section-title" style={{ marginBottom: 0 }}>
                {t('订阅模型（可选）')}
              </div>
              <button
                type="button"
                className="btn btn-sm"
                disabled={refreshingModels || saving || !selectedNodeId}
                onClick={() => void handleRefreshModels()}
              >
                {refreshingModels ? t('刷新中…') : t('刷新模型列表')}
              </button>
            </div>
            {refreshFeedback && (
              <div
                className={refreshFeedback.kind === 'warn' ? 'cv-hint' : 'cv-hint'}
                style={{
                  marginBottom: '6px',
                  color:
                    refreshFeedback.kind === 'warn'
                      ? 'var(--status-warn, #fbbf24)'
                      : 'var(--text-secondary, var(--text-2))',
                }}
              >
                {refreshFeedback.text}
              </div>
            )}
            <div className="cv-model-toolbar">
              <input
                type="text"
                className="cv-input cv-manual-input"
                value={newModelId}
                spellCheck={false}
                placeholder={t('输入模型 ID，如 gemini-2.5-pro / o3')}
                onChange={(e) => setNewModelId(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleAddModel();
                  }
                }}
              />
              <button type="button" className="btn" onClick={handleAddModel}>
                {t('添加')}
              </button>
            </div>
            <div className="cv-model-list">
              {models.length === 0 ? (
                <div className="cv-hint cv-model-empty">
                  {t('留空也可保存；可按需添加该订阅下的常用模型')}
                </div>
              ) : (
                models.map((m) => (
                  <div className="cv-sub-model-row" key={m.id}>
                    <span className="cv-model-main" title={m.id}>
                      <span className="cv-model-name">{m.name || m.id}</span>
                    </span>
                    <label className="switch" title={m.enabled ? t('已启用') : t('已停用')}>
                      <input
                        type="checkbox"
                        checked={m.enabled}
                        onChange={(e) =>
                          setModels((prev) =>
                            prev.map((item) =>
                              item.id === m.id ? { ...item, enabled: e.target.checked } : item,
                            ),
                          )
                        }
                      />
                      <span className="slider" />
                    </label>
                    <button
                      type="button"
                      className="icon-btn"
                      title={t('删除模型')}
                      onClick={() => setModels((prev) => prev.filter((item) => item.id !== m.id))}
                    >
                      ✕
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>

        <div className="cv-modal-foot">
          {saveError && (
            <span className="cv-error cv-foot-error" title={saveError}>
              {saveError}
            </span>
          )}
          <button type="button" className="btn" disabled={saving} onClick={onClose}>
            {t('取消')}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={saving}
            onClick={() => void handleSave()}
          >
            {saving ? t('保存中…') : editing ? t('保存') : t('创建订阅')}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
