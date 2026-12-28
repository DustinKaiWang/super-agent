/**
 * Minimal "Chrome" capsule for the topbar: a single status pill that expands
 * into a compact popover hosting every browser control (no settings page).
 *
 * State lives in App.tsx (project switch / WS `browser.session` sync); this
 * component only renders it and fires the locked REST calls.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import type { BrowserMode, BrowserSession } from '@super-agent/protocol';
import { api, type ProjectBrowserResponse } from '../api.ts';
import { t, useLang } from '../i18n/index.ts';

export interface BrowserCapsuleProps {
  projectId: string;
  session: BrowserSession | null;
  install: ProjectBrowserResponse['install'] | null;
  /** Merge a fresh session snapshot into App state (local / WS-driven). */
  onSession: (session: BrowserSession) => void;
  /** Re-fetch the authoritative session + install state from the server. */
  onSync: () => void;
  onToast: (msg: string) => void;
  /** Where the capsule lives; the sidebar variant condenses the label and opens
   *  the popover upward so it never clips against the window edge. */
  placement?: 'topbar' | 'sidebar';
}

/** Pill label + status class for the current session snapshot. */
function pillState(session: BrowserSession | null): { label: string; cls: string } {
  if (!session) return { label: 'Chrome', cls: 'closed' };
  if (session.status === 'takeover') return { label: t('Chrome · 人工接管'), cls: 'takeover' };
  if (session.status === 'running') {
    return session.mode === 'headed'
      ? { label: t('Chrome · 有头'), cls: 'headed' }
      : { label: t('Chrome · 无头'), cls: 'headless' };
  }
  return { label: t('Chrome · 关'), cls: 'closed' };
}

