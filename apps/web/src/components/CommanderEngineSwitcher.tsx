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
import type { CommanderPoolEntry } from '@super-agent/protocol';

import { t, useLang } from '../i18n/index.ts';
import {
  deriveCommanderPoolFromHarnessIds,
  resolveCommanderPoolEntries,
  type CommanderPoolHarnessSource,
  type ResolvedCommanderPoolItem,
} from '../utils/commander-pool';
import '../styles/commander-engine-switcher.css';

export interface CommanderEngineSwitcherProps {
  /** 全部引擎配置（协议 `HarnessConfig` 即可直接传入）。 */
  harnesses: readonly CommanderPoolHarnessSource[];
  /**
   * Commander 精确模型池：`(harnessId, modelId)` 条目清单，逐条渲染、保序去重。
   * 缺省 / 空数组时回退到 `poolHarnessIds` → `[默认, 当前]` 兼容逻辑。
   */
  pool?: readonly CommanderPoolEntry[] | null;
  /** 旧版按引擎维度配置的池成员（过渡期兼容）；`null`/空数组表示全量回退。 */
  poolHarnessIds?: readonly string[] | null;
  /** 当前指挥官使用的引擎 id。 */
  currentHarnessId: string;
  /** 当前指挥官使用的模型 id。 */
  currentModelId: string;
  /** 全局默认引擎 id，用于列表里打 `默认` 徽章。 */
  defaultHarnessId?: string | null;
  /** 全局默认模型 id，用于列表里打 `默认` 徽章。 */
  defaultModelId?: string | null;
  /** 选择结果。跨引擎切换由组件内部轻确认后再回调。 */
  onSelect: (harnessId: string, modelId: string) => void;
  /** 节点 id → 友好名称，用于条目上展示绑定节点。 */
  nodeNameMap?: Record<string, string>;
  /** 触发器前置标签（如"引擎"）。 */
  prefix?: string;
  /** 触发器 title 提示 / 面板头部作用范围文案。 */
  title?: string;
  /** 菜单展开方向；贴近底部的场景传 `up`。 */
  placement?: 'down' | 'up';
  align?: 'start' | 'end';
  disabled?: boolean;
  className?: string;
}

/** 次行 "引擎名 · 节点名 · SDK/CLI" 的拼装。 */
function hintOf(item: ResolvedCommanderPoolItem, nodeLabel: string): string {
  const parts: string[] = [item.harnessName];
  if (nodeLabel) parts.push(nodeLabel);
  if (item.mode === 'sdk') parts.push('SDK');
  else if (item.mode === 'cli') parts.push('CLI');
  return parts.join(' · ');
}

