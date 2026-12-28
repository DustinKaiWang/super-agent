import { useMemo, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import type { HarnessEngine } from '@super-agent/protocol';

import { api, type OperatorPoolRouteItem, type OperatorPoolSnapshot } from '../api.ts';
import { t, useLang } from '../i18n/index.ts';
import { engineDisplayName } from '../lib/engine-label.ts';
import {
  credentialRouteKey,
  groupRoutesByCredential,
  hasPoolEntry,
} from '../lib/operator-pool.ts';

/* ============================================================
   OperatorPoolAddModal (Phase 4 Wave 4B)

   Adds one **credential-scoped route** to the Operator dispatch pool. The
   candidate list is derived from the server route view (`GET
   /api/operator-pool`) minus the routes already persisted in the pool, grouped
   by credential so two same-named models on different credentials remain
   separate, independently selectable rows.

   Submitting posts to `/api/operator-pool/entries`; the parent receives the
   fresh snapshot.
   ============================================================ */

/** 4+ candidates render as a compact two-column grid (docs/ui-guidelines.md). */
const CANDIDATE_GRID: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
  gap: 'var(--sp-2)',
};

const ELLIPSIS: CSSProperties = {
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
};

export interface OperatorPoolAddModalProps {
  /** Every credential-backed route known to the server. */
  routes: readonly OperatorPoolRouteItem[];
  /** Persisted pool entries (identity = credential + harness + model). */
  entries: ReadonlyArray<{ credentialId: string; harnessId: string; modelId: string }>;
  engines?: readonly HarnessEngine[];
  onClose: () => void;
  onAdded: (snapshot: OperatorPoolSnapshot) => void;
  onToast: (msg: string) => void;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function OperatorPoolAddModal({
  routes,
  entries,
  engines = [],
  onClose,
  onAdded,
  onToast,
}: OperatorPoolAddModalProps) {
  useLang();
  const [selectedKey, setSelectedKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const candidates = useMemo(
    () => routes.filter((route) => !hasPoolEntry(entries, route)),
    [routes, entries],
  );
  const groups = useMemo(() => groupRoutesByCredential(candidates), [candidates]);
  const selected = useMemo(
    () => candidates.find((route) => credentialRouteKey(route) === selectedKey) ?? null,
    [candidates, selectedKey],
  );

  const submit = async () => {
    if (!selected || busy) return;
    setBusy(true);
    setError(null);
    try {
      const snapshot = await api.addOperatorPoolEntry({
        credentialId: selected.credentialId,
        harnessId: selected.harnessId,
        modelId: selected.modelId,
        ...(selected.nodeId ? { nodeId: selected.nodeId } : {}),
        ...(selected.adapterId ? { adapterId: selected.adapterId } : {}),
      });
      onToast(t('已加入派发池：{model}', { model: selected.modelName }));
      onAdded(snapshot);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return createPortal(
    <div className="backdrop" onClick={busy ? undefined : onClose}>
      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-label={t('添加派发路由')}
        style={{ maxWidth: 640, maxHeight: '84vh' }}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="modal-head">
          <span>{t('添加派发路由')}</span>
          <button type="button" className="icon-btn" aria-label={t('关闭')} disabled={busy} onClick={onClose}>
            ✕
          </button>
        </div>

        <div className="modal-body" style={{ maxHeight: 'calc(84vh - 132px)' }}>
          <span className="empty-note">
            {t('按凭据选择一条尚未入池的路由；同名模型在不同凭据下互不影响。')}
          </span>

          {groups.length === 0 ? (
            <div className="opcard-empty">
              <span className="opcard-empty-title">{t('没有可添加的路由')}</span>
              <span className="empty-note">
                {t('所有已知路由都已在派发池中；如需新增模型，请先到「凭据与模型」启用。')}
              </span>
            </div>
          ) : (
            groups.map((group) => (
              <section key={group.credentialId} style={{ display: 'flex', flexDirection: 'column', gap: 'var(--sp-2)' }}>
                <span className="sm-row-title" style={ELLIPSIS} title={group.credentialName}>
                  {group.credentialName}
                </span>
                <div style={CANDIDATE_GRID}>
                  {group.routes.map((route) => {
                    const key = credentialRouteKey(route);
                    const harnessName = engineDisplayName(
                      engines as HarnessEngine[],
                      route.adapterId,
                      route.adapterId,
                    );
                    const nodeLabel = route.nodeName || route.nodeId || t('未绑定节点');
                    const title = [route.modelName, harnessName, nodeLabel, route.unavailableReason ?? '']
                      .filter(Boolean)
                      .join(' · ');
                    return (
                      <label
                        key={key}
                        className="chip clickable"
                        title={title}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 'var(--sp-2)',
                          opacity: route.available ? 1 : 0.55,
                        }}
                      >
                        <input
                          type="radio"
                          name="operator-pool-route"
                          checked={selectedKey === key}
                          disabled={busy}
                          onChange={() => {
                            setSelectedKey(key);
                            setError(null);
                          }}
                        />
                        <span style={{ ...ELLIPSIS, display: 'flex', flexDirection: 'column' }}>
                          <span style={ELLIPSIS} title={route.modelName}>
                            {route.modelName}
                          </span>
                          <span className="empty-note" style={ELLIPSIS} title={`${harnessName} · ${nodeLabel}`}>
                            {harnessName} · {nodeLabel}
                          </span>
                        </span>
                      </label>
                    );
                  })}
                </div>
              </section>
            ))
          )}

          {error && (
            <span className="modal-error" role="alert">
              {error}
            </span>
          )}
        </div>

        <div className="modal-foot">
          <button type="button" className="btn btn-sm" disabled={busy} onClick={onClose}>
            {t('取消')}
          </button>
          <button
            type="button"
            className="btn btn-sm btn-primary"
            disabled={!selected || busy}
            onClick={() => void submit()}
          >
            {busy ? t('加入中…') : t('加入派发池')}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

export default OperatorPoolAddModal;
