import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  Notification,
  safeStorage,
  shell,
  Tray,
} from 'electron';
import { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertBackendReady,
  buildServerEnv,
  buildServerUrl,
  pickAvailablePort,
  parsePreferredPort,
  resolveBackendPaths,
  startServer,
  stopServerTree,
  waitForBootstrap,
  BOOTSTRAP_TIMEOUT_MS,
} from './server-runner.js';
import {
  DesktopNotifyPayload,
  QuickEntryRecordedKeyPayload,
  QuickEntryShortcutStatus,
  THEME_OVERLAY_COLORS,
} from './desktop-api.js';
import {
  createQuickEntryController,
  type QuickEntryController,
  type QuickEntryHandoffPayload,
} from './quick-entry.js';
import { getDefaultQuickEntryAccelerator } from './shortcut-prefs.js';
import { resolveRevealAction } from './reveal-path.js';
import { attachWindowReveal } from './window-reveal.js';
import {
  appendDesktopCrashLog,
  buildRecoveryDataUrl,
  createReloadBudget,
} from './window-recovery.js';
import {
  closeSplashWindow,
  createSplashWindow,
  focusSplashWindow,
} from './splash.js';
import {
  ensureWindowsNotificationIdentity,
  WINDOWS_APP_USER_MODEL_ID,
} from './notification-identity.js';
import {
  resolveDesktopDataDir,
  resolveDesktopMasterKey,
} from './secret-master-key.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// dist-electron -> apps/desktop -> apps -> repo root
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let quickEntry: QuickEntryController | null = null;
let serverChild: ChildProcess | null = null;
let serverPort = 0;
let serverUrl = '';
let isQuitting = false;
let wasMaximized = false;
let lastNormalBounds: Electron.Rectangle | null = null;

const isWindows = process.platform === 'win32';
const isMac = process.platform === 'darwin';

// Unify Electron's userData directory strictly before requestSingleInstanceLock()
// and whenReady() so gpu-process, utility, and renderer all share one
// --user-data-dir and keep existing SuperAgent/desktop state intact.
if (isWindows) {
  try {
    app.setPath('userData', path.join(app.getPath('appData'), 'SuperAgent', 'desktop'));
  } catch {
    /* non-fatal */
  }
}

/**
 * Shared baseline for the full-width window chrome bar: the 40px
 * `.app-chrome-bar` strip owns the drag region and the Windows
 * titleBarOverlay, and the L1 panels start below it — so the native
 * min/max/close controls never overlap a rounded panel corner.
 */
const TITLE_BAR_HEIGHT = 40;

/**
 * Windows overlay strip colours share THEME_OVERLAY_COLORS so the native
 * min/max/close controls blend seamlessly into `.app-chrome-bar`
 * (`--topbar-bg` / `--topbar-symbol` in apps/web tokens.css).
 */
const WINDOWS_TITLE_BAR_OVERLAY = {
  ...THEME_OVERLAY_COLORS.dark,
  height: TITLE_BAR_HEIGHT,
} as const;

function resolveIconPath(): string {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'icon.png');
  }
  return path.join(app.getAppPath(), 'build', 'icon.png');
}

/** Strict origin equality; unparseable URLs are never treated as same-origin. */
function isSameOrigin(url: string, base: string): boolean {
  try {
    return new URL(url).origin === new URL(base).origin;
  } catch {
    return false;
  }
}

function createWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1024,
    minHeight: 680,
    backgroundColor: THEME_OVERLAY_COLORS.dark.color,
    show: false, // wait for the reveal coordinator to avoid white-flash
    // Windows can suspend the first paint of a hidden frameless window, which
    // starves `ready-to-show`; paint eagerly and let attachWindowReveal decide
    // when the window is actually shown.
    paintWhenInitiallyHidden: true,
    title: 'Super Agent',
    icon:
      isWindows && !app.isPackaged
        ? path.join(app.getAppPath(), 'build', 'icon.ico')
        : resolveIconPath(),
    // macOS keeps the native traffic lights inset over our own chrome; Windows
    // keeps its frameless title bar with an overlay control strip on the right.
    titleBarStyle: isMac ? 'hiddenInset' : 'hidden',
    ...(isMac ? { trafficLightPosition: { x: 14, y: 12 } } : { autoHideMenuBar: true }),
    ...(isWindows ? { titleBarOverlay: { ...WINDOWS_TITLE_BAR_OVERLAY } } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.mjs'),
      contextIsolation: true,
      nodeIntegration: false,
      // ESM preloads require sandbox: false (nodeIntegration stays off).
      sandbox: false,
      spellcheck: false,
    },
  });

  // Reveal on whichever lifecycle signal arrives first (ready-to-show,
  // did-finish-load, did-fail-load or a hard timeout) — a hidden frameless
  // window on Windows does not reliably emit `ready-to-show`.
  attachWindowReveal(window, {
    // Main window is visible — drop the splash so it never covers it.
    onReveal: closeSplashWindow,
  });
  // Track maximize/bounds so hide→show round-trips can restore geometry.
  window.on('maximize', () => {
    wasMaximized = true;
  });
  window.on('unmaximize', () => {
    wasMaximized = false;
    lastNormalBounds = window.getBounds();
  });
  window.on('resize', () => {
    if (window.isMaximized()) return;
    wasMaximized = false;
    lastNormalBounds = window.getBounds();
  });
  window.on('move', () => {
    if (window.isMaximized()) return;
    lastNormalBounds = window.getBounds();
  });
  window.on('minimize', () => {
    wasMaximized = window.isMaximized();
    if (!wasMaximized) lastNormalBounds = window.getBounds();
  });
  window.on('close', (event) => {
    if (isQuitting) return;
    event.preventDefault();
    wasMaximized = window.isMaximized();
    if (!wasMaximized) lastNormalBounds = window.getBounds();
    window.hide();
  });
  const renderReloadBudget = createReloadBudget({ maxRetries: 2, windowMs: 30_000 });
  const failLoadBudget = createReloadBudget({ maxRetries: 2, windowMs: 30_000 });
  let pendingRetryTimer: ReturnType<typeof setTimeout> | null = null;

  const clearPendingRetry = (): void => {
    if (pendingRetryTimer !== null) {
      clearTimeout(pendingRetryTimer);
      pendingRetryTimer = null;
    }
  };

  const loadRecoveryPage = (title: string, message: string, detail?: string): void => {
    if (window.isDestroyed()) return;
    const dataUrl = buildRecoveryDataUrl({
      title,
      message,
      detail,
      targetUrl: serverUrl || undefined,
    });
    void window.loadURL(dataUrl);
  };

  window.on('closed', () => {
    clearPendingRetry();
    mainWindow = null;
  });
  window.webContents.on('render-process-gone', (_event, details) => {
    appendDesktopCrashLog(app.getPath('userData'), 'render-process-gone', details);
    if (isQuitting || details.reason === 'clean-exit' || window.isDestroyed()) return;
    clearPendingRetry();
    const budget = renderReloadBudget.consume();
    if (budget.allowed) {
      const currentUrl = window.webContents.getURL();
      if (serverUrl && (!currentUrl || currentUrl.startsWith('data:'))) {
        void window.loadURL(serverUrl);
      } else {
        window.webContents.reload();
      }
      return;
    }
    loadRecoveryPage(
      '页面渲染已中断',
      '页面在 30 秒内多次异常退出，已停止自动重试。',
      `reason=${details.reason}, exitCode=${details.exitCode}`,
    );
  });
  window.webContents.on(
    'did-fail-load',
    (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame || errorCode === -3 || isQuitting || window.isDestroyed()) return;
      if (validatedURL && validatedURL.startsWith('data:')) return;
      appendDesktopCrashLog(app.getPath('userData'), 'did-fail-load', {
        errorCode,
        errorDescription,
        validatedURL,
      });
      clearPendingRetry();
      const budget = failLoadBudget.consume();
      if (budget.allowed) {
        pendingRetryTimer = setTimeout(() => {
          pendingRetryTimer = null;
          if (!window.isDestroyed() && !isQuitting && serverUrl) {
            void window.loadURL(serverUrl);
          }
        }, 500);
        pendingRetryTimer.unref?.();
        return;
      }
      loadRecoveryPage(
        '页面加载失败',
        '无法连接到本地界面服务，请尝试重新加载。',
        `${errorDescription || '未知错误'} (code=${errorCode})`,
      );
    },
  );
  if (isWindows) {
    window.on('system-context-menu', (event) => {
      if (quickEntry?.isShortcutSuspended()) {
        event.preventDefault();
      }
    });
  }
  window.webContents.on('before-input-event', (event, input) => {
    if (!quickEntry?.isShortcutSuspended()) return;
    if (input.type !== 'keyDown' && input.type !== 'keyUp') return;
    event.preventDefault();
    const payload: QuickEntryRecordedKeyPayload = {
      type: input.type,
      key: input.key,
      code: input.code,
      ctrlKey: input.control,
      altKey: input.alt,
      shiftKey: input.shift,
      metaKey: input.meta,
      isComposing: input.isComposing,
    };
    window.webContents.send('desktop:quick-entry:record-key', payload);
  });
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://') || url.startsWith('https://')) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });
  window.webContents.on('will-navigate', (event, url) => {
    if (isSameOrigin(url, serverUrl)) return;
    event.preventDefault();
    if (url.startsWith('http://') || url.startsWith('https://')) {
      void shell.openExternal(url);
    }
  });
  return window;
}

