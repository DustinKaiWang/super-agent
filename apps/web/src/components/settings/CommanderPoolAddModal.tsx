import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import type { HarnessConfig, HarnessEngine, NodeInfo, RoleRouteConfig } from '@super-agent/protocol';

import { t, useLang } from '../../i18n/index.ts';
import {
  buildCredentialRouteOptions,
  groupRoutesByCredential,
  matchesRouteOption,
  type CredentialRouteOption,
  type RouteOptionHarnessLike,
} from '../../lib/operator-pool.ts';
import '../../styles/commander-pool.css';

/* ============================================================
   CommanderPoolAddModal — Pick local routes to add to the pool

   - Strictly shows `localOnly + excludeDisabledHarnesses` available routes,
     deduplicated by `(credentialId, adapterId, nodeId, modelId)`.
   - Search input (model / engine / credential) + dynamic engine filter pills.
   - Grouped by credential with a 2-column compact card grid.
   - Existing pool routes appear as disabled `已在池中` cards.
   ============================================================ */

export interface CommanderPoolAddModalProps {
  harnesses: readonly (HarnessConfig | RouteOptionHarnessLike)[];
  nodes: readonly NodeInfo[];
  engines: readonly HarnessEngine[];
  existingRoutes: readonly RoleRouteConfig[];
  saving?: boolean;
  onAdd: (options: CredentialRouteOption[]) => void;
  onClose: () => void;
}

export interface EngineFilterItem {
  id: string;
  label: string;
}

const KNOWN_ENGINE_LABELS: Record<string, string> = {
  antigravity: 'Antigravity',
  'claude-code': 'Claude Code',
  codex: 'Codex',
  'grok-build': 'Grok Build',
  pi: 'Pi',
};

export function formatPoolEngineLabel(engineId: string, engineName?: string): string {
  const known = KNOWN_ENGINE_LABELS[engineId.trim().toLowerCase()];
  if (known) return known;
  return (engineName ?? '').trim() || engineId;
}

export function buildEngineFilterItems(
  options: readonly CredentialRouteOption[],
): EngineFilterItem[] {
  const byId = new Map<string, string>();
  for (const option of options) {
    const id = option.engineId.trim();
    if (!id || byId.has(id)) continue;
    byId.set(id, formatPoolEngineLabel(id, option.engineName));
  }
  return Array.from(byId.entries())
    .map(([id, label]) => ({ id, label }))
    .sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
}

export function filterPoolCandidates(
  options: readonly CredentialRouteOption[],
  query: string,
  engineId: string,
): CredentialRouteOption[] {
  const needle = query.trim().toLowerCase();
  const activeEngine = engineId.trim();
  return options.filter((option) => {
    if (activeEngine && option.engineId !== activeEngine) return false;
    if (!needle) return true;
    const engineLabel = formatPoolEngineLabel(option.engineId, option.engineName);
    const haystack = [
      option.modelName,
      option.modelId,
      option.engineName,
      engineLabel,
      option.engineId,
      option.credentialName,
    ]
      .join(' ')
      .toLowerCase();
    return haystack.includes(needle);
  });
}

