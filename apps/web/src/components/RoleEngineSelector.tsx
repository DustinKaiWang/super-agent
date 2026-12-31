import { useCallback, useEffect, useMemo, useState } from 'react';
import type { CredentialPublic, HarnessConfig, HarnessEngine, HarnessMode, NodeInfo } from '@super-agent/protocol';
import { api } from '../api.ts';
import type { ProbeEngineCliInput, ProbeEngineCliResponse } from '../api.ts';
import { t, useLang } from '../i18n/index.ts';
import { enginePrereqHint } from '../lib/engine-prereq.ts';
import { isCommanderEligibleNode } from '../lib/operator-pool.ts';
import {
  filterCompatibleCredentials,
  getEngineSupportedModes,
  getSdkSelectableModels,
  hydrateRoleSelection,
  type HydratedRoleSelection,
  type RoleSelectionValue,
} from './role-engine-selector-helpers.ts';
import './role-engine-selector.css';

/* ============================================================
   RoleEngineSelector — generic "which engine runs this role"
   picker (Wave 2A). Used by the Commander role card and any
   other role surface. Pure derivation lives in
   `role-engine-selector-helpers.ts`; this file is rendering +
   probe orchestration only.
   ============================================================ */

export {
  filterCompatibleCredentials,
  getEngineSupportedModes,
  getSdkSelectableModels,
  hydrateRoleSelection,
};
export type {
  HydratedRoleSelection,
  RoleCredentialLike,
  RoleEngineLike,
  RoleHarnessLike,
  RoleNodeLike,
  RoleSelectionValue,
  SdkSelectableModel,
} from './role-engine-selector-helpers.ts';

export const EMPTY_ROLE_SELECTION: RoleSelectionValue = {
  adapterId: '',
  mode: 'sdk',
  nodeId: '',
  credentialId: null,
  modelId: '',
  cliPath: '',
};

export type RoleProbeCliHandler = (input: ProbeEngineCliInput) => Promise<ProbeEngineCliResponse>;

export interface RoleEngineSelectorProps {
  /** Persisted selection; `null` falls back to the hydrated defaults. */
  value: Partial<RoleSelectionValue> | null;
  engines: readonly HarnessEngine[];
  nodes: readonly NodeInfo[];
  credentials: readonly CredentialPublic[];
  /** Harness rows; only used to inherit `cliPath` / bound node. */
  harnesses?: readonly HarnessConfig[];
  /** Emitted on every user edit with the normalized selection. */
  onChange: (next: RoleSelectionValue) => void;
  /** SDK with zero compatible credentials: host should open the credential center. */
  onOpenCredentialCenter?: () => void;
  /** CLI probe override (defaults to `api.probeEngineCli`). */
  onProbeCli?: RoleProbeCliHandler;
  disabled?: boolean;
  /** When true, only local nodes (`kind === 'local'`) can be selected. */
  localOnly?: boolean;
  className?: string;
}

interface ProbeState {
  loading: boolean;
  result: ProbeEngineCliResponse | null;
  error: string | null;
  /** Model ids discovered by the last successful probe (adapter+node scoped). */
  models: string[];
}

const IDLE_PROBE: ProbeState = { loading: false, result: null, error: null, models: [] };

