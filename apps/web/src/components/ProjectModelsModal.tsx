import { useMemo, useState } from 'react';
import type { HarnessConfig, NodeInfo } from '@super-agent/protocol';
import { api } from '../api.ts';
import { t, useLang } from '../i18n/index.ts';
import { stripModeSuffix } from '../lib/engine-label.ts';

interface ProjectModelsModalProps {
  projectId: string;
  harnesses: HarnessConfig[];
  nodes: NodeInfo[];
  operatorPoolModelIds: Set<string>;
  onHarnessesChange: (harnesses: HarnessConfig[]) => void;
  onClose: () => void;
}

type ModelConfig = HarnessConfig['models'][number];

const ADAPTER_LABELS: Record<string, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  pi: 'Pi',
  antigravity: 'Antigravity',
};

const UNASSIGNED_KEY = '__unassigned__';

interface HarnessEntry {
  harness: HarnessConfig;
  pooledModels: ModelConfig[];
  blocked: boolean;
}

interface NodeGroup {
  key: string;
  name: string;
  online: boolean;
  local: boolean;
  meta: string;
  isFallback: boolean;
  harnesses: HarnessEntry[];
}

function harnessHeading(h: HarnessConfig): string {
  const engine = ADAPTER_LABELS[h.adapterId] ?? h.adapterId;
  const name = stripModeSuffix(h.name?.trim() ?? '');
  const base = name && name !== h.adapterId ? name : engine;
  const cred = h.credentialName?.trim();
  return cred ? `${base} · ${cred}` : base;
}

function nodeMeta(node: NodeInfo): string {
  const local = node.kind === 'local' || node.specs?.runtime === 'host';
  const osName = (node.specs?.os || '').trim().split(/\s+/)[0] || '';
  return [local ? t('本机') : t('远端'), osName].filter(Boolean).join(' · ');
}

