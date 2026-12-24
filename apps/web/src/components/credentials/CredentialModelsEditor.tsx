import { useMemo, useState } from 'react';
import type {
  CredentialModel,
  CredentialProtocol,
  ModelPricingPreset,
} from '@super-agent/protocol';
import type { CredentialModelInfo } from '../../lib/credentials-api.ts';
import { t } from '../../i18n/index.ts';
import { CredentialModelPricingPanel } from './CredentialModelPricingPanel.tsx';
import {
  PROTOCOL_META,
  PROTOCOL_ORDER,
  draftFromPricing,
  pricingFullTitle,
  pricingSummary,
  type PricingCurrency,
  type PricingDraft,
} from './credential-ui-helpers.ts';

export interface CredentialModelsEditorProps {
  models: readonly CredentialModel[];
  enabledProtocols: readonly CredentialProtocol[];
  orphanedCount: number;
  endpointAutoLinkNote: string | null;
  activeFetchProtocol: CredentialProtocol;
  onFetchProtocolChange: (protocol: CredentialProtocol) => void;
  fetchingModels: boolean;
  fetchError: string | null;
  fetchedModels: readonly CredentialModelInfo[];
  fetchSelected: ReadonlySet<string>;
  onToggleFetchSelect: (id: string) => void;
  onSelectAllFetched: (ids: string[]) => void;
  onInvertFetched: (ids: string[]) => void;
  onFetchModels: () => void;
  onImportFetched: () => void;
  onManualAdd: (modelId: string) => void;
  onAlignOrphans: () => void;
  onToggleModelProtocol: (model: CredentialModel, protocol: CredentialProtocol) => void;
  onToggleModelContext1m: (id: string, enabled: boolean) => void;
  onToggleModelEnabled: (id: string, enabled: boolean) => void;
  onRemoveModel: (id: string) => void;
  pricingDrafts: Record<string, PricingDraft>;
  openPricingId: string | null;
  onOpenPricingIdChange: (id: string | null) => void;
  pricingPresets: readonly ModelPricingPreset[];
  onPricingFieldChange: (
    model: CredentialModel,
    field: 'input' | 'output' | 'cacheRead' | 'cacheCreation',
    value: string,
  ) => void;
  onPricingCurrencyChange: (model: CredentialModel, currency: PricingCurrency) => void;
  onApplyPricingPreset: (model: CredentialModel, preset: ModelPricingPreset) => void;
  onClearModelPricing: (model: CredentialModel) => void;
}

