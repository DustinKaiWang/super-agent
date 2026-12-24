import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import type {
  CredentialAdapterId,
  CredentialModel,
  CredentialNodeStatus,
  CredentialProtocol,
  CredentialPublic,
  ModelPricingPreset,
} from '@super-agent/protocol';
import {
  createCredential,
  fetchPricingPresets,
  removeNodeFromCredential,
  updateCredential,
  type CredentialModelInfo,
} from '../../lib/credentials-api.ts';
import { t, useLang } from '../../i18n/index.ts';
import {
  alignModelsToEnabledProtocols,
  countCustomEndpointOverrides,
  findModelsWithoutEnabledProtocol,
  inferCredentialEndpoints,
  resolveCompatibleAdaptersForProtocols,
  syncOrphanedModelsToProtocol,
} from '../../lib/credential-endpoints.ts';
import {
  ApiCredentialAdapterSelector,
  ApiCredentialEndpointsSection,
} from './ApiCredentialFormSections.tsx';
import { CredentialModelsEditor } from './CredentialModelsEditor.tsx';
import { CredentialNodeSelector } from './CredentialNodeSelector.tsx';
import {
  mergeImportedModels,
  mergeManualModel,
  runCredentialModelFetch,
  runCredentialProbe,
} from './api-credential-actions.ts';
import { buildApiCredentialPayload } from './api-credential-payload.ts';
import {
  PROTOCOL_META,
  PROTOCOL_ORDER,
  draftFromPreset,
  draftFromPricing,
  effectiveRowUrl,
  errorText,
  formatCustomHeaders,
  parseCustomHeadersText,
  type EndpointRow,
  type PricingCurrency,
  type PricingDraft,
  type TestState,
} from './credential-ui-helpers.ts';

export interface ApiCredentialModalProps {
  credential: CredentialPublic | null;
  nodes: readonly CredentialNodeStatus[];
  onClose: () => void;
  onSaved: (credential: CredentialPublic) => void;
  onToast: (msg: string) => void;
}

