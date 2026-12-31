/**
 * Minimal "Chrome" browser control capsule and popover.
 *
 * Supports:
 * - Starting an isolated managed headed Chrome session
 * - Attaching to an existing local Chrome via CDP auto-discovery or custom URL
 * - Manual takeover / handback and safe detach (never kills attached Chrome)
 * - On-demand `chrome-devtools-mcp` profiling toggle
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
  /** Where the capsule lives:
   *  - 'topbar' / 'sidebar': compact pill button + popover
   *  - 'row': right-rail Environment card row with quick toggle + popover trigger */
  placement?: 'topbar' | 'sidebar' | 'row';
}

/** Pill label + status class for the current session snapshot. */
function pillState(session: BrowserSession | null): { label: string; cls: string } {
  if (!session) return { label: 'Chrome', cls: 'closed' };
  const isAttached = session.connectionSource === 'attached';
  if (session.status === 'takeover') return { label: t('Chrome · 人工接管'), cls: 'takeover' };
  if (session.status === 'running') {
    if (isAttached) return { label: t('Chrome · 已附着'), cls: 'attached' };
    return session.mode === 'headed'
      ? { label: t('Chrome · 有头'), cls: 'headed' }
      : { label: t('Chrome · 无头'), cls: 'headless' };
  }
  return { label: t('Chrome · 关'), cls: 'closed' };
}

