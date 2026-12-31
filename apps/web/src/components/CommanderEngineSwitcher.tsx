import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from 'react';
import { createPortal } from 'react-dom';
import type { HarnessEngine, NodeInfo, RoleRouteConfig } from '@super-agent/protocol';

import { t, useLang } from '../i18n/index.ts';
import {
  buildCredentialRouteOptions,
  credentialRouteKey,
  formatUniqueRouteHint,
  groupRoutesByCredential,
  matchesRouteOption,
  type CredentialRouteOption,
  type RouteOptionHarnessLike,
} from '../lib/operator-pool.ts';
import '../styles/commander-engine-switcher.css';

/* ============================================================
   CommanderEngineSwitcher (Wave 2 pooled switcher)

   Topbar route switcher backed by the curated global `allowedRoutes` pool:
   - Shows only local, available routes present in `allowedRoutes` (never
     carrying a local node suffix like `· local-asus`).
   - When the current project's route is outside the pool, surfaces a single
     `当前（未在池中）` entry at the top so the user never loses context; it
     vanishes once switched away.
   - When the pool is empty, renders a concise empty-state notice instead of
     falling back to dozens of Operator models.
   - Footer exposes a fixed `管理 Commander 可选池…` link when `onManagePool`
     is provided.
   ============================================================ */

export interface SwitcherItem extends CredentialRouteOption {
  nodeLabel: string;
  isCurrent: boolean;
  isDefault: boolean;
  isOutsidePool?: boolean;
}

export interface CommanderEngineSwitcherProps {
  /** All harness configs (protocol `HarnessConfig` works as-is). */
  harnesses: readonly RouteOptionHarnessLike[];
  /** Node catalog, for readable node labels. */
  nodes?: readonly NodeInfo[];
  /** Engine catalog, for readable harness/engine names. */
  engines?: readonly HarnessEngine[];
  /** Curated global Commander pool (`undefined` = unfiltered legacy callers). */
  allowedRoutes?: readonly RoleRouteConfig[];
  /** Active project ID used to gate WSL container routes by mount status. */
  projectId?: string;
  /** Current route — harness id. */
  currentHarnessId: string;
  /** Current route — model id. */
  currentModelId: string;
  /** Current route — credential id (`null` = legacy row, matched by harness + model). */
  currentCredentialId?: string | null;
  /** Global default route, badged `默认` in the list. */
  defaultHarnessId?: string | null;
  defaultModelId?: string | null;
  defaultCredentialId?: string | null;
  /** Selection result; the credential is part of the route identity. */
  onSelect: (harnessId: string, modelId: string, credentialId: string) => void;
  /** Open settings directly on the Commander pool tab. */
  onManagePool?: () => void;
  /** Legacy node id → name map (used when `nodes` is not passed). */
  nodeNameMap?: Record<string, string>;
  /** Trigger prefix label (e.g. "引擎"). */
  prefix?: string;
  /** Trigger tooltip / panel scope copy. */
  title?: string;
  /** Menu placement; pass `up` near the viewport bottom. */
  placement?: 'down' | 'up';
  align?: 'start' | 'end';
  disabled?: boolean;
  className?: string;
}

const GROUP_LABEL_STYLE: CSSProperties = {
  padding: '6px 10px 2px',
  fontSize: 'var(--fs-micro)',
  color: 'var(--text-4)',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
};

/**
 * Build the selectable route list constrained to `allowedRoutes` when provided.
 * Retired / disabled routes never appear in the pool; when `allowedRoutes` is
 * explicitly empty, returns `[]` so the switcher renders an empty state instead
 * of falling back to every Operator model.
 */
