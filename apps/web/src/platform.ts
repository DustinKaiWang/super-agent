export interface NotifyPayload {
  title: string;
  body: string;
  tag?: string;
  onClick?: () => void;
}

export interface QuickEntryShortcutStatus {
  enabled: boolean;
  accelerator: string;
  registered: boolean;
  error?: string | null;
}

export interface QuickEntryOpenPelicanPayload {
  draft?: string;
}

export interface QuickEntryRecordedKeyPayload {
  type: 'keyDown' | 'keyUp';
  key: string;
  code: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
  isComposing?: boolean;
}

/** Theme kind mirrored to the native Electron window controls. */
export type PlatformTheme = 'dark' | 'light';

/**
 * IPC bridge exposed by the desktop Preload script onto `window.superAgentDesktop`.
 * Present only inside the Electron shell; undefined in a plain browser.
 */
export interface SuperAgentDesktopApi {
  readonly isDesktop: true;
  readonly platform: string; // 'win32' | 'darwin' | 'linux'
  pickDirectory(defaultPath?: string): Promise<string | null>;
  openExternal(url: string): Promise<void>;
  revealInFolder(filePath: string): Promise<boolean>;
  notify(payload: { title: string; body: string; tag?: string }): void;
  setTheme(theme: PlatformTheme): void;
  getServerUrl(): Promise<string>;
  getQuickEntryShortcut(): Promise<QuickEntryShortcutStatus>;
  setQuickEntryShortcut(patch: {
    enabled?: boolean;
    accelerator?: string;
  }): Promise<QuickEntryShortcutStatus>;
  /** Restore the platform default shortcut; registered best-effort like set. */
  resetQuickEntryShortcut(): Promise<QuickEntryShortcutStatus>;
  /**
   * Temporarily release the globally registered quick-entry shortcut so the
   * renderer can record a new combination (optional: older preload builds
   * predate this channel).
   */
  setQuickEntryShortcutSuspended?: (suspended: boolean) => Promise<{ ok: boolean }>;
  /** Subscribe to key events captured in the main process while recording a shortcut. */
  onQuickEntryRecordKey?: (
    listener: (payload: QuickEntryRecordedKeyPayload) => void,
  ) => () => void;
  toggleQuickEntry(): Promise<void>;
  hideQuickEntry(): void;
  resizeQuickEntry(height: number): void;
  openPelicanInMain(payload?: QuickEntryOpenPelicanPayload): Promise<void>;
  onQuickEntryShow(listener: () => void): () => void;
  onOpenPelicanFromQuickEntry(listener: (payload: QuickEntryOpenPelicanPayload) => void): () => void;
}

declare global {
  interface Window {
    superAgentDesktop?: SuperAgentDesktopApi;
  }
}

export interface PlatformBridge {
  isDesktop: boolean;
  /** Native OS platform when running in the desktop shell, otherwise null. */
  desktopPlatform: string | null;
  getNotificationPermission(): NotificationPermission | 'unsupported';
  requestNotificationPermission(): Promise<NotificationPermission | 'unsupported'>;
  notify(payload: NotifyPayload): void;
  /** Native folder picker; resolves to the chosen path or null (browser / cancel). */
  pickDirectory(defaultPath?: string): Promise<string | null>;
  /** Open a URL in the OS default browser (desktop) or a new tab (web). */
  openExternal(url: string): Promise<void>;
  /**
   * Reveal a local file in the OS file manager (desktop). In a plain browser
   * there is no filesystem access, so this gracefully copies the path to the
   * clipboard and reports success only when the copy worked.
   */
  revealInFolder(filePath: string): Promise<boolean>;
  /** Sync the native window title-bar colours with the active web theme. */
  setTheme(theme: PlatformTheme): void;
  /** Read the global quick-entry shortcut state; null outside the desktop shell. */
  getQuickEntryShortcut(): Promise<QuickEntryShortcutStatus | null>;
  /** Persist a quick-entry toggle or accelerator; null outside the desktop shell. */
  setQuickEntryShortcut(patch: {
    enabled?: boolean;
    accelerator?: string;
  }): Promise<QuickEntryShortcutStatus | null>;
  /**
   * Restore the platform default quick-entry shortcut. Null outside the desktop
   * shell, and on older desktop builds that predate the reset IPC.
   */
  resetQuickEntryShortcut(): Promise<QuickEntryShortcutStatus | null>;
  /** Show or hide the quick-entry window (desktop only; no-op in browsers). */
  toggleQuickEntry(): Promise<void>;
  /** Hide the quick-entry window (desktop only; no-op in browsers). */
  hideQuickEntry(): void;
  /** Resize the quick-entry window (desktop only; no-op in browsers). */
  resizeQuickEntry(height: number): void;
  /** Hand the quick-entry draft to the main window (desktop only; no-op in browsers). */
  openPelicanInMain(payload?: QuickEntryOpenPelicanPayload): Promise<void>;
  /** Subscribe to quick-entry show events; returns an unsubscribe function. */
  onQuickEntryShow(listener: () => void): () => void;
  /** Subscribe to quick-entry handoff events; returns an unsubscribe function. */
  onOpenPelicanFromQuickEntry(
    listener: (payload: QuickEntryOpenPelicanPayload) => void,
  ): () => void;
}

