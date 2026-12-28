import { BrowserWindow, globalShortcut, screen, shell } from 'electron';
import path from 'node:path';
import type {
  QuickEntryOpenPelicanPayload,
  QuickEntryShortcutStatus,
} from './desktop-api.js';
import {
  clearQuickEntryPrefs,
  computeQuickEntryBounds,
  getDefaultQuickEntryAccelerator,
  loadQuickEntryPrefs,
  normalizeQuickEntryAccelerator,
  saveQuickEntryPrefs,
  type QuickEntryShortcutPrefs,
} from './shortcut-prefs.js';

export interface QuickEntryShortcutPatch {
  enabled?: boolean;
  accelerator?: string;
}

export interface QuickEntryHandoffPayload extends QuickEntryOpenPelicanPayload {
  text?: string;
}

export interface QuickEntryControllerDeps {
  getServerUrl: () => string;
  getUserDataDir: () => string;
  preloadPath: string;
  isQuitting: () => boolean;
  isSameOrigin: (url: string, base: string) => boolean;
  onOpenPelicanInMain: (payload: QuickEntryHandoffPayload) => void;
}

export interface QuickEntryController {
  init(): void;
  dispose(): void;
  show(): void;
  hide(): void;
  toggle(): void;
  resize(height: number): void;
  setTheme(theme: 'dark' | 'light'): void;
  getStatus(): QuickEntryShortcutStatus;
  updateShortcut(patch: QuickEntryShortcutPatch): QuickEntryShortcutStatus;
  setShortcutSuspended(suspended: boolean): void;
  isShortcutSuspended(): boolean;
  resetShortcut(): QuickEntryShortcutStatus;
  openInMain(payload?: QuickEntryHandoffPayload): void;
}

const QUICK_ENTRY_CONFIG_FILE = 'quick-entry.json';
const QUICK_ENTRY_DEFAULT_HEIGHT = 76;
const QUICK_ENTRY_MIN_HEIGHT = 64;
const QUICK_ENTRY_MAX_HEIGHT = 560;
const QUICK_ENTRY_BLUR_GUARD_MS = 200;
const SHORTCUT_CONFLICT_ERROR = '快捷键已被系统保留或被其他应用占用，请更换组合键';

function isHttpOrHttpsUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function sanitizeOpenPelicanPayload(
  payload?: QuickEntryHandoffPayload | null,
): QuickEntryHandoffPayload {
  if (!payload || typeof payload !== 'object') return {};
  const sanitized: QuickEntryHandoffPayload = {};
  if (typeof payload.draft === 'string') sanitized.draft = payload.draft;
  if (typeof payload.text === 'string') sanitized.text = payload.text;
  return sanitized;
}

