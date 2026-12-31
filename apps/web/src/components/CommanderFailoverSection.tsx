import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  COMMANDER_FAILOVER_DEFAULT_HANDOVER_TIMEOUT_MS,
  COMMANDER_FAILOVER_DEFAULT_STICKY_COOLDOWN_MS,
  COMMANDER_FAILOVER_MAX_HANDOVER_TIMEOUT_MS,
  COMMANDER_FAILOVER_MIN_HANDOVER_TIMEOUT_MS,
  type CommanderFailoverChainEntry,
  type CommanderFailoverConfig,
  type HarnessConfig,
  type HarnessEngine,
  type NodeInfo,
} from '@super-agent/protocol';
import { t, useLang } from '../i18n/index.ts';
import { isCommanderEligibleNode } from '../lib/operator-pool.ts';
import './commander-failover-section.css';

/* ============================================================
   CommanderFailoverSection — cross-harness auto handover &
   L2 Commander failover settings (simplified: three items only).

   Keeps a single L2 fallback entry (`fallbackChain[0]`); legacy
   multi-entry chains are collapsed to their first entry on read.
   The handover summarizer always reuses the backend Patrol model,
   so `summarizerCredentialId` / `summarizerModelId` are written
   as `null`, and `handoverTimeoutMs` / `stickyCooldownMs` stay
   hidden (read back from the server, saved unchanged).

   Visual tokens only (docs/ui-guidelines.md §9–§10).
   ============================================================ */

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

/**
 * Normalize a server payload into UI state. Only the first legacy
 * chain entry is kept — the simplified UI exposes one L2 fallback.
 */
export function normalizeFailoverConfig(raw: unknown): CommanderFailoverConfig {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const first = Array.isArray(r.fallbackChain)
    ? r.fallbackChain.map(normalizeChainEntry).find((e): e is CommanderFailoverChainEntry => Boolean(e))
    : undefined;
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
    fallbackChain: first ? [first] : [],
    // The summarizer overrides are no longer exposed; the backend reuses
    // the Patrol model, so these are always cleared on save.
    summarizerCredentialId: null,
    summarizerModelId: null,
    // Hidden field: keep whatever the server last stored.
    stickyCooldownMs: clampNumber(
      r.stickyCooldownMs,
      0,
      3_600_000,
      DEFAULT_CONFIG.stickyCooldownMs,
    ),
  };
}

