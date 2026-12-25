import { useMemo, useState, type CSSProperties } from 'react';
import type { HarnessEngine } from '@super-agent/protocol';

import { api, type OperatorPoolRouteItem, type OperatorPoolSnapshot } from '../api.ts';
import { t, useLang } from '../i18n/index.ts';
import { engineDisplayName } from '../lib/engine-label.ts';
import {
  credentialRouteKey,
  formatOperatorPoolWeightDelta,
  groupRoutesByCredential,
  hasPoolEntry,
  OPERATOR_POOL_WEIGHT_TIERS,
  operatorPoolWeightTierLabel,
  resolveOperatorPoolWeightView,
  type CredentialRouteGroup,
} from '../lib/operator-pool.ts';
import { OperatorPoolAddModal } from './OperatorPoolAddModal.tsx';
import '../styles/operator-pool.css';

/* ============================================================
   OperatorPoolCard — Settings → Operator 配置 (Phase 4 Wave 4B)

   One row per **credential-scoped route** (`credentialId + harnessId +
   modelId`). Routes are grouped by credential and are never folded by
   `modelId`, so two same-named models backed by different credentials stay two
   independent rows and a toggle on one can never overwrite the other.

   Every mutation goes straight to `/api/operator-pool*` (persisted server
   side); Commander's MCP edits arrive through the WS `operator_pool.updated`
   broadcast, which the parent turns into a fresh snapshot prop.

   Visual tokens only (docs/ui-guidelines.md §9–§10).
   ============================================================ */

/** Column layout for a route row (credential-scoped, so one column more). */
const ROW_GRID: CSSProperties = {
  gridTemplateColumns:
    'minmax(0, 1.4fr) minmax(0, 1fr) minmax(0, 1fr) minmax(0, 0.9fr) 92px 106px 56px 24px',
};

export interface OperatorPoolCardProps {
  /** Latest server snapshot (`GET /api/operator-pool`). */
  pool: OperatorPoolSnapshot | null;
  /** Engine catalog, used for readable harness names. */
  engines?: readonly HarnessEngine[];
  /** Called with the snapshot returned by every successful mutation / refresh. */
  onPoolChange: (snapshot: OperatorPoolSnapshot) => void;
  onToast: (msg: string) => void;
}

function sourceLabel(updatedBy: OperatorPoolRouteItem['updatedBy']): string {
  switch (updatedBy) {
    case 'user':
      return t('人工');
    case 'commander':
      return 'Commander';
    case 'system':
      return t('系统');
    default:
      return t('未入池');
  }
}

function kindLabel(kind: OperatorPoolRouteItem['credentialKind']): string {
  switch (kind) {
    case 'api':
      return t('API 凭据');
    case 'subscription':
      return t('订阅凭据');
    default:
      return t('历史凭据');
  }
}

