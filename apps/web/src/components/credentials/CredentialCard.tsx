import type { CredentialNodeStatus, CredentialProtocol, CredentialPublic } from '@super-agent/protocol';
import { t } from '../../i18n/index.ts';
import {
  formatProbeSummary,
  resolveEffectiveAdaptersForCredential,
} from '../../lib/credential-endpoints.ts';
import {
  ADAPTER_META,
  PROTOCOL_META,
  PROTOCOL_ORDER,
  SUBSCRIPTION_AUTH_LABEL,
  enabledProtocolsOf,
  isNodeOffline,
  type TestState,
} from './credential-ui-helpers.ts';

export interface CredentialCardProps {
  credential: CredentialPublic;
  index: number;
  total: number;
  nodeMap: ReadonlyMap<string, CredentialNodeStatus>;
  testStates?: Record<string, TestState>;
  toggling: boolean;
  testing: boolean;
  deleting: boolean;
  confirmingDelete: boolean;
  reordering: boolean;
  removingNodeKey: string | null;
  isDragging: boolean;
  isDragOver: boolean;
  onDragStart: () => void;
  onDragOver: () => void;
  onDrop: () => void;
  onDragEnd: () => void;
  onMove: (delta: number) => void;
  onToggleEnabled: (enabled: boolean) => void;
  onTest: () => void;
  onEdit: () => void;
  onRequestDelete: () => void;
  onConfirmDelete: () => void;
  onCancelDelete: () => void;
  onRemoveNode: (nodeId: string) => void;
}