/** Build the PUT payload: single L2 entry at most, summarizer pinned to auto. */
export function buildFailoverPayload(config: CommanderFailoverConfig): CommanderFailoverConfig {
  const first = config.fallbackChain.length > 0 ? config.fallbackChain[0] : null;
  const entry: CommanderFailoverChainEntry | null = first?.harnessId
    ? {
        harnessId: first.harnessId,
        ...(first.modelId ? { modelId: first.modelId } : {}),
        ...(first.nodeId ? { nodeId: first.nodeId } : {}),
      }
    : null;
  return {
    ...config,
    fallbackChain: entry ? [entry] : [],
    summarizerCredentialId: null,
    summarizerModelId: null,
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
  return normalizeFailoverConfig(data.config ?? data);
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

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      setConfig(await requestConfig('/api/settings/commander-failover'));
    } catch (err) {
      setLoadError(errorText(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const localHarnesses = useMemo(
    () =>
      harnesses.filter((h) => {
        const nodeId = h.nodeId?.trim() || '';
        if (!nodeId) return true;
        const node = nodeById.get(nodeId);
        return isCommanderEligibleNode(node);
      }),
    [harnesses, nodeById],
  );

  const l2Entry = config.fallbackChain[0] ?? null;
  const l2Harness = l2Entry ? (harnesses.find((h) => h.id === l2Entry.harnessId) ?? null) : null;
  const l2IsRemote = Boolean(
    l2Harness && !localHarnesses.some((h) => h.id === l2Harness.id),
  );

  // Drop a stale L2 pick when its harness disappears from the available list.
  // Guard on harnesses.length > 0: an initially empty list (harnesses not
  // loaded yet) must not wipe a saved L2 entry before the options arrive.
  useEffect(() => {
    if (harnesses.length > 0 && l2Entry && !l2Harness) {
      setConfig((prev) => ({ ...prev, fallbackChain: [] }));
    }
  }, [harnesses.length, l2Entry, l2Harness]);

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

  const selectL2Harness = (harnessId: string) => {
    if (!harnessId) {
      patch({ fallbackChain: [] });
      return;
    }
    const harness = localHarnesses.find((h) => h.id === harnessId);
    if (!harness) return;
    const entry: CommanderFailoverChainEntry = { harnessId: harness.id };
    if (harness.nodeId) entry.nodeId = harness.nodeId;
    patch({ fallbackChain: [entry] });
  };

  const selectL2Model = (modelId: string) => {
    if (!l2Entry) return;
    const entry: CommanderFailoverChainEntry = { harnessId: l2Entry.harnessId };
    if (modelId) entry.modelId = modelId;
    if (l2Entry.nodeId) entry.nodeId = l2Entry.nodeId;
    patch({ fallbackChain: [entry] });
  };

  const handleSave = async () => {
    if (saving) return;
    setSaving(true);
    setFeedback(null);
    try {
      const saved = await requestConfig('/api/settings/commander-failover', {
        method: 'PUT',
        body: JSON.stringify(buildFailoverPayload(config)),
      });
      setConfig(saved);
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
        {t('切换 Harness 自动摘要交接，并在 Commander 主模型异常时兜底到 L2 引擎')}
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

  const selectedHarness = l2Harness;

  return (
    <div className="cf-root">
      {sectionHead}
      <div className="cf-group">
        <div className="cf-row">
          <div className="cf-row-label">
            <span className="cf-row-title">{t('切换 Harness 自动摘要交接')}</span>
            <span className="cf-row-desc">
              {t('切换 Harness 时自动生成一次轻量摘要交接，直接复用巡查官模型')}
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
            <span className="cf-row-title">{t('启用 L2 故障兜底')}</span>
            <span className="cf-row-desc">
              {t('仅在当前 Commander 模型异常时切至下方 L2 兜底，不做 L1 同级互转')}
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

        <div className="cf-row">
          <div className="cf-row-label">
            <span className="cf-row-title">{t('L2 兜底引擎与模型')}</span>
            <span className="cf-row-desc">
              {t('留空「兜底引擎」即不启用 L2 兜底；「兜底模型」留空则使用所选引擎的默认模型')}
              {' · '}
              {t('暂仅支持本机节点')}
            </span>
          </div>
          <div className="cf-row-control cf-l2-selects">
            {localHarnesses.length === 0 && !l2IsRemote ? (
              <span className="cf-hint">
                {t('暂无可用引擎，请先在「执行节点」中探测本机 CLI，或前往「凭据与模型」添加凭据。')}
              </span>
            ) : (
              <>
                <select
                  className="cf-select"
                  aria-label={t('兜底引擎')}
                  value={l2Entry?.harnessId ?? ''}
                  title={selectedHarness ? harnessSelectLabel(selectedHarness) : t('兜底引擎')}
                  onChange={(e) => selectL2Harness(e.target.value)}
                >
                  <option value="">{t('未配置')}</option>
                  {l2IsRemote && selectedHarness && (
                    <option value={selectedHarness.id} disabled>
                      {`${harnessSelectLabel(selectedHarness)}（${t('暂不支持远程节点')}）`}
                    </option>
                  )}
                  {localHarnesses.map((h) => (
                    <option key={h.id} value={h.id}>
                      {harnessSelectLabel(h)}
                    </option>
                  ))}
                </select>
                <select
                  className="cf-select"
                  aria-label={t('兜底模型')}
                  value={l2Entry?.modelId ?? ''}
                  disabled={!selectedHarness || selectedHarness.models.length === 0}
                  onChange={(e) => selectL2Model(e.target.value)}
                >
                  <option value="">{t('默认模型')}</option>
                  {(selectedHarness?.models ?? []).map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </select>
              </>
            )}
          </div>
        </div>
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
