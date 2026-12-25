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
   PelicanModelSection — Minimal On-Demand Route Config

   The Pelican assistant's own route, persisted through
   `GET/PUT /api/pelican-config`. Fully independent from the Commander default
   route and from the Operator dispatch pool: writing one never touches the
   others. Dropdown lists only enabled, deduplicated routes grouped by
   credential; if the currently saved route was later disabled or went offline,
   only that single entry stays visible with a clear hint.
   ============================================================ */

export interface PelicanModelSectionProps {
  harnesses: readonly HarnessConfig[];
  nodes: readonly NodeInfo[];
  engines: readonly HarnessEngine[];
  onToast: (msg: string) => void;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function describeOption(option: CredentialRouteOption | null): string {
  if (!option) return t('未指定');
  const base = [option.modelName, option.credentialName, option.engineName, option.nodeName]
    .filter(Boolean)
    .join(' · ');
  return option.available ? base : `${base}（${option.unavailableReason || t('已停用 / 节点离线')}）`;
}

export function PelicanModelSection({ harnesses, nodes, engines, onToast }: PelicanModelSectionProps) {
  useLang();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [config, setConfig] = useState<RoleRouteConfig | null>(null);
  const [effective, setEffective] = useState<RoleRouteConfig | null>(null);
  const [selectedKey, setSelectedKey] = useState<string>('');
  const [error, setError] = useState<string | null>(null);

  const harnessLikes = harnesses as unknown as readonly RouteOptionHarnessLike[];

  const options = useMemo(
    () => buildCredentialRouteOptions(harnessLikes, nodes, engines),
    [harnessLikes, nodes, engines],
  );

  const staleOption = useMemo(() => {
    const saved = config ?? effective;
    if (!saved) return null;
    if (options.some((opt) => matchesRouteOption(saved, opt))) return null;
    return buildStaleSavedRouteOption(saved, harnessLikes, nodes, engines);
  }, [config, effective, options, harnessLikes, nodes, engines]);

  const allSelectable = useMemo(
    () => (staleOption ? [...options, staleOption] : options),
    [options, staleOption],
  );

  const applySnapshot = useCallback(
    (
      next: { config: RoleRouteConfig | null; effectiveRoute: RoleRouteConfig },
      opts: readonly CredentialRouteOption[],
    ) => {
      setConfig(next.config);
      setEffective(next.effectiveRoute);
      const target = next.config ?? next.effectiveRoute;
      const matched = opts.find((option) => matchesRouteOption(target, option));
      if (matched) {
        setSelectedKey(matched.key);
      } else {
        const stale = buildStaleSavedRouteOption(target, harnessLikes, nodes, engines);
        setSelectedKey(stale?.key ?? '');
      }
    },
    [harnessLikes, nodes, engines],
  );

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    api
      .getPelicanConfig()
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

  const selected = useMemo(
    () => allSelectable.find((option) => option.key === selectedKey) ?? null,
    [allSelectable, selectedKey],
  );

  const dirty = useMemo(() => {
    if (!selected) return false;
    if (!config) return true;
    return !matchesRouteOption(config, selected);
  }, [config, selected]);

  const save = async () => {
    if (!selected || saving) return;
    setSaving(true);
    setError(null);
    try {
      const res = await api.updatePelicanConfig({
        route: {
          credentialId: selected.credentialId,
          harnessId: selected.harnessId,
          modelId: selected.modelId,
        },
      });
      applySnapshot(res, options);
      onToast(t('鹈鹕助理专属路由已保存'));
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
          <span className="sm-row-title">{t('鹈鹕助理专属路由')}</span>
          <span className="sm-row-desc">
            {t('独立于 Commander 默认路由与 Operator 派发池：仅列出已启用模型，按需选择。')}
          </span>
        </div>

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
            options={options}
            staleOption={staleOption}
            value={selectedKey}
            ariaLabel={t('鹈鹕助理专属路由')}
            disabled={loading || saving}
            style={{ flex: '1 1 280px', maxWidth: '520px' }}
            onChange={(nextKey) => {
              setSelectedKey(nextKey);
              setError(null);
            }}
          />
          <button
            type="button"
            className="btn btn-sm btn-primary"
            disabled={!selected || saving || loading || !dirty}
            onClick={() => void save()}
          >
            {saving ? t('保存中…') : t('保存鹈鹕助理路由')}
          </button>
        </div>

        <span
          className="empty-note"
          title={describeOption(selected)}
          style={{
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            maxWidth: '100%',
          }}
        >
          {config
            ? t('当前生效：{route}', { route: describeOption(selected) })
            : t('尚未指定（当前生效：{route}）', { route: describeOption(selected) })}
        </span>

        {error && (
          <span className="cec-error" role="alert" title={error}>
            {error}
          </span>
        )}
      </div>
    </div>
  );
}

export default PelicanModelSection;
