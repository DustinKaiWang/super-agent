/**
 * IPC contract shared between the Electron main process and the preload
 * bridge. Must stay in sync with the parallel web-side desktop integration
 * (apps/web renders against `window.superAgentDesktop`).
 */
export interface DesktopNotifyPayload {
  title: string;
  body: string;
  /** Accepted for API parity with the web bridge; Electron has no native tag. */
  tag?: string;
}

export interface SuperAgentDesktopApi {
  readonly isDesktop: true;
  readonly platform: string; // process.platform
  pickDirectory(defaultPath?: string): Promise<string | null>;
  openExternal(url: string): Promise<void>;
  /** Reveal a local file in the OS file manager (never executes it). */
  revealInFolder(filePath: string): Promise<boolean>;
  notify(payload: DesktopNotifyPayload): void;
  setTheme(theme: 'dark' | 'light'): void;
  getServerUrl(): Promise<string>;
}

// Keep in sync with apps/web tokens.css: --topbar-bg / --topbar-symbol.
export const THEME_OVERLAY_COLORS: Record<'dark' | 'light', { color: string; symbolColor: string }> = {
  dark: { color: '#14151A', symbolColor: '#B0B4C0' },
  light: { color: '#f6f6f7', symbolColor: '#52525b' },
};
