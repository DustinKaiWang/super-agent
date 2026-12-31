import { useCallback, useEffect, useMemo, useState } from 'react';
import type { HarnessConfig, HarnessEngine, NodeInfo, RoleRouteConfig } from '@super-agent/protocol';

import { api, type CommanderConfig } from '../../api.ts';
import { t, useLang } from '../../i18n/index.ts';
import {
  buildCredentialRouteOptions,
  matchesRouteOption,
  type CredentialRouteOption,
  type RouteOptionHarnessLike,
} from '../../lib/operator-pool.ts';
import { buildStaleSavedRouteOption } from './CredentialRoutePicker.tsx';
import { CommanderPoolAddModal, formatPoolEngineLabel } from './CommanderPoolAddModal.tsx';
import '../../styles/commander-pool.css';

/* ============================================================
   CommanderRouteSection — Minimalist Curated Route Pool

   - Displays the global Commander selectable route pool (`allowedRoutes`).
   - Each row shows model name + engine badge + credential name (never the
     local node name). Unavailable / retired rows display a muted `不可用` badge
     and can be removed directly.
   - Right-side actions are strictly `默认` badge / `设为默认` and `移除`.
   - Changes persist immediately via `PUT /api/commander-config` (the server
     broadcasts `commander_config.updated` to keep the topbar switcher live).
   ============================================================ */

export interface CommanderRouteSectionProps {
  harnesses: readonly HarnessConfig[];
  nodes: readonly NodeInfo[];
  engines: readonly HarnessEngine[];
  onToast: (msg: string) => void;
}

export interface CommanderPoolRow {
  key: string;
  route: RoleRouteConfig;
  option: CredentialRouteOption;
  isDefault: boolean;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function routeIdentity(route: RoleRouteConfig): string {
  return `${route.credentialId ?? ''}::${route.harnessId}::${route.modelId}`;
}

function normalizeRoleRoute(option: CredentialRouteOption): RoleRouteConfig {
  return {
    credentialId: option.credentialId,
    harnessId: option.harnessId,
    modelId: option.modelId,
  };
}

function isSameRoleRoute(a: RoleRouteConfig | null | undefined, b: RoleRouteConfig | null | undefined): boolean {
  if (!a || !b) return false;
  if (a.harnessId !== b.harnessId || a.modelId !== b.modelId) return false;
  const credA = (a.credentialId ?? '').trim();
  const credB = (b.credentialId ?? '').trim();
  if (!credA || !credB) return true;
  return credA === credB;
}

/** Resolve persisted pool routes against live local options + stale fallbacks. */
export function resolveCommanderPoolRows(input: {
  allowedRoutes: readonly RoleRouteConfig[];
  defaultRoute: RoleRouteConfig | null;
  harnesses: readonly RouteOptionHarnessLike[];
  nodes: readonly NodeInfo[];
  engines: readonly HarnessEngine[];
}): CommanderPoolRow[] {
  const { allowedRoutes, defaultRoute, harnesses, nodes, engines } = input;
  const liveOptions = buildCredentialRouteOptions(harnesses, nodes, engines, {
    localOnly: true,
    excludeDisabledHarnesses: true,
  });
  const rows: CommanderPoolRow[] = [];
  const seen = new Set<string>();

  for (const route of allowedRoutes) {
    if (!route?.harnessId || !route?.modelId) continue;
    const matched = liveOptions.find((option) => matchesRouteOption(route, option));
    const fallback = matched
      ? null
      : buildStaleSavedRouteOption(route, harnesses, nodes, engines, { localOnly: true });
    const option = matched ?? fallback;
    if (!option) continue;
    const key = routeIdentity(route);
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({
      key,
      route,
      option,
      isDefault: Boolean(defaultRoute?.harnessId && defaultRoute?.modelId && isSameRoleRoute(route, defaultRoute)),
    });
  }
  return rows;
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
  const [addOpen, setAddOpen] = useState(false);
  const [allowedRoutes, setAllowedRoutes] = useState<RoleRouteConfig[]>([]);
  const [defaultRoute, setDefaultRoute] = useState<RoleRouteConfig | null>(null);
  const [error, setError] = useState<string | null>(null);

  const harnessLikes = harnesses as unknown as readonly RouteOptionHarnessLike[];

  const applySnapshot = useCallback((cfg: CommanderConfig) => {
    const nextDefault =
      cfg.defaultRoute?.harnessId && cfg.defaultRoute?.modelId ? cfg.defaultRoute : null;
    const nextAllowed = Array.isArray(cfg.allowedRoutes)
      ? cfg.allowedRoutes
      : nextDefault
        ? [nextDefault]
        : [];
    setDefaultRoute(nextDefault);
    setAllowedRoutes(nextAllowed);
  }, []);

  const refresh = useCallback(async () => {
    try {
      const cfg = await api.getCommanderConfig();
      applySnapshot(cfg);
      setError(null);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setLoading(false);
    }
  }, [applySnapshot]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onUpdated = () => void refresh();
    window.addEventListener('sa:commander-config-updated', onUpdated);
    return () => window.removeEventListener('sa:commander-config-updated', onUpdated);
  }, [refresh]);

  const rows = useMemo(
    () =>
      resolveCommanderPoolRows({
        allowedRoutes,
        defaultRoute,
        harnesses: harnessLikes,
        nodes,
        engines,
      }),
    [allowedRoutes, defaultRoute, harnessLikes, nodes, engines],
  );