export function BrowserCapsule({ projectId, session, install, onSession, onSync, onToast, placement = 'topbar' }: BrowserCapsuleProps) {
  useLang();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  /** True only while the Chromium download is in flight; normal actions never show "downloading". */
  const [installingLocal, setInstallingLocal] = useState(false);
  const [confirmInstall, setConfirmInstall] = useState(false);
  /** Fires onSync once per popover open while the first session snapshot is still missing. */
  const syncOnOpenRef = useRef(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  // Close on outside click (same pattern as ChipSelect).
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  // Close on Esc; reset transient confirm state when closing.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open]);

  useEffect(() => {
    if (!open) setConfirmInstall(false);
  }, [open]);

  // First popover open with no session snapshot yet: ask App to pull the
  // authoritative state once so the "no Chrome found" branch can't mislead.
  useEffect(() => {
    if (!open) {
      syncOnOpenRef.current = false;
      return;
    }
    if (!session && !syncOnOpenRef.current) {
      syncOnOpenRef.current = true;
      onSync();
    }
  }, [open, session, onSync]);

  const chrome = session?.chrome ?? null;
  const downloading = install?.status === 'downloading' || installingLocal;
  const pill = pillState(session);
  // Closed + local Chrome detected: the pill itself is a one-click "start
  // headed" button — it never opens the headed/headless picker popover.
  const oneClickStart = session?.status === 'closed' && !!chrome?.found;
  // Agent auto-launched a background (headless) browser: a click offers a
  // visible window that shares the same login state, or shutting it down.
  const isHeadlessRunning = session?.status === 'running' && session.mode === 'headless';
  // Sidebar cells are narrow (~118px): show just "Chrome" + the colour dot and
  // keep the full status ("Chrome · 人工接管") in the hover title instead.
  const isSidebar = placement === 'sidebar';
  const pillLabel = isSidebar ? 'Chrome' : pill.label;

  // Once the session drops back to the one-click-start state (e.g. after a
  // "close browser" from the popover), the picker must not linger on screen.
  useEffect(() => {
    if (oneClickStart && open) setOpen(false);
  }, [oneClickStart, open]);

  // In the right rail the popover uses position:fixed anchored to the trigger, so
  // it is never clipped by any ancestor no matter where the capsule sits.
  const [fixedPos, setFixedPos] = useState<{
    top: number;
    left: number;
    width: number;
    maxHeight: number;
  } | null>(null);
  const updateFixedPos = useCallback(() => {
    const el = wrapRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const width = Math.min(280, window.innerWidth - 16);
    // Right edge aligned to the trigger, opening down-left; clamp to viewport.
    const left = Math.min(Math.max(8, rect.right - width), window.innerWidth - width - 8);
    const top = Math.max(8, rect.bottom + 6);
    const maxHeight = Math.max(180, window.innerHeight - top - 8);
    setFixedPos({ top, left, width, maxHeight });
  }, []);

  useLayoutEffect(() => {
    if (!open || !isSidebar) {
      setFixedPos(null);
      return;
    }
    updateFixedPos();
    const onReflow = () => updateFixedPos();
    window.addEventListener('resize', onReflow);
    window.addEventListener('scroll', onReflow, true);
    return () => {
      window.removeEventListener('resize', onReflow);
      window.removeEventListener('scroll', onReflow, true);
    };
  }, [open, isSidebar, updateFixedPos]);

  const run = async (fn: () => Promise<BrowserSession | void>, silent = false) => {
    if (busy) return;
    setBusy(true);
    try {
      const next = await fn();
      if (next) onSession(next);
    } catch (err) {
      if (!silent) onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleStart = async (mode: BrowserMode) => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await api.startProjectBrowser(projectId, mode);
      if (res.ok) {
        onSession(res.session);
      } else if ('needsInstall' in res && res.needsInstall) {
        // 400 + needsInstall: refresh the (unfound-chrome) session and hint the popover.
        onSession(res.session);
        setConfirmInstall(true);
        if (res.error) onToast(res.error);
      } else {
        onToast(typeof res.error === 'string' ? res.error : t('启动失败，请稍后重试'));
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleTakeover = () => run(() => api.setProjectBrowserTakeover(projectId, true).then((r) => r.session));

  // Pill click: when Chrome is ready and the session is closed, launch headed
  // directly (no picker); otherwise reveal the minimal control popover.
  const onPillClick = () => {
    if (oneClickStart) {
      void handleStart('headed');
      return;
    }
    setOpen((v) => !v);
  };

  const handleInstall = async () => {
    if (busy) return;
    setBusy(true);
    setInstallingLocal(true);
    try {
      const res = await api.installBrowserChromium();
      onSync();
      if (res.ok) {
        onToast(t('Chromium 下载完成'));
        setConfirmInstall(false);
      } else {
        onToast(t('Chromium 下载失败，请稍后重试'));
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
      setInstallingLocal(false);
    }
  };

  const redetect = () => {
    if (busy) return;
    setBusy(true);
    api
      .detectBrowserChrome()
      .then(({ chrome: detected }) => {
        if (session) onSession({ ...session, chrome: detected });
      })
      .catch((err) => onToast(err instanceof Error ? err.message : String(err)))
      .finally(() => setBusy(false));
  };

  const statusText = !session
    ? t('正在检测本机 Chrome...')
    : session.status === 'takeover'
      ? t('人工接管中 · 暂停 Agent 写操作')
      : session.status === 'running'
        ? session.mode === 'headed'
          ? t('运行中 · 有头模式')
          : t('运行中 · 无头模式')
        : t('已关闭 · 零 Token 占用');

  // Fixed positioning for the right-rail variant (inline geometry overrides the
  // absolute fallback in CSS). Only used once the anchor rect has been measured.
  const popStyle: CSSProperties | undefined =
    isSidebar && fixedPos
      ? {
          position: 'fixed',
          top: fixedPos.top,
          left: fixedPos.left,
          right: 'auto',
          bottom: 'auto',
          width: fixedPos.width,
          maxHeight: fixedPos.maxHeight,
          overflowY: 'auto',
        }
      : undefined;

  return (
    <div ref={wrapRef} className={`browser-capsule ${open ? 'is-open' : ''} ${isSidebar ? 'is-sidebar' : ''}`}>
      <button
        type="button"
        className={`browser-pill browser-pill-${pill.cls} ${busy || downloading ? 'is-busy' : ''}`}
        title={statusText}
        aria-label={statusText}
        aria-expanded={open}
        onClick={onPillClick}
      >
        <span className={`browser-pill-dot ${downloading ? 'is-busy' : ''}`} aria-hidden="true" />
        <span className="browser-pill-label">{pillLabel}</span>
      </button>

      {open && !oneClickStart && (!isSidebar || fixedPos) && (
        <div className="browser-pop" role="dialog" aria-label={t('浏览器控制（Chrome）')} style={popStyle}>
          <div className="browser-pop-head">
            <span className="browser-pop-status">{statusText}</span>
            {chrome?.executablePath && (
              <span className="browser-pop-path mono" title={chrome.executablePath}>
                {chrome.executablePath}
              </span>
            )}
          </div>

          {downloading ? (
            <div className="browser-pop-note">{t('正在下载 Chromium...')}</div>
          ) : !session ? (
            /* First sync hasn't returned a snapshot yet — neutral probing copy,
               never the misleading "no Chrome found" note. */
            <div className="browser-pop-note">{t('正在检测本机 Chrome...')}</div>
          ) : !chrome?.found ? (
            <>
              {/* A: no local Chrome found */}
              <div className="browser-pop-note">
                {t('未检测到本机 Chrome，可自行安装 Chrome，或按需下载 Chromium')}
              </div>
              {confirmInstall ? (
                <div className="browser-confirm">
                  <span className="browser-confirm-text">
                    {t('将下载约 150MB Chromium 到本机缓存，是否继续？')}
                  </span>
                  <div className="browser-confirm-actions">
                    <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void handleInstall()}>
                      {t('确认下载')}
                    </button>
                    <button type="button" className="btn btn-sm" onClick={() => setConfirmInstall(false)}>
                      {t('取消')}
                    </button>
                  </div>
                </div>
              ) : (
                <div className="browser-actions">
                  <button type="button" className="btn btn-sm" disabled={busy} onClick={redetect}>
                    {t('重新检测')}
                  </button>
                  <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => setConfirmInstall(true)}>
                    {t('下载 Chromium')}
                  </button>
                </div>
              )}
            </>
          ) : session?.status === 'closed' ? (
            /* Chrome ready + closed: the pill one-click launches headed, so the
               popover never lingers here (the auto-close effect below handles
               the brief frame if it was already open). */
            null
          ) : isHeadlessRunning ? (
            <>
              {/* Agent auto-launched a headless browser: reveal a visible window
                 sharing the same login state, or shut it down. Headless is the
                 Agent's own mode — never offered as a manual switch. */}
              <div className="browser-grid">
                <button
                  type="button"
                  className="browser-act"
                  disabled={busy}
                  onClick={() => void run(() => api.setProjectBrowserMode(projectId, 'headed').then((r) => r.session))}
                >
                  <span className="browser-act-label">{t('打开有头窗口')}</span>
                  <span className="browser-act-sub">{t('共享登录态')}</span>
                </button>
                <button
                  type="button"
                  className="browser-act is-danger"
                  disabled={busy}
                  onClick={() => void run(() => api.stopProjectBrowser(projectId).then((r) => r.session))}
                >
                  <span className="browser-act-label">{t('关闭浏览器')}</span>
                  <span className="browser-act-sub">{t('回收进程')}</span>
                </button>
              </div>
            </>
          ) : (
            <>
              {/* Running headed / manual takeover: only hand control over or
                 close the browser — never a "switch to headless" action. */}
              {session?.status === 'running' ? (
                <button type="button" className="browser-act browser-act-wide" disabled={busy} onClick={() => void handleTakeover()}>
                  <span className="browser-act-label">{t('人工接管')}</span>
                  <span className="browser-act-sub">{t('暂停 Agent 写操作，仍可读页面')}</span>
                </button>
              ) : (
                <button
                  type="button"
                  className="browser-act browser-act-wide is-takeover"
                  disabled={busy}
                  onClick={() => void run(() => api.setProjectBrowserTakeover(projectId, false).then((r) => r.session))}
                >
                  <span className="browser-act-label">{t('交回给 Agent')}</span>
                  <span className="browser-act-sub">{t('恢复 Agent 自动操作')}</span>
                </button>
              )}
              <button
                type="button"
                className="browser-act browser-act-wide is-danger"
                disabled={busy}
                onClick={() => void run(() => api.stopProjectBrowser(projectId).then((r) => r.session))}
              >
                <span className="browser-act-label">{t('关闭浏览器')}</span>
                <span className="browser-act-sub">{t('回收进程')}</span>
              </button>
            </>
          )}

          {session?.lastError && <div className="browser-pop-error">{session.lastError}</div>}
        </div>
      )}
    </div>
  );
}