function trimmed(value: unknown): string {
  return String(value ?? '').trim();
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function RoleEngineSelector({
  value,
  engines,
  nodes,
  credentials,
  harnesses = [],
  onChange,
  onOpenCredentialCenter,
  onProbeCli,
  disabled = false,
  localOnly = false,
  className,
}: RoleEngineSelectorProps) {
  useLang();
  const hydrated: HydratedRoleSelection = useMemo(
    () => hydrateRoleSelection({ selection: value, engines, nodes, credentials, harnesses, localOnly }),
    [value, engines, nodes, credentials, harnesses, localOnly],
  );
  const { adapterId, mode, nodeId, credentialId, modelId, cliPath, engine, modeOptions } = hydrated;
  const credentialOptions = hydrated.compatibleCredentials;
  const sdkModels = hydrated.models;
  const prereqHint = enginePrereqHint(engine?.id ?? adapterId, mode);

  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [probe, setProbe] = useState<ProbeState>(IDLE_PROBE);

  const probeKey = `${adapterId}::${nodeId}::${cliPath}`;
  // Drop a stale probe result whenever the probed target changes.
  useEffect(() => {
    setProbe(IDLE_PROBE);
  }, [probeKey]);

  const emit = useCallback(
    (patch: Partial<RoleSelectionValue>) => {
      onChange({
        adapterId,
        mode,
        nodeId,
        credentialId,
        modelId,
        cliPath,
        ...patch,
      });
    },
    [adapterId, mode, nodeId, credentialId, modelId, cliPath, onChange],
  );

  const handleEngineChange = (nextAdapterId: string) => {
    // Re-hydrate against the new engine so mode/model/credential never go stale.
    const next = hydrateRoleSelection({
      selection: { adapterId: nextAdapterId, nodeId, cliPath },
      engines,
      nodes,
      credentials,
      harnesses,
      localOnly,
    });
    setProbe(IDLE_PROBE);
    onChange({
      adapterId: next.adapterId,
      mode: next.mode,
      nodeId: next.nodeId,
      credentialId: next.credentialId,
      modelId: next.modelId,
      cliPath: next.cliPath,
    });
  };

  const handleModeChange = (nextMode: HarnessMode) => {
    const next = hydrateRoleSelection({
      selection: { adapterId, mode: nextMode, nodeId, credentialId, modelId, cliPath },
      engines,
      nodes,
      credentials,
      harnesses,
      localOnly,
    });
    onChange({
      adapterId: next.adapterId,
      mode: next.mode,
      nodeId: next.nodeId,
      credentialId: next.credentialId,
      modelId: next.modelId,
      cliPath: next.cliPath,
    });
  };

  const handleCredentialChange = (nextCredentialId: string) => {
    const pinned = trimmed(nextCredentialId);
    const models = getSdkSelectableModels(adapterId, credentialOptions, {
      credentialId: pinned || null,
    });
    const keepModel = models.some((entry) => entry.id === modelId) ? modelId : (models[0]?.id ?? '');
    emit({ credentialId: pinned ? pinned : null, modelId: keepModel });
  };

  const runProbe = async () => {
    if (!adapterId || !nodeId || disabled) return;
    const runner: RoleProbeCliHandler = onProbeCli ?? ((input) => api.probeEngineCli(input));
    setProbe({ loading: true, result: null, error: null, models: [] });
    try {
      const result = await runner({
        adapterId,
        nodeId,
        cliPath: cliPath.trim() || undefined,
        discoverModels: true,
      });
      const discovered = Array.isArray(result.models)
        ? result.models.map((entry) => trimmed(entry.id)).filter((id) => id.length > 0)
        : [];
      setProbe({ loading: false, result, error: null, models: discovered });
      if (discovered.length > 0 && !discovered.includes(modelId)) {
        emit({ modelId: discovered[0] });
      }
    } catch (err) {
      setProbe({ loading: false, result: null, error: errorText(err), models: [] });
    }
  };

  const engineOptions = useMemo(
    () => engines.map((entry) => ({ id: entry.id, name: entry.name || entry.id })),
    [engines],
  );
  const nodeOptions = useMemo(
    () =>
      nodes.filter(
        (entry) => entry.enabled !== false && (!localOnly || isCommanderEligibleNode(entry)),
      ),
    [nodes, localOnly],
  );
  const cliModelOptions = useMemo(() => {
    const ids = [...probe.models];
    const harness = harnesses.find(
      (entry) =>
        entry.adapterId === adapterId &&
        (entry.mode ?? 'sdk') === 'cli' &&
        trimmed(entry.nodeId) === nodeId,
    );
    for (const entry of harness?.models ?? []) {
      const id = trimmed(entry.id);
      if (id && !ids.includes(id)) ids.push(id);
    }
    return ids;
  }, [probe.models, harnesses, adapterId, nodeId]);

  const sdkEmpty = mode === 'sdk' && credentialOptions.length === 0;
  const rootClass = ['res-root', className ?? ''].filter(Boolean).join(' ');

  return (
    <div className={rootClass} data-role-engine-selector="">
      {/* Engine + mode */}
      <div className="res-row">
        <label className="res-field">
          <span className="res-label">{t('引擎')}</span>
          <select
            className="res-select"
            value={adapterId}
            disabled={disabled || engineOptions.length === 0}
            onChange={(event) => handleEngineChange(event.target.value)}
          >
            {engineOptions.length === 0 && <option value="">{t('暂无可选引擎')}</option>}
            {engineOptions.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {entry.name}
              </option>
            ))}
          </select>
        </label>
        <div className="res-field">
          <span className="res-label">{t('运行模式')}</span>
          <div className="res-seg" role="group" aria-label={t('运行模式')}>
            {(['sdk', 'cli'] as const)
              .filter((entry) => modeOptions.includes(entry))
              .map((entry) => (
                <button
                  key={entry}
                  type="button"
                  className={`res-seg-btn${mode === entry ? ' active' : ''}`}
                  disabled={disabled}
                  aria-pressed={mode === entry}
                  onClick={() => handleModeChange(entry)}
                >
                  {entry === 'sdk' ? 'SDK' : 'CLI'}
                </button>
              ))}
          </div>
        </div>
      </div>

      {engine && (
        <div className="res-meta" title={`${engine.id} · ${engine.name}`}>
          {engine.name} · {engine.id}
        </div>
      )}

      {prereqHint && (
        <div className="res-prereq" role="note" data-engine-prereq={engine?.id ?? adapterId}>
          <span className="res-prereq-text" title={prereqHint}>
            {t(prereqHint)}
          </span>
        </div>
      )}

      {mode === 'sdk' && (
        <>
          <label className="res-field">
            <span className="res-label">{t('凭据')}</span>
            <select
              className="res-select"
              value={credentialId ?? ''}
              disabled={disabled || sdkEmpty}
              onChange={(event) => handleCredentialChange(event.target.value)}
            >
              <option value="">{t('自动（按凭据优先级）')}</option>
              {credentialOptions.map((credential) => (
                <option key={credential.id} value={credential.id}>
                  {trimmed(credential.name) || credential.id}
                </option>
              ))}
            </select>
          </label>

          {sdkEmpty ? (
            <div className="res-callout">
              <span className="res-callout-text">
                {t('没有可服务该引擎的凭据，请先在凭据中心添加兼容凭据')}
              </span>
              {onOpenCredentialCenter && (
                <button
                  type="button"
                  className="res-link-btn"
                  disabled={disabled}
                  onClick={onOpenCredentialCenter}
                >
                  {t('前往凭据中心')}
                </button>
              )}
            </div>
          ) : sdkModels.length === 0 ? (
            <div className="res-hint" title={t('该凭据下没有启用的模型')}>
              {t('该凭据下没有启用的模型')}
            </div>
          ) : (
            <div className="res-field">
              <span className="res-label">{t('模型')}</span>
              <div className="res-grid" role="radiogroup" aria-label={t('模型')}>
                {sdkModels.map((entry) => (
                  <button
                    key={entry.id}
                    type="button"
                    role="radio"
                    aria-checked={modelId === entry.id}
                    className={`res-card${modelId === entry.id ? ' active' : ''}`}
                    disabled={disabled}
                    title={`${entry.name} · ${entry.credentialName}`}
                    onClick={() => emit({ modelId: entry.id })}
                  >
                    <span className="res-card-top">
                      <span className="res-card-name">{entry.name}</span>
                      <span className="res-badge">{entry.credentialName}</span>
                    </span>
                    <span className="res-card-desc">{entry.id}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </>
      )}

      {mode === 'cli' && (
        <>
          <div className="res-row">
            <label className="res-field">
              <span className="res-label">{t('执行节点')}</span>
              <select
                className="res-select"
                value={nodeId}
                disabled={disabled || nodeOptions.length === 0}
                onChange={(event) => emit({ nodeId: event.target.value })}
              >
                {nodeOptions.length === 0 && <option value="">{t('暂无可用节点')}</option>}
                {nodeOptions.map((node) => (
                  <option key={node.id} value={node.id}>
                    {node.name || node.id}
                    {node.status === 'online' ? '' : t('（离线）')}
                  </option>
                ))}
              </select>
            </label>
            <div className="res-field">
              <span className="res-label">{t('模型')}</span>
              <select
                className="res-select"
                value={modelId}
                disabled={disabled || cliModelOptions.length === 0}
                onChange={(event) => emit({ modelId: event.target.value })}
              >
                <option value="">{t('探测后选择模型')}</option>
                {cliModelOptions.map((id) => (
                  <option key={id} value={id}>
                    {id}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="res-actions">
            <button
              type="button"
              className="res-btn"
              disabled={disabled || !adapterId || !nodeId || probe.loading}
              onClick={() => void runProbe()}
            >
              {probe.loading ? t('探测中…') : t('探测 CLI 并拉取模型')}
            </button>
            <span
              className={`res-hint${probe.result?.ok ? ' res-ok' : ''}`}
              title={
                probe.error ??
                probe.result?.error ??
                (probe.result?.version ? `v${probe.result.version}` : undefined)
              }
            >
              {probe.error
                ? probe.error
                : probe.result
                  ? probe.result.ok
                    ? t('探测成功：{n} 个模型', { n: probe.models.length })
                    : probe.result.error || t('探测失败')
                  : t('未探测')}
            </span>
          </div>

          <div className="res-adv">
            <button
              type="button"
              className="res-adv-toggle"
              aria-expanded={advancedOpen}
              disabled={disabled}
              onClick={() => setAdvancedOpen((open) => !open)}
            >
              <span className={`res-adv-caret${advancedOpen ? ' open' : ''}`}>▸</span>
              {t('高级')}
            </button>
            {advancedOpen && (
              <label className="res-field">
                <span className="res-label">{t('CLI 可执行文件路径（留空使用默认）')}</span>
                <input
                  className="res-input"
                  type="text"
                  value={cliPath}
                  disabled={disabled}
                  placeholder={engine?.cliBinaryHint || 'auto'}
                  title={cliPath || undefined}
                  onChange={(event) => emit({ cliPath: event.target.value })}
                />
              </label>
            )}
          </div>
        </>
      )}
    </div>
  );
}

export default RoleEngineSelector;