export function buildSwitcherItems(input: {
  harnesses: readonly RouteOptionHarnessLike[];
  nodes?: readonly NodeInfo[];
  engines?: readonly HarnessEngine[];
  allowedRoutes?: readonly RoleRouteConfig[];
  projectId?: string;
  currentHarnessId: string;
  currentModelId: string;
  currentCredentialId?: string | null;
  defaultHarnessId?: string | null;
  defaultModelId?: string | null;
  defaultCredentialId?: string | null;
  nodeNameMap?: Record<string, string>;
}): SwitcherItem[] {
  const {
    harnesses,
    nodes,
    engines,
    allowedRoutes,
    projectId,
    currentHarnessId,
    currentModelId,
    currentCredentialId,
    defaultHarnessId,
    defaultModelId,
    defaultCredentialId,
    nodeNameMap,
  } = input;
  const options = buildCredentialRouteOptions(harnesses, nodes ?? [], engines ?? [], {
    localOnly: true,
    excludeDisabledHarnesses: true,
    projectId,
  });
  const poolFiltered =
    allowedRoutes !== undefined
      ? options.filter((option) => allowedRoutes.some((route) => matchesRouteOption(route, option)))
      : options;
  const current = {
    credentialId: currentCredentialId ?? null,
    harnessId: currentHarnessId,
    modelId: currentModelId,
  };
  const fallback = {
    credentialId: defaultCredentialId ?? null,
    harnessId: defaultHarnessId ?? '',
    modelId: defaultModelId ?? '',
  };
  return poolFiltered
    .map((option) => ({
      ...option,
      nodeLabel: option.nodeName || (nodeNameMap?.[option.nodeId] ?? option.nodeId),
      isCurrent: matchesRouteOption(current, option),
      isDefault: Boolean(fallback.harnessId) && matchesRouteOption(fallback, option),
      isOutsidePool: false,
    }))
    .filter((item) => item.available || (item.isLocalWsl && Boolean(projectId?.trim())));
}

/**
 * Resolve a single `当前（未在池中）` entry when the currently bound route is
 * not present inside the pool items. Returns `null` if already in pool or no
 * current route is bound.
 */
export function buildOutsidePoolCurrentItem(input: {
  items: readonly SwitcherItem[];
  harnesses: readonly RouteOptionHarnessLike[];
  nodes?: readonly NodeInfo[];
  engines?: readonly HarnessEngine[];
  allowedRoutes?: readonly RoleRouteConfig[];
  projectId?: string;
  currentHarnessId: string;
  currentModelId: string;
  currentCredentialId?: string | null;
}): SwitcherItem | null {
  const {
    items,
    harnesses,
    nodes,
    engines,
    allowedRoutes,
    projectId,
    currentHarnessId,
    currentModelId,
    currentCredentialId,
  } = input;
  if (allowedRoutes === undefined) return null;
  if (!currentHarnessId?.trim() || !currentModelId?.trim()) return null;
  if (items.some((item) => item.isCurrent)) return null;

  const allLocal = buildCredentialRouteOptions(harnesses, nodes ?? [], engines ?? [], {
    localOnly: true,
    excludeDisabledHarnesses: true,
  });
  const currentRef = {
    credentialId: currentCredentialId ?? null,
    harnessId: currentHarnessId,
    modelId: currentModelId,
  };
  const matched = allLocal.find((opt) => matchesRouteOption(currentRef, opt));
  if (matched) {
    return {
      ...matched,
      nodeLabel: '',
      isCurrent: true,
      isDefault: false,
      isOutsidePool: true,
    };
  }
  const harness = harnesses.find((h) => h.id === currentHarnessId);
  const model = harness?.models.find((m) => m.id === currentModelId);
  const engineId = harness?.adapterId?.trim() || currentHarnessId;
  const engineName = engines?.find((e) => e.id === engineId)?.name ?? engineId;
  return {
    key: credentialRouteKey({
      credentialId: currentCredentialId ?? '',
      harnessId: currentHarnessId,
      modelId: currentModelId,
    }),
    credentialId: currentCredentialId ?? '',
    credentialName:
      model?.credentialName?.trim() ||
      harness?.credentialName?.trim() ||
      harness?.name?.trim() ||
      '',
    credentialKind: model?.credentialKind ?? harness?.credentialKind ?? 'legacy',
    harnessId: currentHarnessId,
    harnessName: harness?.name?.trim() || currentHarnessId,
    engineId,
    engineName,
    nodeId: '',
    nodeName: '',
    nodeLabel: '',
    modelId: currentModelId,
    modelName: model?.name?.trim() || currentModelId,
    available: false,
    unavailableReason: t('当前路由未在可选池中或已不可用'),
    isCurrent: true,
    isDefault: false,
    isOutsidePool: true,
  };
}

