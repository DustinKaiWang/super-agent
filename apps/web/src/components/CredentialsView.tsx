import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CredentialNodeStatus, CredentialPublic } from '@super-agent/protocol';
import {
  deleteCredential,
  listCredentialNodeCapabilities,
  listCredentials,
  removeNodeFromCredential,
  reorderCredentials,
  testSavedCredential,
  updateCredential,
} from '../lib/credentials-api.ts';
import { t, useLang } from '../i18n/index.ts';
import { ApiCredentialModal } from './credentials/ApiCredentialModal.tsx';
import { CredentialCard } from './credentials/CredentialCard.tsx';
import { SubscriptionCredentialModal } from './credentials/SubscriptionCredentialModal.tsx';
import {
  PROTOCOL_ORDER,
  enabledProtocolsOf,
  errorText,
  type CardTestStates,
  type TestState,
} from './credentials/credential-ui-helpers.ts';
import './credentials/credentials.css';

export interface CredentialsViewProps {
  onToast: (msg: string) => void;
  /** Fired after any create/update/delete/reorder so parent views can sync. */
  onChanged?: () => void;
  /** Optional: renders a close (×) button in the title bar. */
  onClose?: () => void;
}

export function CredentialsView({ onToast, onChanged, onClose }: CredentialsViewProps) {
  useLang();
  const [credentials, setCredentials] = useState<CredentialPublic[]>([]);
  const [nodes, setNodes] = useState<CredentialNodeStatus[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [removingNodeKey, setRemovingNodeKey] = useState<string | null>(null);
  const [reordering, setReordering] = useState(false);
  const [testStates, setTestStates] = useState<CardTestStates>({});
  const [dragId, setDragId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const [apiEditor, setApiEditor] = useState<{ credential: CredentialPublic | null } | null>(null);
  const [subEditor, setSubEditor] = useState<{ credential: CredentialPublic | null } | null>(null);

  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;
  const nodeMap = useMemo(() => new Map(nodes.map((n) => [n.nodeId, n])), [nodes]);

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const [list, caps] = await Promise.all([
        listCredentials(),
        listCredentialNodeCapabilities().catch(() => [] as CredentialNodeStatus[]),
      ]);
      setCredentials(list);
      setNodes(caps);
      setLoadError(null);
    } catch (err) {
      const msg = errorText(err);
      if (silent) onToastRef.current(msg);
      else setLoadError(msg);
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const notifyChanged = useCallback(() => {
    onChanged?.();
  }, [onChanged]);

  const applyReorder = async (orderedIds: string[]) => {
    if (reordering) return;
    setReordering(true);
    const byId = new Map(credentials.map((c) => [c.id, c]));
    const next = orderedIds.map((id) => byId.get(id)).filter((c): c is CredentialPublic => Boolean(c));
    setCredentials(next);
    try {
      const updated = await reorderCredentials(orderedIds);
      setCredentials(updated.length > 0 ? updated : next);
      notifyChanged();
    } catch (err) {
      onToast(errorText(err));
      void load(true);
    } finally {
      setReordering(false);
    }
  };

  const moveCredential = (index: number, delta: number) => {
    const target = index + delta;
    if (target < 0 || target >= credentials.length || reordering) return;
    const ids = credentials.map((c) => c.id);
    const [moved] = ids.splice(index, 1);
    ids.splice(target, 0, moved);
    void applyReorder(ids);
  };

  const handleDrop = (targetId: string) => {
    if (!dragId || dragId === targetId) {
      setDragId(null);
      setDragOverId(null);
      return;
    }
    const ids = credentials.map((c) => c.id);
    const from = ids.indexOf(dragId);
    const to = ids.indexOf(targetId);
    setDragId(null);
    setDragOverId(null);
    if (from < 0 || to < 0) return;
    ids.splice(from, 1);
    ids.splice(to, 0, dragId);
    void applyReorder(ids);
  };

  const handleToggleEnabled = async (cred: CredentialPublic, enabled: boolean) => {
    setTogglingId(cred.id);
    try {
      const updated = await updateCredential(cred.id, { enabled });
      setCredentials((prev) => prev.map((c) => (c.id === cred.id ? updated : c)));
      notifyChanged();
    } catch (err) {
      onToast(errorText(err));
    } finally {
      setTogglingId(null);
    }
  };

  const handleTestCard = async (cred: CredentialPublic) => {
    const protos = enabledProtocolsOf(cred);
    if (protos.length === 0) return onToast(t('未启用协议端点'));
    setTestingId(cred.id);
    setTestStates((prev) => ({
      ...prev,
      [cred.id]: Object.fromEntries(protos.map((p) => [p, { testing: true }])),
    }));
    try {
      const results = await testSavedCredential(cred.id);
      const nextMap: Record<string, TestState> = {};
      for (const p of protos) nextMap[p] = { ok: false, error: t('未返回测试结果') };
      for (const r of results) {
        if (!PROTOCOL_ORDER.includes(r.protocol)) continue;
        nextMap[r.protocol] = {
          ok: r.ok,
          latencyMs: r.latencyMs,
          ...(r.statusCode !== undefined ? { statusCode: r.statusCode } : {}),
          ...(r.ok ? {} : { error: r.error || t('失败') }),
        };
      }
      setTestStates((prev) => ({ ...prev, [cred.id]: nextMap }));
      void load(true);
      notifyChanged();
    } catch (err) {
      const msg = errorText(err);
      onToast(msg);
      setTestStates((prev) => ({
        ...prev,
        [cred.id]: Object.fromEntries(protos.map((p) => [p, { ok: false, error: msg }])),
      }));
    } finally {
      setTestingId(null);
    }
  };

  const handleDelete = async (cred: CredentialPublic) => {
    setDeletingId(cred.id);
    try {
      await deleteCredential(cred.id);
      setCredentials((prev) => prev.filter((c) => c.id !== cred.id));
      setConfirmDeleteId(null);
      setTestStates((prev) => {
        const next = { ...prev };
        delete next[cred.id];
        return next;
      });
      onToast(t('已删除凭据'));
      notifyChanged();
    } catch (err) {
      onToast(errorText(err));
    } finally {
      setDeletingId(null);
    }
  };

  const handleRemoveNode = async (cred: CredentialPublic, nodeId: string) => {
    setRemovingNodeKey(`${cred.id}:${nodeId}`);
    try {
      const updated = await removeNodeFromCredential(cred.id, nodeId);
      setCredentials((prev) => prev.map((c) => (c.id === cred.id ? updated : c)));
      onToast(t('已移除离线节点绑定'));
      notifyChanged();
    } catch (err) {
      onToast(errorText(err));
    } finally {
      setRemovingNodeKey(null);
    }
  };

  const handleSaved = (saved: CredentialPublic) => {
    setApiEditor(null);
    setSubEditor(null);
    setCredentials((prev) => {
      const exists = prev.some((c) => c.id === saved.id);
      return exists ? prev.map((c) => (c.id === saved.id ? saved : c)) : [...prev, saved];
    });
    onToast(t('凭据已保存'));
    notifyChanged();
    void load(true);
  };

  const subtitle = t('以凭据为唯一顶层单位，统一管理 API 凭据与本机/远端节点订阅；不再区分 SDK/CLI');

  return (
    <div className="cv-view">
      <header className="cv-head">
        <div className="cv-head-text">
          <h1 className="cv-title">{t('凭据与模型')}</h1>
          <p className="cv-sub" title={subtitle}>{subtitle}</p>
        </div>
        <div className="cv-head-actions">
          <button type="button" className="btn btn-primary" onClick={() => setApiEditor({ credential: null })}>{t('+ 新增 API 凭据')}</button>
          <button type="button" className="btn" onClick={() => setSubEditor({ credential: null })}>{t('+ 新增节点订阅')}</button>
          {onClose && <button className="sm-close" title={t('关闭设置 (Esc)')} onClick={onClose}>×</button>}
        </div>
      </header>
      <div className="cv-scroll">
        {loading ? (
          <div className="cv-state">{t('正在加载凭据…')}</div>
        ) : loadError ? (
          <div className="cv-state">
            <span className="cv-error cv-state-error" title={loadError}>{loadError}</span>
            <button type="button" className="btn" onClick={() => void load()}>{t('重试')}</button>
          </div>
        ) : credentials.length === 0 ? (
          <div className="cv-state">
            <div className="cv-empty-title">{t('还没有凭据')}</div>
            <p className="cv-hint">{t('可新增 API 凭据或登记本机/远端节点订阅，统一管理可用模型与生效节点。')}</p>
            <div className="cv-state-actions">
              <button type="button" className="btn btn-primary" onClick={() => setApiEditor({ credential: null })}>{t('+ 新增 API 凭据')}</button>
              <button type="button" className="btn" onClick={() => setSubEditor({ credential: null })}>{t('+ 新增节点订阅')}</button>
            </div>
          </div>
        ) : (
          <div className="cv-list">
            {credentials.map((cred, idx) => (
              <CredentialCard
                key={cred.id}
                credential={cred}
                index={idx}
                total={credentials.length}
                nodeMap={nodeMap}
                testStates={testStates[cred.id]}
                toggling={togglingId === cred.id}
                testing={testingId === cred.id}
                deleting={deletingId === cred.id}
                confirmingDelete={confirmDeleteId === cred.id}
                reordering={reordering}
                removingNodeKey={removingNodeKey}
                isDragging={dragId === cred.id}
                isDragOver={dragOverId === cred.id && Boolean(dragId) && dragId !== cred.id}
                onDragStart={() => setDragId(cred.id)}
                onDragOver={() => { if (dragId && dragOverId !== cred.id) setDragOverId(cred.id); }}
                onDrop={() => handleDrop(cred.id)}
                onDragEnd={() => { setDragId(null); setDragOverId(null); }}
                onMove={(delta) => moveCredential(idx, delta)}
                onToggleEnabled={(enabled) => void handleToggleEnabled(cred, enabled)}
                onTest={() => void handleTestCard(cred)}
                onEdit={() => (cred.kind === 'subscription' ? setSubEditor({ credential: cred }) : setApiEditor({ credential: cred }))}
                onRequestDelete={() => setConfirmDeleteId(cred.id)}
                onConfirmDelete={() => void handleDelete(cred)}
                onCancelDelete={() => setConfirmDeleteId(null)}
                onRemoveNode={(nodeId) => void handleRemoveNode(cred, nodeId)}
              />
            ))}
          </div>
        )}
      </div>
      {apiEditor && (
        <ApiCredentialModal
          key={apiEditor.credential?.id ?? 'new-api'}
          credential={apiEditor.credential}
          nodes={nodes}
          onClose={() => setApiEditor(null)}
          onSaved={handleSaved}
          onToast={onToast}
        />
      )}
      {subEditor && (
        <SubscriptionCredentialModal
          key={subEditor.credential?.id ?? 'new-sub'}
          credential={subEditor.credential}
          nodes={nodes}
          onClose={() => setSubEditor(null)}
          onSaved={handleSaved}
        />
      )}
    </div>
  );
}
