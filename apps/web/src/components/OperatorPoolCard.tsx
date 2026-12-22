import { useMemo, useState } from 'react';
import type {
  CredentialPublic,
  HarnessConfig,
  HarnessEngine,
  NodeInfo,
  ReasoningEffort,
} from '@super-agent/protocol';
import { t, useLang } from '../i18n/index.ts';
import {
  buildOperatorPoolRouteGroups,
  filterOperatorPoolRouteGroups,
  type AvailableOperatorModelEntry,
  type OperatorPoolRouteGroup,
  type OperatorPoolRoute,
} from '../lib/operator-pool.ts';
import '../styles/operator-pool.css';

/* ============================================================
   OperatorPoolCard — 「Operator 可派发模型池」 route view.

   Groups pooled models by `model.id`; each expanded model lists one row per
   dispatch route (engine · mode ｜ node ｜ credential ｜ status ｜ remove) so
   engine / node / credential are never squeezed into truncated capsules.
   ≤3 models start expanded, more than 3 start collapsed.

   Visual tokens only (docs/ui-guidelines.md §9–§10).
   ============================================================ */

const ALL = '';

/** `≤` this many models render expanded on first paint. */
const AUTO_EXPAND_LIMIT = 3;

const REASONING_EFFORT_OPTIONS: ReadonlyArray<{ value: ReasoningEffort; label: string }> = [
  { value: 'auto', label: '自动' },
  { value: 'low', label: '低' },
  { value: 'medium', label: '中' },
  { value: 'high', label: '高' },
  { value: 'max', label: '极高' },
];

const REASONING_EFFORT_LABEL: Record<ReasoningEffort, string> = {
  auto: '自动',
  low: '低',
  medium: '中',
  high: '高',
  max: '极高',
};

interface GroupEffortBadge {
  text: string;
  title: string;
}

function groupEffortBadge(
  group: { routes: ReadonlyArray<Pick<OperatorPoolRoute, 'defaultReasoningEffort'>> },
): GroupEffortBadge | null {
  const efforts = new Set<ReasoningEffort>(
    group.routes.map((route) => route.defaultReasoningEffort ?? 'auto'),
  );
  const nonAuto = [...efforts].filter((effort) => effort !== 'auto');
  if (nonAuto.length === 0) return null;
  if (efforts.size === 1) {
    const level = t(REASONING_EFFORT_LABEL[nonAuto[0]]);
    return {
      text: t('思考·{level}', { level }),
      title: t('默认思考强度：{level}', { level }),
    };
  }
  return {
    text: t('思考·多档'),
    title: t('各路由默认思考强度不一致'),
  };
}

export interface OperatorPoolCardProps {
  /** Available node × engine × model entries (see `filterAvailableOperatorModels`). */
  entries: ReadonlyArray<AvailableOperatorModelEntry<HarnessConfig>>;
  nodes: readonly NodeInfo[];
  engines: readonly HarnessEngine[];
  credentials: readonly CredentialPublic[];
  /** False when no Operator engine is configured at all. */
  hasHarnesses: boolean;
  onUpdateModel: (
    harnessId: string,
    modelId: string,
    patch: { enabled?: boolean; defaultReasoningEffort?: ReasoningEffort },
  ) => Promise<void> | void;
  onOpenAddModal: () => void;
  onOpenCredentialCenter: () => void;
}

function routePendingKey(route: OperatorPoolRoute): string {
  return `r:${route.key}`;
}

function effortPendingKey(route: OperatorPoolRoute): string {
  return `e:${route.key}`;
}

function groupPendingKey(modelId: string): string {
  return `g:${modelId}`;
}

