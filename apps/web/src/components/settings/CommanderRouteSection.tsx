import { useCallback, useEffect, useMemo, useState, type CSSProperties } from 'react';
import type { HarnessConfig, HarnessEngine, NodeInfo, RoleRouteConfig } from '@super-agent/protocol';

import { api } from '../../api.ts';
import { t, useLang } from '../../i18n/index.ts';
import {
  buildCredentialRouteOptions,
  matchesRouteOption,
  type CredentialRouteOption,
  type RouteOptionHarnessLike,
} from '../../lib/operator-pool.ts';
import {
  buildStaleSavedRouteOption,
  CredentialRouteSelect,
} from './CredentialRoutePicker.tsx';

/* ============================================================
   CommanderRouteSection — Minimal On-Demand Route Config

   - Default route: single compact `<select>` grouped by credential.
   - Fallback routes: compact on-demand list. Empty by default with a quiet
     hint and an `+ 添加备选路由` dropdown; each added item shows one compact
     row with order index, move up/down, and `×` remove.
   - Strictly shows only enabled routes; a single stale entry is retained ONLY
     for a currently saved route that was later disabled or went offline.
   ============================================================ */

export interface CommanderRouteSectionProps {
  harnesses: readonly HarnessConfig[];
  nodes: readonly NodeInfo[];
  engines: readonly HarnessEngine[];
  onToast: (msg: string) => void;
}

const FALLBACK_ROW: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 'var(--sp-2)',
  padding: '8px 10px',
  borderRadius: 'var(--r-md, 8px)',
  border: '1px solid var(--border-subtle, var(--line-subtle, rgba(255,255,255,0.08)))',
  background: 'var(--surface-2, rgba(255,255,255,0.03))',
  minWidth: 0,
};

const ELLIPSIS: CSSProperties = {
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
};

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function toRoute(option: CredentialRouteOption): RoleRouteConfig {
  return {
    credentialId: option.credentialId,
    harnessId: option.harnessId,
    modelId: option.modelId,
  };
}

