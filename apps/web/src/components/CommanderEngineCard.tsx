import { useCallback, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import type {
  CommanderPoolEntry,
  CredentialPublic,
  HarnessConfig,
  HarnessEngine,
  ModelConfig,
  NodeInfo,
} from '@super-agent/protocol';
import { api } from '../api.ts';
import { t, useLang } from '../i18n/index.ts';
import {
  RoleEngineSelector,
  hydrateRoleSelection,
  type RoleSelectionValue,
} from './RoleEngineSelector.tsx';
import '../styles/commander-engine.css';

/* ============================================================
   CommanderEngineCard (Wave 2-A, exact model pool)

   One single card — **Commander 模型池** — that manages the exact
   `(harnessId, modelId)` entries Commander (per project) and the
   Pelican assistant may pick from:

   - each row is one pool entry (model name + engine · node · SDK/CLI);
   - the entry matching the global default carries the 「默认」 badge,
     every other row offers 「设为默认」;
   - 「移除」 drops a row (the last remaining row is protected, and
     removing the default promotes the first survivor in the same save);
   - 「+ 添加」 opens a modal that reuses `RoleEngineSelector`
     (engine / node / SDK-CLI / probe / model or a custom model id).

   Pure CLI engines (`models: []`, e.g. antigravity) are first-class
   citizens: their model name simply falls back to the model id, so a
   freshly added entry never renders as "暂无可选模型".
   ============================================================ */

export interface CommanderEngineCardProps {
  engines: readonly HarnessEngine[];
  nodes: readonly NodeInfo[];
  credentials: readonly CredentialPublic[];
  harnesses: readonly HarnessConfig[];
  /** Global default engine id (`CommanderConfig.harnessId`). */
  currentHarnessId: string;
  /** Global default model id (`CommanderConfig.modelId`). */
  currentModelId: string;
  /** Exact `(harnessId, modelId)` pool entries (`CommanderConfig.pool`). */
  pool?: readonly CommanderPoolEntry[] | null;
  /** Legacy harness-level pool ids; only kept so old callers still compile. */
  poolHarnessIds?: string[] | null;
  onSaveCommander: (patch: {
    pool?: CommanderPoolEntry[];
    harnessId?: string;
    modelId?: string;
  }) => Promise<void>;
  onAddCustomModel: (
    harnessId: string,
    body: { id: string; name?: string; note: string },
  ) => Promise<void>;
  onOpenCredentialCenter: () => void;
  onHarnessesChanged?: () => void;
  onToast: (msg: string) => void;
}

/** Models a harness marks as ready (`enabled !== false`). */
export function enabledModelsForHarness(
  harness: HarnessConfig | null | undefined,
): ModelConfig[] {
  if (!harness) return [];
  const models = Array.isArray(harness.models) ? harness.models : [];
  return models.filter((entry) => entry.enabled !== false);
}

/**
 * Legacy helper kept exported for older call sites: resolve the effective
 * selectable harness ids for the harness-dimension pool (`null` / empty /
 * stale-only values fall back to every configured harness).
 */
export function effectivePoolHarnessIds(
  harnesses: readonly HarnessConfig[],
  poolHarnessIds?: readonly string[] | null,
): string[] {
  const all = harnesses.map((harness) => harness.id);
  if (!poolHarnessIds || poolHarnessIds.length === 0) return all;
  const allowed = new Set(poolHarnessIds);
  const matched = all.filter((id) => allowed.has(id));
  return matched.length > 0 ? matched : all;
}

/** `(harnessId, modelId)` → stable dedupe key. */
export function poolEntryKey(harnessId: string, modelId: string): string {
  return `${harnessId}::${modelId}`;
}

/** Trimmed, blank-dropped, deduped copy of a pool list (order preserved). */
export function normalizePoolEntries(
  entries: readonly CommanderPoolEntry[] | null | undefined,
): CommanderPoolEntry[] {
  const seen = new Set<string>();
  const out: CommanderPoolEntry[] = [];
  for (const entry of entries ?? []) {
    const harnessId = trimmed(entry?.harnessId);
    const modelId = trimmed(entry?.modelId);
    if (!harnessId || !modelId) continue;
    const key = poolEntryKey(harnessId, modelId);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ harnessId, modelId });
  }
  return out;
}

