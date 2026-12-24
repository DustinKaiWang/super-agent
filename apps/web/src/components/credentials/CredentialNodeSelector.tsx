import type { CredentialNodeStatus } from '@super-agent/protocol';
import { t } from '../../i18n/index.ts';
import { isNodeOffline } from './credential-ui-helpers.ts';

export interface CredentialNodeSelectorProps {
  nodes: readonly CredentialNodeStatus[];
  mode: 'all' | 'specific';
  selectedNodeIds: readonly string[];
  onModeChange: (mode: 'all' | 'specific') => void;
  onToggleNode: (nodeId: string) => void;
  /** Optional immediate detach for offline nodes bound to an existing credential. */
  onDetachOfflineNode?: (nodeId: string) => void;
  detachingNodeId?: string | null;
}

/**
 * Node scope selector for API credentials:
 * - "all" (default): applies to every online node automatically
 * - "specific": 2-column compact grid listing all known nodes (including offline)
 */
export function CredentialNodeSelector({
  nodes,
  mode,
  selectedNodeIds,
  onModeChange,
  onToggleNode,
  onDetachOfflineNode,
  detachingNodeId,
}: CredentialNodeSelectorProps) {
  const knownIds = new Set(nodes.map((n) => n.nodeId));
  // Preserve selected IDs that are no longer in the capability snapshot (e.g. removed/offline).
  const displayNodes: CredentialNodeStatus[] = [...nodes];
  for (const id of selectedNodeIds) {
    if (!knownIds.has(id)) {
      displayNodes.push({
        nodeId: id,
        nodeName: id,
        status: 'offline',
        enabled: false,
      });
    }
  }

  return (
    <div className="cv-section">
      <div className="cv-section-title">{t('生效节点')}</div>
      <div className="cv-seg" role="group" aria-label={t('生效节点范围')}>
        <button
          type="button"
          className={mode === 'all' ? 'active' : ''}
          onClick={() => onModeChange('all')}
        >
          {t('全部在线节点（默认）')}
        </button>
        <button
          type="button"
          className={mode === 'specific' ? 'active' : ''}
          onClick={() => onModeChange('specific')}
        >
          {t('指定节点')}
        </button>
      </div>

      {mode === 'all' ? (
        <div className="cv-field-hint">
          {t('自动同步到全部在线节点；新增节点上线后无需再次配置。')}
        </div>
      ) : displayNodes.length === 0 ? (
        <div className="cv-field-hint">{t('当前暂无可用节点，保存后可随时回来绑定。')}</div>
      ) : (
        <div className="cv-opt-grid">
          {displayNodes.map((node) => {
            const offline = isNodeOffline(node);
            const checked = selectedNodeIds.includes(node.nodeId);
            const readyAdapters = Object.entries(node.cliReady ?? {})
              .filter(([, ok]) => ok)
              .map(([id]) => id);
            const subText = offline
              ? t('节点离线 · 重连后自动恢复')
              : readyAdapters.length > 0
                ? t('CLI 就绪：{list}', { list: readyAdapters.join(' / ') })
                : t('在线');
            return (
              <div
                key={node.nodeId}
                className={`cv-opt-card${checked ? ' is-selected' : ''}${
                  offline ? ' is-offline' : ''
                }`}
                onClick={() => onToggleNode(node.nodeId)}
              >
                <div className="cv-opt-row">
                  <label
                    className="cv-opt-left"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => onToggleNode(node.nodeId)}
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
                    {offline && checked && onDetachOfflineNode && (
                      <button
                        type="button"
                        className="cv-node-chip-x"
                        title={t('移除此离线节点绑定')}
                        disabled={detachingNodeId === node.nodeId}
                        onClick={(e) => {
                          e.stopPropagation();
                          onDetachOfflineNode(node.nodeId);
                        }}
                      >
                        ×
                      </button>
                    )}
                  </span>
                </div>
                <span className="cv-opt-sub" title={subText}>
                  {subText}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