export function CommanderEngineSwitcher({
  harnesses,
  pool,
  poolHarnessIds,
  currentHarnessId,
  currentModelId,
  defaultHarnessId,
  defaultModelId,
  onSelect,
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
  /** 待确认的跨引擎选择；同引擎换模型不经过它。 */
  const [pending, setPending] = useState<ResolvedCommanderPoolItem | null>(null);
  const [menuStyle, setMenuStyle] = useState<CSSProperties>({});
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const listId = useId();

  /**
   * 精确池优先；未传时按旧版 harness 维度配置展开（过渡期 App.tsx 仍只传 `poolHarnessIds`），
   * `poolHarnessIds` 也为空则沿用旧语义"未配置池 = 全量引擎"。
   */
  const effectivePool = useMemo<readonly CommanderPoolEntry[] | null>(() => {
    if (Array.isArray(pool) && pool.length > 0) return pool;
    const ids = Array.isArray(poolHarnessIds) && poolHarnessIds.length > 0 ? poolHarnessIds : null;
    const derived = deriveCommanderPoolFromHarnessIds(
      harnesses,
      ids ?? harnesses.map((harness) => (harness as { id?: string }).id ?? '').filter(Boolean),
    );
    return derived.length > 0 ? derived : null;
  }, [harnesses, pool, poolHarnessIds]);

  const items = useMemo(
    () =>
      resolveCommanderPoolEntries({
        pool: effectivePool,
        harnesses,
        currentHarnessId,
        currentModelId,
        defaultHarnessId,
        defaultModelId,
      }),
    [effectivePool, harnesses, currentHarnessId, currentModelId, defaultHarnessId, defaultModelId],
  );

  const nodeLabelOf = useCallback(
    (nodeId: string) => (nodeId ? (nodeNameMap?.[nodeId] ?? nodeId) : ''),
    [nodeNameMap],
  );

  /** 可选中（可用）条目的下标序列，键盘导航只在其中移动。 */
  const selectableIdx = useMemo(
    () => items.reduce<number[]>((acc, item, idx) => (item.available ? [...acc, idx] : acc), []),
    [items],
  );

  const current = useMemo(() => {
    const hit = items.find((item) => item.isCurrent);
    if (hit) return hit;
    // 没有任何条目对上当前绑定时，仍要给出可读标签。
    const fallbackModel = (currentModelId ?? '').trim() || t('未选择模型');
    return {
      key: '',
      harnessId: currentHarnessId,
      modelId: currentModelId,
      modelName: fallbackModel,
      harnessName: (currentHarnessId ?? '').trim() || t('未选择引擎'),
      adapterId: '',
      mode: '',
      nodeId: '',
      available: false,
      isDefault: false,
      isCurrent: true,
      isOutsidePool: false,
    } satisfies ResolvedCommanderPoolItem;
  }, [items, currentHarnessId, currentModelId]);

  const currentHintTitle = useMemo(() => {
    const parts: string[] = [current.modelName, current.harnessName];
    const nodeLabel = nodeLabelOf(current.nodeId);
    if (nodeLabel) parts.push(nodeLabel);
    if (current.mode === 'sdk') parts.push('SDK');
    else if (current.mode === 'cli') parts.push('CLI');
    return parts.join(' / ');
  }, [current, nodeLabelOf]);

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

  const openMenu = () => {
    if (disabled || selectableIdx.length === 0) return;
    setPending(null);
    const currentIdx = items.findIndex((item) => item.isCurrent && item.available);
    setActiveIdx(currentIdx >= 0 ? currentIdx : (selectableIdx[0] ?? -1));
    setOpen(true);
  };

  const commit = (item: ResolvedCommanderPoolItem) => {
    closeMenu();
    onSelect(item.harnessId, item.modelId);
  };

  const pick = (item: ResolvedCommanderPoolItem) => {
    if (!item.available) return;
    // 同引擎换模型不重置对话记忆，直接生效。
    if (item.harnessId === currentHarnessId) {
      if (item.modelId === currentModelId) {
        closeMenu();
        return;
      }
      commit(item);
      return;
    }
    // 跨引擎切换会重置对话记忆，先在底部给出轻确认条。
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

  const triggerDisabled = disabled || selectableIdx.length === 0;
  const scopeLabel = title || t('当前会话');

  return (
    <div
      className={`ces ${open ? 'is-open' : ''} ${disabled ? 'is-disabled' : ''} ${className ?? ''}`}
      onKeyDown={onKeyDown}
    >
      <button
        ref={triggerRef}
        type="button"
        className="ces-trigger"
        title={currentHintTitle}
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
            aria-label={t('Commander 模型池')}
            style={menuStyle}
          >
            <div className="ces-note">
              {t('仅更改{scope}，不影响其他项目或全局默认', { scope: scopeLabel })}
            </div>
            <div className="ces-list">
              {items.map((item, idx) => {
                const selected = item.isCurrent;
                const confirming = pending?.key === item.key;
                const nodeLabel = nodeLabelOf(item.nodeId);
                const hint = hintOf(item, nodeLabel);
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
                    key={item.key}
                    role="option"
                    aria-selected={selected}
                    aria-disabled={!item.available}
                    className={cls}
                    title={item.unavailableReason ?? hint}
                    onMouseEnter={() => {
                      if (item.available) setActiveIdx(idx);
                    }}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => pick(item)}
                  >
                    <span
                      className={`ces-dot ${item.available ? 'is-ok' : 'is-off'}`}
                      aria-hidden="true"
                    />
                    <span className="ces-option-text">
                      <span className="ces-option-row">
                        <span className="ces-option-label" title={item.modelName}>
                          {item.modelName}
                        </span>
                        {item.isDefault && <span className="ces-badge is-default">{t('默认')}</span>}
                        {item.isOutsidePool && (
                          <span className="ces-badge is-outside">{t('池外')}</span>
                        )}
                      </span>
                      <span className="ces-option-hint" title={hint}>
                        {hint}
                      </span>
                    </span>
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
                  </div>
                );
              })}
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
                  <button type="button" className="ces-confirm-btn primary" onClick={() => commit(pending)}>
                    {t('确认切换')}
                  </button>
                </span>
              </div>
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}

export default CommanderEngineSwitcher;
