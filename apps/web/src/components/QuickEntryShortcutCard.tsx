import { useCallback, useEffect, useState } from 'react';
import { t, useLang } from '../i18n/index.ts';
import { platform, type QuickEntryShortcutStatus } from '../platform.ts';
import './quick-entry-shortcut-card.css';

const PURE_MODIFIER_KEYS = new Set([
  'Control',
  'Alt',
  'Shift',
  'Meta',
  'AltGraph',
  'OS',
  'Win',
  'Super',
  'CapsLock',
]);

const PURE_MODIFIER_CODES = new Set([
  'ControlLeft',
  'ControlRight',
  'ShiftLeft',
  'ShiftRight',
  'AltLeft',
  'AltRight',
  'MetaLeft',
  'MetaRight',
  'OSLeft',
  'OSRight',
  'AltGraph',
  'CapsLock',
]);

const UNSUPPORTED_KEYS = new Set(['Enter', 'Tab', 'Escape', 'Esc']);
const UNSUPPORTED_CODES = new Set(['Enter', 'NumpadEnter', 'Tab', 'Escape']);

/** US-layout symbols that Electron accepts as the accelerator main key. */
const SYMBOL_BY_CODE: Record<string, string> = {
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/',
  Backquote: '`',
};

const SYMBOL_KEYS = new Set(Object.values(SYMBOL_BY_CODE));

export interface KeyboardEventLike {
  key: string;
  code?: string;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  metaKey?: boolean;
}

/**
 * Default quick-entry accelerator, kept in sync with
 * apps/desktop/src/shortcut-prefs.ts#getDefaultQuickEntryAccelerator.
 */
export function getDefaultQuickEntryAccelerator(desktopPlatform?: string | null): string {
  return desktopPlatform === 'darwin' ? 'Option+Space' : 'Control+Shift+Space';
}

/** True when the event only carries a modifier key (recording keeps waiting). */
export function isPureModifierEvent(event: KeyboardEventLike): boolean {
  const key = typeof event.key === 'string' ? event.key : '';
  const code = typeof event.code === 'string' ? event.code : '';
  return (
    key === '' ||
    PURE_MODIFIER_KEYS.has(key) ||
    PURE_MODIFIER_CODES.has(code)
  );
}

function mainKeyFromCode(code: string): string | null {
  if (code === '') return null;
  if (UNSUPPORTED_CODES.has(code)) return null;
  if (PURE_MODIFIER_CODES.has(code)) return null;
  if (code === 'Space') return 'Space';

  const letterMatch = /^Key([A-Z])$/.exec(code);
  if (letterMatch) return letterMatch[1] ?? null;

  const digitMatch = /^Digit([0-9])$/.exec(code);
  if (digitMatch) return digitMatch[1] ?? null;

  const functionMatch = /^F([1-9]|1[0-2])$/i.exec(code);
  if (functionMatch) return `F${functionMatch[1]}`;

  return SYMBOL_BY_CODE[code] ?? null;
}

function normalizeMainKey(event: KeyboardEventLike): string | null {
  const key = typeof event.key === 'string' ? event.key : '';
  const code = typeof event.code === 'string' ? event.code : '';

  if (UNSUPPORTED_KEYS.has(key) || UNSUPPORTED_CODES.has(code)) return null;
  if (PURE_MODIFIER_KEYS.has(key)) return null;

  // Prefer `key` (respects the active layout) and fall back to `code` when
  // modifiers distort it (Shift+digit → '!', AltGr → '€', dead keys).
  if (key === ' ' || key === 'Space' || key === 'Spacebar') return 'Space';
  if (/^[a-zA-Z]$/.test(key)) return key.toUpperCase();
  if (/^[0-9]$/.test(key)) return key;
  const functionMatch = /^F([1-9]|1[0-2])$/i.exec(key);
  if (functionMatch) return `F${functionMatch[1]}`;
  if (SYMBOL_KEYS.has(key)) return key;

  return mainKeyFromCode(code);
}

/**
 * Convert a keydown event into an Electron accelerator using explicit
 * platform key names, matching the canonical form the desktop main process
 * normalizes to (Control / Command / Option / Alt / Shift / Super).
 */