export function ApiCredentialModal({
  credential,
  nodes,
  onClose,
  onSaved,
  onToast,
}: ApiCredentialModalProps) {
  useLang();
  const editing = Boolean(credential);

  const [name, setName] = useState(credential?.name ?? '');
  const [apiKey, setApiKey] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [sharedBaseUrl, setSharedBaseUrl] = useState(
    () => credential?.baseUrl?.trim() || inferCredentialEndpoints(credential?.endpoints ?? []).baseUrl,
  );
  const [endpointRows, setEndpointRows] = useState<EndpointRow[]>(() => {
    const inferred = inferCredentialEndpoints(credential?.endpoints ?? []);
    return PROTOCOL_ORDER.map((protocol) => {
      const ep = credential?.endpoints.find((item) => item.protocol === protocol);
      const override = inferred.overrides[protocol];
      return { protocol, enabled: ep ? ep.enabled !== false : false, custom: override !== undefined, overrideUrl: override ?? '' };
    });
  });

  const [overridesOpen, setOverridesOpen] = useState(false);
  const [selectedAdapters, setSelectedAdapters] = useState<CredentialAdapterId[]>(() => {
    if (credential?.enabledAdapters != null) return [...credential.enabledAdapters];
    return resolveCompatibleAdaptersForProtocols(
      (credential?.endpoints ?? []).filter((ep) => ep.enabled !== false).map((ep) => ep.protocol),
    );
  });
  const [nodeMode, setNodeMode] = useState<'all' | 'specific'>(
    () => ((credential?.nodeIds?.length ?? 0) > 0 ? 'specific' : 'all'),
  );
  const [selectedNodeIds, setSelectedNodeIds] = useState<string[]>(() => [...(credential?.nodeIds ?? [])]);
  const [detachingNodeId, setDetachingNodeId] = useState<string | null>(null);
  const [models, setModels] = useState<CredentialModel[]>(() =>
    (credential?.models ?? []).map((m) => ({ ...m, protocols: [...m.protocols] })),
  );
  const [headersText, setHeadersText] = useState(() => formatCustomHeaders(credential?.customHeaders ?? {}));
  const [headersOpen, setHeadersOpen] = useState(() => Object.keys(credential?.customHeaders ?? {}).length > 0);
  const [fixAnthropicUsage, setFixAnthropicUsage] = useState(credential?.fixAnthropicUsage === true);
  const [pricingDrafts, setPricingDrafts] = useState<Record<string, PricingDraft>>(() => {
    const drafts: Record<string, PricingDraft> = {};
    for (const m of credential?.models ?? []) drafts[m.id] = draftFromPricing(m.pricing);
    return drafts;
  });
  const [openPricingId, setOpenPricingId] = useState<string | null>(null);
  const [pricingPresets, setPricingPresets] = useState<ModelPricingPreset[]>([]);
  const [probeResults, setProbeResults] = useState<Record<string, TestState>>({});
  const [fetchProtocolChoice, setFetchProtocolChoice] = useState<CredentialProtocol>('anthropic');
  const [fetchingModels, setFetchingModels] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [fetchedModels, setFetchedModels] = useState<CredentialModelInfo[]>([]);
  const [fetchSelected, setFetchSelected] = useState<Set<string>>(new Set());
  const [endpointAutoLinkNote, setEndpointAutoLinkNote] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void fetchPricingPresets().then((list) => {
      if (!cancelled) setPricingPresets(list);
    });
    return () => { cancelled = true; };
  }, []);

  const parsedHeaders = useMemo(() => parseCustomHeadersText(headersText), [headersText]);
  const headerCount = Object.keys(parsedHeaders.headers).length;
  const checkedProtocols = useMemo(() => endpointRows.filter((r) => r.enabled).map((r) => r.protocol), [endpointRows]);
  const enabledProtocols = useMemo(
    () => endpointRows.filter((r) => r.enabled && effectiveRowUrl(r, sharedBaseUrl) !== '').map((r) => r.protocol),
    [endpointRows, sharedBaseUrl],
  );
  const compatibleAdapters = useMemo(() => resolveCompatibleAdaptersForProtocols(checkedProtocols), [checkedProtocols]);
  const overrideCount = useMemo(() => countCustomEndpointOverrides(endpointRows, sharedBaseUrl), [endpointRows, sharedBaseUrl]);
  const activeFetchProtocol: CredentialProtocol = enabledProtocols.includes(fetchProtocolChoice)
    ? fetchProtocolChoice
    : (enabledProtocols[0] ?? 'anthropic');
  const orphanedModels = useMemo(
    () => (enabledProtocols.length === 0 ? [] : findModelsWithoutEnabledProtocol(models, enabledProtocols)),
    [models, enabledProtocols],
  );

  const patchEndpoint = (protocol: CredentialProtocol, patch: Partial<EndpointRow>) => {
    const currentRow = endpointRows.find((row) => row.protocol === protocol);
    const nextRows = endpointRows.map((row) => (row.protocol === protocol ? { ...row, ...patch } : row));
    setEndpointRows(nextRows);
    setEndpointAutoLinkNote(null);
    if (patch.enabled !== undefined) {
      const nextCompat = resolveCompatibleAdaptersForProtocols(nextRows.filter((r) => r.enabled).map((r) => r.protocol));
      if (patch.enabled) {
        const prevCompat = new Set(compatibleAdapters);
        setSelectedAdapters((prev) => [...prev, ...nextCompat.filter((id) => !prevCompat.has(id) && !prev.includes(id))]);
        const nextEnabled = nextRows.filter((r) => r.enabled && effectiveRowUrl(r, sharedBaseUrl) !== '').map((r) => r.protocol);
        if (currentRow?.enabled === false && nextEnabled.includes(protocol)) {
          const synced = syncOrphanedModelsToProtocol(models, protocol, nextEnabled);
          if (synced.updatedCount > 0) {
            setModels(synced.models);
            setEndpointAutoLinkNote(t('已为 {n} 个未关联已开启协议的模型自动勾选 {protocol}', { n: synced.updatedCount, protocol: PROTOCOL_META[protocol].label }));
          }
        }
      } else {
        setSelectedAdapters((prev) => prev.filter((id) => nextCompat.includes(id)));
      }
    }
    setProbeResults((prev) => {
      if (!(protocol in prev)) return prev;
      const next = { ...prev };
      delete next[protocol];
      return next;
    });
    if (protocol === activeFetchProtocol && (patch.enabled !== undefined || patch.custom !== undefined || patch.overrideUrl !== undefined)) {
      setFetchedModels([]);
      setFetchSelected(new Set());
      setFetchError(null);
    }
  };

  const handleProbe = async (row: EndpointRow) => {
    setProbeResults((prev) => ({ ...prev, [row.protocol]: { testing: true } }));
    const res = await runCredentialProbe({
      row, sharedBaseUrl, apiKey, credential, models,
      customHeaders: parsedHeaders.headers, hasInvalidHeaders: parsedHeaders.invalidLines.length > 0,
    });
    setProbeResults((prev) => ({ ...prev, [row.protocol]: res }));
  };

  const handleFetchModels = async () => {
    setFetchingModels(true);
    setFetchError(null);
    const res = await runCredentialModelFetch({
      protocol: activeFetchProtocol,
      row: endpointRows.find((item) => item.protocol === activeFetchProtocol),
      sharedBaseUrl, apiKey, credential,
      customHeaders: parsedHeaders.headers, hasInvalidHeaders: parsedHeaders.invalidLines.length > 0,
    });
    setFetchingModels(false);
    if (res.ok) {
      setFetchedModels(res.models);
      setFetchSelected(new Set());
    } else {
      setFetchError(res.error);
    }
  };

  const handleDetachOfflineNode = async (nodeId: string) => {
    if (!credential) return setSelectedNodeIds((prev) => prev.filter((id) => id !== nodeId));
    setDetachingNodeId(nodeId);
    try {
      await removeNodeFromCredential(credential.id, nodeId);
      setSelectedNodeIds((prev) => prev.filter((id) => id !== nodeId));
      onToast(t('已移除离线节点绑定'));
    } catch (err) {
      onToast(errorText(err));
    } finally {
      setDetachingNodeId(null);
    }
  };

  const handleSave = async () => {
    const built = buildApiCredentialPayload({
      credential, name, apiKey, sharedBaseUrl, endpointRows, models, pricingDrafts,
      customHeaders: parsedHeaders.headers, invalidHeaderLine: parsedHeaders.invalidLines[0],
      fixAnthropicUsage, selectedAdapters, checkedProtocols, nodeMode, selectedNodeIds,
    });
    if (!built.ok) {
      if (built.openHeaders) setHeadersOpen(true);
      if (built.openPricingModelId) setOpenPricingId(built.openPricingModelId);
      return setSaveError(built.error);
    }
    setSaving(true);
    setSaveError(null);
    try {
      const saved = credential
        ? await updateCredential(credential.id, { ...built.payload, ...(built.apiKey ? { apiKey: built.apiKey } : {}) })
        : await createCredential({ ...built.payload, apiKey: built.apiKey });
      onSaved(saved);
    } catch (err) {
      setSaveError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  return createPortal(
    <div className="cv-backdrop" onClick={onClose}>
      <div className="cv-modal" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
        <div className="cv-modal-head">
          <div className="cv-modal-head-text">
            <span className="cv-modal-title">{editing ? t('编辑 API 凭据') : t('新增 API 凭据')}</span>
            <span className="cv-modal-sub">{t('Key 仅保存在主控服务；一次填写 Base URL，按原生协议兼容 Harness')}</span>
          </div>
          <button type="button" className="icon-btn" title={t('关闭')} onClick={onClose}>✕</button>
        </div>
        <div className="cv-modal-body">
          <div className="cv-form-grid">
            <div className="cv-field">
              <label className="cv-field-label">{t('凭据名称')}</label>
              <input type="text" className="cv-input" value={name} placeholder={t('例如：OpenCode Go 主通道')} onChange={(e) => setName(e.target.value)} />
            </div>
            <div className="cv-field">
              <label className="cv-field-label">{t('API Key')}</label>
              <div className="cv-key-row">
                <input
                  type={showKey ? 'text' : 'password'}
                  className="cv-input"
                  value={apiKey}
                  autoComplete="new-password"
                  placeholder={credential?.hasApiKey ? t('已保存 ({masked})，留空不变', { masked: credential.apiKeyMasked }) : t('输入 API Key')}
                  onChange={(e) => { setApiKey(e.target.value); setProbeResults({}); }}
                />
                <button type="button" className="btn" onClick={() => setShowKey((v) => !v)}>{showKey ? t('隐藏') : t('显示')}</button>
              </div>
            </div>
          </div>

          <ApiCredentialEndpointsSection
            sharedBaseUrl={sharedBaseUrl}
            endpointRows={endpointRows}
            overridesOpen={overridesOpen}
            overrideCount={overrideCount}
            probeResults={probeResults}
            fixAnthropicUsage={fixAnthropicUsage}
            checkedProtocols={checkedProtocols}
            onSharedBaseUrlChange={(val) => { setSharedBaseUrl(val); setSaveError(null); setProbeResults({}); }}
            onToggleOverridesOpen={() => setOverridesOpen((v) => !v)}
            onPatchEndpoint={patchEndpoint}
            onProbe={(row) => void handleProbe(row)}
            onToggleFixAnthropicUsage={setFixAnthropicUsage}
          />

          <ApiCredentialAdapterSelector
            compatibleAdapters={compatibleAdapters}
            selectedAdapters={selectedAdapters}
            nodes={nodes}
            targetNodeIds={nodeMode === 'specific' ? selectedNodeIds : []}
            onToggleAdapter={(id) => setSelectedAdapters((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))}
          />

          <CredentialNodeSelector
            nodes={nodes}
            mode={nodeMode}
            selectedNodeIds={selectedNodeIds}
            onModeChange={setNodeMode}
            onToggleNode={(nodeId) => setSelectedNodeIds((prev) => (prev.includes(nodeId) ? prev.filter((id) => id !== nodeId) : [...prev, nodeId]))}
            onDetachOfflineNode={(nodeId) => void handleDetachOfflineNode(nodeId)}
            detachingNodeId={detachingNodeId}
          />

          <div className="cv-section cv-fold-section">
            <button type="button" className="cv-fold-toggle" aria-expanded={headersOpen} onClick={() => setHeadersOpen((v) => !v)}>
              <span className="cv-fold-caret" aria-hidden="true">{headersOpen ? '▾' : '▸'}</span>
              <span className="cv-fold-title">{t('自定义请求头（可选）')}</span>
              {headerCount > 0 && <span className="cv-badge">{t('已配置 {n} 项', { n: headerCount })}</span>}
              <span className="cv-fold-hint">{headersOpen ? t('收起') : t('展开')}</span>
            </button>
            {headersOpen && (
              <div className="cv-fold-panel">
                <textarea className="cv-input cv-headers-textarea" value={headersText} spellCheck={false} rows={3} placeholder="x-opencode-session: {{session_id}}" onChange={(e) => { setHeadersText(e.target.value); setProbeResults({}); }} />
                <div className="cv-headers-help">{t('每行一条 Header: Value，支持 {{session_id}} 模板变量')}</div>
                {parsedHeaders.invalidLines.length > 0 && <div className="cv-headers-error">{t('第 {lines} 行格式有误', { lines: parsedHeaders.invalidLines.join('、') })}</div>}
              </div>
            )}
          </div>

          <CredentialModelsEditor
            models={models}
            enabledProtocols={enabledProtocols}
            orphanedCount={orphanedModels.length}
            endpointAutoLinkNote={endpointAutoLinkNote}
            activeFetchProtocol={activeFetchProtocol}
            onFetchProtocolChange={(p) => { setFetchProtocolChoice(p); setFetchedModels([]); setFetchSelected(new Set()); setFetchError(null); }}
            fetchingModels={fetchingModels}
            fetchError={fetchError}
            fetchedModels={fetchedModels}
            fetchSelected={fetchSelected}
            onToggleFetchSelect={(id) => setFetchSelected((prev) => { const next = new Set(prev); if (next.has(id)) next.delete(id); else next.add(id); return next; })}
            onSelectAllFetched={(ids) => setFetchSelected((prev) => new Set([...prev, ...ids]))}
            onInvertFetched={(ids) => setFetchSelected((prev) => { const next = new Set(prev); for (const id of ids) { if (next.has(id)) next.delete(id); else next.add(id); } return next; })}
            onFetchModels={() => void handleFetchModels()}
            onImportFetched={() => {
              const chosen = fetchedModels.filter((m) => fetchSelected.has(m.id));
              if (chosen.length === 0) return;
              setModels((prev) => mergeImportedModels(prev, chosen, activeFetchProtocol));
              setFetchSelected(new Set());
              onToast(t('已导入 {n} 个模型', { n: chosen.length }));
            }}
            onManualAdd={(id) => {
              if (!id) return onToast(t('请输入模型 ID'));
              const defaults = enabledProtocols.length > 0 ? enabledProtocols : [activeFetchProtocol];
              setModels((prev) => mergeManualModel(prev, id, defaults));
            }}
            onAlignOrphans={() => {
              const aligned = alignModelsToEnabledProtocols(models, enabledProtocols, true);
              if (aligned.updatedCount === 0) return;
              setModels(aligned.models);
              setEndpointAutoLinkNote(null);
              onToast(t('已为 {n} 个模型补齐已开启协议', { n: aligned.updatedCount }));
            }}
            onToggleModelProtocol={(model, protocol) => {
              const has = model.protocols.includes(protocol);
              const visible = model.protocols.filter((p) => PROTOCOL_ORDER.includes(p));
              if (has && visible.length <= 1) return onToast(t('至少保留一个适用协议'));
              if (has && enabledProtocols.includes(protocol) && visible.filter((p) => p !== protocol && enabledProtocols.includes(p)).length === 0) return onToast(t('至少保留一个已开启的协议端点'));
              setModels((prev) => prev.map((m) => (m.id === model.id ? { ...m, protocols: has ? m.protocols.filter((p) => p !== protocol) : [...m.protocols, protocol] } : m)));
            }}
            onToggleModelContext1m={(id, on) => setModels((prev) => prev.map((m) => (m.id === id ? { ...m, context1m: on } : m)))}
            onToggleModelEnabled={(id, on) => setModels((prev) => prev.map((m) => (m.id === id ? { ...m, enabled: on } : m)))}
            onRemoveModel={(id) => { setModels((prev) => prev.filter((m) => m.id !== id)); setOpenPricingId((prev) => (prev === id ? null : prev)); }}
            pricingDrafts={pricingDrafts}
            openPricingId={openPricingId}
            onOpenPricingIdChange={setOpenPricingId}
            pricingPresets={pricingPresets}
            onPricingFieldChange={(m, field, value) => setPricingDrafts((prev) => ({ ...prev, [m.id]: { ...(prev[m.id] ?? draftFromPricing(m.pricing)), [field]: value, touched: true, cleared: false } }))}
            onPricingCurrencyChange={(m, currency: PricingCurrency) => setPricingDrafts((prev) => ({ ...prev, [m.id]: { ...(prev[m.id] ?? draftFromPricing(m.pricing)), currency, touched: true, cleared: false } }))}
            onApplyPricingPreset={(m, preset) => setPricingDrafts((prev) => ({ ...prev, [m.id]: draftFromPreset(preset) }))}
            onClearModelPricing={(m) => setPricingDrafts((prev) => ({ ...prev, [m.id]: { ...(prev[m.id] ?? draftFromPricing(m.pricing)), input: '', output: '', cacheRead: '', cacheCreation: '', touched: true, cleared: true } }))}
          />
        </div>
        <div className="cv-modal-foot">
          {saveError && <span className="cv-error cv-foot-error" title={saveError}>{saveError}</span>}
          <button type="button" className="btn" disabled={saving} onClick={onClose}>{t('取消')}</button>
          <button type="button" className="btn btn-primary" disabled={saving} onClick={() => void handleSave()}>
            {saving ? t('保存中…') : editing ? t('保存') : t('创建凭据')}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
