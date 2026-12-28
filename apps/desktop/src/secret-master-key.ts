/**
 * Desktop master-key bridge.
 *
 * Protects the Super Agent backend's AES-256-GCM master key with Electron
 * `safeStorage` (Windows DPAPI / macOS Keychain) and hands it to the backend
 * child process exclusively through the `SUPER_AGENT_MASTER_KEY` environment
 * variable. Kept free of Electron imports by dependency injection so it is
 * unit-testable with plain Node on any platform.
 */

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SAFE_MASTER_KEY_FILE = '.master.key.safe';
export const LEGACY_MASTER_KEY_FILE = '.master.key';

export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plaintext: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export interface ResolveDesktopMasterKeyOptions {
  dataDir: string;
  safeStorage?: SafeStorageLike;
  /** Warning sink; messages never contain key material. Defaults to console.warn. */
  warn?: (message: string) => void;
}

export interface ResolveDesktopDataDirOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homedir?: string;
}

/**
 * Mirror `apps/server/src/paths.ts` so the desktop bridge writes `.master.key.safe`
 * beside the backend's `.master.key` (both live in `<appDataDir>/data`).
 */
export function resolveDesktopDataDir(options: ResolveDesktopDataDirOptions = {}): string {
  const env = options.env ?? process.env;
  if (env.SUPER_AGENT_DATA_DIR) {
    return path.join(path.resolve(env.SUPER_AGENT_DATA_DIR), 'data');
  }
  const platform = options.platform ?? process.platform;
  const homedir = options.homedir ?? os.homedir();
  const isDev = env.SUPER_AGENT_ENV === 'dev';
  const appDirName = isDev ? 'SuperAgent-dev' : 'SuperAgent';

  let appDataDir: string;
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || path.join(homedir, 'AppData', 'Local');
    appDataDir = path.join(localAppData, appDirName);
  } else if (platform === 'darwin') {
    appDataDir = path.join(homedir, 'Library', 'Application Support', appDirName);
  } else {
    const xdgDataHome = env.XDG_DATA_HOME || path.join(homedir, '.local', 'share');
    appDataDir = path.join(xdgDataHome, isDev ? 'super-agent-dev' : 'super-agent');
  }
  return path.join(appDataDir, 'data');
}

function writeSafeKeyFile(safeKeyPath: string, encrypted: Buffer): void {
  fs.writeFileSync(safeKeyPath, encrypted, { mode: 0o600 });
  try {
    fs.chmodSync(safeKeyPath, 0o600);
  } catch {
    // Windows does not honor POSIX mode bits — non-fatal.
  }
}

/**
 * Resolve the backend master key, sealing it with `safeStorage` when available.
 *
 * - `.master.key.safe` present   → decrypt and return it
 * - legacy `.master.key` present → migrate into `.master.key.safe`, return it
 * - neither present              → generate, seal, return it
 * - `safeStorage` unavailable / decryption failed → warn (no key bytes) and
 *   return `undefined` so the backend falls back to `.master.key` mode.
 */
export function resolveDesktopMasterKey(
  options: ResolveDesktopMasterKeyOptions,
): string | undefined {
  const { dataDir, safeStorage } = options;
  const warn = options.warn ?? ((message: string) => console.warn(`[master-key] ${message}`));

  if (!safeStorage || !safeStorage.isEncryptionAvailable()) {
    warn('safeStorage unavailable; backend will fall back to .master.key file mode');
    return undefined;
  }

  const safeKeyPath = path.join(dataDir, SAFE_MASTER_KEY_FILE);
  const legacyKeyPath = path.join(dataDir, LEGACY_MASTER_KEY_FILE);

  if (fs.existsSync(safeKeyPath)) {
    try {
      const decrypted = safeStorage.decryptString(fs.readFileSync(safeKeyPath));
      if (decrypted.trim() !== '') return decrypted.trim();
      warn('sealed master key file is empty; backend will fall back to .master.key file mode');
    } catch {
      warn('failed to decrypt sealed master key; backend will fall back to .master.key file mode');
    }
    return undefined;
  }

  let legacyKey: string | undefined;
  if (fs.existsSync(legacyKeyPath)) {
    try {
      const content = fs.readFileSync(legacyKeyPath, 'utf8').trim();
      if (content !== '') legacyKey = content;
    } catch {
      warn('failed to read legacy master key; backend will fall back to .master.key file mode');
      return undefined;
    }
  }

  const masterKey = legacyKey ?? randomBytes(32).toString('hex');
  let encrypted: Buffer;
  try {
    encrypted = safeStorage.encryptString(masterKey);
  } catch {
    warn('failed to seal master key with safeStorage; backend will fall back to .master.key file mode');
    // A migrated legacy key still lives on disk; passing it through env is safe.
    return legacyKey;
  }

  try {
    fs.mkdirSync(dataDir, { recursive: true });
    writeSafeKeyFile(safeKeyPath, encrypted);
  } catch {
    warn('failed to persist sealed master key');
    // Never hand out a freshly generated key that was not persisted.
    return legacyKey;
  }
  return masterKey;
}