function formatTime(iso: string | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function OperatorPoolCard({ pool, engines = [], onPoolChange, onToast }: OperatorPoolCardProps) {
  useLang();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [addOpen, setAddOpen] = useState(false);

  const routes = useMemo(() => pool?.routes ?? [], [pool]);
  const groups = useMemo(() => groupRoutesByCredential(routes), [routes]);
  const entries = pool?.entries ?? [];
  const enabledCount = useMemo(() => routes.filter((route) => route.enabled).length, [routes]);

  const run = async (key: string, fn: () => Promise<OperatorPoolSnapshot>, okMsg: string) => {
    if (busyKey) return;
    setBusyKey(key);
    try {
      onPoolChange(await fn());
      onToast(okMsg);
    } catch (err) {
      onToast(errorText(err));
    } finally {
      setBusyKey(null);
    }
  };

  const refresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      onPoolChange(await api.getOperatorPool());
    } catch (err) {
      onToast(errorText(err));
    } finally {
      setRefreshing(false);
    }
  };

  const toggleRoute = (route: OperatorPoolRouteItem, enabled: boolean) =>
    run(
      credentialRouteKey(route),
      () =>
        api.patchOperatorPoolEntry({
          credentialId: route.credentialId,
          harnessId: route.harnessId,
          modelId: route.modelId,
          enabled,
        }),
      enabled
        ? t('已加入派发池：{model}', { model: route.modelName })
        : t('已停派：{model}', { model: route.modelName }),
    );

  const setRouteWeight = (route: OperatorPoolRouteItem, weight: number) => {
    if (resolveOperatorPoolWeightView(route.weight).weight === weight) return;
    const tier = OPERATOR_POOL_WEIGHT_TIERS.find((preset) => preset.value === weight);
    const label = t(tier ? operatorPoolWeightTierLabel(tier.key) : '权重');
    return run(
      credentialRouteKey(route),
      () =>
        api.patchOperatorPoolEntry({
          credentialId: route.credentialId,
          harnessId: route.harnessId,
          modelId: route.modelId,
          enabled: route.enabled,
          weight,
        }),
      t('已更新权重：{model} → {label}（{weight}）', {
        model: route.modelName,
        label,
        weight,
      }),
    );
  };

  const removeRoute = (route: OperatorPoolRouteItem) =>
    run(
      credentialRouteKey(route),
      () =>
        api.deleteOperatorPoolEntry({
          credentialId: route.credentialId,
          harnessId: route.harnessId,
          modelId: route.modelId,
        }),
      t('已从派发池移除：{model}', { model: route.modelName }),
    );

  const updatedAtText = formatTime(pool?.updatedAt);

  const renderRow = (route: OperatorPoolRouteItem) => {
    const key = credentialRouteKey(route);
    const busy = busyKey === key;
    const harnessName = engineDisplayName(engines as HarnessEngine[], route.adapterId, route.adapterId);
    const nodeLabel = route.nodeName || route.nodeId || t('未绑定节点');
    const inPool = hasPoolEntry(entries, route);
    const weightView = resolveOperatorPoolWeightView(route.weight);
    const weightLocked = busy || !route.available;
    const weightTitle = t('当前权重 {weight}（推荐打分 {delta}，实时生效不破坏缓存）', {
      weight: weightView.weight,
      delta: formatOperatorPoolWeightDelta(weightView.scoreDelta),
    });
    const fullTitle = [
      route.modelName,
      route.credentialName,
      harnessName,
      nodeLabel,
      route.unavailableReason ?? '',
    ]
      .filter(Boolean)
      .join(' · ');

    return (
      <div className="opcard-route" style={ROW_GRID} key={key}>
        <span className="opcard-cell opcard-engine" title={fullTitle}>
          {route.modelName}
        </span>
        <span className="opcard-cell" title={route.credentialName}>
          {route.credentialName}
        </span>
        <span className="opcard-cell" title={harnessName}>
          {harnessName}
        </span>
        <span className="opcard-cell opcard-status" title={route.unavailableReason ?? nodeLabel}>
          <span className={`opcard-dot ${route.available ? 'is-online' : ''}`} aria-hidden="true" />
          <span className="opcard-status-text">{nodeLabel}</span>
        </span>
        <span className="opcard-cell">
          <span className="opcard-mode">{sourceLabel(route.updatedBy)}</span>
        </span>
        <span
          className={`opcard-cell opcard-weight-cell${weightView.isCustom ? ' is-custom' : ''}${weightLocked ? ' is-locked' : ''}`}
          title={route.available ? weightTitle : `${weightTitle} · ${t('离线或不可用路由不可调整权重')}`}
        >
          <span className="opcard-weight" role="group" aria-label={t('调整 {model} 权重', { model: route.modelName })}>
            {OPERATOR_POOL_WEIGHT_TIERS.map((preset) => {
              const active = weightView.tier === preset.key;
              const presetLabel = t(operatorPoolWeightTierLabel(preset.key));
              return (
                <button
                  key={preset.key}
                  type="button"
                  className={`opcard-weight-btn${active ? ' is-active' : ''}`}
                  disabled={weightLocked}
                  aria-pressed={active}
                  title={t('{label}档（权重 {weight} · 打分 {delta}）', {
                    label: presetLabel,
                    weight: preset.value,
                    delta: formatOperatorPoolWeightDelta(resolveOperatorPoolWeightView(preset.value).scoreDelta),
                  })}
                  onClick={() => void setRouteWeight(route, preset.value)}
                >
                  {presetLabel}
                </button>
              );
            })}
          </span>
        </span>
        <span className="opcard-cell">
          <label className="switch" title={route.enabled ? t('已启用') : t('未启用')}>
            <input
              type="checkbox"
              checked={route.enabled}
              disabled={busy}
              aria-label={t('{model} 派发开关', { model: route.modelName })}
              onChange={(e) => void toggleRoute(route, e.target.checked)}
            />
            <span className="slider" />
          </label>
        </span>
        <button
          type="button"
          className="icon-btn opcard-remove"
          disabled={busy || !inPool}
          title={inPool ? t('从派发池移除此路由') : t('此路由尚未写入派发池')}
          aria-label={t('从派发池移除 {model}', { model: route.modelName })}
          onClick={() => void removeRoute(route)}
        >
          ✕
        </button>
      </div>
    );
  };

  const renderGroup = (group: CredentialRouteGroup<OperatorPoolRouteItem>) => {
    const on = group.routes.filter((route) => route.enabled).length;
    return (
      <section className="opcard-model" key={group.credentialId}>
        <div className="opcard-model-head">
          <span className="opcard-model-name" title={group.credentialName}>
            {group.credentialName}
          </span>
          <span className="opcard-mode">{kindLabel(group.credentialKind)}</span>
          <span
            className="opcard-count"
            title={t('已启用 {on}/{total}', { on, total: group.routes.length })}
          >
            {on}/{group.routes.length}
          </span>
        </div>
        <div className="opcard-routes">
          <div className="opcard-route opcard-route-head" style={ROW_GRID}>
            <span className="opcard-cell">{t('模型')}</span>
            <span className="opcard-cell">{t('凭据')}</span>
            <span className="opcard-cell">Harness</span>
            <span className="opcard-cell">{t('节点')}</span>
            <span className="opcard-cell">{t('来源')}</span>
            <span className="opcard-cell">{t('权重')}</span>
            <span className="opcard-cell">{t('启停')}</span>
            <span className="opcard-cell" />
          </div>
          {group.routes.map(renderRow)}
        </div>
      </section>
    );
  };

  return (
    <div className="sm-group">
      <div className="sm-row opcard-head">
        <div className="sm-row-label">
          <span className="sm-row-title opcard-title" title={t('Operator 可派发模型池')}>
            {t('Operator 可派发模型池')}
          </span>
          <span className="sm-row-desc opcard-note">
            {t('按凭据逐条展示路由：同名模型在不同凭据下互不覆盖；Commander 的改动实时同步。')}
          </span>
        </div>
        <div className="sm-row-control opcard-head-actions">
          <button type="button" className="btn btn-sm" disabled={refreshing} onClick={() => void refresh()}>
            {refreshing ? t('刷新中…') : t('刷新')}
          </button>
          <button type="button" className="btn btn-sm btn-primary" onClick={() => setAddOpen(true)}>
            {t('+ 添加路由')}
          </button>
        </div>
      </div>

      <div className="opcard-toolbar">
        <span className="empty-note opcard-note">
          {updatedAtText
            ? t('最近更新 {time} · 来源 {by}', {
                time: updatedAtText,
                by: sourceLabel(pool?.updatedBy ?? null),
              })
            : t('尚未人工调整（默认按模型目录全量派发）')}
        </span>
        <span
          className="opcard-count"
          title={t('已启用 {on}/{total}', { on: enabledCount, total: routes.length })}
        >
          {enabledCount}/{routes.length}
        </span>
      </div>

      {groups.length === 0 ? (
        <div className="opcard-empty">
          <span className="opcard-empty-title">{t('暂无可派发路由')}</span>
          <span className="empty-note">
            {t('请先在「凭据与模型」中启用模型，再回到这里加入派发池。')}
          </span>
        </div>
      ) : (
        <div className="opcard-list">{groups.map(renderGroup)}</div>
      )}

      {addOpen && (
        <OperatorPoolAddModal
          routes={routes}
          entries={entries}
          engines={engines}
          onClose={() => setAddOpen(false)}
          onAdded={(snapshot) => {
            onPoolChange(snapshot);
            setAddOpen(false);
          }}
          onToast={onToast}
        />
      )}
    </div>
  );
}

export default OperatorPoolCard;
