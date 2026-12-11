export interface NotifyPayload {
  title: string;
  body: string;
  tag?: string;
  onClick?: () => void;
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
}

export const platform: PlatformBridge = new WebPlatformBridge();