function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    mainWindow = createWindow();
    if (serverUrl) void mainWindow.loadURL(serverUrl);
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  if (wasMaximized) {
    // Windows + titleBarStyle:'hidden' can drop the maximized state on hide/show.
    mainWindow.maximize();
  } else if (lastNormalBounds) {
    const current = mainWindow.getBounds();
    if (
      current.x !== lastNormalBounds.x ||
      current.y !== lastNormalBounds.y ||
      current.width !== lastNormalBounds.width ||
      current.height !== lastNormalBounds.height
    ) {
      mainWindow.setBounds(lastNormalBounds);
    }
  }
  mainWindow.focus();
  // Revealed by hand (tray/notification/second launch) — the splash must not
  // linger behind the main window.
  closeSplashWindow();
}

function sendToMainWindow(channel: string, payload?: unknown): void {
  const target = mainWindow;
  if (!target || target.isDestroyed()) return;
  const send = (): void => {
    if (!target.isDestroyed()) target.webContents.send(channel, payload);
  };
  if (target.webContents.isLoading()) {
    target.webContents.once('did-finish-load', send);
  } else {
    send();
  }
}

function onOpenPelicanInMain(payload: QuickEntryHandoffPayload): void {
  quickEntry?.hide();
  showMainWindow();
  sendToMainWindow('desktop:open-pelican', payload ?? {});
}

function createTray(): void {
  const icon = nativeImage.createFromPath(resolveIconPath());
  // macOS menu bar expects a compact ~18px glyph; the source icon is 256px
  // and would otherwise blow up the menu bar. Windows keeps the full image.
  tray = new Tray(isMac ? icon.resize({ width: 18, height: 18 }) : icon);
  tray.setToolTip('Super Agent');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      {
        label: '显示主窗口',
        click: showMainWindow,
      },
      {
        label: '快速唤起鹈鹕助理',
        click: () => quickEntry?.toggle(),
      },
      { type: 'separator' },
      {
        label: '退出 Super Agent',
        click: () => {
          isQuitting = true;
          app.quit();
        },
      },
    ]),
  );
  tray.on('double-click', showMainWindow);
}