export function BrowserCapsule({
  projectId,
  session,
  install,
  onSession,
  onSync,
  onToast,
  placement = 'topbar',
}: BrowserCapsuleProps) {
  useLang();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [devtoolsBusy, setDevtoolsBusy] = useState(false);
  /** True only while the Chromium download is in flight; normal actions never show "downloading". */
  const [installingLocal, setInstallingLocal] = useState(false);
  const [confirmInstall, setConfirmInstall] = useState(false);
  const [attachExpanded, setAttachExpanded] = useState(false);
  const [cdpUrlInput, setCdpUrlInput] = useState('http://127.0.0.1:9222');
  const [attachHint, setAttachHint] = useState<string | null>(null);
  const [attachError, setAttachError] = useState<string | null>(null);
  const [discovering, setDiscovering] = useState(false);
  const [devtoolsErrorExpanded, setDevtoolsErrorExpanded] = useState(false);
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

  // Close on Esc; reset transient confirm/attach state when closing.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open]);

  useEffect(() => {
    if (!open) {
      setConfirmInstall(false);
      setAttachError(null);
      setAttachHint(null);
      setDevtoolsErrorExpanded(false);
    }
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

  // Reset attach panel once session becomes active.
  useEffect(() => {
    if (session && session.status !== 'closed') {
      setAttachExpanded(false);
      setAttachError(null);
      setAttachHint(null);
    }
  }, [session?.status]);

  const chrome = session?.chrome ?? null;
  const downloading = install?.status === 'downloading' || installingLocal;
  const isAttached = session?.connectionSource === 'attached';
  const isRunning = session?.status === 'running' || session?.status === 'takeover';
  const isHeadlessRunning = !isAttached && session?.status === 'running' && session.mode === 'headless';
  const pill = pillState(session);
  const isSidebar = placement === 'sidebar';
  const isRow = placement === 'row';
  const useFixedPop = isSidebar || isRow;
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
    const width = Math.min(304, window.innerWidth - 16);
    const left = Math.min(Math.max(8, rect.right - width), window.innerWidth - width - 8);
    const top = Math.max(8, rect.bottom + 6);
    const maxHeight = Math.max(200, window.innerHeight - top - 8);
    setFixedPos({ top, left, width, maxHeight });
  }, []);

  useLayoutEffect(() => {
    if (!open || !useFixedPop) {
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
  }, [open, useFixedPop, updateFixedPos]);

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
        onSession(res.session);
        setConfirmInstall(true);
        setOpen(true);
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

  const handleStopOrDisconnect = () =>
    run(() => api.stopProjectBrowser(projectId).then((r) => r.session));

  const handleQuickToggle = () => {
    if (busy) return;
    if (isRunning) {
      void handleStopOrDisconnect();
    } else {
      void handleStart('headed');
    }
  };

  const handleTakeover = () =>
    run(() => api.setProjectBrowserTakeover(projectId, true).then((r) => r.session));

  const handleAutoAttach = async () => {
    if (busy || discovering) return;
    setDiscovering(true);
    setBusy(true);
    setAttachError(null);
    setAttachHint(null);
    try {
      const { discovery } = await api.discoverBrowserCdp();
      if (!discovery.found) {
        setAttachHint(
          discovery.hint ||
            `${t('未发现开启远程调试的 Chrome')} (chrome://inspect/#remote-debugging / --remote-debugging-port=9222)`,
        );
        return;
      }
      if (discovery.cdpUrl) {
        setCdpUrlInput(discovery.cdpUrl);
      }
      const res = await api.attachProjectBrowser(projectId, {
        autoConnect: true,
        ...(discovery.cdpUrl ? { cdpUrl: discovery.cdpUrl } : {}),
      });
      if (res.ok) {
        onSession(res.session);
        setAttachExpanded(false);
      } else {
        if (res.session) onSession(res.session);
        setAttachError(res.error || t('连接失败，请检查 Chrome 远程调试设置'));
      }
    } catch (err) {
      setAttachError(err instanceof Error ? err.message : String(err));
    } finally {
      setDiscovering(false);
      setBusy(false);
    }
  };

  const handleManualAttach = async () => {
    if (busy) return;
    const trimmed = cdpUrlInput.trim();
    if (!trimmed) {
      setAttachError(t('请输入有效的本地 CDP 地址'));
      return;
    }
    setBusy(true);
    setAttachError(null);
    setAttachHint(null);
    try {
      const res = await api.attachProjectBrowser(projectId, { cdpUrl: trimmed });
      if (res.ok) {
        onSession(res.session);
        setAttachExpanded(false);
      } else {
        if (res.session) onSession(res.session);
        setAttachError(res.error || t('连接失败，请检查 Chrome 远程调试设置'));
      }
    } catch (err) {
      setAttachError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleToggleDevtoolsMcp = async (nextEnabled: boolean) => {
    if (devtoolsBusy) return;
    setDevtoolsBusy(true);
    try {
      const res = await api.setProjectBrowserDevtoolsMcp(projectId, nextEnabled);
      if (res.ok) {
        onSession(res.session);
      } else {
        if (res.session) onSession(res.session);
        onToast(res.error || t('启动失败，请稍后重试'));
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setDevtoolsBusy(false);
    }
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
      ? isAttached
        ? t('人工接管中 · 已附着 Chrome')
        : t('人工接管中 · 暂停 Agent 写操作')
      : session.status === 'running'
        ? isAttached
          ? t('运行中 · 已附着外部 Chrome')
          : session.mode === 'headed'
            ? t('运行中 · 有头模式')
            : t('运行中 · 无头模式')
        : t('已关闭 · 零 Token 占用');

  const rowStatusText = busy || downloading
    ? t('启动中...')
    : isRunning
      ? isAttached
        ? t('已附着')
        : t('运行中')
      : session?.status === 'closed' && session.lastError
        ? t('启动失败')
        : t('未运行');

  const rowTitle = isAttached && session?.cdpUrl
    ? `${statusText} · ${session.cdpUrl}`
    : session?.status === 'closed' && session.lastError
      ? `${t('启动失败')} · ${session.lastError}`
      : statusText;

  const devtoolsEnabled = session?.devtoolsMcpEnabled ?? false;
  const devtoolsStatus = session?.devtoolsMcpStatus ?? 'off';
  const devtoolsError = session?.devtoolsMcpError ?? null;

  const popStyle: CSSProperties | undefined =
    useFixedPop && fixedPos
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
    <div
      ref={wrapRef}
      className={`browser-capsule ${open ? 'is-open' : ''} ${isSidebar ? 'is-sidebar' : ''} ${isRow ? 'is-row' : ''}`}
    >
      {isRow ? (
        <div
          className={`rp-tool-row browser-row-trigger ${busy || downloading ? 'is-busy' : ''} ${open ? 'is-open' : ''}`}
          title={rowTitle}
          role="button"
          tabIndex={0}
          aria-expanded={open}
          aria-label={t('打开浏览器控制面板')}
          onClick={() => setOpen((v) => !v)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              setOpen((v) => !v);
            }
          }}
        >
          <span className="rp-tool-info">
            <span
              className={`rp-tool-dot ${isRunning ? 'is-on' : ''} ${isAttached && isRunning ? 'is-attached' : ''} ${session?.status === 'takeover' ? 'is-takeover' : ''}`}
              aria-hidden="true"
            />
            <span className="rp-tool-text">
              <span className="rp-tool-name">{t('Chrome 浏览器')}</span>
              <span className={`rp-tool-state ${isRunning ? 'is-on' : ''}`}>{rowStatusText}</span>
            </span>
          </span>
          <span className="browser-row-controls">
            <span className="browser-row-chevron" aria-hidden="true">{open ? '▴' : '▾'}</span>
            <label
              className={`switch rp-tool-toggle ${isRunning ? 'is-on' : 'is-off'}`}
              title={isAttached && isRunning ? t('仅断开 CDP，不关闭你的 Chrome') : undefined}
              onClick={(e) => e.stopPropagation()}
            >
              <input
                type="checkbox"
                role="switch"
                aria-checked={isRunning}
                aria-label={t('Chrome 浏览器')}
                checked={isRunning}
                disabled={busy}
                onChange={handleQuickToggle}
              />
              <span className="slider" />
            </label>
          </span>
        </div>
      ) : (
        <button
          type="button"
          className={`browser-pill browser-pill-${pill.cls} ${busy || downloading ? 'is-busy' : ''}`}
          title={rowTitle}
          aria-label={statusText}
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <span className={`browser-pill-dot ${downloading ? 'is-busy' : ''}`} aria-hidden="true" />
          <span className="browser-pill-label">{pillLabel}</span>
        </button>
      )}

      {open && (!useFixedPop || fixedPos) && (
        <div className="browser-pop" role="dialog" aria-label={t('浏览器控制（Chrome）')} style={popStyle}>
          <div className="browser-pop-head">
            <span className="browser-pop-status">{statusText}</span>
            {isAttached && isRunning && session?.cdpUrl ? (
              <span className="browser-pop-path browser-pop-url mono" title={session.cdpUrl}>
                {session.cdpUrl}
              </span>
            ) : chrome?.executablePath ? (
              <span className="browser-pop-path mono" title={chrome.executablePath}>
                {chrome.executablePath}
              </span>
            ) : null}
          </div>

          {downloading ? (
            <div className="browser-pop-note">{t('正在下载 Chromium...')}</div>
          ) : !session ? (
            <div className="browser-pop-note">{t('正在检测本机 Chrome...')}</div>
          ) : session.status === 'closed' ? (
            <>
              {chrome?.found ? (
                <button
                  type="button"
                  className="browser-act browser-act-wide browser-act-primary"
                  disabled={busy}
                  onClick={() => void handleStart('headed')}
                >
                  <span className="browser-act-label">{t('启动独立 Chrome')}</span>
                  <span className="browser-act-sub">{t('隔离 profile · 有头模式')}</span>
                </button>
              ) : (
                <>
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
              )}

              <button
                type="button"
                className={`browser-act browser-act-wide ${attachExpanded ? 'is-expanded' : ''}`}
                aria-expanded={attachExpanded}
                disabled={busy}
                onClick={() => {
                  setAttachExpanded((v) => !v);
                  setAttachError(null);
                  setAttachHint(null);
                }}
              >
                <span className="browser-act-row">
                  <span className="browser-act-label">{t('连接已有 Chrome')}</span>
                  <span className="browser-act-chevron" aria-hidden="true">{attachExpanded ? '▴' : '▾'}</span>
                </span>
                <span className="browser-act-sub">{t('自动发现或输入本地 CDP 地址')}</span>
              </button>

              {attachExpanded && (
                <div className="browser-attach-panel">
                  <button
                    type="button"
                    className="btn btn-sm browser-attach-auto"
                    disabled={busy || discovering}
                    onClick={() => void handleAutoAttach()}
                  >
                    {discovering ? t('正在发现本机 Chrome...') : t('自动发现本机 Chrome')}
                  </button>
                  <div className="browser-attach-row">
                    <input
                      type="text"
                      className="browser-attach-input mono"
                      value={cdpUrlInput}
                      placeholder="http://127.0.0.1:9222"
                      aria-label={t('本地 CDP 地址')}
                      spellCheck={false}
                      onChange={(e) => {
                        setCdpUrlInput(e.target.value);
                        if (attachError) setAttachError(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          void handleManualAttach();
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="btn btn-primary btn-sm browser-attach-submit"
                      disabled={busy || !cdpUrlInput.trim()}
                      onClick={() => void handleManualAttach()}
                    >
                      {t('连接')}
                    </button>
                  </div>
                  {attachHint && <div className="browser-attach-hint">{attachHint}</div>}
                  {attachError && <div className="browser-pop-error">{attachError}</div>}
                </div>
              )}
            </>
          ) : isAttached ? (
            <>
              {session.status === 'running' ? (
                <button
                  type="button"
                  className="browser-act browser-act-wide"
                  disabled={busy}
                  onClick={() => void handleTakeover()}
                >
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
                className="browser-act browser-act-wide"
                disabled={busy}
                onClick={() => void handleStopOrDisconnect()}
              >
                <span className="browser-act-label">{t('断开连接')}</span>
                <span className="browser-act-sub">{t('仅断开 CDP，不关闭你的 Chrome')}</span>
              </button>
            </>
          ) : isHeadlessRunning ? (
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
                onClick={() => void handleStopOrDisconnect()}
              >
                <span className="browser-act-label">{t('关闭浏览器')}</span>
                <span className="browser-act-sub">{t('回收进程')}</span>
              </button>
            </div>
          ) : (
            <>
              {session.status === 'running' ? (
                <button
                  type="button"
                  className="browser-act browser-act-wide"
                  disabled={busy}
                  onClick={() => void handleTakeover()}
                >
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
                onClick={() => void handleStopOrDisconnect()}
              >
                <span className="browser-act-label">{t('关闭浏览器')}</span>
                <span className="browser-act-sub">{t('回收进程')}</span>
              </button>
            </>
          )}

          {session?.lastError && <div className="browser-pop-error">{session.lastError}</div>}

          {session && (
            <div className="browser-devtools-section">
              <div className="browser-devtools-row">
                <div className="browser-devtools-text">
                  <div className="browser-devtools-title-row">
                    <span className="browser-devtools-title">{t('DevTools 性能分析')}</span>
                    {devtoolsEnabled && (
                      <span
                        className={`browser-devtools-badge is-${devtoolsStatus}`}
                        title={devtoolsError ?? undefined}
                      >
                        {devtoolsStatus === 'ready' && (
                          <span className="browser-devtools-dot is-ready" aria-hidden="true" />
                        )}
                        {devtoolsStatus === 'error' && (
                          <span className="browser-devtools-dot is-error" aria-hidden="true" />
                        )}
                        {devtoolsStatus === 'ready'
                          ? t('已就绪')
                          : devtoolsStatus === 'error'
                            ? t('错误')
                            : t('待浏览器启动')}
                      </span>
                    )}
                  </div>
                  <span className="browser-devtools-sub">
                    {t('按需挂载 chrome-devtools-mcp（Performance / Lighthouse），关闭时零 Token 占用')}
                  </span>
                </div>
                <label className={`switch rp-tool-toggle ${devtoolsEnabled ? 'is-on' : 'is-off'}`}>
                  <input
                    type="checkbox"
                    role="switch"
                    aria-checked={devtoolsEnabled}
                    aria-label={t('DevTools 性能分析')}
                    checked={devtoolsEnabled}
                    disabled={devtoolsBusy}
                    onChange={(e) => void handleToggleDevtoolsMcp(e.target.checked)}
                  />
                  <span className="slider" />
                </label>
              </div>
              {devtoolsEnabled && devtoolsStatus === 'error' && devtoolsError && (
                <div className="browser-devtools-error-wrap">
                  <button
                    type="button"
                    className="browser-devtools-error-toggle"
                    onClick={() => setDevtoolsErrorExpanded((v) => !v)}
                  >
                    {devtoolsErrorExpanded ? t('收起详情') : t('查看详情')}
                  </button>
                  <div className={`browser-pop-error browser-devtools-error ${devtoolsErrorExpanded ? 'is-expanded' : ''}`}>
                    {devtoolsError}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