export function keyboardEventToAccelerator(
  event: KeyboardEventLike,
  desktopPlatform?: string | null,
): string | null {
  const isMac = desktopPlatform === 'darwin';
  const mainKey = normalizeMainKey(event);
  if (!mainKey) return null;

  const modifiers: string[] = [];
  if (isMac) {
    if (event.metaKey) modifiers.push('Command');
    if (event.ctrlKey) modifiers.push('Control');
    if (event.altKey) modifiers.push('Option');
  } else {
    if (event.ctrlKey) modifiers.push('Control');
    if (event.altKey) modifiers.push('Alt');
    if (event.metaKey) modifiers.push('Super');
  }
  if (event.shiftKey) modifiers.push('Shift');

  // A lone Shift (or a bare meta key on non-mac) is not a valid global shortcut.
  if (!modifiers.some((modifier) => modifier !== 'Shift')) return null;
  return [...modifiers, mainKey].join('+');
}

export function formatAcceleratorForDisplay(
  accelerator: string,
  desktopPlatform?: string | null,
): string {
  if (typeof accelerator !== 'string' || accelerator.trim() === '') return '';
  const isMac = desktopPlatform === 'darwin';

  return accelerator
    .split('+')
    .map((part) => {
      const token = part.trim();
      const lower = token.toLowerCase();
      if (lower === 'commandorcontrol' || lower === 'cmdorctrl') {
        return isMac ? '⌘' : 'Ctrl';
      }
      if (isMac) {
        if (lower === 'command' || lower === 'cmd' || lower === 'super' || lower === 'meta') {
          return '⌘';
        }
        if (lower === 'alt' || lower === 'option' || lower === 'opt') return 'Option';
        if (lower === 'control' || lower === 'ctrl') return 'Control';
        return token;
      }
      if (lower === 'control' || lower === 'ctrl' || lower === 'command' || lower === 'cmd') {
        return 'Ctrl';
      }
      if (lower === 'option' || lower === 'opt' || lower === 'alt') return 'Alt';
      if (lower === 'super' || lower === 'meta' || lower === 'win') return 'Win';
      return token;
    })
    .join('+');
}

/**
 * Readable problem text derived from the status returned by the desktop
 * bridge: registration failures surface the concrete reason (e.g. the combo
 * is already taken) instead of silently keeping a broken shortcut.
 */
