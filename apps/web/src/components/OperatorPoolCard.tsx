import { useMemo, useState, type CSSProperties } from 'react';
import type { HarnessEngine } from '@super-agent/protocol';

import { api, type OperatorPoolRouteItem, type OperatorPoolSnapshot } from '../api.ts';
import { t, useLang } from '../i18n/index.ts';
import { engineDisplayName } from '../lib/engine-label.ts';
import {
  aggregatePoolRoutesByCredentialModel,
  formatOperatorPoolWeightDelta,
  OPERATOR_POOL_WEIGHT_TIERS,
  operatorPoolWeightTierLabel,
  resolveOperatorPoolWeightView,
  type AggregatedCredentialModelRow,
  type AggregatedCredentialPoolGroup,
} from '../lib/operator-pool.ts';
import '../styles/operator-pool.css';

/* ============================================================
   OperatorPoolCard — Settings → Operator 配置

   Compact `credential → model` view:
   - Each credential card lists every enabled unique model once (no cartesian
     product of model × harness × node).
   - No redundant "+ 添加路由" button or "未入池" label: models enabled in
     their credential/subscription are automatically available here.
   - Toggling a model's switch or 3-tier weight pill batch-updates every
     underlying `(credentialId, harnessId, modelId)` route in parallel.

   Visual tokens only (docs/ui-guidelines.md §9–§10).
   ============================================================ */

