import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type {
  CredentialModel,
  CredentialModelPricing,
  CredentialProtocol,
  CredentialPublic,
  ModelPricingPreset,
} from '@super-agent/protocol';
import {
  createCredential,
  deleteCredential,
  fetchCredentialModels,
  fetchPricingPresets,
  fetchSavedCredentialModels,
  listCredentials,
  probeCredential,
  reorderCredentials,
  testSavedCredential,
  updateCredential,
  type CredentialEndpointInput,
  type CredentialModelInfo,
  type CredentialModelInput,
} from '../lib/credentials-api.ts';
import { t, useLang } from '../i18n/index.ts';
import {
  VISIBLE_ENDPOINT_PROTOCOLS,
  alignModelsToEnabledProtocols,
  findModelsWithoutEnabledProtocol,
  formatProbeSummary,
  inferCredentialEndpoints,
  isCredentialHttpUrl,
  normalizeCredentialBaseUrl,
  syncOrphanedModelsToProtocol,
} from '../lib/credential-endpoints.ts';
import './credentials-view.css';

/* ============================================================
   CredentialsView — unified wallet for API keys, protocols,
   endpoints and model catalog (Wave 3-A subtraction UI).
   ============================================================ */

const PROTOCOL_ORDER: CredentialProtocol[] = [...VISIBLE_ENDPOINT_PROTOCOLS];

/** Legacy protocol kept for backward compatibility, hidden from the UI. */
const HIDDEN_LEGACY_PROTOCOLS: CredentialProtocol[] = ['openai-audio'];

const PROTOCOL_META: Record<
  CredentialProtocol,
  { label: string; hint: string; short: string }
> = {
  anthropic: { label: 'Anthropic', hint: '适配 Claude Code', short: 'Anthropic' },
  'openai-responses': { label: 'OpenAI Responses', hint: '适配 Codex', short: 'Responses' },
  'openai-chat': { label: 'OpenAI Chat', hint: '适配 DeepSeek', short: 'Chat' },
  'openai-audio': { label: 'OpenAI Audio', hint: '适配飞书语音 ASR', short: 'Audio' },
};

interface TestState {
  testing?: boolean;
  ok?: boolean;
  latencyMs?: number;
  statusCode?: number;
  error?: string;
}

type CardTestStates = Record<string, Record<string, TestState>>;

interface EndpointRow {
  protocol: CredentialProtocol;
  enabled: boolean;
  custom: boolean;
  overrideUrl: string;
}

function effectiveRowUrl(row: EndpointRow, sharedBaseUrl: string): string {
  return normalizeCredentialBaseUrl(
    row.protocol,
    row.custom ? row.overrideUrl : sharedBaseUrl,
  );
}

interface ParsedHeaders {
  headers: Record<string, string>;
  invalidLines: number[];
}

const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

function formatCustomHeaders(headers: Record<string, string>): string {
  return Object.entries(headers)
    .map(([key, value]) => `${key}: ${value}`)
    .join('\n');
}

function parseCustomHeadersText(text: string): ParsedHeaders {
  const headers: Record<string, string> = {};
  const invalidLines: number[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    const colon = line.indexOf(':');
    if (colon <= 0) {
      invalidLines.push(i + 1);
      continue;
    }
    const key = line.slice(0, colon).trim();
    if (!key || !HEADER_NAME_RE.test(key)) {
      invalidLines.push(i + 1);
      continue;
    }
    headers[key] = line.slice(colon + 1).trim();
  }
  return { headers, invalidLines };
}

function enabledProtocolsOf(cred: CredentialPublic): CredentialProtocol[] {
  return cred.endpoints
    .filter((ep) => ep.enabled !== false && PROTOCOL_ORDER.includes(ep.protocol))
    .map((ep) => ep.protocol);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/* ============================================================
   Inline model pricing draft helpers
   ============================================================ */

type PricingCurrency = 'USD' | 'CNY';

const CURRENCY_SYMBOL: Record<PricingCurrency, string> = {
  USD: '$',
  CNY: '¥',
};

interface PricingDraft {
  currency: PricingCurrency;
  input: string;
  output: string;
  cacheRead: string;
  cacheCreation: string;
  /** True once the user edited/applied/cleared pricing for this model. */
  touched: boolean;
  /** True when the user explicitly cleared pricing (submits `pricing: null`). */
  cleared: boolean;
}

function numberToInput(value: number | undefined): string {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : '';
}

function draftFromPricing(pricing: CredentialModelPricing | undefined): PricingDraft {
  return {
    currency: pricing?.currency === 'CNY' ? 'CNY' : 'USD',
    input: numberToInput(pricing?.inputPerMillion),
    output: numberToInput(pricing?.outputPerMillion),
    cacheRead: numberToInput(pricing?.cacheReadPerMillion),
    cacheCreation: numberToInput(pricing?.cacheCreationPerMillion),
    touched: false,
    cleared: false,
  };
}

function draftFromPreset(preset: ModelPricingPreset): PricingDraft {
  return {
    ...draftFromPricing(preset.pricing),
    touched: true,
    cleared: false,
  };
}

interface ParsedPricingDraft {
  pricing?: CredentialModelPricing;
  allEmpty: boolean;
  error?: string;
}

function parsePricingDraft(draft: PricingDraft): ParsedPricingDraft {
  const entries: Array<{
    label: string;
    raw: string;
    key:
      | 'inputPerMillion'
      | 'outputPerMillion'
      | 'cacheReadPerMillion'
      | 'cacheCreationPerMillion';
  }> = [
    { label: t('输入 / 1M'), raw: draft.input, key: 'inputPerMillion' },
    { label: t('输出 / 1M'), raw: draft.output, key: 'outputPerMillion' },
    { label: t('缓存读 / 1M'), raw: draft.cacheRead, key: 'cacheReadPerMillion' },
    { label: t('缓存写 / 1M'), raw: draft.cacheCreation, key: 'cacheCreationPerMillion' },
  ];
  const pricing: CredentialModelPricing = { currency: draft.currency };
  let allEmpty = true;
  for (const entry of entries) {
    const trimmed = entry.raw.trim();
    if (trimmed === '') continue;
    const num = Number(trimmed);
    if (!Number.isFinite(num)) {
      return {
        allEmpty: false,
        error: t('{field} 请输入有效数字', { field: entry.label }),
      };
    }
    if (num < 0) {
      return {
        allEmpty: false,
        error: t('{field} 不能为负数', { field: entry.label }),
      };
    }
    pricing[entry.key] = num;
    allEmpty = false;
  }
  if (allEmpty) return { allEmpty: true };
  return { allEmpty: false, pricing };
}

function formatCompactPrice(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '—';
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0) return trimmed;
  return Number.isInteger(num) ? String(num) : String(Number(num.toFixed(4)));
}