export function createQuickEntryController(
  deps: QuickEntryControllerDeps,
): QuickEntryController {
  let quickEntryWindow: BrowserWindow | null = null;
  let lastShownAt = 0;
  let configLoaded = false;
  let prefs: QuickEntryShortcutPrefs = {
    enabled: true,
    accelerator: getDefaultQuickEntryAccelerator(),
  };
  let ownedAccelerator: string | null = null;
  let registered = false;
  let shortcutSuspended = false;
  let lastError: string | null = null;

  const configPath = (): string =>
    path.join(deps.getUserDataDir(), QUICK_ENTRY_CONFIG_FILE);

  const ensureConfigLoaded = (): void => {
    if (configLoaded) return;
    prefs = loadQuickEntryPrefs(configPath());
    configLoaded = true;
  };

  const unregisterOwnedShortcut = (): void => {
    const accelerator = ownedAccelerator;
    ownedAccelerator = null;
    registered = false;
    if (!accelerator) return;
    try {
      globalShortcut.unregister(accelerator);
    } catch {
      // Ignore teardown failures for shortcuts we no longer own.
    }
  };

  const tryRegisterShortcut = (accelerator: string): boolean => {
    try {
      return globalShortcut.register(accelerator, toggle);
    } catch {
      return false;
    }
  };

  function ensureWindow(): BrowserWindow | null {
    if (quickEntryWindow && !quickEntryWindow.isDestroyed()) {
      return quickEntryWindow;
    }
    const serverUrl = deps.getServerUrl();
    if (!serverUrl) return null;

    let targetUrl: URL;
    try {
      targetUrl = new URL(serverUrl);
    } catch {
      return null;
    }

    const win = new BrowserWindow({
      width: 640,
      height: QUICK_ENTRY_DEFAULT_HEIGHT,
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      hasShadow: false,
      roundedCorners: false,
      resizable: false,
      movable: true,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      paintWhenInitiallyHidden: true,
      webPreferences: {
        preload: deps.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        spellcheck: false,
      },
    });
    quickEntryWindow = win;

    win.on('close', (event) => {
      if (deps.isQuitting()) return;
      event.preventDefault();
      win.hide();
    });
    win.on('blur', () => {
      if (win.isDestroyed()) return;
      if (Date.now() - lastShownAt < QUICK_ENTRY_BLUR_GUARD_MS) return;
      win.hide();
    });
    win.on('closed', () => {
      if (quickEntryWindow === win) quickEntryWindow = null;
    });

    win.webContents.setWindowOpenHandler(({ url }) => {
      if (isHttpOrHttpsUrl(url)) {
        void shell.openExternal(url);
      }
      return { action: 'deny' };
    });
    win.webContents.on('will-navigate', (event, url) => {
      if (deps.isSameOrigin(url, serverUrl)) return;
      event.preventDefault();
      if (isHttpOrHttpsUrl(url)) {
        void shell.openExternal(url);
      }
    });

    targetUrl.searchParams.set('mode', 'quick-entry');
    void win.loadURL(targetUrl.toString());
    return win;
  }
  function show(): void {
    if (deps.isQuitting()) return;
    const win = ensureWindow();
    if (!win || win.isDestroyed()) return;

    const cursorPoint = screen.getCursorScreenPoint();
    const display = screen.getDisplayNearestPoint(cursorPoint);
    const currentHeight = win.getBounds().height || QUICK_ENTRY_DEFAULT_HEIGHT;
    const bounds = computeQuickEntryBounds(display.workArea, currentHeight, {
      minHeight: QUICK_ENTRY_MIN_HEIGHT,
      maxHeight: QUICK_ENTRY_MAX_HEIGHT,
    });
    win.setBounds(bounds);

    try {
      win.setAlwaysOnTop(true, 'floating');
    } catch {
      try {
        win.setAlwaysOnTop(true);
      } catch {
        // Ignore platforms that reject always-on-top levels.
      }
    }

    lastShownAt = Date.now();
    win.show();
    win.focus();

    const notifyShown = (): void => {
      if (win.isDestroyed()) return;
      win.webContents.send('desktop:quick-entry:shown');
    };
    if (win.webContents.isLoading()) {
      win.webContents.once('did-finish-load', notifyShown);
    } else {
      notifyShown();
    }
  }

  function hide(): void {
    if (!quickEntryWindow || quickEntryWindow.isDestroyed()) return;
    quickEntryWindow.hide();
  }

  function toggle(): void {
    if (
      quickEntryWindow &&
      !quickEntryWindow.isDestroyed() &&
      quickEntryWindow.isVisible() &&
      quickEntryWindow.isFocused()
    ) {
      hide();
      return;
    }
    show();
  }

  function resize(height: number): void {
    if (typeof height !== 'number' || !Number.isFinite(height)) return;
    const win = quickEntryWindow;
    if (!win || win.isDestroyed()) return;
    const current = win.getBounds();
    const workArea = screen.getDisplayMatching(current).workArea;
    const maxHeight = Math.min(
      QUICK_ENTRY_MAX_HEIGHT,
      Math.max(QUICK_ENTRY_MIN_HEIGHT, workArea.height),
    );
    const nextHeight = Math.max(
      QUICK_ENTRY_MIN_HEIGHT,
      Math.min(Math.round(height), maxHeight),
    );
    const bottomLimit = workArea.y + workArea.height;
    let y = current.y;
    if (y + nextHeight > bottomLimit) {
      y = bottomLimit - nextHeight;
    }
    if (y < workArea.y) {
      y = workArea.y;
    }
    win.setBounds({
      x: current.x,
      y,
      width: current.width,
      height: nextHeight,
    });
  }

  function setTheme(_theme: 'dark' | 'light'): void {
    // Quick Entry stays transparent; the renderer card owns the theme surface.
  }
  function getStatus(): QuickEntryShortcutStatus {
    return {
      enabled: prefs.enabled,
      accelerator: prefs.accelerator,
      registered: prefs.enabled && registered,
      error: lastError,
    };
  }

  function persistPrefs(next: QuickEntryShortcutPrefs): void {
    try {
      saveQuickEntryPrefs(configPath(), next);
    } catch {
      // Preference persistence is best-effort; in-memory state stays valid.
    }
  }

  function updateShortcut(patch: QuickEntryShortcutPatch): QuickEntryShortcutStatus {
    ensureConfigLoaded();
    const wasSuspended = shortcutSuspended;
    shortcutSuspended = false;
    const previousPrefs: QuickEntryShortcutPrefs = { ...prefs };

    const nextEnabled =
      typeof patch?.enabled === 'boolean' ? patch.enabled : previousPrefs.enabled;
    let nextAccelerator = previousPrefs.accelerator;

    if (patch && patch.accelerator !== undefined) {
      const normalized = normalizeQuickEntryAccelerator(patch.accelerator);
      if (!normalized.ok) {
        if (wasSuspended && previousPrefs.enabled && !registered) {
          if (tryRegisterShortcut(previousPrefs.accelerator)) {
            registered = true;
            ownedAccelerator = previousPrefs.accelerator;
          }
        }
        return {
          enabled: previousPrefs.enabled,
          accelerator: previousPrefs.accelerator,
          registered: previousPrefs.enabled && registered,
          error: normalized.error,
        };
      }
      nextAccelerator = normalized.value;
    }

    if (!nextEnabled) {
      unregisterOwnedShortcut();
      prefs = { enabled: false, accelerator: nextAccelerator };
      lastError = null;
      persistPrefs(prefs);
      return {
        enabled: false,
        accelerator: prefs.accelerator,
        registered: false,
        error: null,
      };
    }

    if (registered && ownedAccelerator === nextAccelerator) {
      prefs = { enabled: true, accelerator: nextAccelerator };
      lastError = null;
      persistPrefs(prefs);
      return getStatus();
    }

    // Only unregister the accelerator this controller previously registered.
    unregisterOwnedShortcut();

    if (tryRegisterShortcut(nextAccelerator)) {
      registered = true;
      ownedAccelerator = nextAccelerator;
      prefs = { enabled: true, accelerator: nextAccelerator };
      lastError = null;
      persistPrefs(prefs);
      return getStatus();
    }

    // Registration failed: try to restore the previously working shortcut and
    // keep the last valid saved configuration untouched.
    if (previousPrefs.enabled) {
      if (tryRegisterShortcut(previousPrefs.accelerator)) {
        registered = true;
        ownedAccelerator = previousPrefs.accelerator;
      }
    }
    prefs = previousPrefs;
    lastError = SHORTCUT_CONFLICT_ERROR;
    return {
      enabled: previousPrefs.enabled,
      accelerator: previousPrefs.accelerator,
      registered: previousPrefs.enabled && registered,
      error: SHORTCUT_CONFLICT_ERROR,
    };
  }

  function setShortcutSuspended(suspended: boolean): void {
    ensureConfigLoaded();
    if (suspended) {
      shortcutSuspended = true;
      unregisterOwnedShortcut();
      return;
    }

    shortcutSuspended = false;
    if (!prefs.enabled || !prefs.accelerator || registered) return;

    if (tryRegisterShortcut(prefs.accelerator)) {
      registered = true;
      ownedAccelerator = prefs.accelerator;
      lastError = null;
    } else {
      registered = false;
      ownedAccelerator = null;
      lastError = SHORTCUT_CONFLICT_ERROR;
    }
  }

  function isShortcutSuspended(): boolean {
    return shortcutSuspended;
  }

  function resetShortcut(): QuickEntryShortcutStatus {
    ensureConfigLoaded();
    shortcutSuspended = false;
    unregisterOwnedShortcut();
    clearQuickEntryPrefs(configPath());
    prefs = {
      enabled: true,
      accelerator: getDefaultQuickEntryAccelerator(),
    };
    lastError = null;

    if (tryRegisterShortcut(prefs.accelerator)) {
      registered = true;
      ownedAccelerator = prefs.accelerator;
    } else {
      registered = false;
      ownedAccelerator = null;
      lastError = SHORTCUT_CONFLICT_ERROR;
    }

    return getStatus();
  }

  function init(): void {
    ensureConfigLoaded();
    unregisterOwnedShortcut();
    lastError = null;

    if (prefs.enabled && !shortcutSuspended) {
      if (tryRegisterShortcut(prefs.accelerator)) {
        registered = true;
        ownedAccelerator = prefs.accelerator;
      } else {
        registered = false;
        ownedAccelerator = null;
        lastError = SHORTCUT_CONFLICT_ERROR;
      }
    }

    if (deps.getServerUrl()) {
      ensureWindow();
    }
  }

  function dispose(): void {
    unregisterOwnedShortcut();
    const win = quickEntryWindow;
    quickEntryWindow = null;
    if (win && !win.isDestroyed()) {
      try {
        win.destroy();
      } catch {
        // Window already torn down.
      }
    }
  }

  function openInMain(payload?: QuickEntryHandoffPayload): void {
    hide();
    deps.onOpenPelicanInMain(sanitizeOpenPelicanPayload(payload));
  }

  return {
    init,
    dispose,
    show,
    hide,
    toggle,
    resize,
    setTheme,
    getStatus,
    updateShortcut,
    setShortcutSuspended,
    isShortcutSuspended,
    resetShortcut,
    openInMain,
  };
}
