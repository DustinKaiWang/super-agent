import type {
  CredentialAdapterId,
  CredentialNodeStatus,
  CredentialProtocol,
} from '@super-agent/protocol';
import { t } from '../../i18n/index.ts';
import {
  formatProbeSummary,
  normalizeCredentialBaseUrl,
} from '../../lib/credential-endpoints.ts';
import {
  ADAPTER_META,
  ALL_ADAPTER_IDS,
  PROTOCOL_META,
  PROTOCOL_ORDER,
  effectiveRowUrl,
  summarizeAdapterCliReadiness,
  type EndpointRow,
  type TestState,
} from './credential-ui-helpers.ts';

export interface ApiCredentialEndpointsSectionProps {
  sharedBaseUrl: string;
  endpointRows: readonly EndpointRow[];
  overridesOpen: boolean;
  overrideCount: number;
  probeResults: Record<string, TestState>;
  fixAnthropicUsage: boolean;
  checkedProtocols: readonly CredentialProtocol[];
  onSharedBaseUrlChange: (value: string) => void;
  onToggleOverridesOpen: () => void;
  onPatchEndpoint: (protocol: CredentialProtocol, patch: Partial<EndpointRow>) => void;
  onProbe: (row: EndpointRow) => void;
  onToggleFixAnthropicUsage: (value: boolean) => void;
}