function pricingSummary(draft: PricingDraft): string | null {
  const hasAny =
    draft.input.trim() !== '' ||
    draft.output.trim() !== '' ||
    draft.cacheRead.trim() !== '' ||
    draft.cacheCreation.trim() !== '';
  if (!hasAny) return null;
  const sym = CURRENCY_SYMBOL[draft.currency];
  return `${sym}${formatCompactPrice(draft.input)}/${formatCompactPrice(draft.output)}`;
}

function pricingFullTitle(draft: PricingDraft): string {
  const sym = CURRENCY_SYMBOL[draft.currency];
  const part = (value: string) => (value.trim() ? `${sym}${formatCompactPrice(value)}` : '—');
  return t('每 1M Tokens：输入 {input} · 输出 {output} · 缓存读 {cacheRead} · 缓存写 {cacheCreation}', {
    input: part(draft.input),
    output: part(draft.output),
    cacheRead: part(draft.cacheRead),
    cacheCreation: part(draft.cacheCreation),
  });
}

function isInvalidPriceValue(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const num = Number(trimmed);
  return !Number.isFinite(num) || num < 0;
}

function presetMatchesModelId(pattern: string, modelId: string): boolean {
  const trimmed = pattern.trim();
  if (!trimmed) return false;
  if (trimmed.includes('*')) {
    const escaped = trimmed.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    try {
      if (new RegExp(`^${escaped}$`, 'i').test(modelId)) return true;
    } catch {
      /* fall through to regex / substring matching */
    }
  }
  try {
    return new RegExp(trimmed, 'i').test(modelId);
  } catch {
    return modelId.toLowerCase().includes(trimmed.toLowerCase());
  }
}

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
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [reordering, setReordering] = useState(false);
  const [testStates, setTestStates] = useState<CardTestStates>({});

  const [dragId, setDragId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);

  const [editor, setEditor] = useState<{ credential: CredentialPublic | null } | null>(null);

  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const list = await listCredentials();
      setCredentials(list);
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
    const next = orderedIds
      .map((id) => byId.get(id))
      .filter((c): c is CredentialPublic => Boolean(c));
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
    if (protos.length === 0) {
      onToast(t('未启用协议端点'));
      return;
    }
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

  const handleEditorSaved = (saved: CredentialPublic) => {
    setEditor(null);
    setCredentials((prev) => {
      const exists = prev.some((c) => c.id === saved.id);
      return exists ? prev.map((c) => (c.id === saved.id ? saved : c)) : [...prev, saved];
    });
    onToast(t('凭据已保存'));
    notifyChanged();
    void load(true);
  };

  return (
    <div className="cv-view">
      <header className="cv-head">
        <div className="cv-head-text">
          <h1 className="cv-title">{t('凭据与模型')}</h1>
          <p
            className="cv-sub"
            title={t(
              '一次录入 Key 与支持的接口协议，所有在线节点的兼容 SDK 引擎自动复用；同协议按排序自动故障转移',
            )}
          >
            {t(
              '一次录入 Key 与支持的接口协议，所有在线节点的兼容 SDK 引擎自动复用；同协议按排序自动故障转移',
            )}
          </p>
        </div>
        <div className="cv-head-actions">
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => setEditor({ credential: null })}
          >
            {t('+ 新增凭据')}
          </button>
          {onClose && (
            <button className="sm-close" title={t('关闭设置 (Esc)')} onClick={onClose}>
              ×
            </button>
          )}
        </div>
      </header>

      <div className="cv-scroll">
        {loading ? (
          <div className="cv-state">{t('正在加载凭据…')}</div>
        ) : loadError ? (
          <div className="cv-state">
            <span className="cv-error cv-state-error" title={loadError}>
              {loadError}
            </span>
            <button type="button" className="btn" onClick={() => void load()}>
              {t('重试')}
            </button>
          </div>
        ) : credentials.length === 0 ? (
          <div className="cv-state">
            <div className="cv-empty-title">{t('还没有凭据')}</div>
            <p className="cv-hint">
              {t('点击右上角「+ 新增凭据」，录入一次 Key 即可供全部在线节点复用。')}
            </p>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => setEditor({ credential: null })}
            >
              {t('+ 新增凭据')}
            </button>
          </div>
        ) : (
          <div className="cv-list">
            {credentials.map((cred, idx) => {
              const protos = enabledProtocolsOf(cred);
              const states = testStates[cred.id];
              return (
                <div
                  key={cred.id}
                  className={`cv-card${dragId === cred.id ? ' is-dragging' : ''}${
                    dragOverId === cred.id && dragId && dragId !== cred.id ? ' is-drag-over' : ''
                  }${!cred.enabled ? ' is-disabled' : ''}`}
                  draggable
                  onDragStart={(e) => {
                    setDragId(cred.id);
                    e.dataTransfer.effectAllowed = 'move';
                    e.dataTransfer.setData('text/plain', cred.id);
                  }}
                  onDragOver={(e) => {
                    if (!dragId) return;
                    e.preventDefault();
                    e.dataTransfer.dropEffect = 'move';
                    if (dragOverId !== cred.id) setDragOverId(cred.id);
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    handleDrop(cred.id);
                  }}
                  onDragEnd={() => {
                    setDragId(null);
                    setDragOverId(null);
                  }}
                >
                  <div className="cv-card-head">
                    <span className="cv-drag-handle" title={t('拖拽排序')} aria-hidden="true">
                      ⋮⋮
                    </span>
                    <span className="cv-order">#{idx + 1}</span>
                    <span className="cv-card-name" title={cred.name}>
                      {cred.name || t('未命名凭据')}
                    </span>
                    <span
                      className="cv-masked-key"
                      title={cred.hasApiKey ? cred.apiKeyMasked : undefined}
                    >
                      {cred.hasApiKey ? cred.apiKeyMasked : t('未设置 Key')}
                    </span>
                    <label
                      className="switch"
                      title={cred.enabled ? t('已启用') : t('已停用')}
                    >
                      <input
                        type="checkbox"
                        checked={cred.enabled}
                        disabled={togglingId === cred.id}
                        onChange={(e) => void handleToggleEnabled(cred, e.target.checked)}
                      />
                      <span className="slider" />
                    </label>
                  </div>

                  <div className="cv-card-meta">
                    <div className="cv-proto-pills">
                      {protos.length === 0 ? (
                        <span className="cv-hint">{t('未启用协议端点')}</span>
                      ) : (
                        protos.map((p) => (
                          <span
                            key={p}
                            className="cv-badge"
                            title={`${PROTOCOL_META[p].label} · ${t(PROTOCOL_META[p].hint)}`}
                          >
                            {PROTOCOL_META[p].label}
                          </span>
                        ))
                      )}
                      {cred.fixAnthropicUsage === true && (
                        <span
                          className="cv-badge cv-badge-usage"
                          title={t('修正中转 Usage 计数（防误触发压缩循环）')}
                        >
                          {t('Usage 修正')}
                        </span>
                      )}
                    </div>
                    <span className="cv-model-count">
                      {t('{n} 个模型', { n: cred.models.length })}
                    </span>
                  </div>

                  {states && Object.keys(states).length > 0 && (
                    <div className="cv-card-tests">
                      {Object.entries(states)
                        .filter(([proto]) => PROTOCOL_ORDER.includes(proto as CredentialProtocol))
                        .map(([proto, st]) => {
                        const meta = PROTOCOL_META[proto as CredentialProtocol];
                        const label = meta?.label ?? proto;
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
                            ? `${label} ${summary!.title}`
                            : `${label} · ${st.error || t('失败')}`;
                        return (
                          <span
                            key={proto}
                            className={`cv-test-pill ${
                              st.testing ? 'testing' : st.ok ? 'ok' : 'err'
                            }`}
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
                        disabled={idx === 0 || reordering}
                        onClick={() => moveCredential(idx, -1)}
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        className="btn cv-move-btn"
                        title={t('下移')}
                        disabled={idx === credentials.length - 1 || reordering}
                        onClick={() => moveCredential(idx, 1)}
                      >
                        ↓
                      </button>
                    </div>
                    <div className="cv-card-actions">
                      <button
                        type="button"
                        className="btn"
                        disabled={testingId === cred.id || protos.length === 0}
                        onClick={() => void handleTestCard(cred)}
                      >
                        {testingId === cred.id ? t('测试中…') : t('一键测活')}
                      </button>
                      <button
                        type="button"
                        className="btn"
                        onClick={() => setEditor({ credential: cred })}
                      >
                        {t('编辑')}
                      </button>
                      {confirmDeleteId === cred.id ? (
                        <>
                          <button
                            type="button"
                            className="btn cv-danger-btn"
                            disabled={deletingId === cred.id}
                            onClick={() => void handleDelete(cred)}
                          >
                            {deletingId === cred.id ? t('删除中…') : t('确认删除')}
                          </button>
                          <button
                            type="button"
                            className="btn"
                            disabled={deletingId === cred.id}
                            onClick={() => setConfirmDeleteId(null)}
                          >
                            {t('取消')}
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-ghost-danger"
                          onClick={() => setConfirmDeleteId(cred.id)}
                        >
                          {t('删除')}
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {editor && (
        <CredentialEditorModal
          key={editor.credential?.id ?? 'new'}
          credential={editor.credential}
          onClose={() => setEditor(null)}
          onSaved={handleEditorSaved}
          onToast={onToast}
        />
      )}
    </div>
  );
}

/* ============================================================
   Create / Edit credential modal
   ============================================================ */

interface CredentialEditorModalProps {
  credential: CredentialPublic | null;
  onClose: () => void;
  onSaved: (credential: CredentialPublic) => void;
  onToast: (msg: string) => void;
}

function CredentialEditorModal({
  credential,
  onClose,
  onSaved,
  onToast,
}: CredentialEditorModalProps) {
  useLang();
  const editing = Boolean(credential);

  const [name, setName] = useState(credential?.name ?? '');
  const [apiKey, setApiKey] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [sharedBaseUrl, setSharedBaseUrl] = useState(
    () => inferCredentialEndpoints(credential?.endpoints ?? []).baseUrl,
  );
  const [endpointRows, setEndpointRows] = useState<EndpointRow[]>(() => {
    const inferred = inferCredentialEndpoints(credential?.endpoints ?? []);
    return PROTOCOL_ORDER.map((protocol) => {
      const ep = credential?.endpoints.find((item) => item.protocol === protocol);
      const override = inferred.overrides[protocol];
      return {
        protocol,
        enabled: ep ? ep.enabled !== false : false,
        custom: override !== undefined,
        overrideUrl: override ?? '',
      };
    });
  });
  const [models, setModels] = useState<CredentialModel[]>(() =>
    (credential?.models ?? []).map((m) => ({ ...m, protocols: [...m.protocols] })),
  );
  const [headersText, setHeadersText] = useState(() =>
    formatCustomHeaders(credential?.customHeaders ?? {}),
  );
  const [headersOpen, setHeadersOpen] = useState(
    () => Object.keys(credential?.customHeaders ?? {}).length > 0,
  );
  const [fixAnthropicUsage, setFixAnthropicUsage] = useState(
    credential?.fixAnthropicUsage === true,
  );

  const [pricingDrafts, setPricingDrafts] = useState<Record<string, PricingDraft>>(() => {
    const drafts: Record<string, PricingDraft> = {};
    for (const m of credential?.models ?? []) {
      drafts[m.id] = draftFromPricing(m.pricing);
    }
    return drafts;
  });
  const [openPricingId, setOpenPricingId] = useState<string | null>(null);
  const [pricingPresets, setPricingPresets] = useState<ModelPricingPreset[]>([]);

  useEffect(() => {
    let cancelled = false;
    void fetchPricingPresets().then((list) => {
      if (!cancelled) setPricingPresets(list);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const [probeResults, setProbeResults] = useState<Record<string, TestState>>({});
  const [fetchProtocolChoice, setFetchProtocolChoice] =
    useState<CredentialProtocol>('anthropic');
  const [fetchingModels, setFetchingModels] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [fetchedModels, setFetchedModels] = useState<CredentialModelInfo[]>([]);
  const [fetchSearch, setFetchSearch] = useState('');
  const [fetchSelected, setFetchSelected] = useState<Set<string>>(new Set());
  const [manualModelId, setManualModelId] = useState('');

  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const parsedHeaders = useMemo(() => parseCustomHeadersText(headersText), [headersText]);
  const headerCount = Object.keys(parsedHeaders.headers).length;

  const enabledProtocols = useMemo(
    () =>
      endpointRows
        .filter((row) => row.enabled && effectiveRowUrl(row, sharedBaseUrl) !== '')
        .map((row) => row.protocol),
    [endpointRows, sharedBaseUrl],
  );
  const activeFetchProtocol: CredentialProtocol = enabledProtocols.includes(
    fetchProtocolChoice,
  )
    ? fetchProtocolChoice
    : (enabledProtocols[0] ?? 'anthropic');

  /**
   * Enabled models bound to no enabled endpoint never reach an engine, so the
   * catalog surfaces them with a one-click fix instead of failing silently.
   */
  const orphanedModels = useMemo(
    () =>
      enabledProtocols.length === 0
        ? []
        : findModelsWithoutEnabledProtocol(models, enabledProtocols),
    [models, enabledProtocols],
  );
  const [endpointAutoLinkNote, setEndpointAutoLinkNote] = useState<string | null>(null);

  const filteredFetched = useMemo(() => {
    const q = fetchSearch.trim().toLowerCase();
    if (!q) return fetchedModels;
    return fetchedModels.filter(
      (m) => m.id.toLowerCase().includes(q) || m.name.toLowerCase().includes(q),
    );
  }, [fetchedModels, fetchSearch]);

  const patchEndpoint = (protocol: CredentialProtocol, patch: Partial<EndpointRow>) => {
    const currentRow = endpointRows.find((row) => row.protocol === protocol);
    const nextRows = endpointRows.map((row) =>
      row.protocol === protocol ? { ...row, ...patch } : row,
    );
    setEndpointRows(nextRows);
    setEndpointAutoLinkNote(null);
    // Turning an endpoint ON rescues models that no longer match any enabled
    // endpoint (e.g. Anthropic off, then Responses on): without this they look
    // configured yet are never synced to Codex/DeepSeek.
    if (patch.enabled === true && currentRow?.enabled === false) {
      const nextEnabled = nextRows
        .filter((row) => row.enabled && effectiveRowUrl(row, sharedBaseUrl) !== '')
        .map((row) => row.protocol);
      if (nextEnabled.includes(protocol)) {
        const synced = syncOrphanedModelsToProtocol(models, protocol, nextEnabled);
        if (synced.updatedCount > 0) {
          setModels(synced.models);
          setEndpointAutoLinkNote(
            t('已为 {n} 个未关联任何已开启端点的模型自动勾选 {protocol}', {
              n: synced.updatedCount,
              protocol: PROTOCOL_META[protocol].label,
            }),
          );
        }
      }
    }
    setProbeResults((prev) => {
      if (!(protocol in prev)) return prev;
      const next = { ...prev };
      delete next[protocol];
      return next;
    });
    if (
      protocol === activeFetchProtocol &&
      (patch.enabled !== undefined ||
        patch.custom !== undefined ||
        patch.overrideUrl !== undefined)
    ) {
      setFetchedModels([]);
      setFetchSelected(new Set());
      setFetchError(null);
    }
  };

  const handleSharedBaseChange = (value: string) => {
    setSharedBaseUrl(value);
    setSaveError(null);
    const affected = endpointRows
      .filter((row) => !row.custom)
      .map((row) => row.protocol);
    if (affected.length === 0) return;
    setProbeResults((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const protocol of affected) {
        if (protocol in next) {
          delete next[protocol];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    if (affected.includes(activeFetchProtocol)) {
      setFetchedModels([]);
      setFetchSelected(new Set());
      setFetchError(null);
    }
  };

  const handleProbe = async (row: EndpointRow) => {
    const rawInput = (row.custom ? row.overrideUrl : sharedBaseUrl).trim();
    if (!rawInput) {
      setProbeResults((prev) => ({
        ...prev,
        [row.protocol]: { ok: false, error: t('请先填写 Base URL') },
      }));
      return;
    }
    if (!isCredentialHttpUrl(rawInput)) {
      setProbeResults((prev) => ({
        ...prev,
        [row.protocol]: {
          ok: false,
          error: t('Base URL 需为 http(s):// 开头的完整地址'),
        },
      }));
      return;
    }
    const baseUrl = normalizeCredentialBaseUrl(row.protocol, rawInput) || rawInput;
    if (parsedHeaders.invalidLines.length > 0) {
      setProbeResults((prev) => ({
        ...prev,
        [row.protocol]: { ok: false, error: t('请先修正自定义请求头格式') },
      }));
      return;
    }
    setProbeResults((prev) => ({ ...prev, [row.protocol]: { testing: true } }));
    try {
      const enabledModels = models.filter((m) => m.enabled !== false);
      const modelId =
        enabledModels.find((m) => m.protocols.includes(row.protocol))?.id ??
        enabledModels[0]?.id;
      const keyBlank = apiKey.trim() === '';
      let result: TestState;
      if (credential && keyBlank) {
        // Editing a saved credential with a blank key input always reuses the
        // stored key, regardless of protocol/new protocol or changed Base URL.
        const results = await testSavedCredential(credential.id, {
          protocol: row.protocol,
          baseUrl,
          customHeaders: parsedHeaders.headers,
          ...(modelId ? { modelId } : {}),
        });
        const r = results.find((item) => item.protocol === row.protocol) ?? results[0];
        result = r
          ? {
              ok: r.ok,
              latencyMs: r.latencyMs,
              ...(r.statusCode !== undefined ? { statusCode: r.statusCode } : {}),
              ...(r.ok ? {} : { error: r.error || t('失败') }),
            }
          : { ok: false, error: t('未返回测试结果') };
      } else {
        const r = await probeCredential({
          protocol: row.protocol,
          baseUrl,
          ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
          ...(modelId ? { modelId } : {}),
          customHeaders: parsedHeaders.headers,
        });
        result = {
          ok: r.ok,
          latencyMs: r.latencyMs,
          ...(r.statusCode !== undefined ? { statusCode: r.statusCode } : {}),
          ...(r.ok ? {} : { error: r.error || t('失败') }),
        };
      }
      setProbeResults((prev) => ({ ...prev, [row.protocol]: result }));
    } catch (err) {
      setProbeResults((prev) => ({
        ...prev,
        [row.protocol]: { ok: false, error: errorText(err) },
      }));
    }
  };

  const handleFetchModels = async () => {
    const protocol = activeFetchProtocol;
    const row = endpointRows.find((item) => item.protocol === protocol);
    const rawInput = (row?.custom ? row.overrideUrl : sharedBaseUrl).trim();
    if (!row || !row.enabled || !rawInput) {
      setFetchError(t('请先启用并填写对应协议的 Base URL'));
      return;
    }
    if (!isCredentialHttpUrl(rawInput)) {
      setFetchError(t('Base URL 需为 http(s):// 开头的完整地址'));
      return;
    }
    const baseUrl = normalizeCredentialBaseUrl(protocol, rawInput);
    if (parsedHeaders.invalidLines.length > 0) {
      setFetchError(t('请先修正自定义请求头格式'));
      return;
    }
    setFetchingModels(true);
    setFetchError(null);
    try {
      const savedEp = credential?.endpoints.find((ep) => ep.protocol === protocol);
      const keyBlank = apiKey.trim() === '';
      const sameUrl = Boolean(
        savedEp && normalizeCredentialBaseUrl(protocol, savedEp.baseUrl) === baseUrl,
      );
      let list: CredentialModelInfo[];
      if (credential && keyBlank && sameUrl) {
        const res = await fetchSavedCredentialModels(credential.id, {
          protocol,
          save: false,
          customHeaders: parsedHeaders.headers,
        });
        list = res.models;
      } else {
        list = await fetchCredentialModels({
          protocol,
          baseUrl,
          ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
          customHeaders: parsedHeaders.headers,
        });
      }
      setFetchedModels(list);
      setFetchSelected(new Set());
      setFetchSearch('');
    } catch (err) {
      setFetchError(errorText(err));
    } finally {
      setFetchingModels(false);
    }
  };

  const addModelToDraft = (
    id: string,
    displayName: string,
    protocol: CredentialProtocol,
  ) => {
    // Manual add pre-checks every enabled endpoint so the new model is
    // immediately usable by all enabled engines (fetch-import keeps using the
    // protocol it was fetched from).
    const defaults: CredentialProtocol[] =
      enabledProtocols.length > 0 ? [...enabledProtocols] : [protocol];
    setModels((prev) => {
      const next = prev.map((m) => ({ ...m, protocols: [...m.protocols] }));
      const existing = next.find((m) => m.id === id);
      if (existing) {
        for (const p of defaults) {
          if (!existing.protocols.includes(p)) existing.protocols.push(p);
        }
        return next;
      }
      next.push({
        id,
        name: displayName.trim() || id,
        protocols: defaults,
        defaultPerm: 'workspace-auto',
        enabled: true,
      });
      return next;
    });
  };

  const handleImportFetched = () => {
    const chosen = fetchedModels.filter((m) => fetchSelected.has(m.id));
    if (chosen.length === 0) {
      onToast(t('请先勾选要导入的模型'));
      return;
    }
    setModels((prev) => {
      const next = prev.map((m) => ({ ...m, protocols: [...m.protocols] }));
      for (const info of chosen) {
        const existing = next.find((m) => m.id === info.id);
        if (existing) {
          if (!existing.protocols.includes(activeFetchProtocol)) {
            existing.protocols.push(activeFetchProtocol);
          }
          continue;
        }
        next.push({
          id: info.id,
          name: info.name || info.id,
          protocols: [activeFetchProtocol],
          defaultPerm: 'workspace-auto',
          enabled: true,
        });
      }
      return next;
    });
    setFetchSelected(new Set());
    onToast(t('已导入 {n} 个模型', { n: chosen.length }));
  };

  const handleManualAdd = () => {
    const id = manualModelId.trim();
    if (!id) {
      onToast(t('请输入模型 ID'));
      return;
    }
    addModelToDraft(id, id, activeFetchProtocol);
    setManualModelId('');
  };

  const handleToggleModelEnabled = (id: string, enabled: boolean) => {
    setModels((prev) => prev.map((m) => (m.id === id ? { ...m, enabled } : m)));
  };

  const handleToggleModelContext1m = (id: string, enabled: boolean) => {
    setModels((prev) => prev.map((m) => (m.id === id ? { ...m, context1m: enabled } : m)));
  };

  const setModelPricingDraft = (
    model: CredentialModel,
    updater: (base: PricingDraft) => PricingDraft,
  ) => {
    setPricingDrafts((prev) => {
      const base = prev[model.id] ?? draftFromPricing(model.pricing);
      return { ...prev, [model.id]: updater(base) };
    });
  };

  const handlePricingFieldChange = (
    model: CredentialModel,
    field: 'input' | 'output' | 'cacheRead' | 'cacheCreation',
    value: string,
  ) => {
    setModelPricingDraft(model, (base) => ({
      ...base,
      [field]: value,
      touched: true,
      cleared: false,
    }));
  };

  const handlePricingCurrencyChange = (
    model: CredentialModel,
    currency: PricingCurrency,
  ) => {
    setModelPricingDraft(model, (base) => ({
      ...base,
      currency,
      touched: true,
      cleared: false,
    }));
  };

  const handleApplyPricingPreset = (
    model: CredentialModel,
    preset: ModelPricingPreset,
  ) => {
    setModelPricingDraft(model, () => draftFromPreset(preset));
  };

  const handleClearModelPricing = (model: CredentialModel) => {
    setModelPricingDraft(model, (base) => ({
      ...base,
      input: '',
      output: '',
      cacheRead: '',
      cacheCreation: '',
      touched: true,
      cleared: true,
    }));
  };

  const handleAlignModelsToEnabledProtocols = () => {
    const aligned = alignModelsToEnabledProtocols(models, enabledProtocols, true);
    if (aligned.updatedCount === 0) return;
    setModels(aligned.models);
    setEndpointAutoLinkNote(null);
    onToast(t('已为 {n} 个模型补齐已开启协议', { n: aligned.updatedCount }));
  };

  const handleToggleModelProtocol = (model: CredentialModel, protocol: CredentialProtocol) => {
    const has = model.protocols.includes(protocol);
    const visible = model.protocols.filter((p) => PROTOCOL_ORDER.includes(p));
    if (has && visible.length <= 1) {
      onToast(t('至少保留一个适用协议'));
      return;
    }
    if (has && enabledProtocols.includes(protocol)) {
      // Pills of switched-off endpoints may be unchecked freely, but a model
      // must always keep one protocol whose endpoint is actually enabled.
      const remaining = visible.filter((p) => p !== protocol && enabledProtocols.includes(p));
      if (remaining.length === 0) {
        onToast(t('至少保留一个已开启的协议端点'));
        return;
      }
    }
    if (!has) setEndpointAutoLinkNote(null);
    setModels((prev) =>
      prev.map((m) =>
        m.id === model.id
          ? {
              ...m,
              protocols: has
                ? m.protocols.filter((p) => p !== protocol)
                : [...m.protocols, protocol],
            }
          : m,
      ),
    );
  };

  const handleRemoveModel = (id: string) => {
    setModels((prev) => prev.filter((m) => m.id !== id));
    setPricingDrafts((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setOpenPricingId((prev) => (prev === id ? null : prev));
  };

  const handleSave = async () => {
    const trimmedName = name.trim();
    if (!trimmedName) {
      setSaveError(t('请填写凭据名称'));
      return;
    }
    if (parsedHeaders.invalidLines.length > 0) {
      setHeadersOpen(true);
      setSaveError(
        t('自定义请求头格式有误：第 {line} 行应为「Header: Value」', {
          line: parsedHeaders.invalidLines[0],
        }),
      );
      return;
    }
    const sharedRaw = sharedBaseUrl.trim();
    if (sharedRaw && !isCredentialHttpUrl(sharedRaw)) {
      setSaveError(t('Base URL 需为 http(s):// 开头的完整地址'));
      return;
    }
    const endpointsPayload: CredentialEndpointInput[] = [];
    for (const row of endpointRows) {
      const rawUrl = (row.custom ? row.overrideUrl : sharedBaseUrl).trim();
      if (!rawUrl) {
        if (row.enabled) {
          setSaveError(t('已启用的协议必须填写 Base URL'));
          return;
        }
        continue;
      }
      if (!isCredentialHttpUrl(rawUrl)) {
        setSaveError(
          t('{protocol} 的 Base URL 需为 http(s):// 地址', {
            protocol: PROTOCOL_META[row.protocol].label,
          }),
        );
        return;
      }
      endpointsPayload.push({
        protocol: row.protocol,
        baseUrl: normalizeCredentialBaseUrl(row.protocol, rawUrl),
        enabled: row.enabled,
      });
    }
    // Preserve hidden legacy endpoints untouched so saving never drops them.
    for (const ep of credential?.endpoints ?? []) {
      if (!HIDDEN_LEGACY_PROTOCOLS.includes(ep.protocol)) continue;
      const baseUrl = ep.baseUrl.trim();
      if (!baseUrl) continue;
      endpointsPayload.push({
        protocol: ep.protocol,
        baseUrl,
        enabled: ep.enabled !== false,
      });
    }
    const modelsPayload: CredentialModelInput[] = [];
    for (const m of models) {
      const draft = pricingDrafts[m.id];
      let pricingOut: CredentialModelPricing | null | undefined;
      if (!draft || !draft.touched) {
        pricingOut = m.pricing;
      } else if (draft.cleared) {
        pricingOut = null;
      } else {
        const parsed = parsePricingDraft(draft);
        if (parsed.error) {
          setOpenPricingId(m.id);
          setSaveError(
            t('模型「{model}」的单价输入无效：{error}', {
              model: m.name.trim() || m.id,
              error: parsed.error,
            }),
          );
          return;
        }
        pricingOut = parsed.allEmpty ? null : parsed.pricing;
      }
      const payloadModel: CredentialModelInput = {
        ...m,
        name: m.name.trim() || m.id,
      };
      if (pricingOut === undefined) {
        delete payloadModel.pricing;
      } else {
        payloadModel.pricing = pricingOut;
      }
      modelsPayload.push(payloadModel);
    }
    setSaving(true);
    setSaveError(null);
    try {
      const key = apiKey.trim();
      const saved = credential
        ? await updateCredential(credential.id, {
            name: trimmedName,
            ...(key ? { apiKey: key } : {}),
            endpoints: endpointsPayload,
            models: modelsPayload,
            customHeaders: parsedHeaders.headers,
            fixAnthropicUsage,
          })
        : await createCredential({
            name: trimmedName,
            apiKey: key,
            endpoints: endpointsPayload,
            models: modelsPayload,
            customHeaders: parsedHeaders.headers,
            fixAnthropicUsage,
          });
      onSaved(saved);
    } catch (err) {
      setSaveError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  const selectValue = enabledProtocols.length > 0 ? activeFetchProtocol : '';

  return createPortal(
    <div className="cv-backdrop" onClick={onClose}>
      <div
        className="cv-modal"
        role="dialog"
        aria-modal="true"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="cv-modal-head">
          <div className="cv-modal-head-text">
            <span className="cv-modal-title">
              {editing ? t('编辑凭据') : t('新增凭据')}
            </span>
            <span className="cv-modal-sub">
              {t('Key 仅保存在主控服务，所有节点按协议自动复用')}
            </span>
          </div>
          <button
            type="button"
            className="icon-btn"
            title={t('关闭')}
            onClick={onClose}
          >
            ✕
          </button>
        </div>

        <div className="cv-modal-body">
          <div className="cv-form-grid">
            <div className="cv-field">
              <label className="cv-field-label">{t('凭据名称')}</label>
              <input
                type="text"
                className="cv-input"
                value={name}
                placeholder={t('例如：OpenCode Go 主通道')}
                onChange={(e) => setName(e.target.value)}
              />
            </div>
            <div className="cv-field">
              <label className="cv-field-label">{t('API Key')}</label>
              <div className="cv-key-row">
                <input
                  type={showKey ? 'text' : 'password'}
                  className="cv-input"
                  value={apiKey}
                  autoComplete="new-password"
                  placeholder={
                    credential?.hasApiKey
                      ? t('已保存 ({masked})，留空不变', {
                          masked: credential.apiKeyMasked,
                        })
                      : t('输入 API Key')
                  }
                  onChange={(e) => {
                    setApiKey(e.target.value);
                    setProbeResults({});
                  }}
                />
                <button
                  type="button"
                  className="btn"
                  onClick={() => setShowKey((v) => !v)}
                >
                  {showKey ? t('隐藏') : t('显示')}
                </button>
              </div>
            </div>
          </div>

          <div className="cv-field cv-base-field">
            <label className="cv-field-label">{t('服务地址（Base URL）')}</label>
            <input
              type="text"
              className="cv-input"
              value={sharedBaseUrl}
              spellCheck={false}
              autoComplete="off"
              placeholder="https://api.example.com"
              onChange={(e) => handleSharedBaseChange(e.target.value)}
            />
            <div className="cv-field-hint">
              {t('填一次域名即可，各协议自动补齐 /v1；如厂商分路径可按协议单独覆盖')}
            </div>
          </div>

          <div className="cv-section">
            <div className="cv-section-title">{t('多协议端点')}</div>
            <div className="cv-ep-list">
              {endpointRows.map((row) => {
                const meta = PROTOCOL_META[row.protocol];
                const res = probeResults[row.protocol];
                const testing = Boolean(res?.testing);
                const rawInput = (row.custom ? row.overrideUrl : sharedBaseUrl).trim();
                const effectiveUrl = effectiveRowUrl(row, sharedBaseUrl);
                const validUrl = rawInput !== '' && isCredentialHttpUrl(rawInput);
                const testDisabled = !row.enabled || !validUrl || testing;
                const testTitle = !row.enabled
                  ? t('请先启用该协议')
                  : !rawInput
                    ? t('请先填写 Base URL')
                    : !validUrl
                      ? t('Base URL 需为 http(s):// 开头的完整地址')
                      : undefined;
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
                    <label
                      className="switch"
                      title={row.enabled ? t('已启用') : t('已停用')}
                    >
                      <input
                        type="checkbox"
                        checked={row.enabled}
                        onChange={(e) =>
                          patchEndpoint(row.protocol, { enabled: e.target.checked })
                        }
                      />
                      <span className="slider" />
                    </label>
                    <div
                      className="cv-ep-name"
                      title={`${meta.label} · ${t(meta.hint)}`}
                    >
                      <span className="cv-ep-label">{meta.label}</span>
                      <span className="cv-ep-hint">{t(meta.hint)}</span>
                    </div>
                    {row.custom ? (
                      <input
                        type="text"
                        className="cv-input cv-ep-override-input"
                        value={row.overrideUrl}
                        spellCheck={false}
                        autoComplete="off"
                        placeholder="https://api.example.com"
                        aria-label={`${meta.label} ${t('自定义端点 URL')}`}
                        onChange={(e) =>
                          patchEndpoint(row.protocol, { overrideUrl: e.target.value })
                        }
                      />
                    ) : (
                      <span
                        className={`cv-ep-preview${effectiveUrl ? '' : ' is-empty'}`}
                        title={effectiveUrl || undefined}
                      >
                        {effectiveUrl || t('填写上方服务地址后自动生成')}
                      </span>
                    )}
                    {row.custom ? (
                      <button
                        type="button"
                        className="btn cv-ep-btn"
                        title={t('恢复为统一服务地址自动派生')}
                        onClick={() =>
                          patchEndpoint(row.protocol, { custom: false, overrideUrl: '' })
                        }
                      >
                        {t('恢复默认')}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn cv-ep-btn"
                        title={t('为该协议单独设置端点 URL')}
                        onClick={() => {
                          const derived = normalizeCredentialBaseUrl(
                            row.protocol,
                            sharedBaseUrl,
                          );
                          patchEndpoint(row.protocol, {
                            custom: true,
                            overrideUrl: derived || row.overrideUrl,
                          });
                        }}
                      >
                        {t('自定义')}
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn cv-ep-test"
                      disabled={testDisabled}
                      title={testTitle}
                      onClick={() => void handleProbe(row)}
                    >
                      {testing ? t('测试中…') : t('测试')}
                    </button>
                    {res && !testing && summary && (
                      <span
                        className={`cv-ep-res ${res.ok ? 'ok' : 'err'}`}
                        title={res.ok ? summary.title : res.error || summary.title}
                      >
                        {t(summary.text)}
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
            {enabledProtocols.includes('anthropic') && (
              <label className="cv-usage-fix">
                <input
                  type="checkbox"
                  checked={fixAnthropicUsage}
                  onChange={(e) => setFixAnthropicUsage(e.target.checked)}
                />
                <span className="cv-usage-fix-text">
                  <span className="cv-usage-fix-title">
                    {t('修正中转 Usage 计数（防误触发压缩循环）')}
                  </span>
                  <span className="cv-usage-fix-hint">
                    {t('仅用于会将缓存重复计入 input_tokens 的第三方 Anthropic 中转；官方直连无需开启。')}
                  </span>
                </span>
              </label>
            )}
          </div>

          <div className="cv-section cv-headers-section">
            <button
              type="button"
              className="cv-headers-toggle"
              aria-expanded={headersOpen}
              onClick={() => setHeadersOpen((v) => !v)}
            >
              <span className="cv-headers-caret" aria-hidden="true">
                {headersOpen ? '▾' : '▸'}
              </span>
              <span className="cv-headers-title">{t('自定义请求头（可选）')}</span>
              {headerCount > 0 && (
                <span className="cv-headers-count">
                  {t('已配置 {n} 项', { n: headerCount })}
                </span>
              )}
              <span className="cv-headers-toggle-hint">
                {headersOpen ? t('收起') : t('展开')}
              </span>
            </button>
            {headersOpen && (
              <div className="cv-headers-panel">
                <textarea
                  className="cv-input cv-headers-textarea"
                  value={headersText}
                  spellCheck={false}
                  autoComplete="off"
                  rows={3}
                  placeholder="x-opencode-session: {{session_id}}"
                  onChange={(e) => {
                    setHeadersText(e.target.value);
                    setProbeResults({});
                  }}
                />
                <div className="cv-headers-help">
                  {t('每行一条 Header: Value，支持 {{session_id}} 模板变量')}
                </div>
                {parsedHeaders.invalidLines.length > 0 && (
                  <div className="cv-headers-error">
                    {t('第 {lines} 行格式有误，请使用「Header: Value」格式', {
                      lines: parsedHeaders.invalidLines.join('、'),
                    })}
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="cv-section">
            <div className="cv-section-title">{t('统一模型目录')}</div>
            <div className="cv-model-toolbar">
              <select
                className="cv-input cv-proto-select"
                value={selectValue}
                disabled={enabledProtocols.length === 0}
                onChange={(e) => {
                  setFetchProtocolChoice(e.target.value as CredentialProtocol);
                  setFetchedModels([]);
                  setFetchSelected(new Set());
                  setFetchError(null);
                }}
              >
                {enabledProtocols.length === 0 && (
                  <option value="">{t('选择协议')}</option>
                )}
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
                onClick={() => void handleFetchModels()}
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
              <div className="cv-hint">
                {t('请先在上方启用并填写至少一个协议端点，再拉取或添加模型')}
              </div>
            )}

            {endpointAutoLinkNote && (
              <div className="cv-auto-note" role="status" title={endpointAutoLinkNote}>
                {endpointAutoLinkNote}
              </div>
            )}

            {orphanedModels.length > 0 && (
              <div className="cv-orphan-bar" role="status">
                <span
                  className="cv-orphan-text"
                  title={t('有 {n} 个已启用模型未勾选已开启的协议，不会同步到引擎', {
                    n: orphanedModels.length,
                  })}
                >
                  {t('有 {n} 个已启用模型未勾选已开启的协议，不会同步到引擎', {
                    n: orphanedModels.length,
                  })}
                </span>
                <button
                  type="button"
                  className="btn cv-orphan-fix"
                  onClick={handleAlignModelsToEnabledProtocols}
                >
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
                    onClick={() => {
                      setFetchSelected((prev) => {
                        const next = new Set(prev);
                        for (const m of filteredFetched) next.add(m.id);
                        return next;
                      });
                    }}
                  >
                    {t('全选')}
                  </button>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => {
                      setFetchSelected((prev) => {
                        const next = new Set(prev);
                        for (const m of filteredFetched) {
                          if (next.has(m.id)) next.delete(m.id);
                          else next.add(m.id);
                        }
                        return next;
                      });
                    }}
                  >
                    {t('反选')}
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={fetchSelected.size === 0}
                    onClick={handleImportFetched}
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
                        info.name && info.name !== info.id
                          ? `${info.name} · ${info.id}`
                          : info.id;
                      return (
                        <label
                          key={info.id}
                          className={`cv-fetch-item${checked ? ' is-checked' : ''}`}
                          title={fullTitle}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => {
                              setFetchSelected((prev) => {
                                const next = new Set(prev);
                                if (next.has(info.id)) next.delete(info.id);
                                else next.add(info.id);
                                return next;
                              });
                            }}
                          />
                          <span className="cv-fetch-name">{info.name || info.id}</span>
                          {info.name && info.name !== info.id && (
                            <span className="cv-fetch-id">{info.id}</span>
                          )}
                          {exists && <span className="cv-mini-badge">{t('已存在')}</span>}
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
                  const parsed = parsePricingDraft(draft);
                  const recommendedPreset = pricingPresets.find((preset) =>
                    presetMatchesModelId(preset.matchPattern, m.id),
                  );
                  const orderedPresets = recommendedPreset
                    ? [
                        recommendedPreset,
                        ...pricingPresets.filter((preset) => preset.id !== recommendedPreset.id),
                      ]
                    : pricingPresets;
                  return (
                    <div className="cv-model-item" key={m.id}>
                      <div className="cv-model-row">
                        <span
                          className="cv-model-main"
                          title={m.name && m.name !== m.id ? `${m.name} · ${m.id}` : m.id}
                        >
                          {m.name && m.name !== m.id ? (
                            <>
                              <span className="cv-model-name">{m.name}</span>
                              <span className="cv-model-id">{m.id}</span>
                            </>
                          ) : (
                            <span className="cv-model-name">{m.id}</span>
                          )}
                        </span>
                        <div
                          className="cv-model-protos"
                          title={t('模型仅同步到已开启的协议端点')}
                        >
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
                                    ? `${PROTOCOL_META[p].label} · ${t(
                                        '该协议端点已关闭，模型不会同步到对应引擎',
                                      )}`
                                    : `${PROTOCOL_META[p].label} · ${t(PROTOCOL_META[p].hint)}`
                                }
                                onClick={() => handleToggleModelProtocol(m, p)}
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
                            title={t('为 Claude Code SDK 启用 1M 上下文窗口')}
                            aria-pressed={Boolean(m.context1m)}
                            onClick={() => handleToggleModelContext1m(m.id, !m.context1m)}
                          >
                            1M
                          </button>
                        )}
                        <button
                          type="button"
                          className={`cv-pricing-trigger${summary ? ' has-pricing' : ''}${
                            isPricingOpen ? ' active' : ''
                          }`}
                          title={
                            summary
                              ? pricingFullTitle(draft)
                              : t('配置每百万 Token 单价')
                          }
                          aria-expanded={isPricingOpen}
                          onClick={() =>
                            setOpenPricingId((prev) => (prev === m.id ? null : m.id))
                          }
                        >
                          {summary ?? t('单价')}
                        </button>
                        <label
                          className="switch"
                          title={m.enabled ? t('已启用') : t('已停用')}
                        >
                          <input
                            type="checkbox"
                            checked={m.enabled}
                            onChange={(e) => handleToggleModelEnabled(m.id, e.target.checked)}
                          />
                          <span className="slider" />
                        </label>
                        <button
                          type="button"
                          className="icon-btn cv-model-remove"
                          title={t('删除模型')}
                          onClick={() => handleRemoveModel(m.id)}
                        >
                          ✕
                        </button>
                      </div>
                      {isPricingOpen && (
                        <div className="cv-pricing-panel">
                          <div className="cv-pricing-head">
                            <span className="cv-pricing-title">{t('模型单价')}</span>
                            <span
                              className="cv-pricing-note"
                              title={t('参考价，可按实际账单修改')}
                            >
                              {t('参考价，可按实际账单修改')}
                            </span>
                            <button
                              type="button"
                              className="icon-btn cv-pricing-close"
                              title={t('收起')}
                              onClick={() => setOpenPricingId(null)}
                            >
                              ✕
                            </button>
                          </div>
                          <div className="cv-pricing-toolbar">
                            <select
                              className="cv-input cv-pricing-preset-select"
                              value=""
                              aria-label={t('套用参考预设')}
                              onChange={(e) => {
                                const preset = pricingPresets.find(
                                  (item) => item.id === e.target.value,
                                );
                                if (preset) handleApplyPricingPreset(m, preset);
                              }}
                            >
                              <option value="">{t('套用参考预设…')}</option>
                              {orderedPresets.map((preset) => (
                                <option key={preset.id} value={preset.id}>
                                  {preset.id === recommendedPreset?.id
                                    ? t('★ {label}（推荐）', { label: preset.label })
                                    : preset.label}
                                </option>
                              ))}
                            </select>
                            {recommendedPreset && (
                              <button
                                type="button"
                                className="btn cv-pricing-apply-btn"
                                title={t('一键套用推荐预设')}
                                onClick={() => handleApplyPricingPreset(m, recommendedPreset)}
                              >
                                {t('套用推荐')}
                              </button>
                            )}
                            <div
                              className="cv-currency-toggle"
                              role="group"
                              aria-label={t('币种')}
                            >
                              <button
                                type="button"
                                className={draft.currency === 'USD' ? 'active' : ''}
                                onClick={() => handlePricingCurrencyChange(m, 'USD')}
                              >
                                USD ($)
                              </button>
                              <button
                                type="button"
                                className={draft.currency === 'CNY' ? 'active' : ''}
                                onClick={() => handlePricingCurrencyChange(m, 'CNY')}
                              >
                                CNY (¥)
                              </button>
                            </div>
                          </div>
                          <div className="cv-pricing-grid">
                            <label className="cv-pricing-field">
                              <span className="cv-pricing-field-label">{t('输入 / 1M')}</span>
                              <input
                                type="number"
                                min="0"
                                step="any"
                                inputMode="decimal"
                                className="cv-input"
                                aria-invalid={isInvalidPriceValue(draft.input) || undefined}
                                value={draft.input}
                                placeholder="0"
                                onChange={(e) =>
                                  handlePricingFieldChange(m, 'input', e.target.value)
                                }
                              />
                            </label>
                            <label className="cv-pricing-field">
                              <span className="cv-pricing-field-label">{t('输出 / 1M')}</span>
                              <input
                                type="number"
                                min="0"
                                step="any"
                                inputMode="decimal"
                                className="cv-input"
                                aria-invalid={isInvalidPriceValue(draft.output) || undefined}
                                value={draft.output}
                                placeholder="0"
                                onChange={(e) =>
                                  handlePricingFieldChange(m, 'output', e.target.value)
                                }
                              />
                            </label>
                            <label className="cv-pricing-field">
                              <span className="cv-pricing-field-label">{t('缓存读 / 1M')}</span>
                              <input
                                type="number"
                                min="0"
                                step="any"
                                inputMode="decimal"
                                className="cv-input"
                                aria-invalid={isInvalidPriceValue(draft.cacheRead) || undefined}
                                value={draft.cacheRead}
                                placeholder={t('可选')}
                                onChange={(e) =>
                                  handlePricingFieldChange(m, 'cacheRead', e.target.value)
                                }
                              />
                            </label>
                            <label className="cv-pricing-field">
                              <span className="cv-pricing-field-label">{t('缓存写 / 1M')}</span>
                              <input
                                type="number"
                                min="0"
                                step="any"
                                inputMode="decimal"
                                className="cv-input"
                                aria-invalid={
                                  isInvalidPriceValue(draft.cacheCreation) || undefined
                                }
                                value={draft.cacheCreation}
                                placeholder={t('可选')}
                                onChange={(e) =>
                                  handlePricingFieldChange(m, 'cacheCreation', e.target.value)
                                }
                              />
                            </label>
                          </div>
                          <div className="cv-pricing-foot">
                            {parsed.error ? (
                              <span className="cv-pricing-msg is-error" title={parsed.error}>
                                {parsed.error}
                              </span>
                            ) : draft.cleared ? (
                              <span
                                className="cv-pricing-msg"
                                title={t('保存后将清除该模型单价')}
                              >
                                {t('保存后将清除该模型单价')}
                              </span>
                            ) : (
                              <span
                                className="cv-pricing-msg"
                                title={t('单位：每 1M Tokens，可填小数')}
                              >
                                {t('单位：每 1M Tokens，可填小数')}
                              </span>
                            )}
                            <button
                              type="button"
                              className="btn cv-pricing-clear-btn"
                              onClick={() => handleClearModelPricing(m)}
                            >
                              {t('清除单价')}
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>

        <div className="cv-modal-foot">
          {saveError && (
            <span className="cv-error cv-foot-error" title={saveError}>
              {saveError}
            </span>
          )}
          <button type="button" className="btn" disabled={saving} onClick={onClose}>
            {t('取消')}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={saving}
            onClick={() => void handleSave()}
          >
            {saving ? t('保存中…') : editing ? t('保存') : t('创建凭据')}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
