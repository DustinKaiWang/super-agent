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

import { t, useLang } from '../i18n/index.ts';
import {
  getCommanderPoolHarnesses,
  getHarnessDefaultModelId,
  type CommanderPoolHarnessLike,
} from '../utils/commander-pool';
import '../styles/commander-engine-switcher.css';

export interface CommanderEngineSwitcherProps {
  /** 全部引擎（内部按引擎池 + 可用性过滤）。 */
  harnesses: readonly CommanderPoolHarnessLike[];
  /** Commander 引擎池成员；`null`/空数组表示全量回退。 */
  poolHarnessIds?: readonly string[] | null;
  /** 当前指挥官使用的引擎 id。 */
  currentHarnessId: string;
  /** 当前指挥官使用的模型 id。 */
  currentModelId: string;
  /** 选择结果。跨引擎切换由组件内部二次确认后再回调。 */
  onSelect: (harnessId: string, modelId: string) => void;
  /** 节点 id → 友好名称，用于引擎选项上展示绑定节点。 */
  nodeNameMap?: Record<string, string>;
  /** 触发器前置标签（如"引擎"）。 */
  prefix?: string;
  /** 触发器 title 提示。 */
  title?: string;
  /** 菜单展开方向；贴近底部的场景传 `up`。 */
  placement?: 'down' | 'up';
  align?: 'start' | 'end';
  disabled?: boolean;
  className?: string;
}

interface SwitcherOption {
  key: string;
  harnessId: string;
  modelId: string;
  harnessName: string;
  modelName: string;
  nodeLabel: string;
}

interface SwitcherGroup {
  harnessId: string;
  harnessName: string;
  nodeLabel: string;
  options: SwitcherOption[];
}

/** "Claude Code · SDK" 这样的紧凑引擎标签；缺名称时退回 adapterId。 */
function harnessLabelOf(harness: CommanderPoolHarnessLike): string {
  const name = (harness.name ?? '').trim();
  const id = (harness.id ?? '').trim();
  const base = name || id || '—';
  const mode = (harness as { mode?: unknown }).mode;
  if (mode === 'sdk') return `${base} · SDK`;
  if (mode === 'cli') return `${base} · CLI`;
  return base;
}

