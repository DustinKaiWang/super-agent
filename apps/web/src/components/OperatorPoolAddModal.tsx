import { useCallback, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import type { CredentialPublic, HarnessConfig, HarnessEngine, NodeInfo } from '@super-agent/protocol';
import { api } from '../api.ts';
import { t, useLang } from '../i18n/index.ts';
import {
  RoleEngineSelector,
  type RoleSelectionValue,
} from './RoleEngineSelector.tsx';
import './role-config-cards.css';

/* ============================================================
   OperatorPoolAddModal (Wave 2B-1)

   Direct-selection modal mounted by the SettingsView Operator tab
   ("+ 添加 Operator 模型"). Picks engine × mode × credential/model
   (or CLI node) through `RoleEngineSelector`, then admits the model
   into the global Operator pool by enabling it on every ensured
   harness row.

   Flow per target node: `POST /api/engines/ensure` → make sure the
   model exists on that harness (add as custom model when missing) →
   `onUpdateModel(harnessId, modelId, { enabled: true })`.
   ============================================================ */

export interface OperatorPoolAddModalProps {
  open: boolean;
  engines: readonly HarnessEngine[];
  nodes: readonly NodeInfo[];
  credentials: readonly CredentialPublic[];
  harnesses: readonly HarnessConfig[];
  poolCount: number;
  onAddCustomModel: (harnessId: string, body: { id: string; name?: string; note: string }) => Promise<void>;
  onUpdateModel: (
    harnessId: string,
    modelId: string,
    patch: { enabled?: boolean },
  ) => Promise<void>;
  onOpenCredentialCenter: () => void;
  onHarnessesChanged?: () => void;
  onToast: (msg: string) => void;
  onClose: () => void;
}

type NodeScope = 'all' | 'current';

const EMPTY_DRAFT: RoleSelectionValue = {
  adapterId: '',
  mode: 'sdk',
  nodeId: '',
  credentialId: null,
  modelId: '',
  cliPath: '',
};

function trimmed(value: unknown): string {
  return String(value ?? '').trim();
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Nodes an SDK "all online" admission should fan out to. */
function resolveTargetNodes(nodes: readonly NodeInfo[]): string[] {
  const enabled = nodes.filter((node) => node.enabled !== false);
  const online = enabled.filter((node) => node.status === 'online');
  const source = online.length > 0 ? online : enabled;
  return source.map((node) => node.id);
}

export function OperatorPoolAddModal({
  open,
  engines,
  nodes,
  credentials,
  harnesses,
  poolCount,
  onAddCustomModel,
  onUpdateModel,
  onOpenCredentialCenter,
  onHarnessesChanged,
  onToast,
  onClose,
}: OperatorPoolAddModalProps) {
  useLang();

  const [draft, setDraft] = useState<RoleSelectionValue>(EMPTY_DRAFT);
  const [scope, setScope] = useState<NodeScope>('all');
  const [scopeNodeId, setScopeNodeId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectableNodes = useMemo(
    () => nodes.filter((node) => node.enabled !== false),
    [nodes],
  );

  // Reset the draft each time the modal opens so a previous attempt never leaks.
  useEffect(() => {
    if (!open) return;
    setDraft(EMPTY_DRAFT);
    setScope('all');
    setScopeNodeId('');
    setBusy(false);
    setError(null);
  }, [open]);

  // Keep the "仅当前节点" picker pointing at a live node.
  useEffect(() => {
    if (scope !== 'current') return;
    if (scopeNodeId && selectableNodes.some((node) => node.id === scopeNodeId)) return;
    const fallback =
      selectableNodes.find((node) => node.status === 'online') ?? selectableNodes[0] ?? null;
    setScopeNodeId(fallback ? fallback.id : '');
  }, [scope, scopeNodeId, selectableNodes]);

  const close = useCallback(() => {
    if (busy) return;
    onClose();
  }, [busy, onClose]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, close]);

  const handleOpenCredentialCenter = useCallback(() => {
    onClose();
    onOpenCredentialCenter();
  }, [onClose, onOpenCredentialCenter]);

  const allTargetNodes = useMemo(() => resolveTargetNodes(nodes), [nodes]);

  if (!open) return null;

  const modelId = trimmed(draft.modelId);
  const adapterId = trimmed(draft.adapterId);
  const cliNodeId = trimmed(draft.nodeId);
  const canSubmit =
    !busy &&
    adapterId.length > 0 &&
    modelId.length > 0 &&
    (draft.mode === 'sdk' ? true : cliNodeId.length > 0);

  /** Ensure the harness carries `modelId`, adding it as a custom model if needed. */
  const ensureModelOnHarness = async (harnessId: string, harness: HarnessConfig) => {
    const models = Array.isArray(harness.models) ? harness.models : [];
    if (models.some((entry) => trimmed(entry.id) === modelId)) return;
    await onAddCustomModel(harnessId, { id: modelId, name: modelId, note: '' });
  };

  const admit = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    try {
      const targets =
        draft.mode === 'sdk'
          ? scope === 'current'
            ? [scopeNodeId || trimmed(draft.nodeId)]
            : allTargetNodes
          : [cliNodeId];

      const nodeIds = targets.filter((id) => id.length > 0);
      if (nodeIds.length === 0) {
        throw new Error(t('没有可用的执行节点'));
      }

      let admitted = 0;
      for (const nodeId of nodeIds) {
        const ensured =
          draft.mode === 'sdk'
            ? await api.ensureEngine({
                adapterId,
                mode: 'sdk',
                nodeId,
                credentialId: draft.credentialId,
              })
            : await api.ensureEngine({
                adapterId,
                mode: 'cli',
                nodeId,
                cliPath: trimmed(draft.cliPath) || undefined,
              });
        await ensureModelOnHarness(ensured.harnessId, ensured.harness);
        await onUpdateModel(ensured.harnessId, modelId, { enabled: true });
        admitted += 1;
      }

      onHarnessesChanged?.();
      onToast(
        admitted > 1
          ? t('已将 {model} 加入 Operator 池（{n} 个节点）', { model: modelId, n: admitted })
          : t('已将 {model} 加入 Operator 池', { model: modelId }),
      );
      onClose();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const scopeCount = scope === 'current' ? 1 : allTargetNodes.length;
  const scopeHint =
    scopeCount > 1
      ? t('将覆盖 {n} 个节点', { n: scopeCount })
      : t('将覆盖 1 个节点');

  return createPortal(
    <div className="opam-backdrop" onClick={close}>
      <div
        className="opam-panel"
        role="dialog"
        aria-modal="true"
        aria-label={t('添加 Operator 模型')}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="opam-head">
          <div className="opam-head-text">
            <span className="opam-title">{t('添加 Operator 模型')}</span>
            <span className="opam-sub" title={`${poolCount}`}>
              {t('当前 Operator 池共 {n} 个模型', { n: poolCount })}
            </span>
          </div>
          <button
            type="button"
            className="opam-close"
            aria-label={t('关闭')}
            disabled={busy}
            onClick={close}
          >
            ✕
          </button>
        </div>

        <div className="opam-body">
          <RoleEngineSelector
            value={draft}
            engines={engines}
            nodes={nodes}
            credentials={credentials}
            harnesses={harnesses}
            onChange={(next) => {
              setDraft(next);
              setError(null);
            }}
            onOpenCredentialCenter={handleOpenCredentialCenter}
            disabled={busy}
          />

          {draft.mode === 'sdk' && (
            <div className="opam-scope">
              <span className="opam-scope-label">{t('生效节点范围')}</span>
              <div className="opam-seg" role="group" aria-label={t('生效节点范围')}>
                <button
                  type="button"
                  className={`opam-seg-btn${scope === 'all' ? ' active' : ''}`}
                  aria-pressed={scope === 'all'}
                  disabled={busy}
                  onClick={() => setScope('all')}
                >
                  {t('全部在线节点（推荐）')}
                </button>
                <button
                  type="button"
                  className={`opam-seg-btn${scope === 'current' ? ' active' : ''}`}
                  aria-pressed={scope === 'current'}
                  disabled={busy || selectableNodes.length === 0}
                  onClick={() => setScope('current')}
                >
                  {t('仅当前节点')}
                </button>
              </div>

              {scope === 'current' && (
                <label className="opam-field">
                  <span className="opam-label">{t('执行节点')}</span>
                  <select
                    className="opam-select"
                    value={scopeNodeId}
                    disabled={busy || selectableNodes.length === 0}
                    onChange={(event) => setScopeNodeId(event.target.value)}
                  >
                    {selectableNodes.length === 0 && <option value="">{t('暂无可用节点')}</option>}
                    {selectableNodes.map((node) => (
                      <option key={node.id} value={node.id}>
                        {node.name || node.id}
                        {node.status === 'online' ? '' : t('（离线）')}
                      </option>
                    ))}
                  </select>
                </label>
              )}

              <span className="opam-scope-hint">{scopeHint}</span>
            </div>
          )}
        </div>

        <div className="opam-foot">
          {error && (
            <span className="opam-error" role="alert" title={error}>
              {error}
            </span>
          )}
          <button type="button" className="opam-btn" disabled={busy} onClick={close}>
            {t('取消')}
          </button>
          <button
            type="button"
            className="opam-btn opam-btn-primary"
            disabled={!canSubmit}
            onClick={() => void admit()}
          >
            {busy ? t('加入中…') : t('加入 Operator 池')}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

export default OperatorPoolAddModal;