export function ProjectModelsModal({
  projectId,
  harnesses,
  nodes,
  operatorPoolModelIds,
  onHarnessesChange,
  onClose,
}: ProjectModelsModalProps) {
  useLang();
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const groups = useMemo<NodeGroup[]>(() => {
    const byNode = new Map<string, NodeGroup>();
    for (const h of harnesses) {
      // Only models already admitted to the global Operator pool are
      // selectable per project; un-pooled entries are hidden entirely.
      const pooledModels = h.models.filter((m) => operatorPoolModelIds.has(`${h.id}::${m.id}`));
      if (pooledModels.length === 0) continue;
      const nodeId = h.nodeId || '';
      const node = nodeId ? nodes.find((n) => n.id === nodeId) : undefined;
      const key = nodeId || UNASSIGNED_KEY;
      let group = byNode.get(key);
      if (!group) {
        if (node) {
          group = {
            key,
            name: node.name || nodeId,
            online: node.status === 'online',
            local: node.kind === 'local' || node.specs?.runtime === 'host',
            meta: nodeMeta(node),
            isFallback: false,
            harnesses: [],
          };
        } else {
          group = {
            key,
            name: nodeId || t('未指定节点'),
            online: false,
            local: false,
            meta: '',
            isFallback: !nodeId,
            harnesses: [],
          };
        }
        byNode.set(key, group);
      }
      group.harnesses.push({
        harness: h,
        pooledModels,
        blocked: !h.enabled || h.availability === 'unavailable',
      });
    }
    return Array.from(byNode.values()).sort((a, b) => {
      if (a.isFallback !== b.isFallback) return a.isFallback ? 1 : -1;
      if (a.online !== b.online) return a.online ? -1 : 1;
      if (a.local !== b.local) return a.local ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
  }, [harnesses, nodes, operatorPoolModelIds]);

  const toggleModel = async (harnessId: string, modelId: string, enabled: boolean) => {
    const res = await api.setProjectModelOverride(projectId, harnessId, modelId, enabled);
    onHarnessesChange(res.harnesses);
  };

  const applyBatch = async (
    targets: Array<{ harnessId: string; modelId: string }>,
    enabled: boolean,
    groupKey: string,
  ) => {
    if (targets.length === 0 || busyKey) return;
    setBusyKey(groupKey);
    try {
      await Promise.all(
        targets.map((x) => api.setProjectModelOverride(projectId, x.harnessId, x.modelId, enabled)),
      );
      const state = await api.getProjectState(projectId);
      onHarnessesChange(state.harnesses);
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div className="backdrop" onClick={onClose}>
      <div className="modal pmm-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head pmm-head">
          <div className="pmm-head-text">
            <span>{t('当前项目可用 Operator 模型')}</span>
            <span className="empty-note pmm-subtitle">
              {t('仅展示全局「Operator 配置」白名单池中已添加的模型，按项目勾选派单范围（不影响 Commander）。')}
            </span>
          </div>
          <button className="icon-btn" onClick={onClose}>
            ✕
          </button>
        </div>
        <div className="modal-body pmm-body">
          {operatorPoolModelIds.size === 0 ? (
            <div className="empty-note pmm-empty">
              {t('全局 Operator 白名单池为空：请前往「设置 → Operator 配置」添加可派发给 Operator 的模型。')}
            </div>
          ) : (
            groups.map((group) => {
              const allModels = group.harnesses.flatMap((e) => e.pooledModels);
              const checkedCount = allModels.filter((m) => m.enabled).length;
              const selectable = group.harnesses.flatMap((e) =>
                e.blocked
                  ? []
                  : e.pooledModels.map((m) => ({
                      harnessId: e.harness.id,
                      modelId: m.id,
                      enabled: m.enabled,
                    })),
              );
              const unchecked = selectable.filter((m) => !m.enabled);
              const busy = busyKey === group.key;
              return (
                <section
                  key={group.key}
                  className={`pmm-node-group${group.online ? '' : ' is-offline'}`}
                >
                  <div className="pmm-node-head">
                    <div className="pmm-node-main">
                      <span
                        className={`pmm-dot ${group.online ? 'is-online' : 'is-offline'}`}
                        aria-hidden="true"
                      />
                      <span className="pmm-node-name" title={group.name}>
                        {group.name}
                      </span>
                      {group.meta && (
                        <span className="pmm-node-meta" title={group.meta}>
                          {group.meta}
                        </span>
                      )}
                      <span className="pmm-node-count" title={t('已勾选 {n}/{total}', { n: checkedCount, total: allModels.length })}>
                        {checkedCount}/{allModels.length}
                      </span>
                      {!group.online && !group.isFallback && (
                        <span className="pmm-offline-tag">{t('离线')}</span>
                      )}
                    </div>
                    {selectable.length > 0 && (
                      <button
                        className="pmm-bulk-btn"
                        disabled={busy}
                        onClick={() => {
                          if (unchecked.length > 0) {
                            void applyBatch(
                              unchecked.map(({ harnessId, modelId }) => ({ harnessId, modelId })),
                              true,
                              group.key,
                            );
                          } else {
                            void applyBatch(
                              selectable.map(({ harnessId, modelId }) => ({ harnessId, modelId })),
                              false,
                              group.key,
                            );
                          }
                        }}
                      >
                        {unchecked.length > 0 ? t('全选') : t('取消全选')}
                      </button>
                    )}
                  </div>
                  <div className="pmm-node-body">
                    {group.harnesses.map(({ harness: h, pooledModels, blocked }) => (
                      <div className="pmm-engine" key={h.id}>
                        <div className="pmm-engine-head">
                          <span className="pmm-engine-name" title={harnessHeading(h)}>
                            {harnessHeading(h)}
                          </span>
                          <div className="pmm-engine-status">
                            {!h.enabled && <span className="empty-note">{t('已停用')}</span>}
                            {h.availability === 'unavailable' && (
                              <span
                                className="badge danger"
                                title={h.unavailableReason ? t(h.unavailableReason) : t('无可用在线节点')}
                              >
                                {t('不可用：{reason}', {
                                  reason: h.unavailableReason ? t(h.unavailableReason) : t('无可用在线节点'),
                                })}
                              </span>
                            )}
                          </div>
                        </div>
                        <div className="pmm-models">
                          {pooledModels.map((m) => {
                            const modelCred = m.credentialName?.trim() || '';
                            const modelTitle = [
                              blocked ? (h.unavailableReason ? t(h.unavailableReason) : t('引擎不可用')) : m.name,
                              modelCred && modelCred !== h.credentialName?.trim() ? modelCred : '',
                            ]
                              .filter(Boolean)
                              .join(' · ');
                            return (
                            <label
                              key={m.id}
                              className="chip clickable pmm-model"
                              title={modelTitle}
                              style={
                                !blocked && m.enabled
                                  ? { borderColor: 'var(--text-primary)', color: 'var(--text-primary)' }
                                  : { opacity: 0.45 }
                              }
                            >
                              <input
                                type="checkbox"
                                checked={m.enabled}
                                disabled={blocked || busy}
                                onChange={(e) => {
                                  void toggleModel(h.id, m.id, e.target.checked);
                                }}
                              />
                              <span className="pmm-model-name">
                                {modelCred && modelCred !== h.credentialName?.trim()
                                  ? `${m.name} (${modelCred})`
                                  : m.name}
                              </span>
                            </label>
                            );
                          })}
                        </div>
                      </div>
                    ))}
                  </div>
                </section>
              );
            })
          )}
        </div>
        <div className="modal-foot">
          <button className="btn btn-primary btn-sm" onClick={onClose}>
            {t('完成')}
          </button>
        </div>
      </div>
    </div>
  );
}
