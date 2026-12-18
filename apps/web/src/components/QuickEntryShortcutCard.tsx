import { useCallback, useEffect, useState } from 'react';
import { t, useLang } from '../i18n/index.ts';
import { platform, type QuickEntryShortcutStatus } from '../platform.ts';
import './quick-entry-shortcut-card.css';

const DEFAULT_ACCELERATOR = 'Alt+Space';

const PURE_MODIFIER_KEYS = new Set([
  'Control',
  'Alt',
  'Shift',
  'Meta',
  'AltGraph',
  'OS',
  'Win',
  'Super',
]);

const UNSUPPORTED_KEYS = new Set(['Enter', 'Tab', 'Escape', 'Esc']);

export interface KeyboardEventLike {
  key: string;
  code?: string;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  metaKey?: boolean;
}

function normalizeMainKey(event: KeyboardEventLike): string | null {
  const key = typeof event.key === 'string' ? event.key : '';
  const code = typeof event.code === 'string' ? event.code : '';

  if (UNSUPPORTED_KEYS.has(key) || UNSUPPORTED_KEYS.has(code)) return null;
  if (PURE_MODIFIER_KEYS.has(key)) return null;

  if (key === ' ' || key === 'Space' || key === 'Spacebar' || code === 'Space') {
    return 'Space';
  }

  const letterMatch = /^[a-zA-Z]$/.exec(key) ?? /^Key([A-Z])$/.exec(code);
  if (letterMatch) return (letterMatch[1] ?? letterMatch[0]).toUpperCase();

  const digitMatch = /^[0-9]$/.exec(key) ?? /^Digit([0-9])$/.exec(code);
  if (digitMatch) return digitMatch[1] ?? digitMatch[0];

  const functionMatch = /^F([1-9]|1[0-2])$/i.exec(key) ?? /^F([1-9]|1[0-2])$/i.exec(code);
  if (functionMatch) return `F${functionMatch[1]}`;

  return null;
}

export function keyboardEventToAccelerator(
  event: KeyboardEventLike,
  desktopPlatform?: string | null,
): string | null {
  if (!event.ctrlKey && !event.altKey && !event.metaKey) return null;

  const mainKey = normalizeMainKey(event);
  if (!mainKey) return null;

  const isMac = desktopPlatform === 'darwin';
  const modifiers: string[] = [];
  const addModifier = (modifier: string) => {
    if (!modifiers.includes(modifier)) modifiers.push(modifier);
  };

  if (isMac) {
    if (event.metaKey) addModifier('CommandOrControl');
    if (event.ctrlKey) addModifier('Control');
  } else if (event.ctrlKey) {
    addModifier('CommandOrControl');
  }
  if (event.altKey) addModifier('Alt');
  if (event.shiftKey) addModifier('Shift');

  if (modifiers.length === 0) return null;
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
      if (isMac && (lower === 'command' || lower === 'cmd')) return '⌘';
      if (isMac && (lower === 'alt' || lower === 'option')) return 'Option';
      if (!isMac && (lower === 'option' || lower === 'opt')) return 'Alt';
      if (!isMac && lower === 'control') return 'Ctrl';
      return token;
    })
    .join('+');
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

  const applyPatch = useCallback(
    async (patch: { enabled?: boolean; accelerator?: string }) => {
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
    },
    [],
  );

  useEffect(() => {
    if (!recording) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setRecording(false);
        return;
      }
      const accelerator = keyboardEventToAccelerator(event, desktopPlatform);
      if (!accelerator) return;
      event.preventDefault();
      event.stopPropagation();
      setRecording(false);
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
    if (saving) return;
    setRecording(false);
    void applyPatch({ accelerator: DEFAULT_ACCELERATOR });
  };

  const handleTry = () => {
    setActionError(null);
    void platform.toggleQuickEntry().catch((err: unknown) => {
      setActionError(errorMessage(err));
    });
  };

  const accelerator = status?.accelerator ?? DEFAULT_ACCELERATOR;
  const displayAccelerator = formatAcceleratorForDisplay(accelerator, desktopPlatform);
  const conflictText =
    status?.error?.trim() ||
    (status?.enabled && status.registered === false
      ? t('快捷键注册失败，可能已被系统或其他应用占用。')
      : null);
  const noticeText = actionError ?? conflictText;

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
              onClick={() => setRecording((prev) => !prev)}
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