function trimmed(value: unknown): string {
  return String(value ?? '').trim();
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function modeLabel(_mode: string): string {
  return '';
}

/** Row model rendered by the pool list. */
interface PoolRow {
  key: string;
  harnessId: string;
  modelId: string;
  /** Model display name; falls back to the raw model id (CLI engines). */
  modelName: string;
  engineName: string;
  nodeLabel: string;
  modeText: string;
  metaText: string;
  metaTitle: string;
  available: boolean;
  statusText: string;
  isDefault: boolean;
}

export function CommanderEngineCard({
  engines,
  nodes,
  credentials,
  harnesses,
  currentHarnessId,
  currentModelId,
  pool,
  onSaveCommander,
  onAddCustomModel,
  onOpenCredentialCenter,
  onHarnessesChanged,
  onToast,
}: CommanderEngineCardProps) {
  useLang();

  const engineById = useMemo(() => new Map(engines.map((entry) => [entry.id, entry])), [engines]);
  const harnessById = useMemo(
    () => new Map(harnesses.map((entry) => [entry.id, entry])),
    [harnesses],
  );
  const nodeNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const node of nodes) map.set(node.id, trimmed(node.name) || node.id);
    return map;
  }, [nodes]);

  /** Online local node — preferred host when an SDK engine is ensured. */
  const localOnlineNodeId = useMemo(() => {
    const local = nodes.find(
      (node) => node.kind === 'local' && node.enabled !== false && node.status === 'online',
    );
    return local?.id ?? '';
  }, [nodes]);

  const defaultKey = useMemo(
    () =>
      trimmed(currentHarnessId) && trimmed(currentModelId)
        ? poolEntryKey(trimmed(currentHarnessId), trimmed(currentModelId))
        : '',
    [currentHarnessId, currentModelId],
  );

  const entries = useMemo(() => normalizePoolEntries(pool), [pool]);

  const rows = useMemo<PoolRow[]>(() => {
    return entries.map((entry) => {
      const harness = harnessById.get(entry.harnessId) ?? null;
      const engine = harness ? engineById.get(harness.adapterId) : undefined;
      const engineName = trimmed(engine?.name) || trimmed(harness?.adapterId) || entry.harnessId;
      const boundNode = trimmed(harness?.nodeId);
      const nodeLabel = boundNode ? (nodeNameById.get(boundNode) ?? boundNode) : t('不限节点');
      const modeText = modeLabel(trimmed(harness?.mode) || 'sdk');
      const registered = (Array.isArray(harness?.models) ? harness!.models : []).find(
        (model) => trimmed(model?.id) === entry.modelId,
      );
      // CLI engines keep `models: []` — the model id itself is the readable name.
      const modelName = trimmed(registered?.name) || entry.modelId;
      const disabled = harness?.enabled === false;
      const unavailable = harness?.availability === 'unavailable';
      const available = !!harness && !disabled && !unavailable;
      const statusText = !harness
        ? t('引擎缺失')
        : disabled
          ? t('已停用')
          : unavailable
            ? trimmed(harness.unavailableReason) || t('不可用')
            : t('可用');
      const metaText = `${engineName} · ${nodeLabel}`;
      return {
        key: poolEntryKey(entry.harnessId, entry.modelId),
        harnessId: entry.harnessId,
        modelId: entry.modelId,
        modelName,
        engineName,
        nodeLabel,
        modeText,
        metaText,
        metaTitle: `${modelName} · ${entry.modelId} · ${metaText} · ${statusText}`,
        available,
        statusText,
        isDefault: poolEntryKey(entry.harnessId, entry.modelId) === defaultKey,
      };
    });
  }, [entries, harnessById, engineById, nodeNameById, defaultKey, t]);

  /* ---------- Pool mutations (default / remove) ---------- */

  const [poolBusy, setPoolBusy] = useState(false);
  const [poolError, setPoolError] = useState<string | null>(null);
  const [poolNote, setPoolNote] = useState<string | null>(null);

  const setAsDefault = useCallback(
    async (row: PoolRow) => {
      if (poolBusy) return;
      setPoolBusy(true);
      setPoolError(null);
      setPoolNote(null);
      try {
        await onSaveCommander({ harnessId: row.harnessId, modelId: row.modelId });
        setPoolNote(t('已设为默认'));
      } catch (err) {
        setPoolError(errorText(err));
      } finally {
        setPoolBusy(false);
      }
    },
    [poolBusy, onSaveCommander, t],
  );

  const removeEntry = useCallback(
    async (row: PoolRow) => {
      if (poolBusy) return;
      if (entries.length <= 1) {
        setPoolError(t('至少保留一个模型在池子中'));
        return;
      }
      const nextPool = entries.filter(
        (entry) => poolEntryKey(entry.harnessId, entry.modelId) !== row.key,
      );
      if (nextPool.length === 0) return;
      setPoolBusy(true);
      setPoolError(null);
      setPoolNote(null);
      try {
        if (row.isDefault) {
          // Removing the global default: promote the first survivor in the same save.
          const promoted = nextPool[0];
          await onSaveCommander({
            pool: nextPool,
            harnessId: promoted.harnessId,
            modelId: promoted.modelId,
          });
          setPoolNote(t('已移除并切换默认模型'));
        } else {
          await onSaveCommander({ pool: nextPool });
          setPoolNote(t('已从池子移除'));
        }
      } catch (err) {
        setPoolError(errorText(err));
      } finally {
        setPoolBusy(false);
      }
    },
    [poolBusy, entries, onSaveCommander, t],
  );

  /* ---------- Add-to-pool modal ---------- */

  const [modalOpen, setModalOpen] = useState(false);
  const [draft, setDraft] = useState<RoleSelectionValue>({
    adapterId: '',
    mode: 'sdk',
    nodeId: '',
    credentialId: null,
    modelId: '',
    cliPath: '',
  });
  const [customModelId, setCustomModelId] = useState('');
  const [addBusy, setAddBusy] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);

  /** Seed the modal from the global default selection so it opens on something sane. */
  const seedSelection = useMemo<RoleSelectionValue>(() => {
    const harness = harnessById.get(trimmed(currentHarnessId)) ?? null;
    const hydrated = hydrateRoleSelection({
      selection: {
        adapterId: harness?.adapterId ?? '',
        mode: harness?.mode ?? 'sdk',
        nodeId: harness?.nodeId ?? '',
        credentialId: harness?.preferredCredentialId ?? null,
        modelId: trimmed(currentModelId),
        cliPath: harness?.cliPath ?? '',
      },
      engines,
      nodes,
      credentials,
      harnesses,
      localOnly: true,
    });
    return {
      adapterId: hydrated.adapterId,
      mode: hydrated.mode,
      nodeId: hydrated.nodeId,
      credentialId: hydrated.credentialId,
      modelId: hydrated.modelId,
      cliPath: hydrated.cliPath,
    };
  }, [harnessById, currentHarnessId, currentModelId, engines, nodes, credentials, harnesses]);

  const openAddModal = useCallback(() => {
    setDraft(seedSelection);
    setCustomModelId('');
    setAddError(null);
    setModalOpen(true);
  }, [seedSelection]);

  const closeAddModal = useCallback(() => {
    if (addBusy) return;
    setModalOpen(false);
  }, [addBusy]);

  useEffect(() => {
    if (!modalOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || addBusy) return;
      setModalOpen(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [modalOpen, addBusy]);

  const buildEnsureInput = useCallback(() => {
    const mode = draft.mode;
    return {
      adapterId: trimmed(draft.adapterId),
      mode,
      nodeId: mode === 'cli' ? draft.nodeId : localOnlineNodeId || draft.nodeId || undefined,
      credentialId: mode === 'sdk' ? draft.credentialId : undefined,
      cliPath: mode === 'cli' && trimmed(draft.cliPath) ? trimmed(draft.cliPath) : undefined,
    };
  }, [draft, localOnlineNodeId]);

  const pendingModelId = trimmed(customModelId) || trimmed(draft.modelId);
  const harnessResolvable =
    trimmed(draft.adapterId).length > 0 && (draft.mode === 'sdk' || trimmed(draft.nodeId).length > 0);
  const canAddToPool = harnessResolvable && pendingModelId.length > 0 && !addBusy;

  /**
   * Add the currently selected (engine, model) to the pool.
   * Ensures the harness exists, registers the model when the harness does not
   * know it yet (CLI engines, custom ids), then persists the appended pool.
   */
  const addToPool = async () => {
    if (!canAddToPool) return;
    const adapterId = trimmed(draft.adapterId);
    const mode = draft.mode;
    const modelId = pendingModelId;
    setAddBusy(true);
    setAddError(null);
    try {
      // 1. Resolve (or create) the harness this selection points at.
      let harness = harnesses.find(
        (entry) =>
          entry.adapterId === adapterId &&
          (entry.mode ?? 'sdk') === mode &&
          (mode === 'sdk' || trimmed(entry.nodeId) === trimmed(draft.nodeId)),
      );
      let harnessId = harness?.id ?? '';
      if (!harnessId) {
        const ensured = await api.ensureEngine(buildEnsureInput());
        harnessId = ensured.harnessId;
        harness = ensured.harness ?? harness;
        onHarnessesChanged?.();
      }

      // 2. Register the model on the harness when an SDK harness does not know
      //    it yet. CLI engines ship `models: []` (or a probed list we must not
      //    mutate) and the exact pool entry already stores `modelId`, so a
      //    failed / skipped registration must never block the pool write.
      const known = (Array.isArray(harness?.models) ? harness!.models : []).some(
        (entry) => trimmed(entry?.id) === modelId,
      );
      if (mode !== 'cli' && !known) {
        try {
          await onAddCustomModel(harnessId, { id: modelId, name: modelId, note: '' });
          onHarnessesChanged?.();
        } catch {
          /* best-effort: the pool entry itself is self-sufficient */
        }
      }

      // 3. Dedupe, then persist the appended pool.
      const key = poolEntryKey(harnessId, modelId);
      const current = normalizePoolEntries(pool);
      if (current.some((entry) => poolEntryKey(entry.harnessId, entry.modelId) === key)) {
        setAddError(t('该模型已在池子中'));
        return;
      }
      await onSaveCommander({ pool: [...current, { harnessId, modelId }] });
      setModalOpen(false);
      setPoolError(null);
      setPoolNote(t('已添加到池子'));
      onToast(t('已添加 {model} 到 Commander 模型池', { model: modelId }));
    } catch (err) {
      setAddError(errorText(err));
    } finally {
      setAddBusy(false);
    }
  };

  const handleOpenCredentialCenter = useCallback(() => {
    if (addBusy) return;
    setModalOpen(false);
    onOpenCredentialCenter();
  }, [addBusy, onOpenCredentialCenter]);

  return (
    <section className="cec-root" data-commander-engine-card="">
      <div className="cec-head">
        <div className="cec-head-text">
          <span className="cec-title">{t('Commander 模型池')}</span>
          <span className="cec-sub">
            {t(
              '维护可供 Commander 与鹈鹕选用的模型；标为「默认」的项为全局默认，每个项目和鹈鹕可在对话顶栏独立更改。',
            )}
          </span>
        </div>
        <div className="cec-head-actions">
          <button
            type="button"
            className="cec-btn cec-btn-primary"
            data-commander-pool-add=""
            disabled={poolBusy}
            onClick={openAddModal}
            title={t('添加引擎与模型到 Commander 模型池')}
          >
            {t('+ 添加')}
          </button>
        </div>
      </div>

      {rows.length === 0 ? (
        <div className="cec-empty">
          {t('模型池为空，点击右上角「+ 添加」选择引擎与模型。')}
        </div>
      ) : (
        <ul className="cec-pool" data-commander-pool-list="">
          {rows.map((row) => (
            <li
              key={row.key}
              className={[
                'cec-pool-row',
                row.isDefault ? 'is-default' : '',
                row.available ? '' : 'is-unavailable',
              ]
                .filter(Boolean)
                .join(' ')}
              data-commander-pool-row={row.key}
            >
              <div className="cec-pool-main">
                <span className="cec-pool-name" title={row.metaTitle}>
                  {row.modelName}
                </span>
                <span className="cec-pool-meta" title={`${row.metaTitle}`}>
                  <span
                    className={`cec-dot ${row.available ? 'is-ok' : 'is-off'}`}
                    aria-label={row.statusText}
                    title={row.statusText}
                  />
                  <span className="cec-pool-meta-text">{row.metaText}</span>
                </span>
              </div>
              <div className="cec-pool-actions">
                {row.isDefault ? (
                  <span className="cec-badge cec-badge-default">{t('默认')}</span>
                ) : (
                  <button
                    type="button"
                    className="cec-btn cec-btn-ghost"
                    disabled={poolBusy}
                    onClick={() => void setAsDefault(row)}
                    title={t('设为全局默认模型')}
                  >
                    {t('设为默认')}
                  </button>
                )}
                <button
                  type="button"
                  className="cec-btn cec-btn-ghost cec-btn-danger"
                  disabled={poolBusy || rows.length <= 1}
                  onClick={() => void removeEntry(row)}
                  title={
                    rows.length <= 1
                      ? t('至少保留一个模型在池子中')
                      : t('从池子移除 {name}', { name: row.modelName })
                  }
                >
                  {t('移除')}
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}

      {(poolError || poolNote || poolBusy) && (
        <div className="cec-status-row">
          {poolError && (
            <span className="cec-error" role="alert" title={poolError}>
              {poolError}
            </span>
          )}
          {poolBusy && <span className="cec-note">{t('保存中…')}</span>}
          {!poolBusy && !poolError && poolNote && (
            <span className="cec-note" role="status">
              {poolNote}
            </span>
          )}
        </div>
      )}

      {/* ---------- Add-to-pool modal ---------- */}
      {modalOpen &&
        createPortal(
          <div className="cec-modal-backdrop" onClick={closeAddModal}>
            <div
              className="cec-modal-panel"
              role="dialog"
              aria-modal="true"
              aria-label={t('添加模型到池子')}
              onClick={(event) => event.stopPropagation()}
            >
              <div className="cec-modal-head">
                <div className="cec-modal-head-text">
                  <span className="cec-modal-title">{t('添加模型到池子')}</span>
                  <span className="cec-modal-sub">
                    {t('选择引擎、节点与 SDK/CLI，探测 CLI 并拉取模型，或直接填写自定义模型 ID。')}
                  </span>
                </div>
                <button
                  type="button"
                  className="cec-modal-close"
                  aria-label={t('关闭')}
                  disabled={addBusy}
                  onClick={closeAddModal}
                >
                  ×
                </button>
              </div>

              <div className="cec-modal-body">
                <RoleEngineSelector
                  value={draft}
                  engines={engines}
                  nodes={nodes}
                  credentials={credentials}
                  harnesses={harnesses}
                  localOnly
                  onChange={(next) => {
                    setDraft(next);
                    setAddError(null);
                  }}
                  onOpenCredentialCenter={handleOpenCredentialCenter}
                  disabled={addBusy}
                />

                <div className="cec-custom-box">
                  <span className="cec-custom-title">{t('自定义模型 ID')}</span>
                  <label className="cec-field">
                    <span className="cec-field-label">
                      {t('填写后优先于上方所选模型；探测不到模型时可直接填这里')}
                    </span>
                    <input
                      className="cec-input"
                      type="text"
                      data-commander-pool-custom-model=""
                      value={customModelId}
                      disabled={addBusy}
                      placeholder={trimmed(draft.modelId) || 'e.g. gemini-4-neon-high'}
                      onChange={(event) => {
                        setCustomModelId(event.target.value);
                        setAddError(null);
                      }}
                    />
                  </label>
                  <span className="cec-custom-hint" title={pendingModelId}>
                    {pendingModelId
                      ? t('将入池的模型：{model}', { model: pendingModelId })
                      : t('尚未选择模型，也未填写自定义模型 ID')}
                  </span>
                </div>

                {addError && (
                  <div className="cec-error" role="alert" title={addError}>
                    {addError}
                  </div>
                )}
              </div>

              <div className="cec-modal-foot">
                <span className="cec-modal-foot-note">
                  {t('仅把该模型加入池子，不会修改已有项目或鹈鹕助理当前正在使用的模型。')}
                </span>
                <div className="cec-modal-foot-actions">
                  <button
                    type="button"
                    className="cec-btn"
                    disabled={addBusy}
                    onClick={closeAddModal}
                  >
                    {t('取消')}
                  </button>
                  <button
                    type="button"
                    className="cec-btn cec-btn-primary"
                    data-commander-pool-confirm=""
                    disabled={!canAddToPool}
                    onClick={() => void addToPool()}
                  >
                    {addBusy ? t('添加中…') : t('添加到池子')}
                  </button>
                </div>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </section>
  );
}

export default CommanderEngineCard;
