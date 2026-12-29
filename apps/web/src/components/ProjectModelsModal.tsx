import { useMemo, useState } from 'react';
import type { HarnessConfig, NodeInfo, RoutingPolicy } from '@super-agent/protocol';
import { api } from '../api.ts';
import { t, useLang } from '../i18n/index.ts';
import {
  groupProjectModelsByCredential,
  type ProjectCredentialModelGroup,
  type ProjectCredentialModelItem,
} from '../lib/operator-pool.ts';
import { RoutingPolicyPanel } from './RoutingPolicyPanel.tsx';

type ModalTab = 'models' | 'routing-policy';

interface ProjectModelsModalProps {
  projectId: string;
  harnesses: HarnessConfig[];
  nodes: NodeInfo[];
  operatorPoolModelIds: Set<string>;
  routingPolicy?: RoutingPolicy | null;
  onRoutingPolicyChange?: (policy: RoutingPolicy) => void;
  onToast: (msg: string) => void;
  onHarnessesChange: (harnesses: HarnessConfig[]) => void;
  onClose: () => void;
}

const ADAPTER_LABELS: Record<string, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  pi: 'Pi',
  antigravity: 'Antigravity',
  'grok-build': 'Grok Build',
};

function kindLabel(kind: ProjectCredentialModelGroup['credentialKind']): string {
  switch (kind) {
    case 'api':
      return t('API 凭据');
    case 'subscription':
      return t('订阅凭据');
    default:
      return t('历史凭据');
  }
}

function modelMeta(item: ProjectCredentialModelItem): string {
  const harnesses = item.adapterIds.map((id) => ADAPTER_LABELS[id] ?? id);
  const parts = [...harnesses];
  if (item.nodeNames.length > 1) {
    parts.push(t('{n} 节点', { n: item.nodeNames.length }));
  } else if (item.nodeNames.length === 1) {
    parts.push(item.nodeNames[0]!);
  }
  return parts.join(' · ');
}