export function ApiCredentialEndpointsSection({
  sharedBaseUrl,
  endpointRows,
  overridesOpen,
  overrideCount,
  probeResults,
  fixAnthropicUsage,
  checkedProtocols,
  onSharedBaseUrlChange,
  onToggleOverridesOpen,
  onPatchEndpoint,
  onProbe,
  onToggleFixAnthropicUsage,
}: ApiCredentialEndpointsSectionProps) {
  return (
    <>
      <div className="cv-field cv-base-field">
        <label className="cv-field-label">{t('服务地址 (Base URL)')}</label>
        <input
          type="text"
          className="cv-input"
          value={sharedBaseUrl}
          spellCheck={false}
          autoComplete="off"
          placeholder="https://api.example.com"
          onChange={(e) => onSharedBaseUrlChange(e.target.value)}
        />
        <div className="cv-field-hint">
          {t('填一次域名即可，各上游协议自动派生端点路径；若厂商分路径可展开下方高级区单独覆写')}
        </div>
      </div>

      <div className="cv-section">
        <div className="cv-section-title">{t('支持的上游协议')}</div>
        <div className="cv-proto-row">
          {PROTOCOL_ORDER.map((protocol) => {
            const row = endpointRows.find((r) => r.protocol === protocol)!;
            return (
              <label key={protocol} className={`cv-proto-check${row.enabled ? ' is-active' : ''}`}>
                <input
                  type="checkbox"
                  checked={row.enabled}
                  onChange={(e) => onPatchEndpoint(protocol, { enabled: e.target.checked })}
                />
                <span>{PROTOCOL_META[protocol].label}</span>
              </label>
            );
          })}
        </div>
      </div>

      <div className="cv-section cv-fold-section">
        <button
          type="button"
          className="cv-fold-toggle"
          aria-expanded={overridesOpen}
          onClick={onToggleOverridesOpen}
        >
          <span className="cv-fold-caret" aria-hidden="true">{overridesOpen ? '▾' : '▸'}</span>
          <span className="cv-fold-title">{t('高级：按协议路径覆写')}</span>
          {overrideCount > 0 && <span className="cv-badge">{t('已自定义路径')}</span>}
          <span className="cv-fold-hint">{overridesOpen ? t('收起') : t('展开')}</span>
        </button>
        {overridesOpen && (
          <div className="cv-ep-list">
            {endpointRows.map((row) => {
              const res = probeResults[row.protocol];
              const testing = Boolean(res?.testing);
              const effectiveUrl = effectiveRowUrl(row, sharedBaseUrl);
              const summary =
                res && !testing
                  ? formatProbeSummary({
                      ok: Boolean(res.ok),
                      latencyMs: res.latencyMs,
                      statusCode: res.statusCode,
                      error: res.error,
                    })
                  : null;
              return (
                <div className="cv-ep-row" key={row.protocol}>
                  <div className="cv-ep-name">
                    <span className="cv-ep-label">{PROTOCOL_META[row.protocol].label}</span>
                  </div>
                  {row.custom ? (
                    <input
                      type="text"
                      className="cv-input"
                      value={row.overrideUrl}
                      spellCheck={false}
                      placeholder="https://api.example.com"
                      onChange={(e) => onPatchEndpoint(row.protocol, { overrideUrl: e.target.value })}
                    />
                  ) : (
                    <span className="cv-ep-preview" title={effectiveUrl || undefined}>
                      {effectiveUrl || t('填写上方 Base URL 后自动派生')}
                    </span>
                  )}
                  <button
                    type="button"
                    className="btn cv-ep-btn"
                    onClick={() =>
                      row.custom
                        ? onPatchEndpoint(row.protocol, { custom: false, overrideUrl: '' })
                        : onPatchEndpoint(row.protocol, {
                            custom: true,
                            overrideUrl: normalizeCredentialBaseUrl(row.protocol, sharedBaseUrl),
                          })
                    }
                  >
                    {row.custom ? t('恢复默认') : t('覆写')}
                  </button>
                  <button
                    type="button"
                    className="btn cv-ep-test"
                    disabled={!row.enabled || !effectiveUrl || testing}
                    onClick={() => onProbe(row)}
                  >
                    {testing ? t('测试中…') : t('测试')}
                  </button>
                  {summary && (
                    <span className={`cv-ep-res ${res?.ok ? 'ok' : 'err'}`} title={t(summary.title)}>
                      {t(summary.text)}
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {checkedProtocols.includes('anthropic') && (
        <label className="cv-usage-fix">
          <span className="cv-usage-fix-text">
            <span className="cv-usage-fix-title">{t('修正中转 Usage 计数（防误触发压缩循环）')}</span>
            <span className="cv-usage-fix-hint">
              {t('仅用于会将缓存重复计入 input_tokens 的第三方 Anthropic 中转；官方直连无需开启。')}
            </span>
          </span>
          <span className="switch">
            <input
              type="checkbox"
              checked={fixAnthropicUsage}
              onChange={(e) => onToggleFixAnthropicUsage(e.target.checked)}
            />
            <span className="slider" />
          </span>
        </label>
      )}
    </>
  );
}

export interface ApiCredentialAdapterSelectorProps {
  compatibleAdapters: readonly CredentialAdapterId[];
  selectedAdapters: readonly CredentialAdapterId[];
  nodes: readonly CredentialNodeStatus[];
  targetNodeIds: readonly string[];
  onToggleAdapter: (id: CredentialAdapterId) => void;
}

export function ApiCredentialAdapterSelector({
  compatibleAdapters,
  selectedAdapters,
  nodes,
  targetNodeIds,
  onToggleAdapter,
}: ApiCredentialAdapterSelectorProps) {
  return (
    <div className="cv-section">
      <div className="cv-section-title">{t('启用 Harness（按原生协议兼容）')}</div>
      <div className="cv-opt-grid">
        {ALL_ADAPTER_IDS.map((id) => {
          const meta = ADAPTER_META[id];
          const compatible = compatibleAdapters.includes(id);
          const checked = compatible && selectedAdapters.includes(id);
          const cli = summarizeAdapterCliReadiness(id, nodes, targetNodeIds);
          const requiredLabel = t(meta.requiredProtocolsLabel);
          return (
            <div
              key={id}
              className={`cv-opt-card${checked ? ' is-selected' : ''}${compatible ? '' : ' is-disabled'}`}
              onClick={() => {
                if (compatible) onToggleAdapter(id);
              }}
            >
              <div className="cv-opt-row">
                <label className="cv-opt-left" onClick={(e) => e.stopPropagation()}>
                  <input
                    type="checkbox"
                    disabled={!compatible}
                    checked={checked}
                    onChange={() => {
                      if (compatible) onToggleAdapter(id);
                    }}
                  />
                  <span className="cv-opt-name">{meta.label}</span>
                </label>
                <span className="cv-badge cv-badge-muted">
                  {compatible ? cli.label : t('不可用')}
                </span>
              </div>
              <span
                className="cv-opt-sub"
                title={
                  compatible
                    ? requiredLabel
                    : t('需要 {p}', { p: requiredLabel })
                }
              >
                {compatible
                  ? t('支持：{p}', { p: requiredLabel })
                  : t('需先开启 {p}', { p: requiredLabel })}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
