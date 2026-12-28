import { useCallback, useEffect, useRef, useState } from 'react';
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

/** Named keys supported by apps/desktop/src/shortcut-prefs.ts, keyed by DOM name/code. */
const NAMED_MAIN_KEYS: Record<string, string> = {
  Insert: 'Insert',
  Delete: 'Delete',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  Backspace: 'Backspace',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
};

const FUNCTION_KEY_PATTERN = /^F([1-9]|1[0-9]|2[0-4])$/i;

export interface KeyboardEventLike {
  key: string;
  code?: string;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  metaKey?: boolean;
  /** Set by the browser while an IME (e.g. Chinese Pinyin) owns the key. */
  isComposing?: boolean;
  /** 229 marks the IME "Process" keydown. */
  keyCode?: number;
}

export interface HeldModifiers {
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  metaKey?: boolean;
}

const EMPTY_HELD_MODIFIERS: HeldModifiers = {
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  metaKey: false,
};

export interface QuickEntryShortcutPreset {
  accelerator: string;
  recommended: boolean;
}

/**
 * Default quick-entry accelerator, kept in sync with
 * apps/desktop/src/shortcut-prefs.ts#getDefaultQuickEntryAccelerator.
 */
export function getDefaultQuickEntryAccelerator(desktopPlatform?: string | null): string {
  return desktopPlatform === 'darwin' ? 'Option+Space' : 'Alt+Space';
}

/** Single recommended one-click preset that bypasses the web recorder. */
export function getQuickEntryShortcutPresets(
  desktopPlatform?: string | null,
): QuickEntryShortcutPreset[] {
  if (desktopPlatform === 'darwin') {
    return [{ accelerator: 'Option+Space', recommended: true }];
  }
  return [{ accelerator: 'Alt+Space', recommended: true }];
}

/** True when the event only carries a modifier key (recording keeps waiting). */
export function isPureModifierEvent(event: KeyboardEventLike): boolean {
  const key = typeof event.key === 'string' ? event.key : '';
  const code = typeof event.code === 'string' ? event.code : '';
  if (key === '') {
    // An empty key with a real, non-modifier code is an actual key (browser/IME
    // edge cases), not a standalone modifier press.
    return code === '' || PURE_MODIFIER_CODES.has(code);
  }
  return PURE_MODIFIER_KEYS.has(key) || PURE_MODIFIER_CODES.has(code);
}

/**
 * True while an IME owns the keystroke: the browser then reports
 * `key === 'Process'` / `keyCode === 229` and never the typed character, so
 * the accelerator must be derived from the physical key position (`code`).
 */
export function isImeEvent(event: KeyboardEventLike): boolean {
  const key = typeof event.key === 'string' ? event.key : '';
  return key === 'Process' || event.isComposing === true || event.keyCode === 229;
}

/**
 * True when an IME swallowed a shortcut the user clearly meant to record
 * (Ctrl + Space toggles the Windows IME) so the card can explain the failure
 * instead of silently ignoring it or recording the wrong combo.
 */
export function isImeInterceptedShortcut(event: KeyboardEventLike): boolean {
  return isImeEvent(event) && (event.ctrlKey === true || event.code === 'Space');
}

/**
 * Windows reserves every Win (Meta/Super) combination for the OS shell, so an
 * accelerator built from `metaKey` there can never be registered — warn early
 * instead of letting the user record a combo that always fails.
 */
export function isReservedWindowsMetaCombo(
  event: KeyboardEventLike,
  desktopPlatform?: string | null,
): boolean {
  return desktopPlatform === 'win32' && event.metaKey === true;
}

function mainKeyFromCode(code: string): string | null {
  if (code === '') return null;
  if (UNSUPPORTED_CODES.has(code)) return null;
  if (PURE_MODIFIER_CODES.has(code)) return null;
  if (code === 'Space') return 'Space';

  const named = NAMED_MAIN_KEYS[code];
  if (named) return named;

  const letterMatch = /^Key([A-Z])$/.exec(code);
  if (letterMatch) return letterMatch[1] ?? null;

  const digitMatch = /^Digit([0-9])$/.exec(code);
  if (digitMatch) return digitMatch[1] ?? null;

  const functionMatch = FUNCTION_KEY_PATTERN.exec(code);
  if (functionMatch) return `F${functionMatch[1]}`;

  return SYMBOL_BY_CODE[code] ?? null;
}