export function CredentialCard({
  credential,
  index,
  total,
  nodeMap,
  testStates,
  toggling,
  testing,
  deleting,
  confirmingDelete,
  reordering,
  removingNodeKey,
  isDragging,
  isDragOver,
  onDragStart,
  onDragOver,
  onDrop,
  onDragEnd,
  onMove,
  onToggleEnabled,
  onTest,
  onEdit,
  onRequestDelete,
  onConfirmDelete,
  onCancelDelete,
  onRemoveNode,
}: CredentialCardProps) {
  const isSubscription = credential.kind === 'subscription';
  const sub = credential.subscription;
  const subNodeStatus = sub
    ? credential.nodeStatuses?.find((n) => n.nodeId === sub.nodeId) ?? nodeMap.get(sub.nodeId)
    : undefined;
  const subOffline =
    isSubscription && (sub?.authStatus === 'offline' || isNodeOffline(subNodeStatus));
  const subNodeName = sub?.nodeName || subNodeStatus?.nodeName || sub?.nodeId || '';

  const protos = isSubscription ? [] : enabledProtocolsOf(credential);
  const effectiveAdapters = resolveEffectiveAdaptersForCredential(credential);

  const boundNodeIds = credential.nodeIds ?? [];
  const resolvedBoundNodes = boundNodeIds.map((nodeId) => {
    const status =
      credential.nodeStatuses?.find((n) => n.nodeId === nodeId) ?? nodeMap.get(nodeId);
    return {
      nodeId,
      nodeName: status?.nodeName || nodeId,
      offline: isNodeOffline(status),
    };
  });

  const cardClass = [
    'cv-card',
    isDragging ? 'is-dragging' : '',
    isDragOver ? 'is-drag-over' : '',
    !credential.enabled ? 'is-disabled' : '',
    subOffline ? 'is-offline' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div
      className={cardClass}
      draggable={!isSubscription}
      onDragStart={(e) => {
        if (isSubscription) return;
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', credential.id);
        onDragStart();
      }}
      onDragOver={(e) => {
        if (isSubscription) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        onDragOver();
      }}
      onDrop={(e) => {
        if (isSubscription) return;
        e.preventDefault();
        onDrop();
      }}
      onDragEnd={onDragEnd}
    >
      <div className="cv-card-head">
        {!isSubscription && (
          <span className="cv-drag-handle" title={t('拖拽排序')} aria-hidden="true">
            ⋮⋮
          </span>
        )}
        <span className="cv-order">#{index + 1}</span>
        <span className="cv-card-name" title={credential.name}>
          {credential.name || t('未命名凭据')}
        </span>
        <span
          className={`cv-badge cv-badge-kind${subOffline ? ' cv-badge-offline' : ''}`}
          title={isSubscription ? `${t('节点订阅')} · ${subNodeName}` : t('API 凭据')}
        >
          {isSubscription ? (
            <>
              <span
                className={`cv-status-dot${subOffline ? '' : ' is-online'}`}
                aria-hidden="true"
              />
              {subNodeName ? `${t('节点订阅')} · ${subNodeName}` : t('节点订阅')}
            </>
          ) : (
            t('API 凭据')
          )}
        </span>
        {!isSubscription && (
          <span
            className="cv-masked-key"
            title={credential.hasApiKey ? credential.apiKeyMasked : undefined}
          >
            {credential.hasApiKey ? credential.apiKeyMasked : t('未设置 Key')}
          </span>
        )}
        <label className="switch" title={credential.enabled ? t('已启用') : t('已停用')}>
          <input
            type="checkbox"
            checked={credential.enabled}
            disabled={toggling}
            onChange={(e) => onToggleEnabled(e.target.checked)}
          />
          <span className="slider" />
        </label>
      </div>

      {isSubscription ? (
        <div className="cv-card-meta">
          <div className="cv-proto-pills">
            {sub && (
              <span className="cv-badge" title={ADAPTER_META[sub.adapterId]?.label ?? sub.adapterId}>
                {ADAPTER_META[sub.adapterId]?.label ?? sub.adapterId}
              </span>
            )}
            <span className={`cv-badge${subOffline ? ' cv-badge-offline' : ' cv-badge-muted'}`}>
              {subOffline
                ? t('节点离线 · 重连后自动恢复')
                : t(SUBSCRIPTION_AUTH_LABEL[sub?.authStatus ?? 'unknown'] ?? '待检测')}
            </span>
            {sub?.cliVersion && (
              <span className="cv-badge cv-badge-muted" title={sub.cliVersion}>
                {sub.cliVersion}
              </span>
            )}
          </div>
          <span className="cv-model-count">
            {t('{n} 个模型', { n: credential.models.length })}
          </span>
        </div>
      ) : (
        <>
          <div className="cv-card-meta">
            <div className="cv-proto-pills">
              {protos.length === 0 ? (
                <span className="cv-hint">{t('未启用协议端点')}</span>
              ) : (
                protos.map((p) => (
                  <span key={p} className="cv-badge" title={PROTOCOL_META[p].label}>
                    {PROTOCOL_META[p].label}
                  </span>
                ))
              )}
              {credential.fixAnthropicUsage === true && (
                <span
                  className="cv-badge cv-badge-usage"
                  title={t('修正中转 Usage 计数（防误触发压缩循环）')}
                >
                  {t('Usage 修正')}
                </span>
              )}
            </div>
            <span className="cv-model-count">
              {t('{n} 个模型', { n: credential.models.length })}
            </span>
          </div>

          <div className="cv-card-subrow">
            {effectiveAdapters.map((adapterId) => (
              <span
                key={adapterId}
                className="cv-badge cv-badge-muted"
                title={t('已勾选 Harness：{name}', { name: ADAPTER_META[adapterId].label })}
              >
                {ADAPTER_META[adapterId].label}
              </span>
            ))}
            {boundNodeIds.length === 0 ? (
              <span className="cv-badge cv-badge-muted">{t('全部在线节点')}</span>
            ) : (
              resolvedBoundNodes.map((n) => {
                const chipKey = `${credential.id}:${n.nodeId}`;
                return (
                  <span
                    key={n.nodeId}
                    className={`cv-badge${n.offline ? ' cv-badge-offline' : ''}`}
                    title={n.offline ? `${n.nodeName} · ${t('离线')}` : `${n.nodeName} · ${t('在线')}`}
                  >
                    <span
                      className={`cv-status-dot${n.offline ? '' : ' is-online'}`}
                      aria-hidden="true"
                    />
                    {n.nodeName}
                    {n.offline && ` · ${t('离线')}`}
                    {n.offline && (
                      <button
                        type="button"
                        className="cv-node-chip-x"
                        title={t('移除离线节点绑定')}
                        disabled={removingNodeKey === chipKey}
                        onClick={() => onRemoveNode(n.nodeId)}
                      >
                        ×
                      </button>
                    )}
                  </span>
                );
              })
            )}
          </div>
        </>
      )}

      {!isSubscription && testStates && Object.keys(testStates).length > 0 && (
        <div className="cv-card-tests">
          {Object.entries(testStates)
            .filter(([proto]) => PROTOCOL_ORDER.includes(proto as CredentialProtocol))
            .map(([proto, st]) => {
              const label = PROTOCOL_META[proto as CredentialProtocol]?.label ?? proto;
              const summary = st.testing
                ? null
                : formatProbeSummary({
                    ok: Boolean(st.ok),
                    latencyMs: st.latencyMs,
                    statusCode: st.statusCode,
                    error: st.error,
                  });
              const text = st.testing
                ? `${label} ${t('测试中…')}`
                : `${label} ${t(summary!.text)}`;
              const title = st.testing
                ? label
                : st.ok
                  ? `${label} ${t(summary!.title)}`
                  : `${label} · ${st.error || t('失败')}`;
              return (
                <span
                  key={proto}
                  className={`cv-test-pill ${st.testing ? 'testing' : st.ok ? 'ok' : 'err'}`}
                  title={title}
                >
                  {text}
                </span>
              );
            })}
        </div>
      )}

      <div className="cv-card-foot">
        <div className="cv-order-btns">
          <button
            type="button"
            className="btn cv-move-btn"
            title={t('上移')}
            disabled={index === 0 || reordering}
            onClick={() => onMove(-1)}
          >
            ↑
          </button>
          <button
            type="button"
            className="btn cv-move-btn"
            title={t('下移')}
            disabled={index === total - 1 || reordering}
            onClick={() => onMove(1)}
          >
            ↓
          </button>
        </div>
        <div className="cv-card-actions">
          {!isSubscription && (
            <button
              type="button"
              className="btn"
              disabled={testing || protos.length === 0}
              onClick={onTest}
            >
              {testing ? t('测试中…') : t('一键测活')}
            </button>
          )}
          <button type="button" className="btn" onClick={onEdit}>
            {t('编辑')}
          </button>
          {confirmingDelete ? (
            <>
              <button
                type="button"
                className="btn cv-danger-btn"
                disabled={deleting}
                onClick={onConfirmDelete}
              >
                {deleting ? t('删除中…') : t('确认删除')}
              </button>
              <button type="button" className="btn" disabled={deleting} onClick={onCancelDelete}>
                {t('取消')}
              </button>
            </>
          ) : (
            <button type="button" className="btn btn-ghost-danger" onClick={onRequestDelete}>
              {t('删除')}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
