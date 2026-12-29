/**
 * Desktop master-key bridge.
 *
 * Protects the Super Agent backend's AES-256-GCM master key with Electron
 * `safeStorage` (Windows DPAPI / macOS Keychain) and hands it to the backend
 * child process exclusively through the `SUPER_AGENT_MASTER_KEY` environment
 * variable. Kept free of Electron imports by dependency injection so it is
 * unit-testable with plain Node on any platform.
 */

import { createHash, randomBytes } from 'node:crypto';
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

function isErrnoWithCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object'
    && error !== null
    && (error as NodeJS.ErrnoException).code === code
  );
}

function decodeBase64Key(candidate: string): Buffer | null {
  if (candidate.length === 0) return null;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(candidate)) return null;
  const padded = candidate + '='.repeat((4 - (candidate.length % 4)) % 4);
  const decoded = Buffer.from(padded, 'base64');
  if (decoded.length !== 32) return null;
  if (decoded.toString('base64') !== padded) return null;
  return decoded;
}

/**
 * Mirror `parseKeyMaterial` in `apps/server/src/security/secret-vault.ts`:
 * accepts a 64-char hex key, a base64-encoded 32-byte key (standard or
 * url-safe), or derives a 32-byte key via sha256 from any other non-empty
 * string. Returns null for blank input. Used only to compare two key files.
 */
function normalizeKeyMaterial(material: string): string | null {
  const trimmed = material.trim();
  if (trimmed.length === 0) return null;
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex').toString('hex');
  }
  const normalized = trimmed.replace(/-/g, '+').replace(/_/g, '/');
  const base64Key = decodeBase64Key(normalized);
  if (base64Key) return base64Key.toString('hex');
  return createHash('sha256').update(trimmed, 'utf8').digest('hex');
}

function unlinkLegacyKey(legacyKeyPath: string, warn: (message: string) => void, failureWarning: string): void {
  try {
    fs.unlinkSync(legacyKeyPath);
  } catch (error) {
    if (isErrnoWithCode(error, 'ENOENT')) return;
    warn(failureWarning);
  }
}

/**
 * Remove a redundant plaintext `.master.key` beside an already-valid
 * `.master.key.safe`, but only when both resolve to the same key material.
 * Never deletes a key file that differs from or cannot be parsed against the
 * sealed key.
 */
function cleanupRedundantLegacyKey(
  legacyKeyPath: string,
  safeKey: string,
  warn: (message: string) => void,
): void {
  if (!fs.existsSync(legacyKeyPath)) return;

  let plainKey: string | null;
  try {
    plainKey = normalizeKeyMaterial(fs.readFileSync(legacyKeyPath, 'utf8'));
  } catch {
    warn('failed to read legacy master key alongside sealed key; leaving it untouched');
    return;
  }

  const normalizedSafeKey = normalizeKeyMaterial(safeKey);
  if (plainKey === null || normalizedSafeKey === null || plainKey !== normalizedSafeKey) {
    warn('legacy .master.key differs from sealed master key; leaving it untouched');
    return;
  }

  unlinkLegacyKey(
    legacyKeyPath,
    warn,
    'failed to remove redundant legacy master key; leaving it in place',
  );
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
      const safeKey = decrypted.trim();
      if (safeKey !== '') {
        cleanupRedundantLegacyKey(legacyKeyPath, safeKey, warn);
        return safeKey;
      }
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

  // Verify the sealed file round-trips before trusting it or removing the
  // plaintext legacy key.
  let roundTripOk = false;
  try {
    const sealed = fs.readFileSync(safeKeyPath);
    roundTripOk = safeStorage.decryptString(sealed) === masterKey;
  } catch {
    roundTripOk = false;
  }
  if (!roundTripOk) {
    // Remove the unverified sealed file so it cannot shadow a surviving
    // plaintext key on the next start.
    try {
      fs.unlinkSync(safeKeyPath);
    } catch {
      // Best-effort cleanup; the legacy key path remains intact.
    }
    warn('sealed master key failed round-trip verification; keeping legacy .master.key if present');
    return legacyKey;
  }

  if (legacyKey !== undefined) {
    unlinkLegacyKey(
      legacyKeyPath,
      warn,
      'failed to remove migrated legacy master key; leaving it in place',
    );
  }
  return masterKey;
}