  const persistPool = async (
    patch: { allowedRoutes: RoleRouteConfig[]; defaultRoute?: RoleRouteConfig },
    toastMsg: string,
    onSuccess?: () => void,
  ) => {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      const res = await api.updateCommanderConfig({
        ...patch,
        // Spare-engine routing is retired; always keep it empty.
        fallbackRoutes: [],
      });
      applySnapshot(res);
      onSuccess?.();
      onToast(toastMsg);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  const handleSetDefault = (row: CommanderPoolRow) => {
    if (row.isDefault || !row.option.available || saving) return;
    const nextDefault = normalizeRoleRoute(row.option);
    void persistPool(
      { defaultRoute: nextDefault, allowedRoutes },
      t('已设为 Commander 默认路由'),
    );
  };

  const handleRemove = (row: CommanderPoolRow) => {
    if (saving) return;
    const remainingRows = rows.filter((item) => item.key !== row.key);
    const remainingRoutes = remainingRows.map((item) => item.route);
    if (remainingRoutes.length === 0) {
      void persistPool(
        { allowedRoutes: [] },
        t('已清空 Commander 可选路由池'),
      );
      return;
    }
    if (row.isDefault) {
      const nextDefaultRow =
        remainingRows.find((item) => item.option.available) ?? remainingRows[0]!;
      void persistPool(
        { defaultRoute: nextDefaultRow.route, allowedRoutes: remainingRoutes },
        t('已移除路由并自动顺延默认项'),
      );
      return;
    }
    void persistPool(
      { allowedRoutes: remainingRoutes },
      t('已从 Commander 可选池移除'),
    );
  };

  const handleAdd = (addedOptions: CredentialRouteOption[]) => {
    if (addedOptions.length === 0 || saving) return;
    const additions = addedOptions
      .filter((option) => !allowedRoutes.some((route) => matchesRouteOption(route, option)))
      .map(normalizeRoleRoute);
    if (additions.length === 0) {
      setAddOpen(false);
      return;
    }
    const nextAllowed = [...allowedRoutes, ...additions];
    const needsDefault = !defaultRoute || !defaultRoute.harnessId || !defaultRoute.modelId;
    void persistPool(
      needsDefault
        ? { defaultRoute: additions[0]!, allowedRoutes: nextAllowed }
        : { allowedRoutes: nextAllowed },
      t('已添加 {count} 条路由', { count: additions.length }),
      () => setAddOpen(false),
    );
  };

  return (
    <div className="sm-group">
      <div className="cpool-card">
        <div className="cpool-head">
          <div className="cpool-head-text">
            <span className="cpool-title">{t('Commander 可选路由')}</span>
            <span className="cpool-sub">
              {t('管理项目顶栏切换器可见的本机与 WSL 容器路由；设为默认仅影响新建项目，不影响鹈鹕助理与 Operator 派发池。')}
            </span>
          </div>
          <button
            type="button"
            className="btn btn-sm btn-primary"
            disabled={loading || saving}
            onClick={() => setAddOpen(true)}
          >
            {t('+ 添加路由')}
          </button>
        </div>

        <div className="cpool-list">
          {loading ? (
            <div className="cpool-empty">{t('加载中…')}</div>
          ) : rows.length === 0 ? (
            <div className="cpool-empty">
              {t('可选池为空，点击右上角「+ 添加路由」添加本机或 WSL 容器可用模型。')}
            </div>
          ) : (
            rows.map((row) => {
              const engineLabel = formatPoolEngineLabel(row.option.engineId, row.option.engineName);
              const unavailable = !row.option.available;
              const isWsl = Boolean(row.option.isLocalWsl);
              const wslUnmounted = isWsl && (row.option.mountedProjectIds?.length ?? 0) === 0;
              return (
                <div
                  key={row.key}
                  className={`cpool-row${unavailable ? ' is-unavailable' : ''}`}
                >
                  <div className="cpool-row-main">
                    <span className="cpool-model" title={row.option.modelName}>
                      {row.option.modelName}
                    </span>
                    <span className="cpool-badge" title={row.option.engineName}>
                      {engineLabel}
                    </span>
                    {isWsl && (
                      <span className="cpool-badge" title={row.option.nodeName}>
                        WSL
                      </span>
                    )}
                    <span className="cpool-cred" title={row.option.credentialName}>
                      {row.option.credentialName}
                    </span>
                    {wslUnmounted && (
                      <span
                        className="cpool-badge is-unavailable"
                        title={t('未挂载项目：请在执行节点中挂载目标项目后使用')}
                      >
                        {t('未挂载项目')}
                      </span>
                    )}
                    {unavailable && (
                      <span
                        className="cpool-badge is-unavailable"
                        title={row.option.unavailableReason || t('不可用')}
                      >
                        {t('不可用')}
                      </span>
                    )}
                  </div>
                  <div className="cpool-row-actions">
                    {row.isDefault ? (
                      <span className="cpool-badge is-default">{t('默认')}</span>
                    ) : (
                      <button
                        type="button"
                        className="cpool-link-btn"
                        disabled={saving || unavailable}
                        title={unavailable ? row.option.unavailableReason || t('不可用') : undefined}
                        onClick={() => handleSetDefault(row)}
                      >
                        {t('设为默认')}
                      </button>
                    )}
                    <button
                      type="button"
                      className="cpool-link-btn is-danger"
                      disabled={saving}
                      onClick={() => handleRemove(row)}
                    >
                      {t('移除')}
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>

        {error && (
          <div className="cpool-error" role="alert" title={error}>
            {error}
          </div>
        )}
      </div>

      {addOpen && (
        <CommanderPoolAddModal
          harnesses={harnesses}
          nodes={nodes}
          engines={engines}
          existingRoutes={allowedRoutes}
          saving={saving}
          onAdd={handleAdd}
          onClose={() => {
            if (!saving) setAddOpen(false);
          }}
        />
      )}
    </div>
  );
}

export default CommanderRouteSection;