export function describeQuickEntryShortcutNotice(
  status: QuickEntryShortcutStatus | null,
): string | null {
  if (!status) return null;
  const reason = typeof status.error === 'string' ? status.error.trim() : '';
  if (status.enabled && status.registered === false) {
    return reason
      ? t('快捷键注册失败：{reason}', { reason })
      : t('快捷键注册失败，可能已被系统或其他应用占用。');
  }
  return reason || null;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function QuickEntryShortcutCardDesktop() {
  useLang();
  const desktopPlatform = platform.desktopPlatform;
  const [status, setStatus] = useState<QuickEntryShortcutStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [recording, setRecording] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [recordingHint, setRecordingHint] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const next = await platform.getQuickEntryShortcut();
        if (!cancelled) setStatus(next);
      } catch (err) {
        if (!cancelled) setActionError(errorMessage(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  /**
   * Persist a patch and trust the status returned by the desktop bridge as
   * the source of truth (the main process may reject the accelerator and
   * report why).
   */
  const applyPatch = useCallback(async (patch: { enabled?: boolean; accelerator?: string }) => {
    setSaving(true);
    setActionError(null);
    try {
      const next = await platform.setQuickEntryShortcut(patch);
      if (next) {
        setStatus(next);
      } else {
        setActionError(t('当前桌面客户端版本暂不支持全局快捷键设置'));
      }
    } catch (err) {
      setActionError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }, []);

  const applyReset = useCallback(async () => {
    setSaving(true);
    setActionError(null);
    try {
      const next = await platform.resetQuickEntryShortcut();
      if (next) {
        setStatus(next);
      } else {
        setActionError(t('当前桌面客户端版本暂不支持全局快捷键设置'));
      }
    } catch (err) {
      setActionError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }, []);

  useEffect(() => {
    if (!recording) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setRecording(false);
        setRecordingHint(null);
        return;
      }
      const accelerator = keyboardEventToAccelerator(event, desktopPlatform);
      if (!accelerator) {
        // Pure modifier presses are part of building the combo; anything else
        // that cannot become a valid accelerator deserves immediate feedback.
        if (!isPureModifierEvent({ key: event.key, code: event.code })) {
          setRecordingHint(
            t('该按键不可用，请按下修饰键（Ctrl / Alt / Shift / Command）加一个主键，按 Esc 取消'),
          );
        }
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      setRecording(false);
      setRecordingHint(null);
      void applyPatch({ accelerator });
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [recording, desktopPlatform, applyPatch]);

  const handleToggle = () => {
    if (!status || saving || recording) return;
    void applyPatch({ enabled: !status.enabled });
  };

  const handleReset = () => {
    if (saving || recording) return;
    setRecordingHint(null);
    void applyReset();
  };

  const handleTry = () => {
    setActionError(null);
    void platform.toggleQuickEntry().catch((err: unknown) => {
      setActionError(errorMessage(err));
    });
  };

  const accelerator = status?.accelerator ?? getDefaultQuickEntryAccelerator(desktopPlatform);
  const displayAccelerator = formatAcceleratorForDisplay(accelerator, desktopPlatform);
  const noticeText =
    actionError ?? describeQuickEntryShortcutNotice(status) ?? (recording ? recordingHint : null);

  return (
    <section className="qes-card" aria-labelledby="quick-entry-shortcut-title">
      <div className="qes-head">
        <div className="qes-title-group">
          <span id="quick-entry-shortcut-title" className="qes-title">
            {t('全局快捷键')}
          </span>
          <span className="qes-desc">{t('在任意应用中唤醒鹈鹕助理快捷输入')}</span>
        </div>
        <label className="qes-switch" title={status?.enabled ? t('已启用') : t('已停用')}>
          <input
            type="checkbox"
            checked={Boolean(status?.enabled)}
            onChange={handleToggle}
            disabled={!status || loading || saving || recording}
            aria-label={t('启用全局快捷键')}
          />
          <span className="qes-switch-track" aria-hidden="true" />
        </label>
      </div>

      {loading ? <div className="qes-hint">{t('加载中…')}</div> : null}
      {!loading && !status ? (
        <div className="qes-hint">{t('当前桌面客户端版本暂不支持全局快捷键设置')}</div>
      ) : null}

      {noticeText ? (
        <div className="qes-notice" role="alert" title={noticeText}>
          {noticeText}
        </div>
      ) : null}

      {!loading && status ? (
        <div className="qes-controls">
          <div className="qes-row">
            <span className="qes-label">{t('唤醒快捷键')}</span>
            <button
              type="button"
              className={`qes-shortcut-btn${recording ? ' recording' : ''}`}
              onClick={() => {
                setRecordingHint(null);
                setRecording((prev) => !prev);
              }}
              disabled={saving}
              aria-pressed={recording}
            >
              {recording
                ? t('请按下快捷键组合…，按 Esc 取消')
                : displayAccelerator}
            </button>
          </div>
          <div className="qes-actions">
            <button
              type="button"
              className="qes-btn"
              onClick={handleReset}
              disabled={saving || recording}
              title={t('恢复为平台默认快捷键')}
            >
              {t('恢复默认')}
            </button>
            <button
              type="button"
              className="qes-btn qes-btn-primary"
              onClick={handleTry}
              disabled={saving || recording}
            >
              {t('立即试用')}
            </button>
          </div>
        </div>
      ) : null}
    </section>
  );
}

export function QuickEntryShortcutCard() {
  const isDesktop = platform.isDesktop;
  useLang();

  if (!isDesktop) {
    return (
      <section className="qes-card" aria-labelledby="quick-entry-shortcut-title">
        <div className="qes-head">
          <span id="quick-entry-shortcut-title" className="qes-title">
            {t('全局快捷键')}
          </span>
        </div>
        <p className="qes-readonly">{t('仅桌面客户端支持全局快捷键唤醒鹈鹕助理')}</p>
      </section>
    );
  }

  return <QuickEntryShortcutCardDesktop />;
}
