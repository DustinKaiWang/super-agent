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
import {
  buildStaleSavedRouteOption,
  CredentialRouteSelect,
} from './CredentialRoutePicker.tsx';

/* ============================================================
   CommanderRouteSection — Minimal On-Demand Route Config

   - Default route: single compact `<select>` grouped by credential.
   - No fallback / spare-engine routing: the UI intentionally exposes only the
     default route, and saving persists an empty fallback list so retired
     spare-engine configuration cannot linger invisibly.
   - Strictly shows only enabled routes; a single stale entry is retained ONLY
     for a currently saved route that was later disabled or went offline.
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
  const [defaultRouteRaw, setDefaultRouteRaw] = useState<RoleRouteConfig | null>(null);
  const [defaultKey, setDefaultKey] = useState('');
  const [savedDefault, setSavedDefault] = useState('');
  const [error, setError] = useState<string | null>(null);

  const harnessLikes = harnesses as unknown as readonly RouteOptionHarnessLike[];

  const options = useMemo(
    () => buildCredentialRouteOptions(harnessLikes, nodes, engines, { localOnly: true }),
    [harnessLikes, nodes, engines],
  );

  const staleDefaultOption = useMemo(() => {
    if (!defaultRouteRaw) return null;
    if (options.some((opt) => matchesRouteOption(defaultRouteRaw, opt))) return null;
    return buildStaleSavedRouteOption(defaultRouteRaw, harnessLikes, nodes, engines, { localOnly: true });
  }, [defaultRouteRaw, options, harnessLikes, nodes, engines]);

  const optionByKey = useMemo(() => {
    const map = new Map<string, CredentialRouteOption>();
    for (const opt of options) map.set(opt.key, opt);
    if (staleDefaultOption && !map.has(staleDefaultOption.key)) {
      map.set(staleDefaultOption.key, staleDefaultOption);
    }
    return map;
  }, [options, staleDefaultOption]);

  const applySnapshot = useCallback(
    (res: { defaultRoute: RoleRouteConfig }, opts: readonly CredentialRouteOption[]) => {
      setDefaultRouteRaw(res.defaultRoute ?? null);
      const matchedDefault = opts.find((option) => matchesRouteOption(res.defaultRoute, option));
      const staleDef =
        !matchedDefault && res.defaultRoute
          ? buildStaleSavedRouteOption(res.defaultRoute, harnessLikes, nodes, engines, { localOnly: true })
          : null;
      const nextDefault = matchedDefault?.key ?? staleDef?.key ?? '';
      setDefaultKey(nextDefault);
      setSavedDefault(nextDefault);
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

  const dirty = defaultKey !== savedDefault;

  const save = async () => {
    const defaultOption = optionByKey.get(defaultKey);
    if (!defaultOption || saving) return;
    setSaving(true);
    setError(null);
    try {
      const res = await api.updateCommanderConfig({
        defaultRoute: toRoute(defaultOption),
        // Spare-engine routing is not exposed anymore: persist an empty list.
        fallbackRoutes: [],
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
    <div className="sm-group">
      <div className="sm-row sm-row-stack">
        <div className="sm-row-label">
          <span className="sm-row-title">{t('Commander 默认路由')}</span>
          <span className="sm-row-desc">
            {t('按凭据按需选择，仅列出已启用模型；仅作为新建项目的默认，不影响鹈鹕助理与 Operator 派发池。')}
            {' · '}
            {t('暂仅支持本机节点')}
          </span>
        </div>

        <div className="sm-row-control sm-route-control">
          <CredentialRouteSelect
            options={options}
            staleOption={staleDefaultOption}
            value={defaultKey}
            ariaLabel={t('Commander 默认路由')}
            disabled={loading || saving}
            onChange={(nextKey) => {
              setDefaultKey(nextKey);
              setError(null);
            }}
          />
          <div className="sm-route-actions">
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={!defaultKey || saving || loading || !dirty}
              onClick={() => void save()}
            >
              {saving ? t('保存中…') : t('保存 Commander 路由')}
            </button>
            {error && (
              <span className="cec-error" role="alert" title={error}>
                {error}
              </span>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export default CommanderRouteSection;
