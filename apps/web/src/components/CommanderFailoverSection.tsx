import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  COMMANDER_FAILOVER_DEFAULT_HANDOVER_TIMEOUT_MS,
  COMMANDER_FAILOVER_DEFAULT_STICKY_COOLDOWN_MS,
  COMMANDER_FAILOVER_MAX_HANDOVER_TIMEOUT_MS,
  COMMANDER_FAILOVER_MIN_HANDOVER_TIMEOUT_MS,
  type CommanderFailoverChainEntry,
  type CommanderFailoverConfig,
  type CredentialPublic,
  type HarnessConfig,
  type HarnessEngine,
  type NodeInfo,
} from '@super-agent/protocol';
import { listCredentials } from '../lib/credentials-api.ts';
import { t, useLang } from '../i18n/index.ts';
import './commander-failover-section.css';

/* ============================================================
   CommanderFailoverSection — cross-harness auto handover &
   two-tier Commander failover settings (Wave 3-B2).
   Visual tokens only (docs/ui-guidelines.md §9–§10).
   ============================================================ */

const MIN_TIMEOUT_SEC = COMMANDER_FAILOVER_MIN_HANDOVER_TIMEOUT_MS / 1000;
const MAX_TIMEOUT_SEC = COMMANDER_FAILOVER_MAX_HANDOVER_TIMEOUT_MS / 1000;
const DEFAULT_TIMEOUT_SEC = COMMANDER_FAILOVER_DEFAULT_HANDOVER_TIMEOUT_MS / 1000;
const MAX_STICKY_MIN = 60;
const DEFAULT_STICKY_MIN = COMMANDER_FAILOVER_DEFAULT_STICKY_COOLDOWN_MS / 60_000;

const DEFAULT_CONFIG: CommanderFailoverConfig = {
  enabled: true,
  autoHandoverOnSwitch: true,
  handoverTimeoutMs: COMMANDER_FAILOVER_DEFAULT_HANDOVER_TIMEOUT_MS,
  fallbackChain: [],
  summarizerCredentialId: null,
  summarizerModelId: null,
  stickyCooldownMs: COMMANDER_FAILOVER_DEFAULT_STICKY_COOLDOWN_MS,
};

function clampNumber(raw: unknown, min: number, max: number, fallback: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function normalizeChainEntry(raw: unknown): CommanderFailoverChainEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.harnessId !== 'string' || !r.harnessId) return null;
  const entry: CommanderFailoverChainEntry = { harnessId: r.harnessId };
  if (typeof r.modelId === 'string' && r.modelId) entry.modelId = r.modelId;
  if (typeof r.nodeId === 'string' && r.nodeId) entry.nodeId = r.nodeId;
  return entry;
}

function normalizeConfig(raw: unknown): CommanderFailoverConfig {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const chain = Array.isArray(r.fallbackChain)
    ? r.fallbackChain
        .map(normalizeChainEntry)
        .filter((e): e is CommanderFailoverChainEntry => Boolean(e))
    : [];
  return {
    enabled: typeof r.enabled === 'boolean' ? r.enabled : DEFAULT_CONFIG.enabled,
    autoHandoverOnSwitch:
      typeof r.autoHandoverOnSwitch === 'boolean'
        ? r.autoHandoverOnSwitch
        : DEFAULT_CONFIG.autoHandoverOnSwitch,
    handoverTimeoutMs: clampNumber(
      r.handoverTimeoutMs,
      COMMANDER_FAILOVER_MIN_HANDOVER_TIMEOUT_MS,
      COMMANDER_FAILOVER_MAX_HANDOVER_TIMEOUT_MS,
      DEFAULT_CONFIG.handoverTimeoutMs,
    ),
    fallbackChain: chain,
    summarizerCredentialId:
      typeof r.summarizerCredentialId === 'string' && r.summarizerCredentialId
        ? r.summarizerCredentialId
        : null,
    summarizerModelId:
      typeof r.summarizerModelId === 'string' && r.summarizerModelId
        ? r.summarizerModelId
        : null,
    stickyCooldownMs: clampNumber(
      r.stickyCooldownMs,
      0,
      3_600_000,
      DEFAULT_CONFIG.stickyCooldownMs,
    ),
  };
}

async function requestConfig(
  path: string,
  init?: RequestInit,
): Promise<CommanderFailoverConfig> {
  const res = await fetch(path, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  });
  const text = await res.text();
  let data: Record<string, unknown> = {};
  try {
    data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    data = {};
  }
  if (!res.ok) {
    const msg =
      typeof data.error === 'string' && data.error
        ? data.error
        : typeof data.message === 'string' && data.message
          ? data.message
          : `Request failed (${res.status})`;
    throw new Error(msg);
  }
  return normalizeConfig(data.config ?? data);
}