export function ProjectModelsModal({
  projectId,
  harnesses,
  nodes,
  operatorPoolModelIds,
  routingPolicy,
  onRoutingPolicyChange,
  onToast,
  onHarnessesChange,
  onClose,
}: ProjectModelsModalProps) {
  useLang();
  const [activeTab, setActiveTab] = useState<ModalTab>('models');
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const groups = useMemo<ProjectCredentialModelGroup[]>(
    () => groupProjectModelsByCredential(harnesses, nodes, operatorPoolModelIds),
    [harnesses, nodes, operatorPoolModelIds],
  );
  const { enabledModelCount, totalModelCount } = useMemo(() => {
    let enabled = 0;
    let total = 0;
    for (const group of groups) {
      enabled += group.enabledCount;
      total += group.totalCount;
    }
    return { enabledModelCount: enabled, totalModelCount: total };
  }, [groups]);

  const applyTargets = async (
    targets: Array<{ harnessId: string; modelId: string }>,
    enabled: boolean,
    lockKey: string,
  ) => {
    if (targets.length === 0 || busyKey) return;
    setBusyKey(lockKey);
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
            <span>{t('Operator 调度配置')}</span>
          </div>
          <button className="icon-btn" onClick={onClose}>
            ✕
          </button>
        </div>
        <div className="pmm-tabs" role="tablist" aria-label={t('Operator 调度配置')}>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'models'}
            className={`pmm-tab${activeTab === 'models' ? ' active' : ''}`}
            onClick={() => setActiveTab('models')}
          >
            <span>{t('可用模型')}</span>
            <span className="pmm-tab-scope">{t('当前项目')}</span>
            <span className="pmm-tab-count">
              {enabledModelCount}/{totalModelCount}
            </span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'routing-policy'}
            className={`pmm-tab${activeTab === 'routing-policy' ? ' active' : ''}`}
            onClick={() => setActiveTab('routing-policy')}
          >
            <span>{t('调度策略')}</span>
            <span className="pmm-tab-scope">{t('全局')}</span>
          </button>
        </div>
        <div className="modal-body pmm-body">
          {activeTab === 'models' ? (
            <>
              <div className="pmm-tab-desc">
                {t('按凭据分组勾选该项目可用的 Operator 模型，切换即时生效（不影响 Commander）。')}
              </div>
              {operatorPoolModelIds.size === 0 || groups.length === 0 ? (
                <div className="empty-note pmm-empty">
                  {t('全局 Operator 可派发模型池为空：请前往「设置 → Operator 配置」确认已启用模型。')}
                </div>
              ) : (
                groups.map((group) => {
                  const selectable = group.models.flatMap((m) =>
                    m.targets
                      .filter((tgt) => !tgt.blocked)
                      .map((tgt) => ({ harnessId: tgt.harnessId, modelId: tgt.modelId, enabled: tgt.enabled })),
                  );
                  const unchecked = selectable.filter((m) => !m.enabled);
                  const groupBusy = busyKey === group.credentialId;
                  return (
                    <section key={group.credentialId} className="pmm-node-group">
                      <div className="pmm-node-head">
                        <div className="pmm-node-main">
                          <span className="pmm-node-name" title={group.credentialName}>
                            {group.credentialName}
                          </span>
                          <span className="pmm-offline-tag">{kindLabel(group.credentialKind)}</span>
                          <span
                            className="pmm-node-count"
                            title={t('已勾选 {n}/{total}', { n: group.enabledCount, total: group.totalCount })}
                          >
                            {group.enabledCount}/{group.totalCount}
                          </span>
                        </div>
                        {selectable.length > 0 && (
                          <button
                            className="pmm-bulk-btn"
                            disabled={groupBusy || busyKey !== null}
                            onClick={() => {
                              if (unchecked.length > 0) {
                                void applyTargets(
                                  unchecked.map(({ harnessId, modelId }) => ({ harnessId, modelId })),
                                  true,
                                  group.credentialId,
                                );
                              } else {
                                void applyTargets(
                                  selectable.map(({ harnessId, modelId }) => ({ harnessId, modelId })),
                                  false,
                                  group.credentialId,
                                );
                              }
                            }}
                          >
                            {unchecked.length > 0 ? t('全选') : t('取消全选')}
                          </button>
                        )}
                      </div>
                      <div className="pmm-node-body">
                        <div className={`pmm-models${group.models.length >= 4 ? ' is-grid' : ''}`}>
                          {group.models.map((item) => {
                            const meta = modelMeta(item);
                            const active = !item.blocked && (item.checked || item.partial);
                            const modelBusy = busyKey === item.key;
                            const tooltip = [
                              item.modelName,
                              meta,
                              item.nodeNames.length > 1 ? item.nodeNames.join(' · ') : '',
                              item.partial ? t('部分关联 Harness 已勾选，点击统一同步') : '',
                            ]
                              .filter(Boolean)
                              .join(' · ');
                            return (
                              <label
                                key={item.key}
                                className="pmm-model"
                                title={tooltip}
                                style={
                                  active
                                    ? { borderColor: 'var(--text-primary)', color: 'var(--text-primary)' }
                                    : { opacity: 0.5 }
                                }
                              >
                                <input
                                  type="checkbox"
                                  checked={item.checked}
                                  disabled={item.blocked || modelBusy || busyKey !== null}
                                  onChange={(e) => {
                                    const targetList = item.targets.filter((tgt) => !tgt.blocked);
                                    void applyTargets(
                                      targetList.map((tgt) => ({
                                        harnessId: tgt.harnessId,
                                        modelId: tgt.modelId,
                                      })),
                                      e.target.checked,
                                      item.key,
                                    );
                                  }}
                                />
                                <span className="pmm-model-main">
                                  <span className="pmm-model-name">{item.modelName}</span>
                                  {meta && <span className="pmm-model-meta">{meta}</span>}
                                </span>
                              </label>
                            );
                          })}
                        </div>
                      </div>
                    </section>
                  );
                })
              )}
            </>
          ) : (
            <>
              <div className="pmm-scope-banner">
                {t('全局共享：修改后对所有项目的 Commander 生效（支持预览/编辑与自动保存，不注入 Operator）。')}
              </div>
              <RoutingPolicyPanel
                embedded
                routingPolicy={routingPolicy}
                onRoutingPolicyChange={onRoutingPolicyChange}
                onToast={onToast}
              />
            </>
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