function registerIpc(): void {
  ipcMain.handle('desktop:pick-directory', async (_event, defaultPath?: string) => {
    if (!mainWindow) return null;
    const result = await dialog.showOpenDialog(mainWindow, {
      defaultPath: defaultPath && defaultPath.trim() !== '' ? defaultPath : undefined,
      properties: ['openDirectory'],
    });
    return result.canceled ? null : (result.filePaths[0] ?? null);
  });

  ipcMain.handle('desktop:open-external', async (_event, url: string) => {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
      throw new Error(`refusing to open non-http(s) url: ${url}`);
    }
    await shell.openExternal(url);
  });

  // Open an existing directory directly in Finder/Explorer; for files (or
  // missing paths falling back to a parent directory) ONLY use
  // `showItemInFolder` so executables/scripts are never launched.
  ipcMain.handle('desktop:reveal-in-folder', async (_event, filePath: string) => {
    const resolved = resolveRevealAction(filePath);
    if (!resolved) return false;
    try {
      if (resolved.action === 'open-dir') {
        const err = await shell.openPath(resolved.target);
        if (err === '') return true;
        // Fallback when OS refuses to open the directory directly.
        shell.showItemInFolder(resolved.target);
        return true;
      }
      shell.showItemInFolder(resolved.target);
      return true;
    } catch {
      return false;
    }
  });

  ipcMain.on('desktop:notify', (_event, payload: DesktopNotifyPayload) => {
    // Only surface an OS notification when the window is not front-and-center.
    if (
      mainWindow &&
      !mainWindow.isDestroyed() &&
      mainWindow.isVisible() &&
      mainWindow.isFocused()
    ) {
      return;
    }
    const title = typeof payload?.title === 'string' ? payload.title : 'Super Agent';
    const body = typeof payload?.body === 'string' ? payload.body : '';
    const notificationIcon = nativeImage.createFromPath(resolveIconPath());
    const notification = new Notification({
      title,
      body,
      silent: false,
      ...(notificationIcon.isEmpty() ? {} : { icon: notificationIcon }),
    });
    notification.on('click', showMainWindow);
    notification.show();
  });

  ipcMain.on('desktop:set-theme', (_event, theme: 'dark' | 'light') => {
    quickEntry?.setTheme(theme === 'light' ? 'light' : 'dark');
    // Dark keeps the same surface-0 overlay as window creation; height is
    // re-asserted so a theme sync can never shrink the strip back below the
    // 40px chrome-bar baseline.
    const overlay = theme === 'light' ? THEME_OVERLAY_COLORS.light : WINDOWS_TITLE_BAR_OVERLAY;
    if (isWindows && mainWindow && !mainWindow.isDestroyed()) {
      try {
        mainWindow.setTitleBarOverlay({
          color: overlay.color,
          symbolColor: overlay.symbolColor,
          height: TITLE_BAR_HEIGHT,
        });
      } catch {
        // titleBarOverlay unsupported in the current window state — ignore
      }
    }
  });

  ipcMain.handle('desktop:get-server-url', () => serverUrl);

  ipcMain.handle('desktop:quick-entry:get-shortcut', (): QuickEntryShortcutStatus => {
    if (quickEntry) return quickEntry.getStatus();
    return {
      enabled: false,
      accelerator: getDefaultQuickEntryAccelerator(),
      registered: false,
      error: null,
    };
  });

  ipcMain.handle(
    'desktop:quick-entry:set-shortcut',
    (_event, patch: { enabled?: boolean; accelerator?: string }): QuickEntryShortcutStatus => {
      if (!quickEntry) {
        return {
          enabled: false,
          accelerator: getDefaultQuickEntryAccelerator(),
          registered: false,
          error: null,
        };
      }
      return quickEntry.updateShortcut(patch ?? {});
    },
  );

  ipcMain.handle('desktop:quick-entry:reset-shortcut', (): QuickEntryShortcutStatus => {
    if (quickEntry) return quickEntry.resetShortcut();
    return {
      enabled: false,
      accelerator: getDefaultQuickEntryAccelerator(),
      registered: false,
      error: null,
    };
  });

  ipcMain.handle(
    'desktop:quick-entry:set-shortcut-suspended',
    (_event, suspended: boolean): { ok: boolean } => {
      if (!quickEntry || typeof suspended !== 'boolean') return { ok: false };
      quickEntry.setShortcutSuspended(suspended);
      return { ok: true };
    },
  );

  ipcMain.handle('desktop:quick-entry:toggle', () => {
    quickEntry?.toggle();
  });

  ipcMain.handle(
    'desktop:quick-entry:open-in-main',
    (_event, payload?: QuickEntryHandoffPayload) => {
      quickEntry?.openInMain(payload);
    },
  );

  ipcMain.on('desktop:quick-entry:hide', () => {
    quickEntry?.hide();
  });

  ipcMain.on('desktop:quick-entry:resize', (_event, height: number) => {
    if (typeof height === 'number') quickEntry?.resize(height);
  });
}