export interface CommanderFailoverSectionProps {
  harnesses: HarnessConfig[];
  engines: HarnessEngine[];
  nodes: NodeInfo[];
}

export function CommanderFailoverSection({
  harnesses,
  engines,
  nodes,
}: CommanderFailoverSectionProps) {
  useLang();
  const engineById = useMemo(() => new Map(engines.map((e) => [e.id, e])), [engines]);
  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);

  const [config, setConfig] = useState<CommanderFailoverConfig>(DEFAULT_CONFIG);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; message: string } | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [credentials, setCredentials] = useState<CredentialPublic[]>([]);
  const [timeoutSecDraft, setTimeoutSecDraft] = useState(String(DEFAULT_TIMEOUT_SEC));
  const [stickyMinDraft, setStickyMinDraft] = useState(String(DEFAULT_STICKY_MIN));
  const [addHarnessId, setAddHarnessId] = useState('');
  const [addModelId, setAddModelId] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const cfg = await requestConfig('/api/settings/commander-failover');
      setConfig(cfg);
      setTimeoutSecDraft(String(Math.round(cfg.handoverTimeoutMs / 1000)));
      setStickyMinDraft(String(Math.round(cfg.stickyCooldownMs / 60_000)));
    } catch (err) {
      setLoadError(errorText(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    let cancelled = false;
    listCredentials()
      .then((list) => {
        if (!cancelled) setCredentials(list);
      })
      .catch(() => {
        /* summarizer override stays on auto-pick when credentials are unavailable */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!addHarnessId) return;
    if (!harnesses.some((h) => h.id === addHarnessId)) {
      setAddHarnessId('');
      setAddModelId('');
    }
  }, [harnesses, addHarnessId]);

  const patch = (p: Partial<CommanderFailoverConfig>) => {
    setConfig((prev) => ({ ...prev, ...p }));
    setFeedback(null);
  };

  const engineNameOf = (h: HarnessConfig) =>
    engineById.get(h.adapterId)?.name ?? h.name ?? h.adapterId;

  const nodeNameOf = (nodeId: string | undefined) =>
    nodeId ? (nodeById.get(nodeId)?.name ?? nodeId) : t('不限节点');

  const harnessSelectLabel = (h: HarnessConfig) =>
    `${engineNameOf(h)} · ${nodeNameOf(h.nodeId || undefined)}`;

  const describeEntry = (entry: CommanderFailoverChainEntry) => {
    const harness = harnesses.find((h) => h.id === entry.harnessId);
    const engineName = harness ? engineNameOf(harness) : entry.harnessId;
    const nodeId = entry.nodeId ?? harness?.nodeId ?? '';
    const modelLabel = entry.modelId
      ? (harness?.models.find((m) => m.id === entry.modelId)?.name ?? entry.modelId)
      : '';
    const rawIds = [
      `harness=${entry.harnessId}`,
      `node=${nodeId || '-'}`,
      `model=${entry.modelId || '-'}`,
    ].join(' · ');
    return {
      primary: `${engineName} · ${nodeNameOf(nodeId || undefined)}`,
      model: modelLabel || t('默认模型'),
      rawIds,
    };
  };

  const selectedAddHarness = harnesses.find((h) => h.id === addHarnessId) ?? null;
  const selectedCredential =
    credentials.find((c) => c.id === config.summarizerCredentialId) ?? null;

  const addEntry = () => {
    const harness = harnesses.find((h) => h.id === addHarnessId);
    if (!harness) return;
    const entry: CommanderFailoverChainEntry = { harnessId: harness.id };
    if (addModelId) entry.modelId = addModelId;
    if (harness.nodeId) entry.nodeId = harness.nodeId;
    setConfig((prev) => ({ ...prev, fallbackChain: [...prev.fallbackChain, entry] }));
    setAddHarnessId('');
    setAddModelId('');
    setFeedback(null);
  };

  const removeEntry = (index: number) => {
    setConfig((prev) => ({
      ...prev,
      fallbackChain: prev.fallbackChain.filter((_, i) => i !== index),
    }));
    setFeedback(null);
  };

  const moveEntry = (index: number, delta: number) => {
    setConfig((prev) => {
      const target = index + delta;
      if (target < 0 || target >= prev.fallbackChain.length) return prev;
      const next = [...prev.fallbackChain];
      const [moved] = next.splice(index, 1);
      next.splice(target, 0, moved);
      return { ...prev, fallbackChain: next };
    });
    setFeedback(null);
  };

  const handleSave = async () => {
    if (saving) return;
    setSaving(true);
    setFeedback(null);
    const timeoutSec = clampNumber(timeoutSecDraft, MIN_TIMEOUT_SEC, MAX_TIMEOUT_SEC, DEFAULT_TIMEOUT_SEC);
    const stickyMin = clampNumber(stickyMinDraft, 0, MAX_STICKY_MIN, DEFAULT_STICKY_MIN);
    setTimeoutSecDraft(String(timeoutSec));
    setStickyMinDraft(String(stickyMin));
    const payload: CommanderFailoverConfig = {
      ...config,
      handoverTimeoutMs: timeoutSec * 1000,
      stickyCooldownMs: stickyMin * 60_000,
      summarizerCredentialId: config.summarizerCredentialId || null,
      summarizerModelId: config.summarizerModelId || null,
    };
    try {
      const saved = await requestConfig('/api/settings/commander-failover', {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      setConfig(saved);
      setTimeoutSecDraft(String(Math.round(saved.handoverTimeoutMs / 1000)));
      setStickyMinDraft(String(Math.round(saved.stickyCooldownMs / 60_000)));
      setFeedback({ ok: true, message: t('故障转移配置已保存') });
    } catch (err) {
      setFeedback({ ok: false, message: t('保存失败：{error}', { error: errorText(err) }) });
    } finally {
      setSaving(false);
    }
  };

  const sectionHead = (
    <div className="cf-head">
      <span className="cf-head-title">{t('自动交接与故障转移')}</span>
      <span className="cf-head-desc">
        {t('配置切换 Harness 自动交接简报与 Commander 两级故障转移链')}
      </span>
    </div>
  );

  if (loading) {
    return (
      <div className="cf-root">
        {sectionHead}
        <div className="cf-state">{t('加载中…')}</div>
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="cf-root">
        {sectionHead}
        <div className="cf-state">
          <span className="cf-error">{t('加载失败：{error}', { error: loadError })}</span>
          <button type="button" className="cf-btn" onClick={() => void load()}>
            {t('重试')}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="cf-root">
      {sectionHead}
      <div className="cf-group">
        <div className="cf-row">
          <div className="cf-row-label">
            <span className="cf-row-title">{t('切换 Harness 自动交接')}</span>
            <span className="cf-row-desc">
              {t('切换 Harness 时异步生成交接简报，不阻塞输入')}
            </span>
          </div>
          <div className="cf-row-control">
            <label
              className="switch"
              title={config.autoHandoverOnSwitch ? t('已开启') : t('未开启')}
            >
              <input
                type="checkbox"
                checked={config.autoHandoverOnSwitch}
                onChange={(e) => patch({ autoHandoverOnSwitch: e.target.checked })}
              />
              <span className="slider" />
            </label>
          </div>
        </div>

        <div className="cf-row">
          <div className="cf-row-label">
            <span className="cf-row-title">{t('Commander 两级故障转移')}</span>
            <span className="cf-row-desc">
              {t('优先 L1 同引擎多凭据切换，失败后自动进入 L2 备选引擎链')}
            </span>
          </div>
          <div className="cf-row-control">
            <label className="switch" title={config.enabled ? t('已开启') : t('未开启')}>
              <input
                type="checkbox"
                checked={config.enabled}
                onChange={(e) => patch({ enabled: e.target.checked })}
              />
              <span className="slider" />
            </label>
          </div>
        </div>
      </div>

      <div className="cf-group">
        <div className="cf-group-head">
          <span className="cf-group-title">
            {t('L2 备选引擎链（{n}）', { n: config.fallbackChain.length })}
          </span>
        </div>

        {config.fallbackChain.length === 0 ? (
          <div className="cf-empty">
            {t('尚未配置备选引擎链，仅启用 L1 同引擎多凭据容错。')}
          </div>
        ) : (
          <ul className="cf-chain">
            {config.fallbackChain.map((entry, idx) => {
              const d = describeEntry(entry);
              const key = `${entry.harnessId}:${entry.nodeId ?? ''}:${entry.modelId ?? ''}:${idx}`;
              return (
                <li key={key} className="cf-chain-row">
                  <span className="cf-chain-index">{idx + 1}</span>
                  <div className="cf-chain-main">
                    <span className="cf-chain-title" title={d.rawIds}>
                      {d.primary}
                    </span>
                    <span className="cf-chain-meta" title={d.rawIds}>
                      {d.model}
                    </span>
                  </div>
                  <div className="cf-chain-actions">
                    <button
                      type="button"
                      className="cf-icon-btn"
                      disabled={idx === 0}
                      title={t('上移')}
                      aria-label={t('上移')}
                      onClick={() => moveEntry(idx, -1)}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      className="cf-icon-btn"
                      disabled={idx === config.fallbackChain.length - 1}
                      title={t('下移')}
                      aria-label={t('下移')}
                      onClick={() => moveEntry(idx, 1)}
                    >
                      ↓
                    </button>
                    <button
                      type="button"
                      className="cf-icon-btn"
                      title={t('删除')}
                      aria-label={t('删除')}
                      onClick={() => removeEntry(idx)}
                    >
                      ×
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}

        <div className="cf-add-row">
          {harnesses.length === 0 ? (
            <span className="cf-hint">{t('暂无可用引擎，请先在「执行节点」中探测本机 CLI，或前往「凭据与模型」添加凭据。')}</span>
          ) : (
            <>
              <select
                className="cf-select"
                value={addHarnessId}
                title={selectedAddHarness ? harnessSelectLabel(selectedAddHarness) : undefined}
                onChange={(e) => {
                  setAddHarnessId(e.target.value);
                  setAddModelId('');
                }}
              >
                <option value="">{t('选择备选引擎')}</option>
                {harnesses.map((h) => (
                  <option key={h.id} value={h.id}>
                    {harnessSelectLabel(h)}
                  </option>
                ))}
              </select>
              <select
                className="cf-select"
                value={addModelId}
                disabled={!selectedAddHarness || selectedAddHarness.models.length === 0}
                onChange={(e) => setAddModelId(e.target.value)}
              >
                <option value="">{t('默认模型（可选）')}</option>
                {(selectedAddHarness?.models ?? []).map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="cf-btn cf-btn-primary"
                disabled={!addHarnessId}
                onClick={addEntry}
              >
                {t('添加')}
              </button>
            </>
          )}
        </div>
      </div>

      <div className="cf-group">
        <button
          type="button"
          className="cf-adv-toggle"
          aria-expanded={advancedOpen}
          onClick={() => setAdvancedOpen((v) => !v)}
        >
          <span className={`cf-adv-chevron ${advancedOpen ? 'open' : ''}`}>▸</span>
          <span>{t('高级选项')}</span>
        </button>

        {advancedOpen && (
          <div className="cf-adv-body">
            <div className="cf-row cf-row-stack">
              <div className="cf-row-label">
                <span className="cf-row-title">{t('交接快模型摘要覆盖')}</span>
                <span className="cf-row-desc">
                  {t('交接简报默认自动挑选快模型，也可指定凭据与模型')}
                </span>
              </div>
              <div className="cf-grid-2">
                <label className="cf-field">
                  <span className="cf-field-label">{t('交接摘要凭据')}</span>
                  <select
                    className="cf-select"
                    value={config.summarizerCredentialId ?? ''}
                    onChange={(e) =>
                      patch({
                        summarizerCredentialId: e.target.value || null,
                        summarizerModelId: null,
                      })
                    }
                  >
                    <option value="">{t('自动挑选快模型')}</option>
                    {credentials.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name || t('未命名凭据')}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="cf-field">
                  <span className="cf-field-label">{t('交接摘要模型')}</span>
                  <select
                    className="cf-select"
                    value={config.summarizerModelId ?? ''}
                    disabled={!selectedCredential}
                    onChange={(e) => patch({ summarizerModelId: e.target.value || null })}
                  >
                    <option value="">{t('自动挑选该凭据模型')}</option>
                    {(selectedCredential?.models ?? []).map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            </div>

            <div className="cf-row">
              <div className="cf-row-label">
                <span className="cf-row-title">{t('交接超时（秒）')}</span>
                <span className="cf-row-desc">
                  {t('切换或故障转移时等待交接简报的最长时间（2–30 秒）')}
                </span>
              </div>
              <div className="cf-row-control">
                <input
                  type="number"
                  className="cf-input cf-input-num"
                  min={MIN_TIMEOUT_SEC}
                  max={MAX_TIMEOUT_SEC}
                  step={1}
                  value={timeoutSecDraft}
                  onChange={(e) => {
                    setTimeoutSecDraft(e.target.value);
                    setFeedback(null);
                  }}
                />
              </div>
            </div>

            <div className="cf-row">
              <div className="cf-row-label">
                <span className="cf-row-title">{t('Sticky 冷却（分钟）')}</span>
                <span className="cf-row-desc">
                  {t('故障转移后保持备选引擎的冷却时间，0 表示立即尝试回切（0–60 分钟）')}
                </span>
              </div>
              <div className="cf-row-control">
                <input
                  type="number"
                  className="cf-input cf-input-num"
                  min={0}
                  max={MAX_STICKY_MIN}
                  step={1}
                  value={stickyMinDraft}
                  onChange={(e) => {
                    setStickyMinDraft(e.target.value);
                    setFeedback(null);
                  }}
                />
              </div>
            </div>
          </div>
        )}
      </div>

      <div className="cf-footer">
        <div className="cf-feedback-slot">
          {feedback && (
            <span className={`cf-feedback ${feedback.ok ? 'ok' : 'error'}`} role="status">
              {feedback.message}
            </span>
          )}
        </div>
        <button
          type="button"
          className="cf-btn cf-btn-primary"
          disabled={saving}
          onClick={() => void handleSave()}
        >
          {saving ? t('保存中…') : t('保存故障转移配置')}
        </button>
      </div>
    </div>
  );
}
