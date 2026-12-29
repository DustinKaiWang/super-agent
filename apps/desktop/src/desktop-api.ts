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
  /** Restart the managed backend and reload the window (used by recovery pages). */
  restartBackend?(): Promise<{ ok: boolean; error?: string }>;
  getQuickEntryShortcut(): Promise<QuickEntryShortcutStatus>;
  setQuickEntryShortcut(patch: { enabled?: boolean; accelerator?: string }): Promise<QuickEntryShortcutStatus>;
  /** Temporarily suspend/resume the global shortcut while recording a new one. */
  setQuickEntryShortcutSuspended?(suspended: boolean): Promise<{ ok: boolean }>;
  /** Subscribe to key events captured in the main process while recording a shortcut. */
  onQuickEntryRecordKey?: (
    listener: (payload: QuickEntryRecordedKeyPayload) => void,
  ) => () => void;
  /** Restore the platform default quick-entry shortcut (registered best-effort). */
  resetQuickEntryShortcut(): Promise<QuickEntryShortcutStatus>;
  toggleQuickEntry(): Promise<void>;
  hideQuickEntry(): void;
  resizeQuickEntry(height: number): void;
  openPelicanInMain(payload?: QuickEntryOpenPelicanPayload): Promise<void>;
  onQuickEntryShow(listener: () => void): () => void;
  onOpenPelicanFromQuickEntry(listener: (payload: QuickEntryOpenPelicanPayload) => void): () => void;
}

// Keep in sync with apps/web tokens.css: --topbar-bg / --topbar-symbol.
export const THEME_OVERLAY_COLORS: Record<'dark' | 'light', { color: string; symbolColor: string }> = {
  dark: { color: '#14151A', symbolColor: '#B0B4C0' },
  light: { color: '#f6f6f7', symbolColor: '#52525b' },
};