async function startBackend(): Promise<string> {
  const paths = resolveBackendPaths({
    packaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    repoRoot: REPO_ROOT,
  });
  assertBackendReady(paths);

  const preferredPort = parsePreferredPort(process.env.SUPER_AGENT_DESKTOP_PORT);
  const port = await pickAvailablePort(preferredPort);
  serverPort = port;
  serverUrl = buildServerUrl(port);

  // Seal/read the backend master key with OS-level safeStorage and hand it to
  // the child only through the environment; never log its value.
  const masterKey = resolveDesktopMasterKey({
    dataDir: resolveDesktopDataDir(),
    safeStorage,
    warn: (message) => console.warn(`[desktop] master key: ${message}`),
  });

  serverChild = startServer({
    paths,
    port,
    env: buildServerEnv(port, masterKey),
    stdio: app.isPackaged ? 'ignore' : 'inherit',
  });
  serverChild.on('exit', (code) => {
    console.warn(`[desktop] backend exited (code=${code ?? 'signal'})`);
    serverChild = null;
  });
  return serverUrl;
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    // Main window already exists: surface it directly, otherwise route a
    // second launch at the splash so the user sees the app is starting up.
    if (mainWindow && !mainWindow.isDestroyed()) {
      showMainWindow();
      return;
    }
    if (!focusSplashWindow()) showMainWindow();
  });

  app.on('child-process-gone', (_event, details) => {
    appendDesktopCrashLog(app.getPath('userData'), 'child-process-gone', details);
    if (
      !isQuitting &&
      details.reason !== 'clean-exit' &&
      details.type === 'GPU' &&
      mainWindow &&
      !mainWindow.isDestroyed()
    ) {
      mainWindow.webContents.invalidate();
    }
  });

  app.whenReady().then(async () => {
    // Remove the redundant default menu bar on Windows/Linux so Alt and
    // Alt+<key> shortcuts (e.g. Alt+Space, Alt+Q) are never swallowed as menu
    // mnemonics by the OS/Electron shell.
    if (!isMac) {
      Menu.setApplicationMenu(null);
    }
    app.setAppUserModelId(WINDOWS_APP_USER_MODEL_ID);
    if (isWindows && app.isPackaged) {
      ensureWindowsNotificationIdentity({
        platform: process.platform,
        execPath: process.execPath,
        appDataDir: app.getPath('appData'),
        isPackaged: app.isPackaged,
        resourcesPath: process.resourcesPath,
        appPath: app.getAppPath(),
        exists: (filePath) => fs.existsSync(filePath),
        mkdirSync: (dirPath, options) => fs.mkdirSync(dirPath, options),
        readShortcutLink: (shortcutPath) => shell.readShortcutLink(shortcutPath),
        writeShortcutLink: (shortcutPath, operation, details) =>
          shell.writeShortcutLink(shortcutPath, operation, details),
        setAppUserModelId: (id) => app.setAppUserModelId(id),
        warn: (message) => console.warn(`[notification-identity] ${message}`),
      });
    }
    quickEntry = createQuickEntryController({
      getServerUrl: () => serverUrl,
      getUserDataDir: () => app.getPath('userData'),
      preloadPath: path.join(__dirname, 'preload.mjs'),
      isQuitting: () => isQuitting,
      isSameOrigin,
      onOpenPelicanInMain,
    });

    registerIpc();

    // Show the branded splash immediately, before the backend has a chance
    // to boot, so startup never looks like a dead desktop.
    createSplashWindow();

    try {
      await startBackend();
      await waitForBootstrap(serverUrl, { timeoutMs: BOOTSTRAP_TIMEOUT_MS });
    } catch (error) {
      // Never let the splash cover the error dialog.
      closeSplashWindow();
      dialog.showErrorBox(
        'Super Agent 启动失败',
        `后端服务未能就绪（25s 超时）。\n\n${String(error)}\n\n请关闭后重新启动 Super Agent。`,
      );
      app.quit();
      return;
    }

    mainWindow = createWindow();
    void mainWindow.loadURL(serverUrl);
    createTray();
    quickEntry?.init();
  });

  app.on('before-quit', () => {
    isQuitting = true;
    quickEntry?.dispose();
    if (serverChild) {
      stopServerTree(serverChild);
      serverChild = null;
    }
  });

  // Closing the window hides it to the tray instead of quitting; quitting
  // happens only through the tray menu, so keep the app alive here.
  app.on('window-all-closed', () => {
    if (isQuitting) app.quit();
  });

  app.on('activate', () => {
    if (!mainWindow) showMainWindow();
  });
}