export function CommanderEngineSwitcher({
  harnesses,
  nodes,
  engines,
  allowedRoutes,
  projectId,
  currentHarnessId,
  currentModelId,
  currentCredentialId,
  defaultHarnessId,
  defaultModelId,
  defaultCredentialId,
  onSelect,
  onManagePool,
  nodeNameMap,
  prefix,
  title,
  placement = 'down',
  align = 'start',
  disabled,
  className,
}: CommanderEngineSwitcherProps) {
  useLang();
  const [open, setOpen] = useState(false);
  const [activeIdx, setActiveIdx] = useState(-1);
  /** Pending cross-harness selection; same-harness model switches skip it. */
  const [pending, setPending] = useState<SwitcherItem | null>(null);
  const [menuStyle, setMenuStyle] = useState<CSSProperties>({});
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const listId = useId();

  const items = useMemo(
    () =>
      buildSwitcherItems({
        harnesses,
        nodes,
        engines,
        allowedRoutes,
        projectId,
        currentHarnessId,
        currentModelId,
        currentCredentialId,
        defaultHarnessId,
        defaultModelId,
        defaultCredentialId,
        nodeNameMap,
      }),
    [
      harnesses,
      nodes,
      engines,
      allowedRoutes,
      projectId,
      currentHarnessId,
      currentModelId,
      currentCredentialId,
      defaultHarnessId,
      defaultModelId,
      defaultCredentialId,
      nodeNameMap,
    ],
  );

  const outsidePoolCurrent = useMemo(
    () =>
      buildOutsidePoolCurrentItem({
        items,
        harnesses,
        nodes,
        engines,
        allowedRoutes,
        currentHarnessId,
        currentModelId,
        currentCredentialId,
      }),
    [
      items,
      harnesses,
      nodes,
      engines,
      allowedRoutes,
      currentHarnessId,
      currentModelId,
      currentCredentialId,
    ],
  );

  const groups = useMemo(() => groupRoutesByCredential(items), [items]);
  /** Group rendering reorders items by credential, so map key → flat index. */
  const indexByKey = useMemo(() => new Map(items.map((item, idx) => [item.key, idx])), [items]);

  /** Flat index of every selectable (available) item, for keyboard navigation. */
  const selectableIdx = useMemo(
    () => items.reduce<number[]>((acc, item, idx) => (item.available ? [...acc, idx] : acc), []),
    [items],
  );

  const current = useMemo<SwitcherItem>(() => {
    const hit = items.find((item) => item.isCurrent);
    if (hit) return hit;
    if (outsidePoolCurrent) return outsidePoolCurrent;
    // Nothing in the catalog matches the bound route — still show a readable label.
    return {
      key: credentialRouteKey({
        credentialId: currentCredentialId ?? '',
        harnessId: currentHarnessId,
        modelId: currentModelId,
      }),
      credentialId: currentCredentialId ?? '',
      credentialName: '',
      credentialKind: 'legacy',
      harnessId: currentHarnessId,
      harnessName: (currentHarnessId ?? '').trim() || t('未选择引擎'),
      engineId: '',
      engineName: '',
      nodeId: '',
      nodeName: '',
      nodeLabel: '',
      modelId: currentModelId,
      modelName: (currentModelId ?? '').trim() || t('未选择模型'),
      available: false,
      unavailableReason: '',
      isCurrent: true,
      isDefault: false,
    };
  }, [items, outsidePoolCurrent, currentHarnessId, currentModelId, currentCredentialId]);

  // Keep host routes free of `· local-*` suffixes; show node name for WSL containers
  // and surface mount-gate hints inline when unavailable.
  const hintOf = useCallback(
    (item: SwitcherItem) => {
      if (!item.available && item.unavailableReason) {
        return formatUniqueRouteHint([
          item.engineName || item.harnessName,
          item.isLocalWsl ? item.nodeName : '',
          t(item.unavailableReason),
        ]);
      }
      return formatUniqueRouteHint([
        item.engineName || item.harnessName,
        item.isLocalWsl ? item.nodeName : '',
        item.isOutsidePool ? item.credentialName : '',
      ]);
    },
    [],
  );

  const currentHintTitle = useMemo(
    () =>
      formatUniqueRouteHint([
        current.modelName,
        current.engineName || current.harnessName,
        current.credentialName,
      ]).replace(/ · /g, ' / '),
    [current],
  );

  const updateMenuPosition = useCallback(() => {
    const trigger = triggerRef.current;
    const menu = menuRef.current;
    if (!trigger || !menu) return;

    const triggerRect = trigger.getBoundingClientRect();
    const menuRect = menu.getBoundingClientRect();
    const gap = 6;
    const viewportMargin = 8;
    const maxHeight = Math.min(
      380,
      Math.max(
        0,
        placement === 'down'
          ? window.innerHeight - triggerRect.bottom - gap - viewportMargin
          : triggerRect.top - gap - viewportMargin,
      ),
    );
    const menuWidth = Math.min(menuRect.width, 340);
    const desiredLeft = align === 'end' ? triggerRect.right - menuWidth : triggerRect.left;
    const left = Math.min(
      Math.max(desiredLeft, viewportMargin),
      Math.max(viewportMargin, window.innerWidth - menuWidth - viewportMargin),
    );
    const top =
      placement === 'down'
        ? triggerRect.bottom + gap
        : Math.max(viewportMargin, triggerRect.top - gap - Math.min(maxHeight, menuRect.height));

    setMenuStyle({ left, maxHeight, minWidth: Math.max(triggerRect.width, 248), top });
  }, [align, placement]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (!triggerRef.current?.contains(target) && !menuRef.current?.contains(target)) {
        setOpen(false);
        setPending(null);
      }
    };
    document.addEventListener('mousedown', onDown);

    const onScroll = (e: Event) => {
      if (menuRef.current?.contains(e.target as Node)) return;
      updateMenuPosition();
    };
    const onResize = () => updateMenuPosition();

    document.addEventListener('scroll', onScroll, { capture: true });
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('scroll', onScroll, { capture: true });
      window.removeEventListener('resize', onResize);
    };
  }, [open, updateMenuPosition]);

  useLayoutEffect(() => {
    if (!open) return;
    updateMenuPosition();
  }, [open, items.length, pending, updateMenuPosition]);

  const closeMenu = (refocus = true) => {
    setOpen(false);
    setPending(null);
    if (refocus) triggerRef.current?.focus();
  };

  const canOpen = Boolean(onManagePool || outsidePoolCurrent || allowedRoutes !== undefined || selectableIdx.length > 0);

  const openMenu = () => {
    if (disabled || !canOpen) return;
    setPending(null);
    const currentIdx = items.findIndex((item) => item.isCurrent && item.available);
    setActiveIdx(currentIdx >= 0 ? currentIdx : (selectableIdx[0] ?? -1));
    setOpen(true);
  };

  const commit = (item: SwitcherItem) => {
    closeMenu();
    onSelect(item.harnessId, item.modelId, item.credentialId);
  };

  const pick = (item: SwitcherItem) => {
    if (!item.available) return;
    // Same harness, different model/credential: no conversation-memory reset.
    if (item.harnessId === currentHarnessId) {
      if (item.modelId === currentModelId && item.credentialId === (currentCredentialId ?? '')) {
        closeMenu();
        return;
      }
      commit(item);
      return;
    }
    // Cross-harness switches restart the conversation memory: confirm first.
    setPending(item);
  };

  const moveActive = (delta: 1 | -1) => {
    if (selectableIdx.length === 0) {
      setActiveIdx(-1);
      return;
    }
    const at = selectableIdx.indexOf(activeIdx);
    const nextAt = at < 0 ? (delta === 1 ? 0 : selectableIdx.length - 1) : at + delta;
    const wrapped = ((nextAt % selectableIdx.length) + selectableIdx.length) % selectableIdx.length;
    setActiveIdx(selectableIdx[wrapped]);
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (disabled) return;
    if (!open) {
      if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(e.key)) {
        e.preventDefault();
        openMenu();
      }
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      if (pending) setPending(null);
      else closeMenu();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      moveActive(1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      moveActive(-1);
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (pending) commit(pending);
      else if (items[activeIdx]) pick(items[activeIdx]);
    } else if (e.key === 'Tab') {
      closeMenu(false);
    }
  };

  const triggerDisabled = disabled || !canOpen;
  const scopeLabel = title || t('当前会话');

  const renderOption = (item: SwitcherItem, idx: number) => {
    const selected = item.isCurrent;
    const confirming = pending?.key === item.key;
    const hint = hintOf(item);
    const cls = [
      'ces-option',
      selected ? 'selected' : '',
      idx === activeIdx || confirming ? 'active' : '',
      item.available ? '' : 'is-unavailable',
    ]
      .filter(Boolean)
      .join(' ');
    return (
      <div
        key={`${item.isOutsidePool ? 'outside:' : ''}${item.key}`}
        role="option"
        aria-selected={selected}
        aria-disabled={!item.available}
        className={cls}
        title={item.unavailableReason || hint}
        onMouseEnter={() => {
          if (item.available && idx >= 0) setActiveIdx(idx);
        }}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          if (item.isOutsidePool) {
            closeMenu();
            return;
          }
          pick(item);
        }}
      >
        <span className={`ces-dot ${item.available ? 'is-ok' : 'is-off'}`} aria-hidden="true" />
        <span className="ces-option-text">
          <span className="ces-option-row">
            <span className="ces-option-label" title={item.modelName}>
              {item.modelName}
            </span>
            {item.isLocalWsl && (
              <span className="ces-badge" title={item.nodeName || undefined}>
                WSL
              </span>
            )}
            {item.isDefault && <span className="ces-badge is-default">{t('默认')}</span>}
            {item.isOutsidePool && (
              <span className="ces-badge is-outside">{t('当前（未在池中）')}</span>
            )}
          </span>
          <span className="ces-option-hint" title={hint}>
            {hint}
          </span>
        </span>
        {item.available ? (
          <svg
            className="ces-check"
            width="13"
            height="13"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.4"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M20 6 9 17l-5-5" />
          </svg>
        ) : (
          <svg
            className="ces-warn"
            width="13"
            height="13"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M12 9v4" />
            <path d="M12 17h.01" />
            <path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z" />
          </svg>
        )}
      </div>
    );
  };

  return (
    <div
      className={`ces ${open ? 'is-open' : ''} ${disabled ? 'is-disabled' : ''} ${className ?? ''}`}
      onKeyDown={onKeyDown}
    >
      <button
        ref={triggerRef}
        type="button"
        className={`ces-trigger${current.available ? '' : ' is-unavailable'}`}
        title={current.unavailableReason || currentHintTitle}
        disabled={triggerDisabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => (open ? closeMenu() : openMenu())}
      >
        {prefix && <span className="ces-prefix">{prefix}</span>}
        <span className="ces-value">
          {current.modelName} · {current.harnessName}
        </span>
        <svg
          className="ces-caret"
          width="12"
          height="12"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>
      {open &&
        createPortal(
          <div
            ref={menuRef}
            className={`ces-menu place-${placement}`}
            role="listbox"
            id={listId}
            aria-label={t('Commander 路由')}
            style={menuStyle}
          >
            <div className="ces-note">
              {t('仅更改{scope}，不影响其他项目或全局默认', { scope: scopeLabel })}
            </div>
            <div className="ces-list">
              {outsidePoolCurrent && (
                <div className="ces-outside-wrap">
                  {renderOption(outsidePoolCurrent, -1)}
                </div>
              )}
              {groups.length === 0 ? (
                <div className="ces-empty">
                  {t('可选池为空，请在设置中添加 Commander 可选路由。')}
                </div>
              ) : (
                groups.map((group) => (
                  <div key={group.credentialId}>
                    <div className="ces-group" style={GROUP_LABEL_STYLE} title={group.credentialName}>
                      {group.credentialName}
                    </div>
                    {group.routes.map((item) => renderOption(item, indexByKey.get(item.key) ?? -1))}
                  </div>
                ))
              )}
            </div>
            {pending && (
              <div className="ces-confirm" role="group" aria-label={t('跨引擎切换确认')}>
                <span className="ces-confirm-text">
                  {t('切换到 {engine} · {model} 后对话记忆将重新开始。', {
                    engine: pending.harnessName,
                    model: pending.modelName,
                  })}
                </span>
                <span className="ces-confirm-actions">
                  <button type="button" className="ces-confirm-btn" onClick={() => setPending(null)}>
                    {t('取消')}
                  </button>
                  <button
                    type="button"
                    className="ces-confirm-btn primary"
                    onClick={() => commit(pending)}
                  >
                    {t('确认切换')}
                  </button>
                </span>
              </div>
            )}
            {onManagePool && (
              <div className="ces-footer">
                <button
                  type="button"
                  className="ces-manage-btn"
                  onClick={() => {
                    closeMenu(false);
                    onManagePool();
                  }}
                >
                  {t('管理 Commander 可选池…')}
                </button>
              </div>
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}

export default CommanderEngineSwitcher;
