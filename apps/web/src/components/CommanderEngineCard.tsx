import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type {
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
   CommanderEngineCard (Wave 2-A)

   Two clearly separated concerns:
   A. Commander 可选池 — which configured harnesses project
      Commanders and the Pelican assistant may select. Probe / CLI /
      custom-model maintenance lives behind an independent modal.
   B. 新项目默认引擎 — initial default for newly created projects only.
      It never rewrites existing projects or the Pelican assistant.
   ============================================================ */

export interface CommanderEngineCardProps {
  engines: readonly HarnessEngine[];
  nodes: readonly NodeInfo[];
  credentials: readonly CredentialPublic[];
  harnesses: readonly HarnessConfig[];
  currentHarnessId: string;
  currentModelId: string;
  /** `null` / undefined = every configured harness is in the pool. */
  poolHarnessIds?: string[] | null;
  onSaveCommander: (patch: {
    harnessId?: string;
    modelId?: string;
    poolHarnessIds?: string[] | null;
  }) => Promise<void>;
  onAddCustomModel: (harnessId: string, body: { id: string; name?: string; note: string }) => Promise<void>;
  onOpenCredentialCenter: () => void;
  onHarnessesChanged?: () => void;
  onToast: (msg: string) => void;
}

/**
 * Resolve the effective selectable harness ids: `null` / empty / stale-only
 * values fall back to every configured harness so a pool is never empty.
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

/** Models a harness marks as ready (`enabled !== false`). */
export function enabledModelsForHarness(
  harness: HarnessConfig | null | undefined,
): ModelConfig[] {
  if (!harness) return [];
  const models = Array.isArray(harness.models) ? harness.models : [];
  return models.filter((entry) => entry.enabled !== false);
}

function trimmed(value: unknown): string {
  return String(value ?? '').trim();
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function modeLabel(mode: string): string {
  return mode === 'cli' ? 'CLI' : 'SDK';
}

export function CommanderEngineCard({
  engines,
  nodes,
  credentials,
  harnesses,
  currentHarnessId,
  currentModelId,
  poolHarnessIds,
  onSaveCommander,
  onAddCustomModel,
  onOpenCredentialCenter,
  onHarnessesChanged,
  onToast,
}: CommanderEngineCardProps) {
  useLang();

  const engineById = useMemo(
    () => new Map(engines.map((entry) => [entry.id, entry])),
    [engines],
  );
  const nodeNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const node of nodes) map.set(node.id, trimmed(node.name) || node.id);
    return map;
  }, [nodes]);

  const currentHarness = useMemo(
    () => harnesses.find((entry) => entry.id === currentHarnessId) ?? null,
    [harnesses, currentHarnessId],
  );

  /** Online local node — preferred host when an SDK engine is ensured. */
  const localOnlineNodeId = useMemo(() => {
    const local = nodes.find(
      (node) => node.kind === 'local' && node.enabled !== false && node.status === 'online',
    );
    return local?.id ?? '';
  }, [nodes]);

  const currentSelection = useMemo<RoleSelectionValue>(() => {
    const hydrated = hydrateRoleSelection({
      selection: {
        adapterId: currentHarness?.adapterId ?? '',
        mode: currentHarness?.mode ?? 'sdk',
        nodeId: currentHarness?.nodeId ?? '',
        credentialId: currentHarness?.preferredCredentialId ?? null,
        modelId: trimmed(currentModelId),
        cliPath: currentHarness?.cliPath ?? '',
      },
      engines,
      nodes,
      credentials,
      harnesses,
    });
    return {
      adapterId: hydrated.adapterId,
      mode: hydrated.mode,
      nodeId: hydrated.nodeId,
      credentialId: hydrated.credentialId,
      modelId: hydrated.modelId,
      cliPath: hydrated.cliPath,
    };
  }, [currentHarness, currentModelId, engines, nodes, credentials, harnesses]);

  /* ---------- Block A: selectable pool ---------- */

  const effectivePoolIds = useMemo(
    () => effectivePoolHarnessIds(harnesses, poolHarnessIds),
    [harnesses, poolHarnessIds],
  );
  const poolIdSet = useMemo(() => new Set(effectivePoolIds), [effectivePoolIds]);
  const poolHarnesses = useMemo(
    () => harnesses.filter((harness) => poolIdSet.has(harness.id)),
    [harnesses, poolIdSet],
  );

  const [poolSaving, setPoolSaving] = useState(false);
  const [poolHint, setPoolHint] = useState<string | null>(null);
  const [poolError, setPoolError] = useState<string | null>(null);
  const [poolSaved, setPoolSaved] = useState(false);

  const togglePoolHarness = useCallback(
    async (harnessId: string) => {
      if (poolSaving) return;
      const selected = new Set(effectivePoolIds);
      if (selected.has(harnessId)) {
        if (selected.size <= 1) {
          setPoolHint(t('至少保留一个引擎在可选池中'));
          setPoolSaved(false);
          return;
        }
        selected.delete(harnessId);
      } else {
        selected.add(harnessId);
      }

      const nextIds = harnesses
        .map((harness) => harness.id)
        .filter((id) => selected.has(id));
      // Everything selected normalizes to `null` (unrestricted).
      const normalized = nextIds.length === harnesses.length ? null : nextIds;

      setPoolHint(null);
      setPoolError(null);
      setPoolSaved(false);
      setPoolSaving(true);
      try {
        await onSaveCommander({ poolHarnessIds: normalized });
        setPoolSaved(true);
      } catch (err) {
        setPoolError(errorText(err));
      } finally {
        setPoolSaving(false);
      }
    },
    [effectivePoolIds, harnesses, onSaveCommander, poolSaving, t],
  );

  /* ---------- Block B: new-project default ---------- */

  const [defaultHarnessId, setDefaultHarnessId] = useState(currentHarnessId);
  const [defaultModelId, setDefaultModelId] = useState(currentModelId);
  const [defaultSaving, setDefaultSaving] = useState(false);
  const [defaultError, setDefaultError] = useState<string | null>(null);
  const [defaultSaved, setDefaultSaved] = useState(false);

  // Follow the persisted default when it changes (initial load / external save).
  const persistedKeyRef = useRef(`${currentHarnessId}::${currentModelId}`);
  useEffect(() => {
    const key = `${currentHarnessId}::${currentModelId}`;
    if (persistedKeyRef.current === key) return;
    if (!currentHarnessId) return;
    const harness = harnesses.find((entry) => entry.id === currentHarnessId);
    if (!harness || !poolIdSet.has(harness.id)) return;
    persistedKeyRef.current = key;
    setDefaultHarnessId(harness.id);
    const models = enabledModelsForHarness(harness);
    const nextModel =
      models.find((entry) => entry.id === currentModelId)?.id ?? models[0]?.id ?? '';
    setDefaultModelId(nextModel);
  }, [currentHarnessId, currentModelId, harnesses, poolIdSet]);

  // Keep both dropdowns pointing at values that exist in the current pool.
  useEffect(() => {
    if (poolHarnesses.length === 0) {
      if (defaultHarnessId) setDefaultHarnessId('');
      if (defaultModelId) setDefaultModelId('');
      return;
    }
    const selected =
      poolHarnesses.find((entry) => entry.id === defaultHarnessId) ?? poolHarnesses[0];
    if (selected.id !== defaultHarnessId) setDefaultHarnessId(selected.id);
    const models = enabledModelsForHarness(selected);
    if (!models.some((entry) => entry.id === defaultModelId)) {
      setDefaultModelId(models[0]?.id ?? '');
    }
  }, [poolHarnesses, defaultHarnessId, defaultModelId]);

  const defaultHarness = useMemo(
    () => poolHarnesses.find((entry) => entry.id === defaultHarnessId) ?? poolHarnesses[0] ?? null,
    [poolHarnesses, defaultHarnessId],
  );
  const defaultModels = useMemo(() => enabledModelsForHarness(defaultHarness), [defaultHarness]);

  const defaultDirty =
    !!defaultHarness &&
    !!defaultModelId &&
    (defaultHarness.id !== currentHarnessId || defaultModelId !== currentModelId);

  const harnessNodeLabel = useCallback(
    (harness: HarnessConfig): string => {
      const bound = trimmed(harness.nodeId);
      if (!bound) return t('不限节点');
      return nodeNameById.get(bound) ?? bound;
    },
    [nodeNameById, t],
  );

  const harnessOptionLabel = useCallback(
    (harness: HarnessConfig): string => {
      const engineName = engineById.get(harness.adapterId)?.name || harness.adapterId;
      const base =
        trimmed(harness.name) || `${engineName} · ${modeLabel(harness.mode)}`;
      if (harness.mode !== 'cli') return base;
      return `${base} · ${harnessNodeLabel(harness)}`;
    },
    [engineById, harnessNodeLabel],
  );

  const handleDefaultHarnessChange = (nextId: string) => {
    const next = poolHarnesses.find((entry) => entry.id === nextId) ?? null;
    setDefaultHarnessId(next?.id ?? '');
    const models = enabledModelsForHarness(next);
    setDefaultModelId(models[0]?.id ?? '');
    setDefaultError(null);
    setDefaultSaved(false);
  };

  const saveDefault = async () => {
    if (!defaultHarness || !defaultModelId || defaultSaving) return;
    setDefaultSaving(true);
    setDefaultError(null);
    setDefaultSaved(false);
    try {
      await onSaveCommander({ harnessId: defaultHarness.id, modelId: defaultModelId });
      setDefaultSaved(true);
      onToast(t('已保存新项目默认引擎'));
    } catch (err) {
      setDefaultError(errorText(err));
    } finally {
      setDefaultSaving(false);
    }
  };

  /* ---------- Engine configuration modal ---------- */

  const [modalOpen, setModalOpen] = useState(false);
  const [draft, setDraft] = useState<RoleSelectionValue>(currentSelection);
  const [configBusy, setConfigBusy] = useState(false);
  const [configError, setConfigError] = useState<string | null>(null);
  const [customModelId, setCustomModelId] = useState('');
  const [customModelName, setCustomModelName] = useState('');
  const [customNote, setCustomNote] = useState('');
  const [customBusy, setCustomBusy] = useState(false);
  const [customError, setCustomError] = useState<string | null>(null);

  const openConfigModal = useCallback(() => {
    setDraft(currentSelection);
    setConfigError(null);
    setCustomError(null);
    setCustomModelId('');
    setCustomModelName('');
    setCustomNote('');
    setModalOpen(true);
  }, [currentSelection]);

  const closeConfigModal = useCallback(() => {
    if (configBusy || customBusy) return;
    setModalOpen(false);
  }, [configBusy, customBusy]);

  useEffect(() => {
    if (!modalOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (configBusy || customBusy) return;
      setModalOpen(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [modalOpen, configBusy, customBusy]);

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

  const canSaveEngine =
    trimmed(draft.adapterId).length > 0 && (draft.mode === 'sdk' || trimmed(draft.nodeId).length > 0);

  const saveEngineConfig = async () => {
    if (!canSaveEngine || configBusy || customBusy) return;
    setConfigBusy(true);
    setConfigError(null);
    try {
      const ensured = await api.ensureEngine(buildEnsureInput());
      const modelId = trimmed(draft.modelId);
      if (draft.mode === 'cli' && modelId) {
        const existing = Array.isArray(ensured.harness.models) ? ensured.harness.models : [];
        if (!existing.some((entry) => trimmed(entry.id) === modelId)) {
          try {
            await onAddCustomModel(ensured.harnessId, { id: modelId, name: modelId, note: '' });
          } catch {
            /* best-effort: a failed custom-model registration never blocks ensure */
          }
        }
      }
      onHarnessesChanged?.();
      onToast(t('引擎配置已保存'));
      setModalOpen(false);
    } catch (err) {
      setConfigError(errorText(err));
    } finally {
      setConfigBusy(false);
    }
  };

  const addCustomModel = async () => {
    const modelId = trimmed(customModelId);
    const adapterId = trimmed(draft.adapterId);
    if (!modelId || !adapterId || customBusy || configBusy) return;
    setCustomBusy(true);
    setCustomError(null);
    try {
      let harnessId =
        harnesses.find(
          (entry) =>
            entry.adapterId === adapterId &&
            (entry.mode ?? 'sdk') === draft.mode &&
            (draft.mode === 'sdk' || trimmed(entry.nodeId) === trimmed(draft.nodeId)),
        )?.id ?? '';
      if (!harnessId) {
        const ensured = await api.ensureEngine(buildEnsureInput());
        harnessId = ensured.harnessId;
      }
      await onAddCustomModel(harnessId, {
        id: modelId,
        name: trimmed(customModelName) || modelId,
        note: trimmed(customNote),
      });
      onHarnessesChanged?.();
      setDraft((prev) => ({ ...prev, modelId }));
      setCustomModelId('');
      setCustomModelName('');
      setCustomNote('');
      onToast(t('已添加自定义模型 {model}', { model: modelId }));
    } catch (err) {
      setCustomError(errorText(err));
    } finally {
      setCustomBusy(false);
    }
  };

  const handleOpenCredentialCenter = useCallback(() => {
    if (configBusy || customBusy) return;
    setModalOpen(false);
    onOpenCredentialCenter();
  }, [configBusy, customBusy, onOpenCredentialCenter]);

  return (
    <section className="cec-root" data-commander-engine-card="">
      {/* ---------- Block A: Commander 可选池 ---------- */}
      <div className="cec-head">
        <div className="cec-head-text">
          <span className="cec-title">{t('Commander 可选池')}</span>
          <span className="cec-sub">
            {t('勾选允许项目 Commander 与鹈鹕助理选用的引擎；未单独勾选时默认全部可用引擎入池')}
          </span>
        </div>
        <div className="cec-head-actions">
          <button
            type="button"
            className="cec-btn cec-btn-secondary"
            onClick={openConfigModal}
            title={t('配置节点、SDK/CLI、探测并拉取模型、添加自定义模型')}
          >
            {t('配置与拉取模型')}
          </button>
        </div>
      </div>

      {harnesses.length === 0 ? (
        <div className="cec-empty">
          {t('尚未配置任何引擎，请点击「配置与拉取模型」开始配置。')}
        </div>
      ) : (
        <div className="cec-grid">
          {harnesses.map((harness) => {
            const engine = engineById.get(harness.adapterId);
            const engineName = engine?.name || harness.adapterId || harness.id;
            const displayName = trimmed(harness.name) || engineName;
            const selected = poolIdSet.has(harness.id);
            const disabled = harness.enabled === false;
            const unavailable = harness.availability === 'unavailable';
            const available = !disabled && !unavailable;
            const nodeLabel = harnessNodeLabel(harness);
            const modelCount = Array.isArray(harness.models) ? harness.models.length : 0;
            const modelCountText = t('{n} 个模型', { n: modelCount });
            const metaText = `${engineName} · ${modelCountText}`;
            const metaTitle = `${engineName} · ${nodeLabel} · ${modelCountText}`;
            const statusText = disabled
              ? t('已停用')
              : unavailable
                ? trimmed(harness.unavailableReason) || t('不可用')
                : t('可用');
            const statusTitle = disabled
              ? t('已停用')
              : unavailable
                ? trimmed(harness.unavailableReason) || t('不可用')
                : metaTitle;
            const cardClasses = [
              'cec-card',
              selected ? 'is-selected' : '',
              available ? '' : 'is-unavailable',
            ]
              .filter(Boolean)
              .join(' ');

            return (
              <div key={harness.id} className={cardClasses}>
                <div className="cec-card-top">
                  <div className="cec-card-name-wrap">
                    <span className="cec-card-name" title={`${displayName} · ${harness.id}`}>
                      {displayName}
                    </span>
                    <span className="cec-badge" title={modeLabel(harness.mode)}>
                      {modeLabel(harness.mode)}
                    </span>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    className="cec-switch"
                    aria-checked={selected}
                    aria-label={t('在 Commander 可选池中启用 {name}', { name: displayName })}
                    title={selected ? t('点击移出可选池') : t('点击加入可选池')}
                    disabled={poolSaving}
                    onClick={() => void togglePoolHarness(harness.id)}
                  />
                </div>
                <div className="cec-card-meta" title={metaTitle}>
                  {metaText}
                </div>
                <div className="cec-card-foot">
                  <span className="cec-card-status" title={statusTitle}>
                    <span className={`cec-dot ${available ? 'is-ok' : 'is-off'}`} />
                    <span>{statusText}</span>
                  </span>
                  <span className="cec-card-status" title={t('绑定节点：{node}', { node: nodeLabel })}>
                    {nodeLabel}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {(poolHint || poolError || poolSaving || poolSaved) && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          {poolHint && (
            <span className="cec-hint" role="status">
              {poolHint}
            </span>
          )}
          {poolError && (
            <span className="cec-error" role="alert" title={poolError}>
              {poolError}
            </span>
          )}
          {poolSaving && <span className="cec-note">{t('保存中…')}</span>}
          {!poolSaving && poolSaved && !poolError && (
            <span className="cec-note" role="status">
              {t('可选池已更新')}
            </span>
          )}
        </div>
      )}

      <div className="cec-divider" />

      {/* ---------- Block B: 新项目默认引擎 ---------- */}
      <div className="cec-default">
        <div className="cec-head-text">
          <span className="cec-title">{t('新项目默认引擎')}</span>
          <span className="cec-sub">
            {t('仅作为新建项目的初始默认值，不会修改已有项目或鹈鹕助理当前正在使用的引擎与模型。')}
          </span>
        </div>
        <div className="cec-default-row">
          <label className="cec-field">
            <span className="cec-field-label">{t('引擎')}</span>
            <select
              className="cec-select"
              value={defaultHarness?.id ?? ''}
              disabled={poolHarnesses.length === 0 || defaultSaving}
              onChange={(event) => handleDefaultHarnessChange(event.target.value)}
              title={defaultHarness ? harnessOptionLabel(defaultHarness) : t('可选池中暂无引擎')}
            >
              {poolHarnesses.length === 0 && <option value="">{t('可选池中暂无引擎')}</option>}
              {poolHarnesses.map((harness) => (
                <option key={harness.id} value={harness.id}>
                  {harnessOptionLabel(harness)}
                </option>
              ))}
            </select>
          </label>
          <label className="cec-field">
            <span className="cec-field-label">{t('模型')}</span>
            <select
              className="cec-select"
              value={
                defaultModels.some((entry) => entry.id === defaultModelId) ? defaultModelId : ''
              }
              disabled={!defaultHarness || defaultModels.length === 0 || defaultSaving}
              onChange={(event) => {
                setDefaultModelId(event.target.value);
                setDefaultError(null);
                setDefaultSaved(false);
              }}
              title={
                defaultModels.find((entry) => entry.id === defaultModelId)?.name || defaultModelId
              }
            >
              {defaultModels.length === 0 && <option value="">{t('暂无可选模型')}</option>}
              {defaultModels.map((model) => (
                <option key={model.id} value={model.id}>
                  {trimmed(model.name) || model.id} · {model.id}
                </option>
              ))}
            </select>
          </label>
          <div className="cec-save-slot">
            <button
              type="button"
              className="cec-btn cec-btn-primary"
              disabled={
                !defaultDirty || !defaultHarness || !defaultModelId || defaultSaving
              }
              onClick={() => void saveDefault()}
            >
              {defaultSaving ? t('保存中…') : t('保存新项目默认')}
            </button>
          </div>
        </div>
        {defaultSaved && !defaultDirty && (
          <span className="cec-note" role="status">
            {t('已保存新项目默认')}
          </span>
        )}
        {defaultError && (
          <span className="cec-error" role="alert" title={defaultError}>
            {defaultError}
          </span>
        )}
      </div>

      {/* ---------- Independent config / model-pull modal ---------- */}
      {modalOpen &&
        createPortal(
          <div className="cec-modal-backdrop" onClick={closeConfigModal}>
            <div
              className="cec-modal-panel"
              role="dialog"
              aria-modal="true"
              aria-label={t('配置与拉取模型')}
              onClick={(event) => event.stopPropagation()}
            >
              <div className="cec-modal-head">
                <div className="cec-modal-head-text">
                  <span className="cec-modal-title">{t('配置与拉取模型')}</span>
                  <span className="cec-modal-sub">
                    {t('选择执行节点与运行模式，探测 CLI 并拉取模型，或登记自定义模型与高级参数。')}
                  </span>
                </div>
                <button
                  type="button"
                  className="cec-modal-close"
                  aria-label={t('关闭')}
                  disabled={configBusy || customBusy}
                  onClick={closeConfigModal}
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
                  onChange={(next) => {
                    setDraft(next);
                    setConfigError(null);
                    setCustomError(null);
                  }}
                  onOpenCredentialCenter={handleOpenCredentialCenter}
                  disabled={configBusy || customBusy}
                />

                <div className="cec-custom-box">
                  <span className="cec-custom-title">{t('添加自定义模型')}</span>
                  <div className="cec-custom-row">
                    <label className="cec-field">
                      <span className="cec-field-label">{t('模型 ID')}</span>
                      <input
                        className="cec-input"
                        type="text"
                        value={customModelId}
                        disabled={customBusy || configBusy}
                        placeholder="e.g. gpt-5.2"
                        onChange={(event) => setCustomModelId(event.target.value)}
                      />
                    </label>
                    <label className="cec-field">
                      <span className="cec-field-label">{t('显示名称（可选）')}</span>
                      <input
                        className="cec-input"
                        type="text"
                        value={customModelName}
                        disabled={customBusy || configBusy}
                        placeholder={customModelId || t('默认与模型 ID 相同')}
                        onChange={(event) => setCustomModelName(event.target.value)}
                      />
                    </label>
                    <label className="cec-field">
                      <span className="cec-field-label">{t('备注（可选）')}</span>
                      <input
                        className="cec-input"
                        type="text"
                        value={customNote}
                        disabled={customBusy || configBusy}
                        placeholder={t('用途或来源说明')}
                        onChange={(event) => setCustomNote(event.target.value)}
                      />
                    </label>
                  </div>
                  <div className="cec-custom-actions">
                    {customError ? (
                      <span className="cec-error cec-custom-hint" role="alert" title={customError}>
                        {customError}
                      </span>
                    ) : (
                      <span className="cec-custom-hint">
                        {t('写入当前选中的引擎配置；CLI 探测到的模型也可直接登记。')}
                      </span>
                    )}
                    <button
                      type="button"
                      className="cec-btn"
                      disabled={
                        !trimmed(customModelId) ||
                        !trimmed(draft.adapterId) ||
                        customBusy ||
                        configBusy
                      }
                      onClick={() => void addCustomModel()}
                    >
                      {customBusy ? t('添加中…') : t('添加模型')}
                    </button>
                  </div>
                </div>

                {configError && (
                  <div className="cec-error" role="alert" title={configError}>
                    {configError}
                  </div>
                )}
              </div>

              <div className="cec-modal-foot">
                <span
                  className="cec-modal-foot-note"
                  title={t('仅维护引擎与模型配置，不会修改已有项目或鹈鹕助理当前设置。')}
                >
                  {t('仅维护引擎与模型配置，不会修改已有项目或鹈鹕助理当前设置。')}
                </span>
                <div className="cec-modal-foot-actions">
                  <button
                    type="button"
                    className="cec-btn"
                    disabled={configBusy || customBusy}
                    onClick={closeConfigModal}
                  >
                    {t('取消')}
                  </button>
                  <button
                    type="button"
                    className="cec-btn cec-btn-primary"
                    disabled={!canSaveEngine || configBusy || customBusy}
                    onClick={() => void saveEngineConfig()}
                  >
                    {configBusy ? t('保存中…') : t('保存引擎配置')}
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
