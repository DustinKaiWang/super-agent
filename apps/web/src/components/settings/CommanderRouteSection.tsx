import { useCallback, useEffect, useMemo, useState } from 'react';
import type { HarnessConfig, HarnessEngine, NodeInfo, RoleRouteConfig } from '@super-agent/protocol';

import { api } from '../../api.ts';
import { t, useLang } from '../../i18n/index.ts';
import {
  buildCredentialRouteOptions,
  matchesRouteOption,
  type CredentialRouteOption,
  type RouteOptionHarnessLike,
} from '../../lib/operator-pool.ts';
import { CredentialRoutePicker } from './CredentialRoutePicker.tsx';

/* ============================================================
   CommanderRouteSection (Phase 4 Wave 4B)

   Replaces the hand-maintained 「Commander 模型池」 card. The global Commander
   default route and its optional fallback routes are picked directly from the
   credential-scoped route catalog (`credentialId + harnessId + modelId`) and
   persisted through `GET/PUT /api/commander-config`.

   Server contract: Commander defaults only seed NEW projects — saving here
   never touches existing projects, sessions, the Operator dispatch pool, or
   the independent Pelican assistant route.
   ============================================================ */

export interface CommanderRouteSectionProps {
  harnesses: readonly HarnessConfig[];
  nodes: readonly NodeInfo[];
  engines: readonly HarnessEngine[];
  onToast: (msg: string) => void;
}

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
  const [defaultKey, setDefaultKey] = useState('');
  const [fallbackKeys, setFallbackKeys] = useState<string[]>([]);
  const [savedDefault, setSavedDefault] = useState('');
  const [savedFallbacks, setSavedFallbacks] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);

  const options = useMemo(
    () =>
      buildCredentialRouteOptions(
        harnesses as unknown as readonly RouteOptionHarnessLike[],
        nodes,
        engines,
      ),
    [harnesses, nodes, engines],
  );

  const applySnapshot = useCallback(
    (
      res: { defaultRoute: RoleRouteConfig; fallbackRoutes: RoleRouteConfig[] },
      opts: readonly CredentialRouteOption[],
    ) => {
      const matchedDefault = opts.find((option) => matchesRouteOption(res.defaultRoute, option));
      const nextDefault = matchedDefault?.key ?? '';
      const nextFallbacks = (res.fallbackRoutes ?? [])
        .map((route) => opts.find((option) => matchesRouteOption(route, option))?.key ?? '')
        .filter((key) => key && key !== nextDefault);
      setDefaultKey(nextDefault);
      setFallbackKeys(nextFallbacks);
      setSavedDefault(nextDefault);
      setSavedFallbacks(nextFallbacks);
    },
    [],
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
    const saved = new Set(savedFallbacks);
    return fallbackKeys.some((key) => !saved.has(key));
  }, [defaultKey, fallbackKeys, savedDefault, savedFallbacks]);

  const save = async () => {
    const defaultOption = options.find((option) => option.key === defaultKey);
    if (!defaultOption || saving) return;
    setSaving(true);
    setError(null);
    try {
      const fallbackRoutes = fallbackKeys
        .filter((key) => key !== defaultKey)
        .map((key) => options.find((option) => option.key === key))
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
              {t('按凭据选择：同名模型在不同凭据下互不覆盖。仅作为新建项目的默认，不影响鹈鹕助理与 Operator 派发池。')}
            </span>
          </div>

          <CredentialRoutePicker
            options={options}
            selected={defaultKey ? [defaultKey] : []}
            disabled={loading || saving}
            onChange={(next) => {
              const key = next[0] ?? '';
              setDefaultKey(key);
              setFallbackKeys((prev) => prev.filter((item) => item !== key));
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
              {t('默认路由不可用时依次尝试；可多选，留空表示不启用备选。')}
            </span>
          </div>

          <CredentialRoutePicker
            options={options.filter((option) => option.key !== defaultKey)}
            selected={fallbackKeys}
            multiple
            disabled={loading || saving}
            emptyText={t('没有可选的备选路由。')}
            onChange={(next) => {
              setFallbackKeys(next);
              setError(null);
            }}
          />

          <div
            className="sm-row-control"
            style={{ display: 'flex', alignItems: 'center', gap: 'var(--sp-2)' }}
          >
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={!defaultKey || saving || loading || !dirty}
              onClick={() => void save()}
            >
              {saving ? t('保存中…') : t('保存 Commander 路由')}
            </button>
            <span className="empty-note">
              {t('已选备选 {n} 条', { n: fallbackKeys.length })}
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

export default CommanderRouteSection;
