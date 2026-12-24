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
   PelicanModelSection (Phase 4 Wave 4B)

   The Pelican assistant's own route, persisted through
   `GET/PUT /api/pelican-config`. Fully independent from the Commander default
   route and from the Operator dispatch pool: writing one never touches the
   others. Routes are credential-scoped (`credentialId + harnessId + modelId`)
   and grouped by credential.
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

function describe(route: RoleRouteConfig | null, options: readonly CredentialRouteOption[]): string {
  if (!route) return t('未指定');
  const option = options.find((candidate) => matchesRouteOption(route, candidate));
  if (!option) return `${route.modelId} · ${route.harnessId}`;
  return `${option.modelName} · ${option.credentialName} · ${option.engineName}`;
}

export function PelicanModelSection({ harnesses, nodes, engines, onToast }: PelicanModelSectionProps) {
  useLang();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [config, setConfig] = useState<RoleRouteConfig | null>(null);
  const [effective, setEffective] = useState<RoleRouteConfig | null>(null);
  const [selectedKey, setSelectedKey] = useState<string>('');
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
    (next: { config: RoleRouteConfig | null; effectiveRoute: RoleRouteConfig }, opts: readonly CredentialRouteOption[]) => {
      setConfig(next.config);
      setEffective(next.effectiveRoute);
      const matched = opts.find((option) => matchesRouteOption(next.config ?? next.effectiveRoute, option));
      setSelectedKey(matched?.key ?? '');
    },
    [],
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
    // Options are re-derived from the catalog; a reload on catalog change keeps
    // the highlighted route in sync with what is actually selectable.
  }, [applySnapshot, options]);

  const selected = useMemo(
    () => options.find((option) => option.key === selectedKey) ?? null,
    [options, selectedKey],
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
            {t('独立于 Commander 默认路由与 Operator 派发池：修改这里不会影响任何一方。')}
          </span>
        </div>

        <CredentialRoutePicker
          options={options}
          selected={selectedKey ? [selectedKey] : []}
          disabled={loading || saving}
          onChange={(next) => {
            setSelectedKey(next[0] ?? '');
            setError(null);
          }}
        />

        <div className="sm-row-control" style={{ display: 'flex', alignItems: 'center', gap: 'var(--sp-2)' }}>
          <button
            type="button"
            className="btn btn-sm btn-primary"
            disabled={!selected || saving || loading || !dirty}
            onClick={() => void save()}
          >
            {saving ? t('保存中…') : t('保存鹈鹕助理路由')}
          </button>
          <span className="empty-note" title={describe(effective, options)}>
            {config
              ? t('当前生效：{route}', { route: describe(effective ?? config, options) })
              : t('尚未指定（当前生效：{route}）', { route: describe(effective, options) })}
          </span>
          {error && (
            <span className="cec-error" role="alert" title={error}>
              {error}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

export default PelicanModelSection;