export function CommanderPoolAddModal({
  harnesses,
  nodes,
  engines,
  existingRoutes,
  saving = false,
  onAdd,
  onClose,
}: CommanderPoolAddModalProps) {
  useLang();
  const [query, setQuery] = useState('');
  const [engineFilter, setEngineFilter] = useState('');
  const [selectedKeys, setSelectedKeys] = useState<ReadonlySet<string>>(() => new Set());

  const harnessLikes = harnesses as unknown as readonly RouteOptionHarnessLike[];

  const candidates = useMemo(
    () =>
      buildCredentialRouteOptions(harnessLikes, nodes, engines, {
        localOnly: true,
        excludeDisabledHarnesses: true,
      }).filter((option) => option.available),
    [harnessLikes, nodes, engines],
  );

  const engineItems = useMemo(() => buildEngineFilterItems(candidates), [candidates]);

  const inPoolKeys = useMemo(() => {
    const set = new Set<string>();
    for (const option of candidates) {
      if (existingRoutes.some((route) => matchesRouteOption(route, option))) {
        set.add(option.key);
      }
    }
    return set;
  }, [candidates, existingRoutes]);

  const filtered = useMemo(
    () => filterPoolCandidates(candidates, query, engineFilter),
    [candidates, query, engineFilter],
  );

  const groups = useMemo(() => groupRoutesByCredential(filtered), [filtered]);

  const selectedOptions = useMemo(
    () => candidates.filter((option) => selectedKeys.has(option.key) && !inPoolKeys.has(option.key)),
    [candidates, selectedKeys, inPoolKeys],
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const toggle = (key: string) => {
    if (inPoolKeys.has(key) || saving) return;
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const handleConfirm = () => {
    if (selectedOptions.length === 0 || saving) return;
    onAdd(selectedOptions);
  };

  const modal = (
    <div
      className="backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !saving) onClose();
      }}
    >
      <div
        className="modal cpadd-modal"
        role="dialog"
        aria-modal="true"
        aria-label={t('添加 Commander 可选路由')}
      >
        <div className="modal-head">
          <span>{t('添加 Commander 可选路由')}</span>
          <button
            type="button"
            className="cpool-link-btn"
            disabled={saving}
            aria-label={t('关闭')}
            onClick={onClose}
          >
            {t('关闭')}
          </button>
        </div>

        <div className="cpadd-toolbar">
          <input
            type="search"
            className="cpadd-search"
            value={query}
            placeholder={t('搜索模型、引擎或凭据…')}
            aria-label={t('搜索模型、引擎或凭据')}
            onChange={(event) => setQuery(event.target.value)}
            autoFocus
          />
          {engineItems.length > 1 && (
            <div className="cpadd-pills" role="group" aria-label={t('按引擎筛选')}>
              <button
                type="button"
                className={`cpadd-pill ${engineFilter === '' ? 'active' : ''}`}
                onClick={() => setEngineFilter('')}
              >
                {t('全部')}
              </button>
              {engineItems.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={`cpadd-pill ${engineFilter === item.id ? 'active' : ''}`}
                  onClick={() => setEngineFilter(item.id)}
                >
                  {item.label}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="cpadd-body">
          {groups.length === 0 ? (
            <div className="cpadd-empty">
              {candidates.length === 0
                ? t('暂无可用的本机或 WSL 容器路由，请先在「凭据与模型」中启用引擎和模型。')
                : t('没有匹配的路由。')}
            </div>
          ) : (
            groups.map((group) => (
              <section key={group.credentialId} className="cpadd-group">
                <div className="cpadd-group-title">
                  <span className="cpadd-group-name" title={group.credentialName}>
                    {group.credentialName}
                  </span>
                  <span className="cpadd-group-count">{group.routes.length}</span>
                </div>
                <div className="cpadd-grid">
                  {group.routes.map((option) => {
                    const alreadyInPool = inPoolKeys.has(option.key);
                    const checked = alreadyInPool || selectedKeys.has(option.key);
                    const engineLabel = formatPoolEngineLabel(option.engineId, option.engineName);
                    const isWsl = Boolean(option.isLocalWsl);
                    const wslUnmounted = isWsl && (option.mountedProjectIds?.length ?? 0) === 0;
                    const itemTitle = [
                      option.modelName,
                      engineLabel,
                      option.credentialName,
                      isWsl ? `WSL · ${option.nodeName}` : '',
                      wslUnmounted ? t('未挂载项目') : '',
                    ]
                      .filter(Boolean)
                      .join(' · ');
                    return (
                      <label
                        key={option.key}
                        className={`cpadd-item${checked && !alreadyInPool ? ' is-selected' : ''}${alreadyInPool ? ' is-disabled' : ''}`}
                        title={itemTitle}
                      >
                        <input
                          type="checkbox"
                          className="cpadd-check"
                          checked={checked}
                          disabled={alreadyInPool || saving}
                          onChange={() => toggle(option.key)}
                        />
                        <span className="cpadd-item-text">
                          <span className="cpadd-item-row">
                            <span className="cpadd-item-name" title={option.modelName}>
                              {option.modelName}
                            </span>
                            {isWsl && (
                              <span className="cpool-badge" title={option.nodeName}>
                                WSL
                              </span>
                            )}
                            {wslUnmounted && (
                              <span
                                className="cpool-badge is-unavailable"
                                title={t('未挂载项目：请在执行节点中挂载目标项目后使用')}
                              >
                                {t('未挂载项目')}
                              </span>
                            )}
                            {alreadyInPool && (
                              <span className="cpool-badge">{t('已在池中')}</span>
                            )}
                          </span>
                          <span
                            className="cpadd-item-sub"
                            title={isWsl ? `${engineLabel} · ${option.nodeName} · ${option.modelId}` : `${engineLabel} · ${option.modelId}`}
                          >
                            {isWsl ? `${engineLabel} · ${option.nodeName}` : engineLabel}
                          </span>
                        </span>
                      </label>
                    );
                  })}
                </div>
              </section>
            ))
          )}
        </div>

        <div className="cpadd-foot">
          <span className="cpadd-foot-meta">
            {t('仅显示本机与 WSL 容器可用路由')}
          </span>
          <div className="cpadd-foot-actions">
            <button
              type="button"
              className="btn btn-sm"
              disabled={saving}
              onClick={onClose}
            >
              {t('取消')}
            </button>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={selectedOptions.length === 0 || saving}
              onClick={handleConfirm}
            >
              {saving
                ? t('添加中…')
                : t('添加所选 ({count})', { count: selectedOptions.length })}
            </button>
          </div>
        </div>
      </div>
    </div>
  );

  if (typeof document === 'undefined') return modal;
  return createPortal(modal, document.body);
}

export default CommanderPoolAddModal;