export function CommanderRouteSection({
  harnesses,
  nodes,
  engines,
  onToast,
}: CommanderRouteSectionProps) {
  useLang();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [defaultRouteRaw, setDefaultRouteRaw] = useState<RoleRouteConfig | null>(null);
  const [fallbackRoutesRaw, setFallbackRoutesRaw] = useState<RoleRouteConfig[]>([]);
  const [defaultKey, setDefaultKey] = useState('');
  const [fallbackKeys, setFallbackKeys] = useState<string[]>([]);
  const [savedDefault, setSavedDefault] = useState('');
  const [savedFallbacks, setSavedFallbacks] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);

  const harnessLikes = harnesses as unknown as readonly RouteOptionHarnessLike[];

  const options = useMemo(
    () => buildCredentialRouteOptions(harnessLikes, nodes, engines),
    [harnessLikes, nodes, engines],
  );

  const staleDefaultOption = useMemo(() => {
    if (!defaultRouteRaw) return null;
    if (options.some((opt) => matchesRouteOption(defaultRouteRaw, opt))) return null;
    return buildStaleSavedRouteOption(defaultRouteRaw, harnessLikes, nodes, engines);
  }, [defaultRouteRaw, options, harnessLikes, nodes, engines]);

  const staleFallbackByKey = useMemo(() => {
    const map = new Map<string, CredentialRouteOption>();
    for (const route of fallbackRoutesRaw) {
      if (options.some((opt) => matchesRouteOption(route, opt))) continue;
      const stale = buildStaleSavedRouteOption(route, harnessLikes, nodes, engines);
      if (stale) map.set(stale.key, stale);
    }
    return map;
  }, [fallbackRoutesRaw, options, harnessLikes, nodes, engines]);

  const optionByKey = useMemo(() => {
    const map = new Map<string, CredentialRouteOption>();
    for (const opt of options) map.set(opt.key, opt);
    if (staleDefaultOption && !map.has(staleDefaultOption.key)) {
      map.set(staleDefaultOption.key, staleDefaultOption);
    }
    for (const [k, v] of staleFallbackByKey) {
      if (!map.has(k)) map.set(k, v);
    }
    return map;
  }, [options, staleDefaultOption, staleFallbackByKey]);

  const applySnapshot = useCallback(
    (
      res: { defaultRoute: RoleRouteConfig; fallbackRoutes: RoleRouteConfig[] },
      opts: readonly CredentialRouteOption[],
    ) => {
      setDefaultRouteRaw(res.defaultRoute ?? null);
      setFallbackRoutesRaw(res.fallbackRoutes ?? []);

      const matchedDefault = opts.find((option) => matchesRouteOption(res.defaultRoute, option));
      const staleDef =
        !matchedDefault && res.defaultRoute
          ? buildStaleSavedRouteOption(res.defaultRoute, harnessLikes, nodes, engines)
          : null;
      const nextDefault = matchedDefault?.key ?? staleDef?.key ?? '';

      const seen = new Set<string>(nextDefault ? [nextDefault] : []);
      const nextFallbacks: string[] = [];
      for (const route of res.fallbackRoutes ?? []) {
        const matched = opts.find((option) => matchesRouteOption(route, option));
        const key =
          matched?.key ??
          buildStaleSavedRouteOption(route, harnessLikes, nodes, engines)?.key ??
          '';
        if (!key || seen.has(key)) continue;
        seen.add(key);
        nextFallbacks.push(key);
      }

      setDefaultKey(nextDefault);
      setFallbackKeys(nextFallbacks);
      setSavedDefault(nextDefault);
      setSavedFallbacks(nextFallbacks);
    },
    [harnessLikes, nodes, engines],
  );

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    api
      .getCommanderConfig()
      .then((res) => {
        if (cancelled) return;
        applySnapshot(res, options);
        setError(null);
      })
      .catch((err) => {
        if (!cancelled) setError(errorText(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [applySnapshot, options]);

  const dirty = useMemo(() => {
    if (defaultKey !== savedDefault) return true;
    if (fallbackKeys.length !== savedFallbacks.length) return true;
    return fallbackKeys.some((key, index) => key !== savedFallbacks[index]);
  }, [defaultKey, fallbackKeys, savedDefault, savedFallbacks]);

  const addableFallbackOptions = useMemo(() => {
    const used = new Set<string>([defaultKey, ...fallbackKeys]);
    return options.filter((opt) => !used.has(opt.key));
  }, [options, defaultKey, fallbackKeys]);

  const moveFallback = (index: number, delta: -1 | 1) => {
    setFallbackKeys((prev) => {
      const target = index + delta;
      if (target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      const [item] = next.splice(index, 1);
      next.splice(target, 0, item!);
      return next;
    });
    setError(null);
  };

  const removeFallback = (key: string) => {
    setFallbackKeys((prev) => prev.filter((item) => item !== key));
    setError(null);
  };

  const save = async () => {
    const defaultOption = optionByKey.get(defaultKey);
    if (!defaultOption || saving) return;
    setSaving(true);
    setError(null);
    try {
      const fallbackRoutes = fallbackKeys
        .filter((key) => key !== defaultKey)
        .map((key) => optionByKey.get(key))
        .filter((option): option is CredentialRouteOption => Boolean(option))
        .map(toRoute);
      const res = await api.updateCommanderConfig({
        defaultRoute: toRoute(defaultOption),
        fallbackRoutes,
      });
      applySnapshot(res, options);
      onToast(t('Commander 默认路由已保存'));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <div className="sm-group">
        <div className="sm-row sm-row-stack">
          <div className="sm-row-label">
            <span className="sm-row-title">{t('Commander 默认路由')}</span>
            <span className="sm-row-desc">
              {t('按凭据按需选择，仅列出已启用模型；仅作为新建项目的默认，不影响鹈鹕助理与 Operator 派发池。')}
            </span>
          </div>

          <CredentialRouteSelect
            options={options}
            staleOption={staleDefaultOption}
            value={defaultKey}
            ariaLabel={t('Commander 默认路由')}
            disabled={loading || saving}
            onChange={(nextKey) => {
              setDefaultKey(nextKey);
              setFallbackKeys((prev) => prev.filter((item) => item !== nextKey));
              setError(null);
            }}
          />
        </div>
      </div>

      <div className="sm-group">
        <div className="sm-row sm-row-stack">
          <div className="sm-row-label">
            <span className="sm-row-title">{t('备选路由（可选）')}</span>
            <span className="sm-row-desc">
              {t('默认路由不可用时按顺序尝试；按需添加，留空表示不启用备选。')}
            </span>
          </div>

          {fallbackKeys.length === 0 ? (
            <div className="empty-note">{t('未配置备选路由')}</div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--sp-2)', width: '100%' }}>
              {fallbackKeys.map((key, index) => {
                const option = optionByKey.get(key);
                const label = option
                  ? `${option.modelName} · ${option.credentialName} · ${option.engineName}${option.nodeName ? ` · ${option.nodeName}` : ''}`
                  : key;
                const stale = option && !option.available;
                return (
                  <div key={key} style={{ ...FALLBACK_ROW, opacity: stale ? 0.72 : 1 }}>
                    <span
                      className="empty-note"
                      style={{ fontVariantNumeric: 'tabular-nums', flex: '0 0 20px' }}
                    >
                      {index + 1}.
                    </span>
                    <span style={{ ...ELLIPSIS, flex: '1 1 auto', fontSize: 'var(--fs-ui, 13px)' }} title={label}>
                      {label}
                      {stale && (
                        <span className="empty-note" style={{ marginLeft: '6px' }}>
                          {`（${option.unavailableReason || t('已停用 / 节点离线')}）`}
                        </span>
                      )}
                    </span>
                    <button
                      type="button"
                      className="icon-btn"
                      title={t('上移')}
                      aria-label={t('上移')}
                      disabled={disabledMoveUp(index, loading || saving)}
                      onClick={() => moveFallback(index, -1)}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      className="icon-btn"
                      title={t('下移')}
                      aria-label={t('下移')}
                      disabled={disabledMoveDown(index, fallbackKeys.length, loading || saving)}
                      onClick={() => moveFallback(index, 1)}
                    >
                      ↓
                    </button>
                    <button
                      type="button"
                      className="icon-btn"
                      title={t('移除备选路由')}
                      aria-label={t('移除备选路由')}
                      disabled={loading || saving}
                      onClick={() => removeFallback(key)}
                    >
                      ×
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          <div
            className="sm-row-control"
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              gap: 'var(--sp-2)',
              width: '100%',
            }}
          >
            <CredentialRouteSelect
              options={addableFallbackOptions}
              value=""
              placeholder={
                addableFallbackOptions.length > 0
                  ? t('+ 添加备选路由…')
                  : t('没有可添加的备选路由')
              }
              ariaLabel={t('添加备选路由')}
              disabled={loading || saving || addableFallbackOptions.length === 0}
              style={{ flex: '1 1 260px', maxWidth: '420px' }}
              onChange={(nextKey) => {
                if (!nextKey || nextKey === defaultKey) return;
                setFallbackKeys((prev) => (prev.includes(nextKey) ? prev : [...prev, nextKey]));
                setError(null);
              }}
            />
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={!defaultKey || saving || loading || !dirty}
              onClick={() => void save()}
            >
              {saving ? t('保存中…') : t('保存 Commander 路由')}
            </button>
            <span className="empty-note">
              {t('已配置备选 {n} 条', { n: fallbackKeys.length })}
            </span>
            {error && (
              <span className="cec-error" role="alert" title={error}>
                {error}
              </span>
            )}
          </div>
        </div>
      </div>
    </>
  );
}

function disabledMoveUp(index: number, busy: boolean): boolean {
  return busy || index <= 0;
}

function disabledMoveDown(index: number, length: number, busy: boolean): boolean {
  return busy || index >= length - 1;
}

export default CommanderRouteSection;