export function CommanderEngineSwitcher({
  harnesses,
  poolHarnessIds,
  currentHarnessId,
  currentModelId,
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
  /** 待确认的跨引擎选择；同引擎选择不经过它。 */
  const [pending, setPending] = useState<SwitcherOption | null>(null);
  const [menuStyle, setMenuStyle] = useState<CSSProperties>({});
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const listId = useId();

  const available = useMemo(
    () => getCommanderPoolHarnesses(harnesses, poolHarnessIds ?? null),
    [harnesses, poolHarnessIds],
  );

  const groups = useMemo<SwitcherGroup[]>(
    () =>
      available.map((harness) => {
        const harnessName = harnessLabelOf(harness);
        const rawNode = (harness.nodeId ?? '').trim();
        const nodeLabel = rawNode ? (nodeNameMap?.[rawNode] ?? rawNode) : '';
        const models = (harness.models ?? []).filter((m) => m && m.id && m.enabled !== false);
        return {
          harnessId: harness.id,
          harnessName,
          nodeLabel,
          options: models.map((model) => ({
            key: `${harness.id}::${model.id}`,
            harnessId: harness.id,
            modelId: model.id,
            harnessName,
            modelName: (model.name ?? '').trim() || model.id,
            nodeLabel,
          })),
        };
      }),
    [available, nodeNameMap],
  );

  const options = useMemo(() => groups.flatMap((g) => g.options), [groups]);

  const current = useMemo(() => {
    const harness = available.find((h) => h.id === currentHarnessId) ?? harnesses.find((h) => h.id === currentHarnessId);
    const modelId =
      currentModelId && (harness?.models ?? []).some((m) => m.id === currentModelId && m.enabled !== false)
        ? currentModelId
        : getHarnessDefaultModelId(harness, currentModelId);
    const modelName =
      (harness?.models ?? []).find((m) => m.id === modelId)?.name?.trim() || modelId || t('未选择模型');
    return {
      harnessName: harness ? harnessLabelOf(harness) : t('未选择引擎'),
      modelName,
    };
  }, [available, harnesses, currentHarnessId, currentModelId]);

  const updateMenuPosition = useCallback(() => {
    const trigger = triggerRef.current;
    const menu = menuRef.current;
    if (!trigger || !menu) return;

    const triggerRect = trigger.getBoundingClientRect();
    const menuRect = menu.getBoundingClientRect();
    const gap = 6;
    const viewportMargin = 8;
    const maxHeight = Math.min(
      360,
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

    setMenuStyle({ left, maxHeight, minWidth: Math.max(triggerRect.width, 240), top });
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
  }, [open, options.length, pending, updateMenuPosition]);

  const closeMenu = (refocus = true) => {
    setOpen(false);
    setPending(null);
    if (refocus) triggerRef.current?.focus();
  };

  const openMenu = () => {
    if (disabled || options.length === 0) return;
    setPending(null);
    setActiveIdx(Math.max(0, options.findIndex((o) => o.harnessId === currentHarnessId && o.modelId === currentModelId)));
    setOpen(true);
  };

  const commit = (option: SwitcherOption) => {
    closeMenu();
    onSelect(option.harnessId, option.modelId);
  };

  const pick = (option: SwitcherOption) => {
    // 同引擎换模型不重置对话记忆，直接生效。
    if (option.harnessId === currentHarnessId) {
      if (option.modelId === currentModelId) {
        closeMenu();
        return;
      }
      commit(option);
      return;
    }
    // 跨引擎切换会重置对话记忆，先在底部给出轻确认条。
    setPending(option);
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
      setActiveIdx((i) => (options.length === 0 ? -1 : (i + 1) % options.length));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIdx((i) => (options.length === 0 ? -1 : (i - 1 + options.length) % options.length));
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (pending) commit(pending);
      else if (options[activeIdx]) pick(options[activeIdx]);
    } else if (e.key === 'Tab') {
      closeMenu(false);
    }
  };

  const triggerDisabled = disabled || options.length === 0;

  return (
    <div
      className={`ces ${open ? 'is-open' : ''} ${disabled ? 'is-disabled' : ''} ${className ?? ''}`}
      onKeyDown={onKeyDown}
    >
      <button
        ref={triggerRef}
        type="button"
        className="ces-trigger"
        title={title ?? t('切换 Commander 引擎')}
        disabled={triggerDisabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => (open ? closeMenu() : openMenu())}
      >
        {prefix && <span className="ces-prefix">{prefix}</span>}
        <span className="ces-value">
          {current.harnessName} · {current.modelName}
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
            style={menuStyle}
          >
            <div className="ces-list">
              {groups.map((group) => (
                <div key={group.harnessId} role="group" aria-label={group.harnessName}>
                  <div className="ces-group-head">
                    <span className="ces-group-name" title={group.harnessName}>
                      {group.harnessName}
                    </span>
                    {group.nodeLabel && (
                      <span className="ces-node" title={group.nodeLabel}>
                        {group.nodeLabel}
                      </span>
                    )}
                  </div>
                  {group.options.map((option) => {
                    const idx = options.findIndex((o) => o.key === option.key);
                    const selected = option.harnessId === currentHarnessId && option.modelId === currentModelId;
                    const confirming = pending?.key === option.key;
                    return (
                      <div
                        key={option.key}
                        role="option"
                        aria-selected={selected}
                        className={`ces-option ${selected ? 'selected' : ''} ${
                          idx === activeIdx || confirming ? 'active' : ''
                        }`}
                        onMouseEnter={() => setActiveIdx(idx)}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => pick(option)}
                      >
                        <span className="ces-option-text">
                          <span className="ces-option-label" title={option.modelName}>
                            {option.modelName}
                          </span>
                          {option.harnessId !== currentHarnessId && (
                            <span className="ces-option-hint" title={option.harnessName}>
                              {option.harnessName}
                            </span>
                          )}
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
              ))}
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
          </div>,
          document.body,
        )}
    </div>
  );
}

export default CommanderEngineSwitcher;