const ROW_GRID: CSSProperties = {
  gridTemplateColumns:
    'minmax(0, 1.35fr) minmax(0, 1.05fr) minmax(0, 1.1fr) 76px 104px 52px',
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
      return t('默认');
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

  const routes = useMemo(() => pool?.routes ?? [], [pool]);
  const groups = useMemo(() => aggregatePoolRoutesByCredentialModel(routes), [routes]);
  const totalModels = useMemo(
    () => groups.reduce((sum, g) => sum + g.totalCount, 0),
    [groups],
  );
  const enabledModels = useMemo(
    () => groups.reduce((sum, g) => sum + g.enabledCount, 0),
    [groups],
  );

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

  const resetDefaults = () =>
    run(
      '__reset__',
      () => api.resetOperatorPool(),
      t('已重置为默认（按凭据启用模型全量可用）'),
    );

  const toggleModel = (row: AggregatedCredentialModelRow<OperatorPoolRouteItem>, enabled: boolean) =>
    run(
      row.key,
      async () => {
        // Sequential or parallel PATCH per route; refresh snapshot once at the end.
        await Promise.all(
          row.routes.map((route) =>
            api.patchOperatorPoolEntry({
              credentialId: route.credentialId,
              harnessId: route.harnessId,
              modelId: route.modelId,
              enabled,
            }),
          ),
        );
        return api.getOperatorPool();
      },
      enabled
        ? t('已启用：{model}', { model: row.modelName })
        : t('已停派：{model}', { model: row.modelName }),
    );

  const setModelWeight = (row: AggregatedCredentialModelRow<OperatorPoolRouteItem>, weight: number) => {
    if (!row.weightsMixed && resolveOperatorPoolWeightView(row.weight).weight === weight) return;
    const tier = OPERATOR_POOL_WEIGHT_TIERS.find((preset) => preset.value === weight);
    const label = t(tier ? operatorPoolWeightTierLabel(tier.key) : '权重');
    return run(
      row.key,
      async () => {
        await Promise.all(
          row.routes.map((route) =>
            api.patchOperatorPoolEntry({
              credentialId: route.credentialId,
              harnessId: route.harnessId,
              modelId: route.modelId,
              enabled: route.enabled,
              weight,
            }),
          ),
        );
        return api.getOperatorPool();
      },
      t('已更新权重：{model} → {label}（{weight}）', {
        model: row.modelName,
        label,
        weight,
      }),
    );
  };

  const updatedAtText = formatTime(pool?.updatedAt);

  const renderRow = (row: AggregatedCredentialModelRow<OperatorPoolRouteItem>) => {
    const busy = busyKey === row.key;
    const harnessNames = row.adapterIds.map((id) =>
      engineDisplayName(engines as HarnessEngine[], id, id),
    );
    const harnessSummary = harnessNames.join(' · ') || '—';
    const nodeSummary =
      row.nodeNames.length > 0 ? row.nodeNames.join(' · ') : t('未绑定节点');

    const weightView = resolveOperatorPoolWeightView(row.weight);
    const weightLocked = busy || !row.available;
    const baseWeightTitle = t('当前权重 {weight}（推荐打分 {delta}，实时生效不破坏缓存）', {
      weight: weightView.weight,
      delta: formatOperatorPoolWeightDelta(weightView.scoreDelta),
    });
    const weightTitle = row.weightsMixed
      ? `${baseWeightTitle} · ${t('该模型下多条路由权重不一致，当前按均值 {weight} 展示，点击可统一同步', { weight: weightView.weight })}`
      : row.available
        ? baseWeightTitle
        : `${baseWeightTitle} · ${t('离线或不可用模型不可调整权重')}`;

    const fullTitle = [
      row.modelName,
      row.credentialName,
      harnessSummary,
      nodeSummary,
      `${row.routes.length} 条路由`,
    ]
      .filter(Boolean)
      .join(' · ');

    return (
      <div className="opcard-route" style={ROW_GRID} key={row.key}>
        <span className="opcard-cell opcard-engine" title={fullTitle}>
          {row.modelName}
        </span>
        <span className="opcard-cell" title={harnessSummary}>
          <span className="opcard-tag-text">{harnessSummary}</span>
        </span>
        <span className="opcard-cell opcard-status" title={nodeSummary}>
          <span className={`opcard-dot ${row.available ? 'is-online' : ''}`} aria-hidden="true" />
          <span className="opcard-status-text">{nodeSummary}</span>
        </span>
        <span className="opcard-cell">
          <span className="opcard-mode">{sourceLabel(row.updatedBy)}</span>
        </span>
        <span
          className={`opcard-cell opcard-weight-cell${weightView.isCustom || row.weightsMixed ? ' is-custom' : ''}${weightLocked ? ' is-locked' : ''}`}
          title={weightTitle}
        >
          <span className="opcard-weight" role="group" aria-label={t('调整 {model} 权重', { model: row.modelName })}>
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
                  onClick={() => void setModelWeight(row, preset.value)}
                >
                  {presetLabel}
                </button>
              );
            })}
          </span>
        </span>
        <span className="opcard-cell">
          <label
            className="switch"
            title={
              row.allEnabled
                ? t('已启用')
                : row.enabled
                  ? t('部分路由已启用，点击同步')
                  : t('已停派')
            }
          >
            <input
              type="checkbox"
              checked={row.enabled}
              disabled={busy}
              aria-label={t('{model} 派发开关', { model: row.modelName })}
              onChange={(e) => void toggleModel(row, e.target.checked)}
            />
            <span className="slider" />
          </label>
        </span>
      </div>
    );
  };

  const renderGroup = (group: AggregatedCredentialPoolGroup<OperatorPoolRouteItem>) => (
    <section className="opcard-model" key={group.credentialId}>
      <div className="opcard-model-head">
        <span className="opcard-model-name" title={group.credentialName}>
          {group.credentialName}
        </span>
        <span className="opcard-mode">{kindLabel(group.credentialKind)}</span>
        <span
          className="opcard-count"
          title={t('已启用 {on}/{total}', { on: group.enabledCount, total: group.totalCount })}
        >
          {group.enabledCount}/{group.totalCount}
        </span>
      </div>
      <div className="opcard-routes">
        <div className="opcard-route opcard-route-head" style={ROW_GRID}>
          <span className="opcard-cell">{t('模型')}</span>
          <span className="opcard-cell">Harness</span>
          <span className="opcard-cell">{t('节点')}</span>
          <span className="opcard-cell">{t('来源')}</span>
          <span className="opcard-cell">{t('权重')}</span>
          <span className="opcard-cell">{t('启停')}</span>
        </div>
        {group.models.map(renderRow)}
      </div>
    </section>
  );

  return (
    <div className="sm-group">
      <div className="sm-row opcard-head">
        <div className="sm-row-label">
          <span className="sm-row-title opcard-title" title={t('Operator 可派发模型池')}>
            {t('Operator 可派发模型池')}
          </span>
          <span className="sm-row-desc opcard-note">
            {t('按凭据与模型紧凑聚合：凭据中开启的模型自动可用，启停与权重实时同步至该模型下所有关联路由。')}
          </span>
        </div>
        <div className="sm-row-control opcard-head-actions">
          <button type="button" className="btn btn-sm" disabled={refreshing} onClick={() => void refresh()}>
            {refreshing ? t('刷新中…') : t('刷新')}
          </button>
          {pool?.configured && (
            <button
              type="button"
              className="btn btn-sm"
              disabled={busyKey !== null}
              onClick={() => void resetDefaults()}
            >
              {t('重置默认')}
            </button>
          )}
        </div>
      </div>

      <div className="opcard-toolbar">
        <span className="empty-note opcard-note">
          {updatedAtText
            ? t('最近更新 {time} · 来源 {by}', {
                time: updatedAtText,
                by: sourceLabel(pool?.updatedBy ?? null),
              })
            : t('默认按凭据已启用模型全量派发')}
        </span>
        <span
          className="opcard-count"
          title={t('已启用 {on}/{total}', { on: enabledModels, total: totalModels })}
        >
          {enabledModels}/{totalModels}
        </span>
      </div>

      {groups.length === 0 ? (
        <div className="opcard-empty">
          <span className="opcard-empty-title">{t('暂无可派发模型')}</span>
          <span className="empty-note">
            {t('请先在「凭据与模型」中开启所需模型，保存后将自动出现在这里。')}
          </span>
        </div>
      ) : (
        <div className="opcard-list">{groups.map(renderGroup)}</div>
      )}
    </div>
  );
}

export default OperatorPoolCard;
