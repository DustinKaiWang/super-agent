import path from 'node:path';

export const WINDOWS_APP_USER_MODEL_ID = 'com.super-agent.desktop';
export const WINDOWS_SHORTCUT_NAME = '鹈鹕 Super Agent.lnk';
const WINDOWS_SHORTCUT_DESCRIPTION = '鹈鹕 Super Agent';

export interface ShortcutDetailsLike {
  target: string;
  cwd?: string;
  args?: string;
  description?: string;
  icon?: string;
  iconIndex?: number;
  appUserModelId?: string;
}

export interface WindowsNotificationIdentityOptions {
  platform: NodeJS.Platform;
  execPath: string;
  appDataDir?: string;
  shortcutDir?: string;
  isPackaged?: boolean;
  resourcesPath?: string;
  appPath?: string;
  exists: (filePath: string) => boolean;
  mkdirSync: (dirPath: string, options: { recursive: true }) => unknown;
  readShortcutLink: (shortcutPath: string) => ShortcutDetailsLike;
  writeShortcutLink: (
    shortcutPath: string,
    operation: 'create' | 'replace',
    details: ShortcutDetailsLike,
  ) => boolean;
  setAppUserModelId: (appUserModelId: string) => void;
  warn?: (message: string) => void;
}

function normalizeWindowsPath(value: string | undefined): string {
  if (!value) return '';
  return value.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

function resolveStartMenuProgramsDir(options: WindowsNotificationIdentityOptions): string | null {
  if (options.shortcutDir) return options.shortcutDir;
  if (!options.appDataDir) return null;
  return path.join(
    options.appDataDir,
    'Microsoft',
    'Windows',
    'Start Menu',
    'Programs',
  );
}

/**
 * Resolve the .ico shipped with the app (dev build/icon.ico, packaged
 * resources/icon.ico). When no separate .ico is present, the executable
 * itself carries the app icon embedded by electron-builder.
 */
export function resolveWindowsShortcutIcon(
  options: Pick<
    WindowsNotificationIdentityOptions,
    'execPath' | 'isPackaged' | 'resourcesPath' | 'appPath' | 'exists'
  >,
): string {
  const icoPath = options.isPackaged
    ? options.resourcesPath
      ? path.join(options.resourcesPath, 'icon.ico')
      : null
    : options.appPath
      ? path.join(options.appPath, 'build', 'icon.ico')
      : null;
  if (icoPath && options.exists(icoPath)) return icoPath;
  return options.execPath;
}

function shortcutMatches(
  existing: ShortcutDetailsLike,
  expected: { target: string; appUserModelId: string; icon: string },
): boolean {
  return (
    normalizeWindowsPath(existing.target) === normalizeWindowsPath(expected.target) &&
    existing.appUserModelId === expected.appUserModelId &&
    normalizeWindowsPath(existing.icon) === normalizeWindowsPath(expected.icon) &&
    (existing.iconIndex ?? 0) === 0
  );
}

/**
 * Windows toast notifications show the raw AppUserModelID and no icon unless a
 * Start Menu shortcut carries the same AUMID as the running app. Portable/SFX
 * builds have no installer-created shortcut, so create one best-effort.
 */
export function ensureWindowsNotificationIdentity(
  options: WindowsNotificationIdentityOptions,
): boolean {
  if (options.platform !== 'win32') return false;
  const warn = options.warn ?? (() => {});

  let aumidReady = false;
  try {
    options.setAppUserModelId(WINDOWS_APP_USER_MODEL_ID);
    aumidReady = true;
  } catch (error) {
    warn(`Failed to set AppUserModelId: ${String(error)}`);
  }

  let shortcutReady = false;
  try {
    const shortcutDir = resolveStartMenuProgramsDir(options);
    if (!shortcutDir) {
      warn('APPDATA is unavailable; skipping Windows notification shortcut');
      return false;
    }
    const shortcutPath = path.join(shortcutDir, WINDOWS_SHORTCUT_NAME);
    const iconPath = resolveWindowsShortcutIcon(options);
    const expected = {
      target: options.execPath,
      appUserModelId: WINDOWS_APP_USER_MODEL_ID,
      icon: iconPath,
    };

    const shortcutExists = options.exists(shortcutPath);
    if (shortcutExists) {
      try {
        const existing = options.readShortcutLink(shortcutPath);
        if (shortcutMatches(existing, expected)) {
          shortcutReady = true;
        }
      } catch {
        // Unreadable or stale shortcut: fall through and overwrite it.
      }
    }

    if (!shortcutReady) {
      try {
        options.mkdirSync(shortcutDir, { recursive: true });
      } catch {
        // The Programs directory normally exists; let writeShortcutLink decide.
      }
      shortcutReady = options.writeShortcutLink(
        shortcutPath,
        shortcutExists ? 'replace' : 'create',
        {
          target: expected.target,
          description: WINDOWS_SHORTCUT_DESCRIPTION,
          icon: expected.icon,
          iconIndex: 0,
          appUserModelId: expected.appUserModelId,
        },
      );
    }
  } catch (error) {
    warn(`Failed to write Windows notification shortcut: ${String(error)}`);
    shortcutReady = false;
  }

  return aumidReady && shortcutReady;
}