import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import {
  ensureWindowsNotificationIdentity,
  resolveWindowsShortcutIcon,
  WINDOWS_APP_USER_MODEL_ID,
  WINDOWS_SHORTCUT_NAME,
  type ShortcutDetailsLike,
  type WindowsNotificationIdentityOptions,
} from '../src/notification-identity.js';

interface Harness {
  options: WindowsNotificationIdentityOptions;
  calls: {
    mkdir: string[];
    writes: Array<{
      shortcutPath: string;
      operation: string;
      details: ShortcutDetailsLike;
    }>;
    aumids: string[];
    warnings: string[];
  };
}

function createHarness(
  overrides: Partial<WindowsNotificationIdentityOptions> = {},
  existing: Record<string, ShortcutDetailsLike> = {},
): Harness {
  const appDataDir = path.join(path.sep, 'Users', 'tester', 'AppData', 'Roaming');
  const execPath = path.join(
    path.sep,
    'Users',
    'tester',
    'PortableApps',
    'SuperAgent',
    'Super Agent.exe',
  );
  const appPath = path.join(path.sep, 'repo', 'apps', 'desktop');
  const calls: Harness['calls'] = { mkdir: [], writes: [], aumids: [], warnings: [] };
  const files = new Map<string, ShortcutDetailsLike>(
    Object.entries(existing).map(([key, value]) => [
      path.isAbsolute(key) ? key : path.join(appDataDir, key),
      value,
    ]),
  );
  const options: WindowsNotificationIdentityOptions = {
    platform: 'win32',
    execPath,
    appDataDir,
    isPackaged: false,
    appPath,
    resourcesPath: path.join(path.sep, 'resources'),
    exists: (filePath) => files.has(filePath) || filePath.endsWith('icon.ico'),
    mkdirSync: (dirPath) => {
      calls.mkdir.push(dirPath);
    },
    readShortcutLink: (shortcutPath) => {
      const value = files.get(shortcutPath);
      if (!value) throw new Error('missing shortcut');
      return value;
    },
    writeShortcutLink: (shortcutPath, operation, details) => {
      calls.writes.push({ shortcutPath, operation, details });
      files.set(shortcutPath, details);
      return true;
    },
    setAppUserModelId: (id) => {
      calls.aumids.push(id);
    },
    warn: (message) => {
      calls.warnings.push(message);
    },
    ...overrides,
  };
  return { options, calls };
}

const shortcutPath = (appDataDir: string) =>
  path.join(
    appDataDir,
    'Microsoft',
    'Windows',
    'Start Menu',
    'Programs',
    WINDOWS_SHORTCUT_NAME,
  );

test('does nothing on non-Windows platforms', () => {
  const { options, calls } = createHarness({ platform: 'linux' });
  assert.equal(ensureWindowsNotificationIdentity(options), false);
  assert.equal(calls.aumids.length, 0);
  assert.equal(calls.writes.length, 0);
});

test('creates a Start Menu shortcut with matching AUMID and app icon', () => {
  const { options, calls } = createHarness();
  assert.equal(ensureWindowsNotificationIdentity(options), true);
  assert.deepEqual(calls.aumids, [WINDOWS_APP_USER_MODEL_ID]);
  assert.equal(calls.writes.length, 1);
  const [write] = calls.writes;
  assert.equal(write.shortcutPath, shortcutPath(options.appDataDir!));
  assert.equal(write.operation, 'create');
  assert.equal(write.details.target, options.execPath);
  assert.equal(write.details.appUserModelId, WINDOWS_APP_USER_MODEL_ID);
  assert.equal(write.details.icon, path.join(options.appPath!, 'build', 'icon.ico'));
  assert.equal(write.details.iconIndex, 0);
});

test('skips writing when an identical shortcut already exists', () => {
  const base = createHarness();
  const existingPath = shortcutPath(base.options.appDataDir!);
  const existing: ShortcutDetailsLike = {
    target: base.options.execPath,
    appUserModelId: WINDOWS_APP_USER_MODEL_ID,
    icon: path.join(base.options.appPath!, 'build', 'icon.ico'),
    iconIndex: 0,
  };
  const { options, calls } = createHarness({}, { [existingPath]: existing });
  assert.equal(ensureWindowsNotificationIdentity(options), true);
  assert.equal(calls.writes.length, 0);
  assert.equal(calls.mkdir.length, 0);
});

test('replaces a stale shortcut whose target or AUMID differs', () => {
  const base = createHarness();
  const existingPath = shortcutPath(base.options.appDataDir!);
  const { options, calls } = createHarness(
    {},
    {
      [existingPath]: {
        target: path.join(path.sep, 'old', 'Super Agent.exe'),
        appUserModelId: 'com.super-agent.desktop',
        icon: path.join(path.sep, 'old', 'icon.ico'),
      },
    },
  );
  assert.equal(ensureWindowsNotificationIdentity(options), true);
  assert.equal(calls.writes.length, 1);
  assert.equal(calls.writes[0].operation, 'replace');
});

test('shortcut write failures are swallowed and reported as false', () => {
  const { options, calls } = createHarness({
    writeShortcutLink: () => {
      throw new Error('EACCES');
    },
  });
  assert.equal(ensureWindowsNotificationIdentity(options), false);
  assert.equal(calls.warnings.length, 1);
  assert.match(calls.warnings[0], /EACCES/);
});

test('resolveWindowsShortcutIcon prefers a shipped ico and falls back to the exe', () => {
  const packagedWithIco = {
    execPath: path.join(path.sep, 'app', 'Super Agent.exe'),
    isPackaged: true,
    resourcesPath: path.join(path.sep, 'app', 'resources'),
    appPath: path.join(path.sep, 'app', 'resources', 'app.asar'),
    exists: () => true,
  };
  assert.equal(
    resolveWindowsShortcutIcon(packagedWithIco),
    path.join(packagedWithIco.resourcesPath, 'icon.ico'),
  );

  const packagedWithoutIco = { ...packagedWithIco, exists: () => false };
  assert.equal(resolveWindowsShortcutIcon(packagedWithoutIco), packagedWithIco.execPath);
});