export function OperatorPoolCard({
  entries,
  nodes,
  engines,
  credentials,
  hasHarnesses,
  onUpdateModel,
  onOpenAddModal,
  onOpenCredentialCenter,
}: OperatorPoolCardProps) {
  useLang();

  const groups = useMemo(
    () => buildOperatorPoolRouteGroups(entries, nodes, engines, credentials),
    [entries, nodes, engines, credentials],
  );

  // Filter options always come from the unfiltered groups so a filter never
  // makes its own option disappear.
  const nodeOptions = useMemo(() => {
    const seen = new Map<string, string>();
    for (const group of groups) {
      for (const route of group.routes) {
        if (route.nodeId && !seen.has(route.nodeId)) seen.set(route.nodeId, route.nodeLabel);
      }
    }
    return Array.from(seen, ([id, label]) => ({ id, label }));
  }, [groups]);

  const engineOptions = useMemo(() => {
    const seen = new Map<string, string>();
    for (const group of groups) {
      for (const route of group.routes) {
        if (!seen.has(route.engineId)) seen.set(route.engineId, route.engineName);
      }
    }
    return Array.from(seen, ([id, label]) => ({ id, label }));
  }, [groups]);

  const [nodeFilter, setNodeFilter] = useState(ALL);
  const [engineFilter, setEngineFilter] = useState(ALL);
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  const [pending, setPending] = useState<Record<string, boolean>>({});

  const showFilters = nodeOptions.length >= 2 || engineOptions.length >= 2;
  const activeNode = nodeOptions.some((o) => o.id === nodeFilter) ? nodeFilter : ALL;
  const activeEngine = engineOptions.some((o) => o.id === engineFilter) ? engineFilter : ALL;
  const filtered = activeNode !== ALL || activeEngine !== ALL;

  const visibleGroups = useMemo(
    () => filterOperatorPoolRouteGroups(groups, { nodeId: activeNode, engineId: activeEngine }),
    [groups, activeNode, activeEngine],
  );

  const defaultExpanded = groups.length <= AUTO_EXPAND_LIMIT;
  const isExpanded = (modelId: string) => toggled[modelId] ?? defaultExpanded;
  const allExpanded =
    visibleGroups.length > 0 && visibleGroups.every((group) => isExpanded(group.modelId));

  const toggleGroup = (modelId: string) =>
    setToggled((prev) => ({ ...prev, [modelId]: !(prev[modelId] ?? defaultExpanded) }));

  const toggleAll = () => {
    const next: Record<string, boolean> = {};
    for (const group of visibleGroups) next[group.modelId] = !allExpanded;
    setToggled(next);
  };

  const markPending = (key: string, value: boolean) =>
    setPending((prev) => {
      const next = { ...prev };
      if (value) next[key] = true;
      else delete next[key];
      return next;
    });

  const removeRoute = async (route: OperatorPoolRoute) => {
    const key = routePendingKey(route);
    markPending(key, true);
    try {
      await onUpdateModel(route.harnessId, route.modelId, { enabled: false });
    } finally {
      markPending(key, false);
    }
  };

  const updateEffort = async (route: OperatorPoolRoute, effort: ReasoningEffort) => {
    const key = effortPendingKey(route);
    markPending(key, true);
    try {
      await onUpdateModel(route.harnessId, route.modelId, { defaultReasoningEffort: effort });
    } finally {
      markPending(key, false);
    }
  };

  const removeGroup = async (group: OperatorPoolRouteGroup<HarnessConfig>) => {
    const key = groupPendingKey(group.modelId);
    markPending(key, true);
    try {
      for (const route of group.routes) {
        await onUpdateModel(route.harnessId, route.modelId, { enabled: false });
      }
    } finally {
      markPending(key, false);
    }
  };

  return (
    <section className="sm-group opcard">
      <div className="sm-group-head opcard-head">
        <span className="sm-group-title opcard-title">
          {t('Operator 可派发模型池（{n}）', { n: groups.length })}
        </span>
        <div className="opcard-head-actions">
          <button type="button" className="btn btn-sm" onClick={onOpenCredentialCenter}>
            {t('管理凭据与模型 →')}
          </button>
          <button type="button" className="btn btn-sm btn-primary" onClick={onOpenAddModal}>
            {t('+ 添加 Operator 模型')}
          </button>
        </div>
      </div>

      {(showFilters || visibleGroups.length > 0) && (
        <div className="opcard-toolbar">
          {showFilters && (
            <div className="opcard-filters">
              {nodeOptions.length >= 2 && (
                <label className="opcard-filter">
                  <span className="opcard-filter-label">{t('节点')}</span>
                  <select
                    className="opcard-select"
                    value={activeNode}
                    aria-label={t('节点')}
                    onChange={(event) => setNodeFilter(event.target.value)}
                  >
                    <option value={ALL}>{t('全部节点')}</option>
                    {nodeOptions.map((option) => (
                      <option key={option.id} value={option.id}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {engineOptions.length >= 2 && (
                <label className="opcard-filter">
                  <span className="opcard-filter-label">{t('引擎')}</span>
                  <select
                    className="opcard-select"
                    value={activeEngine}
                    aria-label={t('引擎')}
                    onChange={(event) => setEngineFilter(event.target.value)}
                  >
                    <option value={ALL}>{t('全部引擎')}</option>
                    {engineOptions.map((option) => (
                      <option key={option.id} value={option.id}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </div>
          )}
          {visibleGroups.length > 0 && (
            <button type="button" className="btn btn-sm opcard-toggle-all" onClick={toggleAll}>
              {allExpanded ? t('收起全部') : t('展开全部')}
            </button>
          )}
        </div>
      )}
      {!hasHarnesses ? (
        <div className="sm-pad">
          <div className="empty-note opcard-note">
            {t('暂无已启用的 Operator 模型，点击右上角「+ 添加 Operator 模型」即可按 SDK 凭据或节点 CLI 直接添加。')}
          </div>
        </div>
      ) : groups.length === 0 ? (
        <div className="sm-pad">
          <div className="opcard-empty">
            <div className="opcard-empty-title">{t('Operator 池为空')}</div>
            <span className="empty-note opcard-note">
              {t('仅展示在线节点、已启用引擎且有可用凭据的模型；请检查引擎状态或点击右上角「+ 添加 Operator 模型」。')}
            </span>
          </div>
        </div>
      ) : visibleGroups.length === 0 ? (
        <div className="sm-pad">
          <div className="empty-note opcard-note">
            {filtered ? t('筛选后没有匹配的路由') : t('Operator 池为空')}
          </div>
        </div>
      ) : (
        <div className="opcard-list">
          {visibleGroups.map((group) => {
            const expanded = isExpanded(group.modelId);
            const groupKey = groupPendingKey(group.modelId);
            const removingGroup = Boolean(pending[groupKey]);
            const effortBadge = groupEffortBadge(group);
            const modelTitle = group.subtitle
              ? `${group.displayName} · ${group.subtitle}`
              : group.displayName;
            return (
              <div className="opcard-model" key={group.modelId}>
                <div className="opcard-model-head">
                  <button
                    type="button"
                    className="opcard-toggle"
                    aria-expanded={expanded}
                    title={`${modelTitle} · ${t('{n} 条路由', { n: group.routes.length })}`}
                    onClick={() => toggleGroup(group.modelId)}
                  >
                    <span
                      className={`opcard-caret ${expanded ? 'is-open' : ''}`}
                      aria-hidden="true"
                    >
                      ▸
                    </span>
                    <span className="opcard-model-name">{group.displayName}</span>
                    {group.subtitle && (
                      <span className="opcard-model-id" title={group.subtitle}>
                        {group.subtitle}
                      </span>
                    )}
                    {effortBadge && (
                      <span className="opcard-effort-badge" title={effortBadge.title}>
                        {effortBadge.text}
                      </span>
                    )}
                    <span className="opcard-count">
                      {t('{n} 条路由', { n: group.routes.length })}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="icon-btn opcard-remove"
                    title={t('移出该模型（全部路由）')}
                    aria-label={t('移出该模型（全部路由）')}
                    disabled={removingGroup}
                    onClick={() => {
                      void removeGroup(group);
                    }}
                  >
                    ✕
                  </button>
                </div>

                {expanded && (
                  <div className="opcard-routes">
                    <div className="opcard-route opcard-route-head" aria-hidden="true">
                      <span className="opcard-cell">{t('引擎与模式')}</span>
                      <span className="opcard-cell">{t('节点')}</span>
                      <span className="opcard-cell">{t('归属凭证')}</span>
                      <span className="opcard-cell">{t('思考强度')}</span>
                      <span className="opcard-cell">{t('状态')}</span>
                      <span className="opcard-cell" />
                    </div>
                    {group.routes.map((route) => {
                      const key = routePendingKey(route);
                      const removing = Boolean(pending[key]);
                      const savingEffort = Boolean(pending[effortPendingKey(route)]);
                      const engineTitle = `${route.engineName} · ${route.mode}`;
                      const effort = route.defaultReasoningEffort ?? 'auto';
                      const effortLabel = t(REASONING_EFFORT_LABEL[effort]);
                      return (
                        <div className="opcard-route" key={route.key}>
                          <span className="opcard-cell opcard-engine-cell" title={engineTitle}>
                            <span className="opcard-engine">{route.engineName}</span>
                            <span className="opcard-mode">{route.mode}</span>
                          </span>
                          <span className="opcard-cell" title={route.nodeLabel}>
                            {route.nodeLabel}
                          </span>
                          <span
                            className="opcard-cell"
                            title={t('凭据：{name}', { name: t(route.credentialName) })}
                          >
                            {t(route.credentialName)}
                          </span>
                          {route.engineId === 'antigravity' ? (
                            <span
                              className="opcard-cell opcard-effort-static"
                              title={t('Antigravity CLI 按模型名区分思考档位')}
                            >
                              —
                            </span>
                          ) : (
                            <span
                              className="opcard-effort-cell"
                              title={t('思考强度：{label}', { label: effortLabel })}
                            >
                              <select
                                className="opcard-effort-select"
                                value={effort}
                                aria-label={t('思考强度')}
                                title={t('思考强度：{label}', { label: effortLabel })}
                                disabled={savingEffort || removing}
                                onChange={(event) => {
                                  const next = event.target.value as ReasoningEffort;
                                  if (next === effort) return;
                                  void updateEffort(route, next);
                                }}
                              >
                                {REASONING_EFFORT_OPTIONS.map((option) => (
                                  <option key={option.value} value={option.value}>
                                    {t(option.label)}
                                  </option>
                                ))}
                              </select>
                            </span>
                          )}
                          <span
                            className="opcard-status"
                            title={route.available ? t('在线') : t('离线')}
                          >
                            <span
                              className={`opcard-dot ${route.available ? 'is-online' : ''}`}
                              aria-hidden="true"
                            />
                            <span className="opcard-status-text">
                              {route.available ? t('在线') : t('离线')}
                            </span>
                          </span>
                          <button
                            type="button"
                            className="icon-btn opcard-remove"
                            title={t('移出该路由')}
                            aria-label={t('移出该路由')}
                            disabled={removing}
                            onClick={() => {
                              void removeRoute(route);
                            }}
                          >
                            ✕
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
