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
  // Closed + local Chrome detected: the capsule itself becomes a one-click
  // "start headed" button; a trailing arrow opens the popover for other choices.
  const oneClickStart = session?.status === 'closed' && !!chrome?.found;
  // Sidebar cells are narrow (~118px): show just "Chrome" + the colour dot and
  // keep the full status ("Chrome · 人工接管") in the hover title instead.
  const isSidebar = placement === 'sidebar';
  const pillLabel = isSidebar ? 'Chrome' : pill.label;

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

  const handleTakeover = async () => {
    // Headless sessions have no visible window to take over: silently switch to
    // headed first so the user can actually see and drive the browser.
    if (session?.mode === 'headless') {
      await run(async () => {
        const switched = await api.setProjectBrowserMode(projectId, 'headed');
        onSession(switched.session);
        const taken = await api.setProjectBrowserTakeover(projectId, true);
        return taken.session;
      });
      return;
    }
    await run(() => api.setProjectBrowserTakeover(projectId, true).then((r) => r.session));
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

  const statusText =
    session?.status === 'takeover'
      ? t('人工接管中 · 暂停 Agent 写操作')
      : session?.status === 'running'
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
      {oneClickStart ? (
        <div className="browser-pill-split">
          <button
            type="button"
            className={`browser-pill browser-pill-${pill.cls} ${busy ? 'is-busy' : ''}`}
            title={isSidebar ? pill.label : t('有头启动')}
            aria-label={isSidebar ? pill.label : t('有头启动')}
            disabled={busy}
            onClick={() => void handleStart('headed')}
          >
            <span className="browser-pill-dot" aria-hidden="true" />
            <span className="browser-pill-label">{pillLabel}</span>
          </button>
          <button
            type="button"
            className={`browser-pill-arrow ${open ? 'is-open' : ''}`}
            title={t('更多启动选项')}
            aria-label={t('更多启动选项')}
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
          >
            <span aria-hidden="true">▾</span>
          </button>
        </div>
      ) : (
        <button
          type="button"
          className={`browser-pill browser-pill-${pill.cls} ${downloading ? 'is-busy' : ''}`}
          title={isSidebar ? pill.label : t('浏览器控制（Chrome）')}
          onClick={() => setOpen((v) => !v)}
        >
          <span className={`browser-pill-dot ${downloading ? 'is-busy' : ''}`} aria-hidden="true" />
          <span className="browser-pill-label">{pillLabel}</span>
        </button>
      )}

      {open && (!isSidebar || fixedPos) && (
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
            <>
              {/* B: Chrome available, session closed */}
              <div className="browser-grid">
                <button type="button" className="browser-act" disabled={busy} onClick={() => void handleStart('headed')}>
                  <span className="browser-act-label">{t('有头启动')}</span>
                  <span className="browser-act-sub">{t('弹窗可操作')}</span>
                </button>
                <button type="button" className="browser-act" disabled={busy} onClick={() => void handleStart('headless')}>
                  <span className="browser-act-label">{t('无头启动')}</span>
                  <span className="browser-act-sub">{t('后台静默')}</span>
                </button>
              </div>
              <div className="browser-pop-foot">{t('关闭时零 Token 占用；启动后自动向所有节点/引擎开放全套浏览器能力')}</div>
            </>
          ) : (
            <>
              {/* C: running / takeover */}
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
              <div className="browser-grid">
                <button
                  type="button"
                  className="browser-act"
                  disabled={busy}
                  onClick={() =>
                    void run(() =>
                      api.setProjectBrowserMode(projectId, session?.mode === 'headed' ? 'headless' : 'headed').then((r) => r.session),
                    )
                  }
                >
                  <span className="browser-act-label">
                    {session?.mode === 'headed' ? t('切为无头') : t('切为有头')}
                  </span>
                  <span className="browser-act-sub">{t('保留登录态')}</span>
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
          )}

          {session?.lastError && <div className="browser-pop-error">{session.lastError}</div>}
        </div>
      )}
    </div>
  );
}