export function CredentialModelsEditor({
  models,
  enabledProtocols,
  orphanedCount,
  endpointAutoLinkNote,
  activeFetchProtocol,
  onFetchProtocolChange,
  fetchingModels,
  fetchError,
  fetchedModels,
  fetchSelected,
  onToggleFetchSelect,
  onSelectAllFetched,
  onInvertFetched,
  onFetchModels,
  onImportFetched,
  onManualAdd,
  onAlignOrphans,
  onToggleModelProtocol,
  onToggleModelContext1m,
  onToggleModelEnabled,
  onRemoveModel,
  pricingDrafts,
  openPricingId,
  onOpenPricingIdChange,
  pricingPresets,
  onPricingFieldChange,
  onPricingCurrencyChange,
  onApplyPricingPreset,
  onClearModelPricing,
}: CredentialModelsEditorProps) {
  const [fetchSearch, setFetchSearch] = useState('');
  const [manualModelId, setManualModelId] = useState('');

  const filteredFetched = useMemo(() => {
    const q = fetchSearch.trim().toLowerCase();
    if (!q) return fetchedModels;
    return fetchedModels.filter(
      (m) => m.id.toLowerCase().includes(q) || m.name.toLowerCase().includes(q),
    );
  }, [fetchedModels, fetchSearch]);

  const handleManualAdd = () => {
    const id = manualModelId.trim();
    if (!id) {
      onManualAdd('');
      return;
    }
    onManualAdd(id);
    setManualModelId('');
  };

  const selectValue = enabledProtocols.length > 0 ? activeFetchProtocol : '';

  return (
    <div className="cv-section">
      <div className="cv-section-title">{t('统一模型目录')}</div>
      <div className="cv-model-toolbar">
        <select
          className="cv-input cv-proto-select"
          value={selectValue}
          disabled={enabledProtocols.length === 0}
          onChange={(e) => {
            onFetchProtocolChange(e.target.value as CredentialProtocol);
            setFetchSearch('');
          }}
        >
          {enabledProtocols.length === 0 && <option value="">{t('选择协议')}</option>}
          {enabledProtocols.map((p) => (
            <option key={p} value={p}>
              {PROTOCOL_META[p].label}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="btn btn-primary"
          disabled={enabledProtocols.length === 0 || fetchingModels}
          onClick={onFetchModels}
        >
          {fetchingModels ? t('拉取中…') : t('拉取模型')}
        </button>
        <input
          type="text"
          className="cv-input cv-manual-input"
          value={manualModelId}
          spellCheck={false}
          autoComplete="off"
          placeholder={t('手动输入模型 ID')}
          onChange={(e) => setManualModelId(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              handleManualAdd();
            }
          }}
        />
        <button type="button" className="btn" onClick={handleManualAdd}>
          {t('添加')}
        </button>
      </div>

      {enabledProtocols.length === 0 && (
        <div className="cv-hint">{t('请先在上方勾选并填写至少一个上游协议')}</div>
      )}

      {endpointAutoLinkNote && (
        <div className="cv-auto-note" role="status" title={endpointAutoLinkNote}>
          {endpointAutoLinkNote}
        </div>
      )}

      {orphanedCount > 0 && (
        <div className="cv-orphan-bar" role="status">
          <span
            className="cv-orphan-text"
            title={t('有 {n} 个已启用模型未关联已开启的协议，不会生效', { n: orphanedCount })}
          >
            {t('有 {n} 个已启用模型未关联已开启的协议，不会生效', { n: orphanedCount })}
          </span>
          <button type="button" className="btn" onClick={onAlignOrphans}>
            {t('一键适配已启用协议')}
          </button>
        </div>
      )}

      {fetchError && (
        <div className="cv-error" title={fetchError}>
          {fetchError}
        </div>
      )}

      {fetchedModels.length > 0 && (
        <div className="cv-fetch-panel">
          <div className="cv-fetch-head">
            <input
              type="text"
              className="cv-input"
              value={fetchSearch}
              placeholder={t('搜索模型…')}
              onChange={(e) => setFetchSearch(e.target.value)}
            />
            <button
              type="button"
              className="btn"
              onClick={() => onSelectAllFetched(filteredFetched.map((m) => m.id))}
            >
              {t('全选')}
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => onInvertFetched(filteredFetched.map((m) => m.id))}
            >
              {t('反选')}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={fetchSelected.size === 0}
              onClick={onImportFetched}
            >
              {t('一键导入 ({n})', { n: fetchSelected.size })}
            </button>
          </div>
          <div className="cv-fetch-list">
            {filteredFetched.length === 0 ? (
              <div className="cv-hint">{t('无匹配模型')}</div>
            ) : (
              filteredFetched.map((info) => {
                const checked = fetchSelected.has(info.id);
                const exists = models.some((m) => m.id === info.id);
                const fullTitle =
                  info.name && info.name !== info.id ? `${info.name} · ${info.id}` : info.id;
                return (
                  <label
                    key={info.id}
                    className={`cv-fetch-item${checked ? ' is-checked' : ''}`}
                    title={fullTitle}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => onToggleFetchSelect(info.id)}
                    />
                    <span className="cv-fetch-name">{info.name || info.id}</span>
                    {info.name && info.name !== info.id && (
                      <span className="cv-fetch-id">{info.id}</span>
                    )}
                    {exists && <span className="cv-badge">{t('已存在')}</span>}
                  </label>
                );
              })
            )}
          </div>
        </div>
      )}

      <div className="cv-model-list">
        {models.length === 0 ? (
          <div className="cv-hint cv-model-empty">
            {t('尚未导入模型，可拉取后一键导入或手动添加')}
          </div>
        ) : (
          models.map((m) => {
            const draft = pricingDrafts[m.id] ?? draftFromPricing(m.pricing);
            const summary = pricingSummary(draft);
            const isPricingOpen = openPricingId === m.id;
            return (
              <div className="cv-model-item" key={m.id}>
                <div className="cv-model-row">
                  <span
                    className="cv-model-main"
                    title={m.name && m.name !== m.id ? `${m.name} · ${m.id}` : m.id}
                  >
                    <span className="cv-model-name">{m.name || m.id}</span>
                    {m.name && m.name !== m.id && <span className="cv-model-id">{m.id}</span>}
                  </span>
                  <div className="cv-model-protos" title={t('仅对已开启的上游协议生效')}>
                    {PROTOCOL_ORDER.map((p) => {
                      const active = m.protocols.includes(p);
                      const endpointOff = !enabledProtocols.includes(p);
                      return (
                        <button
                          key={p}
                          type="button"
                          className={`cv-proto-chip${active ? ' active' : ''}${
                            endpointOff ? ' is-endpoint-off' : ''
                          }`}
                          title={
                            endpointOff
                              ? `${PROTOCOL_META[p].label} · ${t('未开启此协议')}`
                              : PROTOCOL_META[p].label
                          }
                          onClick={() => onToggleModelProtocol(m, p)}
                        >
                          {PROTOCOL_META[p].short}
                        </button>
                      );
                    })}
                  </div>
                  {m.protocols.includes('anthropic') && (
                    <button
                      type="button"
                      className={`cv-1m-toggle${m.context1m ? ' active' : ''}`}
                      title={t('启用 1M 上下文窗口')}
                      aria-pressed={Boolean(m.context1m)}
                      onClick={() => onToggleModelContext1m(m.id, !m.context1m)}
                    >
                      1M
                    </button>
                  )}
                  <button
                    type="button"
                    className={`cv-pricing-trigger${summary ? ' has-pricing' : ''}${
                      isPricingOpen ? ' active' : ''
                    }`}
                    title={summary ? pricingFullTitle(draft) : t('配置每百万 Token 单价')}
                    aria-expanded={isPricingOpen}
                    onClick={() => onOpenPricingIdChange(isPricingOpen ? null : m.id)}
                  >
                    {summary ?? t('单价')}
                  </button>
                  <label className="switch" title={m.enabled ? t('已启用') : t('已停用')}>
                    <input
                      type="checkbox"
                      checked={m.enabled}
                      onChange={(e) => onToggleModelEnabled(m.id, e.target.checked)}
                    />
                    <span className="slider" />
                  </label>
                  <button
                    type="button"
                    className="icon-btn"
                    title={t('删除模型')}
                    onClick={() => onRemoveModel(m.id)}
                  >
                    ✕
                  </button>
                </div>

                {isPricingOpen && (
                  <CredentialModelPricingPanel
                    model={m}
                    draft={draft}
                    pricingPresets={pricingPresets}
                    onClose={() => onOpenPricingIdChange(null)}
                    onFieldChange={onPricingFieldChange}
                    onCurrencyChange={onPricingCurrencyChange}
                    onApplyPreset={onApplyPricingPreset}
                    onClear={onClearModelPricing}
                  />
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
