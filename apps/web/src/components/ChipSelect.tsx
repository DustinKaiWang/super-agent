import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

export interface ChipSelectOption<V extends string = string> {
  value: V;
  label: ReactNode;
  /** Optional muted secondary line shown under the label in the menu. */
  hint?: ReactNode;
}

interface ChipSelectProps<V extends string> {
  value: V;
  options: ChipSelectOption<V>[];
  onChange: (value: V) => void;
  /** Text/icon rendered before the current label on the trigger (e.g. "权限"). */
  prefix?: ReactNode;
  /** Header shown at the top of the open menu. */
  menuTitle?: ReactNode;
  /** Open direction; "up" for controls docked near the bottom (composer). */
  placement?: 'down' | 'up';
  align?: 'start' | 'end';
  disabled?: boolean;
  title?: string;
  className?: string;
  mono?: boolean;
}

/** Themed replacement for native <select>: chip trigger + floating menu. */
export function ChipSelect<V extends string>({
  value,
  options,
  onChange,
  prefix,
  menuTitle,
  placement = 'down',
  align = 'start',
  disabled,
  title,
  className,
  mono,
}: ChipSelectProps<V>) {
  const [open, setOpen] = useState(false);
  const [activeIdx, setActiveIdx] = useState(-1);
  const [menuStyle, setMenuStyle] = useState<CSSProperties>({});
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const current = options.find((o) => o.value === value);

  const updateMenuPosition = () => {
    const trigger = triggerRef.current;
    const menu = menuRef.current;
    if (!trigger || !menu) return;

    const triggerRect = trigger.getBoundingClientRect();
    const menuRect = menu.getBoundingClientRect();
    const gap = 6;
    const viewportMargin = 8;
    const maxHeight = Math.min(320, Math.max(0, placement === 'down'
      ? window.innerHeight - triggerRect.bottom - gap - viewportMargin
      : triggerRect.top - gap - viewportMargin));
    const menuWidth = Math.min(menuRect.width, 320);
    const desiredLeft = align === 'end' ? triggerRect.right - menuWidth : triggerRect.left;
    const left = Math.min(
      Math.max(desiredLeft, viewportMargin),
      Math.max(viewportMargin, window.innerWidth - menuWidth - viewportMargin),
    );
    const top = placement === 'down'
      ? triggerRect.bottom + gap
      : Math.max(viewportMargin, triggerRect.top - gap - Math.min(maxHeight, menuRect.height));

    setMenuStyle({ left, maxHeight, minWidth: Math.max(triggerRect.width, 200), top });
  };

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (!triggerRef.current?.contains(target) && !menuRef.current?.contains(target)) setOpen(false);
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
  }, [open]);

  useLayoutEffect(() => {
    if (!open) return;
    updateMenuPosition();
  }, [open, options.length, align, placement]);

  const openMenu = () => {
    if (disabled) return;
    setActiveIdx(Math.max(0, options.findIndex((o) => o.value === value)));
    setOpen(true);
  };

  const pick = (v: V) => {
    setOpen(false);
    triggerRef.current?.focus();
    if (v !== value) onChange(v);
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
      setOpen(false);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIdx((i) => (i + 1) % options.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIdx((i) => (i - 1 + options.length) % options.length);
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      const opt = options[activeIdx];
      if (opt) pick(opt.value);
    } else if (e.key === 'Tab') {
      setOpen(false);
    }
  };

  return (
    <div
      className={`chip-select ${open ? 'is-open' : ''} ${disabled ? 'is-disabled' : ''} ${className ?? ''}`}
      onKeyDown={onKeyDown}
    >
      <button
        ref={triggerRef}
        type="button"
        className={`chip-select-trigger ${mono ? 'mono' : ''}`}
        title={title}
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => (open ? setOpen(false) : openMenu())}
      >
        {prefix && <span className="chip-select-prefix">{prefix}</span>}
        <span className="chip-select-value">{current?.label ?? value}</span>
        <svg className="chip-select-caret" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>
      {open && (
        createPortal(
          <div
            ref={menuRef}
            className={`chip-select-menu place-${placement}`}
            role="listbox"
            id={listId}
            style={menuStyle}
          >
          {menuTitle && <div className="chip-select-title">{menuTitle}</div>}
          {options.map((o, i) => {
            const selected = o.value === value;
            return (
              <div
                key={o.value}
                role="option"
                aria-selected={selected}
                className={`chip-select-option ${selected ? 'selected' : ''} ${i === activeIdx ? 'active' : ''}`}
                onMouseEnter={() => setActiveIdx(i)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => pick(o.value)}
              >
                <span className="chip-select-option-text">
                  <span className={`chip-select-option-label ${mono ? 'mono' : ''}`}>{o.label}</span>
                  {o.hint && <span className="chip-select-option-hint">{o.hint}</span>}
                </span>
                <svg className="chip-select-check" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M20 6 9 17l-5-5" />
                </svg>
              </div>
            );
          })}
          </div>,
          document.body,
        )
      )}
    </div>
  );
}