function detectDesktopApi(): SuperAgentDesktopApi | null {
  if (typeof window === 'undefined') return null;
  const candidate = window.superAgentDesktop;
  return candidate && candidate.isDesktop ? candidate : null;
}

function hasLegacyTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

class WebPlatformBridge implements PlatformBridge {
  private readonly desktop = detectDesktopApi();
  readonly isDesktop = this.desktop !== null || hasLegacyTauri();
  readonly desktopPlatform: string | null = this.desktop?.platform ?? null;

  getNotificationPermission(): NotificationPermission | 'unsupported' {
    // The desktop shell owns native OS notifications; permission is always granted.
    if (this.desktop) return 'granted';
    if (typeof Notification === 'undefined') return 'unsupported';
    return Notification.permission;
  }

  async requestNotificationPermission(): Promise<NotificationPermission | 'unsupported'> {
    if (this.desktop) return 'granted';
    if (typeof Notification === 'undefined') return 'unsupported';
    return Notification.requestPermission();
  }

  notify(payload: NotifyPayload): void {
    // Suppress if the page is currently visible & focused
    if (document.visibilityState === 'visible' && document.hasFocus()) return;
    if (this.desktop) {
      this.desktop.notify({ title: payload.title, body: payload.body, tag: payload.tag });
      return;
    }
    if (typeof Notification === 'undefined') return;
    if (Notification.permission !== 'granted') return;

    const n = new Notification(payload.title, {
      body: payload.body,
      tag: payload.tag,
    });
    n.onclick = () => {
      window.focus();
      payload.onClick?.();
      n.close();
    };
  }

  async pickDirectory(defaultPath?: string): Promise<string | null> {
    if (!this.desktop) return null;
    try {
      return await this.desktop.pickDirectory(defaultPath);
    } catch {
      return null;
    }
  }

  async openExternal(url: string): Promise<void> {
    if (this.desktop) {
      await this.desktop.openExternal(url);
      return;
    }
    window.open(url, '_blank', 'noopener,noreferrer');
  }

  async revealInFolder(filePath: string): Promise<boolean> {
    if (this.desktop) {
      try {
        return await this.desktop.revealInFolder(filePath);
      } catch {
        return false;
      }
    }
    const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
    if (!clipboard?.writeText) return false;
    try {
      await clipboard.writeText(filePath);
      return true;
    } catch {
      return false;
    }
  }

  setTheme(theme: PlatformTheme): void {
    this.desktop?.setTheme(theme);
  }

  async getQuickEntryShortcut(): Promise<QuickEntryShortcutStatus | null> {
    if (!this.desktop?.getQuickEntryShortcut) return null;
    return this.desktop.getQuickEntryShortcut();
  }

  async setQuickEntryShortcut(patch: {
    enabled?: boolean;
    accelerator?: string;
  }): Promise<QuickEntryShortcutStatus | null> {
    if (!this.desktop?.setQuickEntryShortcut) return null;
    return this.desktop.setQuickEntryShortcut(patch);
  }

  async resetQuickEntryShortcut(): Promise<QuickEntryShortcutStatus | null> {
    if (!this.desktop?.resetQuickEntryShortcut) return null;
    return this.desktop.resetQuickEntryShortcut();
  }

  async toggleQuickEntry(): Promise<void> {
    if (!this.desktop?.toggleQuickEntry) return;
    await this.desktop.toggleQuickEntry();
  }

  hideQuickEntry(): void {
    this.desktop?.hideQuickEntry?.();
  }

  resizeQuickEntry(height: number): void {
    this.desktop?.resizeQuickEntry?.(height);
  }

  async openPelicanInMain(payload?: QuickEntryOpenPelicanPayload): Promise<void> {
    if (!this.desktop?.openPelicanInMain) return;
    await this.desktop.openPelicanInMain(payload);
  }

  onQuickEntryShow(listener: () => void): () => void {
    if (!this.desktop?.onQuickEntryShow) return () => {};
    return this.desktop.onQuickEntryShow(listener);
  }

  onOpenPelicanFromQuickEntry(
    listener: (payload: QuickEntryOpenPelicanPayload) => void,
  ): () => void {
    if (!this.desktop?.onOpenPelicanFromQuickEntry) return () => {};
    return this.desktop.onOpenPelicanFromQuickEntry(listener);
  }
}

export const platform: PlatformBridge = new WebPlatformBridge();