function normalizeMainKey(event: KeyboardEventLike): string | null {
  const key = typeof event.key === 'string' ? event.key : '';
  const code = typeof event.code === 'string' ? event.code : '';

  if (UNSUPPORTED_KEYS.has(key) || UNSUPPORTED_CODES.has(code)) return null;
  if (PURE_MODIFIER_KEYS.has(key)) return null;

  // IME swallows the logical key; the physical key position is the only
  // reliable source, and it lets a Chinese IME user record in one pass.
  if (isImeEvent(event)) return mainKeyFromCode(code);

  // Prefer `key` (respects the active layout) and fall back to `code` when
  // modifiers distort it (Shift+digit → '!', AltGr → '€', dead keys).
  if (key === ' ' || key === 'Space' || key === 'Spacebar') return 'Space';
  if (/^[a-zA-Z]$/.test(key)) return key.toUpperCase();
  if (/^[0-9]$/.test(key)) return key;
  const functionMatch = FUNCTION_KEY_PATTERN.exec(key);
  if (functionMatch) return `F${functionMatch[1]}`;
  if (SYMBOL_KEYS.has(key)) return key;

  const named = NAMED_MAIN_KEYS[key];
  if (named) return named;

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

/** Format a held-modifier preview such as `Ctrl + Shift + …` for the recorder. */
export function formatHeldModifiersForDisplay(
  held: HeldModifiers,
  desktopPlatform?: string | null,
): string {
  const isMac = desktopPlatform === 'darwin';
  const parts: string[] = [];
  if (isMac) {
    if (held.metaKey) parts.push('⌘');
    if (held.ctrlKey) parts.push('Control');
    if (held.altKey) parts.push('Option');
  } else {
    if (held.ctrlKey) parts.push('Ctrl');
    if (held.altKey) parts.push('Alt');
    if (held.metaKey) parts.push('Win');
  }
  if (held.shiftKey) parts.push('Shift');
  return parts.length > 0 ? parts.join(' + ') + ' + …' : '';
}

/** True when two accelerators render to the same platform-visible combo. */
export function isSameAccelerator(
  left: string,
  right: string,
  desktopPlatform?: string | null,
): boolean {
  return (
    formatAcceleratorForDisplay(left, desktopPlatform).toLowerCase() ===
    formatAcceleratorForDisplay(right, desktopPlatform).toLowerCase()
  );
}

function formatPresetLabel(accelerator: string, desktopPlatform?: string | null): string {
  return formatAcceleratorForDisplay(accelerator, desktopPlatform).replace(/\+/g, ' + ');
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
  const [heldModifiers, setHeldModifiers] = useState<HeldModifiers>(EMPTY_HELD_MODIFIERS);
  const cardRef = useRef<HTMLElement | null>(null);
  const shortcutBtnRef = useRef<HTMLButtonElement | null>(null);
  const skipResumeOnCleanupRef = useRef(false);

  /**
   * Pause the globally registered quick-entry shortcut while recording.
   * Otherwise the OS swallows the very keydown we are waiting for (Windows
   * `RegisterHotKey` / Electron `globalShortcut`), so the recorder would never
   * see a combination. Always paired with a `false` restore.
   */
  const setShortcutSuspended = useCallback((suspended: boolean) => {
    if (typeof window === 'undefined') return;
    const bridge = window.superAgentDesktop;
    if (!bridge?.setQuickEntryShortcutSuspended) return;
    try {
      void bridge.setQuickEntryShortcutSuspended(suspended).catch(() => undefined);
    } catch {
      // Older desktop builds / preload versions without the suspend channel.
    }
  }, []);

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
      setShortcutSuspended(false);
    } finally {
      setSaving(false);
    }
  }, [setShortcutSuspended]);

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
      setShortcutSuspended(false);
    } finally {
      setSaving(false);
    }
  }, [setShortcutSuspended]);

  useEffect(() => {
    if (!recording) return;

    // Blur the shortcut button so a trailing Space keyup can never synthesize
    // a button click that immediately tears down the recording session.
    shortcutBtnRef.current?.blur();
    skipResumeOnCleanupRef.current = false;
    setHeldModifiers(EMPTY_HELD_MODIFIERS);

    // Suspend the live global shortcut for the whole recording session; the
    // cleanup below is the single restore point for cancel/blur/unmount paths.
    setShortcutSuspended(true);

    const finish = (hint: string | null) => {
      setRecording(false);
      setRecordingHint(hint);
      setHeldModifiers(EMPTY_HELD_MODIFIERS);
    };

    const syncHeldModifiers = (event: KeyboardEventLike) => {
      setHeldModifiers({
        ctrlKey: Boolean(event.ctrlKey),
        altKey: Boolean(event.altKey),
        shiftKey: Boolean(event.shiftKey),
        metaKey: Boolean(event.metaKey),
      });
    };

    const handleRecordKeyDown = (like: KeyboardEventLike): boolean => {
      syncHeldModifiers(like);

      if (like.key === 'Escape' || like.key === 'Esc' || like.code === 'Escape') {
        finish(null);
        return true;
      }

      if (isReservedWindowsMetaCombo(like, desktopPlatform)) {
        setRecordingHint(t('Windows 下系统保留了 Win 键，请改用 Ctrl / Alt + Shift 组合'));
        return true;
      }

      if (isImeInterceptedShortcut(like)) {
        setRecordingHint(
          t(
            '检测到系统输入法拦截了该按键（如 Windows 下的 Ctrl + Space），可直接点击下方预设或切换英文输入法后再试',
          ),
        );
        return true;
      }

      const accelerator = keyboardEventToAccelerator(like, desktopPlatform);
      if (!accelerator) {
        // Pure modifier presses are part of building the combo; anything else
        // that cannot become a valid accelerator deserves immediate feedback.
        if (isImeEvent(like)) {
          setRecordingHint(
            t('输入法正在处理该按键，请切换英文输入法后再录制，或直接点击下方预设'),
          );
          return true;
        }
        if (!isPureModifierEvent(like)) {
          setRecordingHint(
            t('该按键不可用，请按下修饰键（Ctrl / Alt / Shift / Command）加一个主键，按 Esc 取消'),
          );
          return true;
        }
        return false;
      }

      // Skip the redundant suspend(false) IPC in cleanup: applyPatch sends
      // updateShortcut, which clears suspension atomically and registers the
      // new combo (or restores the previous one on conflict).
      skipResumeOnCleanupRef.current = true;
      finish(null);
      void applyPatch({ accelerator, enabled: true });
      return true;
    };

    const onKeyDown = (event: KeyboardEvent) => {
      const handled = handleRecordKeyDown({
        key: event.key,
        code: event.code,
        ctrlKey: event.ctrlKey,
        altKey: event.altKey,
        shiftKey: event.shiftKey,
        metaKey: event.metaKey,
        isComposing: event.isComposing,
        keyCode: event.keyCode,
      });
      if (handled) {
        event.preventDefault();
        event.stopPropagation();
      }
    };

    const onKeyUp = (event: KeyboardEvent) => {
      // Space keyup must never synthesize a click on the shortcut button and
      // tear down the recording session.
      if (event.code === 'Space' || event.key === ' ' || event.key === 'Spacebar') {
        event.preventDefault();
        event.stopPropagation();
      }
      syncHeldModifiers(event);
    };

    const unsubscribeMainKey =
      typeof window !== 'undefined' && window.superAgentDesktop?.onQuickEntryRecordKey
        ? window.superAgentDesktop.onQuickEntryRecordKey((payload) => {
            if (payload.type === 'keyDown') {
              handleRecordKeyDown(payload);
            } else {
              syncHeldModifiers(payload);
            }
          })
        : () => {};

    // Losing window focus ends the session so the global shortcut is never
    // left suspended behind the user's back.
    const onBlur = () => finish(null);

    // Clicking anywhere outside the card is a cancel gesture too.
    const onPointerDown = (event: PointerEvent) => {
      const card = cardRef.current;
      const target = event.target;
      if (card && target instanceof Node && card.contains(target)) return;
      finish(null);
    };

    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('blur', onBlur);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      unsubscribeMainKey();
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('pointerdown', onPointerDown, true);
      if (skipResumeOnCleanupRef.current) {
        skipResumeOnCleanupRef.current = false;
      } else {
        setShortcutSuspended(false);
      }
    };
  }, [recording, desktopPlatform, applyPatch, setShortcutSuspended]);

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

  const handleShortcutClick = () => {
    if (saving) return;
    setActionError(null);
    setRecordingHint(null);
    if (recording) {
      setRecording(false);
      setHeldModifiers(EMPTY_HELD_MODIFIERS);
      return;
    }
    setHeldModifiers(EMPTY_HELD_MODIFIERS);
    setRecording(true);
    shortcutBtnRef.current?.blur();
  };

  const handleCancelRecording = () => {
    setRecording(false);
    setRecordingHint(null);
    setHeldModifiers(EMPTY_HELD_MODIFIERS);
  };

  const handlePreset = (preset: string) => {
    if (saving) return;
    setRecording(false);
    setRecordingHint(null);
    setHeldModifiers(EMPTY_HELD_MODIFIERS);
    void applyPatch({ accelerator: preset, enabled: true });
  };

  const accelerator = status?.accelerator ?? getDefaultQuickEntryAccelerator(desktopPlatform);
  const displayAccelerator = formatAcceleratorForDisplay(accelerator, desktopPlatform);
  const presets = getQuickEntryShortcutPresets(desktopPlatform);
  const heldModifierLabel = formatHeldModifiersForDisplay(heldModifiers, desktopPlatform);
  const noticeText =
    actionError ??
    (recording ? recordingHint : null) ??
    describeQuickEntryShortcutNotice(status);

  return (
    <section className="qes-card" aria-labelledby="quick-entry-shortcut-title" ref={cardRef}>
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
      {!loading && status && !status.enabled ? (
        <div className="qes-hint qes-disabled-hint">
          {t('全局快捷键未启用，录制新快捷键或点选预设将自动开启')}
        </div>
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
            <div className="qes-shortcut-wrap">
              <button
                type="button"
                ref={shortcutBtnRef}
                className={`qes-shortcut-btn${recording ? ' recording' : ''}`}
                onClick={handleShortcutClick}
                disabled={saving}
                aria-pressed={recording}
              >
                {recording
                  ? heldModifierLabel || t('请按下快捷键组合…，按 Esc 取消')
                  : displayAccelerator}
              </button>
              {recording ? (
                <button
                  type="button"
                  className="qes-btn qes-cancel-btn"
                  onClick={handleCancelRecording}
                >
                  {t('取消')}
                </button>
              ) : null}
            </div>
          </div>

          <div className="qes-presets" role="group" aria-label={t('常用预设')}>
            <span className="qes-presets-label">{t('常用预设')}</span>
            <div className="qes-preset-list">
              {presets.map((preset) => {
                const label = formatPresetLabel(preset.accelerator, desktopPlatform);
                const active = isSameAccelerator(
                  accelerator,
                  preset.accelerator,
                  desktopPlatform,
                );
                return (
                  <button
                    key={preset.accelerator}
                    type="button"
                    className={`qes-preset${active ? ' active' : ''}`}
                    onClick={() => handlePreset(preset.accelerator)}
                    disabled={saving}
                    aria-pressed={active}
                    title={preset.recommended ? `${label} · ${t('推荐')}` : label}
                  >
                    <span>{label}</span>
                    {preset.recommended ? (
                      <span className="qes-preset-badge">{t('推荐')}</span>
                    ) : null}
                  </button>
                );
              })}
            </div>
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
              disabled={saving}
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
