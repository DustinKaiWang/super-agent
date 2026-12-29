/**
 * Pure, Electron-free helpers for the desktop shell's crash-recovery loop:
 *
 *   1. userData path unification (all Electron child processes must share one
 *      directory derived from the product name, never `@super-agent/desktop`).
 *   2. GPU crash tracking + software-rendering fallback marker with a TTL so a
 *      transient GPU crash can trigger a single, self-expiring relaunch.
 *   3. Renderer `unresponsive` grace watchdog.
 *   4. Post-load stability timer that resets retry budgets after a page has
 *      been healthy for a while.
 *
 * Kept free of Electron imports so every decision can be unit-tested with plain
 * Node on any platform.
 */

import fs from 'node:fs';
import path from 'node:path';
import { SAFE_MASTER_KEY_FILE } from './secret-master-key.js';

export const DESKTOP_USER_DATA_APP_NAME = 'SuperAgent';
export const LEGACY_DESKTOP_USER_DATA_DIR_NAME = '@super-agent';
export const LOCAL_STATE_FILENAME = 'Local State';
export const LOCAL_STATE_BACKUP_FILENAME = 'Local State.pre-os-crypt-migration.bak';
export const OS_CRYPT_MIGRATED_SENTINEL = '.os-crypt-migrated';
export const GPU_FALLBACK_FILENAME = 'gpu-fallback.json';
export const DEFAULT_GPU_FALLBACK_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_GPU_CRASH_WINDOW_MS = 60_000;
export const DEFAULT_GPU_CRASH_THRESHOLD = 2;
export const DEFAULT_UNRESPONSIVE_GRACE_MS = 10_000;
export const DEFAULT_STABILITY_RESET_MS = 15_000;

/** Canonical desktop userData directory: `<appData>/SuperAgent/desktop`. */
export function resolveDesktopUserDataDir(appDataDir: string): string {
  return path.join(appDataDir, DESKTOP_USER_DATA_APP_NAME, 'desktop');
}

/** Legacy desktop userData directory prior to `userData` unification. */
export function resolveLegacyDesktopUserDataDir(appDataDir: string): string {
  return path.join(appDataDir, LEGACY_DESKTOP_USER_DATA_DIR_NAME, 'desktop');
}

export interface OsCryptMigrationLogger {
  info?: (message: string) => void;
  warn?: (message: string) => void;
}

export interface MigrateLegacyLocalStateOsCryptOptions {
  appDataDir: string;
  desktopUserDataDir: string;
  dataDir: string;
  logger?: OsCryptMigrationLogger;
}

export type OsCryptMigrationAction =
  | 'noop-sentinel'
  | 'noop-not-canonical-target'
  | 'noop-no-safe-key'
  | 'noop-no-legacy'
  | 'noop-invalid-legacy'
  | 'copied'
  | 'merged'
  | 'already-synced'
  | 'error';

export interface MigrateLegacyLocalStateOsCryptResult {
  action: OsCryptMigrationAction;
  migrated: boolean;
  error?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasUsableOsCrypt(
  parsed: Record<string, unknown>,
): parsed is Record<string, unknown> & { os_crypt: Record<string, unknown> } {
  if (!isPlainObject(parsed.os_crypt)) return false;
  const encKey = parsed.os_crypt.encrypted_key;
  if (typeof encKey === 'string') return encKey.trim().length > 0;
  return Object.keys(parsed.os_crypt).length > 0;
}

function writeFileAtomic(filePath: string, content: string): void {
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function writeOsCryptSentinel(sentinelPath: string, action: string): void {
  writeFileAtomic(
    sentinelPath,
    JSON.stringify({ migratedAt: new Date().toISOString(), action }),
  );
}

/**
 * One-time, idempotent migration of Chromium's `os_crypt` block from the legacy
 * `<appData>/@super-agent/desktop/Local State` to the unified
 * `<appData>/SuperAgent/desktop/Local State` so Electron `safeStorage` keeps
 * decrypting existing `.master.key.safe` files after the userData move.
 *
 * Never throws and never logs `encrypted_key` or any secret material.
 */
export function migrateLegacyLocalStateOsCrypt(
  options: MigrateLegacyLocalStateOsCryptOptions,
): MigrateLegacyLocalStateOsCryptResult {
  const { appDataDir, desktopUserDataDir, dataDir, logger } = options;
  try {
    if (!appDataDir || !desktopUserDataDir || !dataDir) {
      return { action: 'noop-not-canonical-target', migrated: false };
    }
    const canonicalTarget = path.resolve(resolveDesktopUserDataDir(appDataDir));
    if (path.resolve(desktopUserDataDir) !== canonicalTarget) {
      return { action: 'noop-not-canonical-target', migrated: false };
    }

    const sentinelPath = path.join(desktopUserDataDir, OS_CRYPT_MIGRATED_SENTINEL);
    if (fs.existsSync(sentinelPath)) {
      return { action: 'noop-sentinel', migrated: false };
    }

    const safeKeyPath = path.join(dataDir, SAFE_MASTER_KEY_FILE);
    if (!fs.existsSync(safeKeyPath)) {
      return { action: 'noop-no-safe-key', migrated: false };
    }

    const legacyLocalStatePath = path.join(
      resolveLegacyDesktopUserDataDir(appDataDir),
      LOCAL_STATE_FILENAME,
    );
    if (!fs.existsSync(legacyLocalStatePath)) {
      return { action: 'noop-no-legacy', migrated: false };
    }

    let legacyParsed: unknown;
    try {
      legacyParsed = JSON.parse(fs.readFileSync(legacyLocalStatePath, 'utf8'));
    } catch {
      logger?.warn?.('failed to parse legacy Local State JSON; skipping os_crypt migration');
      return { action: 'noop-invalid-legacy', migrated: false };
    }

    if (!isPlainObject(legacyParsed) || !hasUsableOsCrypt(legacyParsed)) {
      logger?.warn?.('legacy Local State missing usable os_crypt; skipping migration');
      return { action: 'noop-invalid-legacy', migrated: false };
    }

    const legacyOsCrypt = legacyParsed.os_crypt;
    const legacyEncryptedKey =
      typeof legacyOsCrypt.encrypted_key === 'string'
        ? legacyOsCrypt.encrypted_key
        : undefined;

    fs.mkdirSync(desktopUserDataDir, { recursive: true });
    const targetLocalStatePath = path.join(desktopUserDataDir, LOCAL_STATE_FILENAME);

    // Scenario A: first upgrade — target Local State does not exist yet.
    if (!fs.existsSync(targetLocalStatePath)) {
      const legacyRaw = fs.readFileSync(legacyLocalStatePath, 'utf8');
      writeFileAtomic(targetLocalStatePath, legacyRaw);
      writeOsCryptSentinel(sentinelPath, 'copied');
      logger?.info?.('migrated legacy Local State os_crypt (copied)');
      return { action: 'copied', migrated: true };
    }

    // Target Local State already exists: parse and compare os_crypt.
    let targetParsed: unknown;
    try {
      targetParsed = JSON.parse(fs.readFileSync(targetLocalStatePath, 'utf8'));
    } catch {
      logger?.warn?.('failed to parse target Local State JSON; skipping os_crypt migration');
      return {
        action: 'error',
        migrated: false,
        error: 'failed to parse target Local State JSON',
      };
    }

    if (!isPlainObject(targetParsed)) {
      logger?.warn?.('target Local State is not a JSON object; skipping os_crypt migration');
      return {
        action: 'error',
        migrated: false,
        error: 'target Local State is not a JSON object',
      };
    }

    const targetOsCrypt = isPlainObject(targetParsed.os_crypt)
      ? targetParsed.os_crypt
      : undefined;
    const targetEncryptedKey =
      typeof targetOsCrypt?.encrypted_key === 'string'
        ? targetOsCrypt.encrypted_key
        : undefined;

    // Scenario C: keys already match (or both lack encrypted_key and match).
    const alreadySynced =
      legacyEncryptedKey !== undefined
        ? targetEncryptedKey === legacyEncryptedKey
        : JSON.stringify(targetOsCrypt) === JSON.stringify(legacyOsCrypt);
    if (alreadySynced) {
      writeOsCryptSentinel(sentinelPath, 'already-synced');
      logger?.info?.('target Local State os_crypt already matches legacy; marked migrated');
      return { action: 'already-synced', migrated: false };
    }

    // Scenario B: backup existing target (never overwrite existing backup) and merge os_crypt.
    const backupPath = path.join(desktopUserDataDir, LOCAL_STATE_BACKUP_FILENAME);
    if (!fs.existsSync(backupPath)) {
      fs.copyFileSync(targetLocalStatePath, backupPath);
    }
    const merged = {
      ...targetParsed,
      os_crypt: legacyOsCrypt,
    };
    writeFileAtomic(targetLocalStatePath, JSON.stringify(merged));
    writeOsCryptSentinel(sentinelPath, 'merged');
    logger?.info?.('migrated legacy Local State os_crypt (merged)');
    return { action: 'merged', migrated: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger?.warn?.(`os_crypt migration failed without blocking startup: ${message}`);
    return { action: 'error', migrated: false, error: message };
  }
}

/** Whether the process was already launched with an explicit `--user-data-dir`. */
export function hasUserDataDirArg(argv: readonly string[]): boolean {
  return argv.some(
    (arg) => arg === '--user-data-dir' || arg.startsWith('--user-data-dir='),
  );
}

export interface GpuFallbackMarker {
  reason: string;
  createdAt: number;
  expiresAt: number;
}

export function buildGpuFallbackMarker(
  reason: string,
  nowMs: number,
  ttlMs: number = DEFAULT_GPU_FALLBACK_TTL_MS,
): GpuFallbackMarker {
  const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : DEFAULT_GPU_FALLBACK_TTL_MS;
  return {
    reason: typeof reason === 'string' && reason.trim() !== '' ? reason : 'gpu-process-gone',
    createdAt: nowMs,
    expiresAt: nowMs + ttl,
  };
}

export function writeGpuFallbackMarker(
  userDataDir: string,
  marker: GpuFallbackMarker,
): boolean {
  try {
    if (!userDataDir) return false;
    fs.mkdirSync(userDataDir, { recursive: true });
    const target = path.join(userDataDir, GPU_FALLBACK_FILENAME);
    const tmp = `${target}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(marker), 'utf8');
    fs.renameSync(tmp, target);
    return true;
  } catch {
    return false;
  }
}

export function readGpuFallbackMarker(
  userDataDir: string,
  nowMs: number = Date.now(),
): GpuFallbackMarker | null {
  try {
    if (!userDataDir) return null;
    const raw = fs.readFileSync(path.join(userDataDir, GPU_FALLBACK_FILENAME), 'utf8');
    const parsed = JSON.parse(raw) as Partial<GpuFallbackMarker> | null;
    if (!parsed || typeof parsed !== 'object') return null;
    const expiresAt = parsed.expiresAt;
    if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) return null;
    if (expiresAt <= nowMs) return null;
    return {
      reason: typeof parsed.reason === 'string' ? parsed.reason : 'gpu-process-gone',
      createdAt:
        typeof parsed.createdAt === 'number' && Number.isFinite(parsed.createdAt)
          ? parsed.createdAt
          : 0,
      expiresAt,
    };
  } catch {
    return null;
  }
}

export function clearGpuFallbackMarker(userDataDir: string): void {
  try {
    if (!userDataDir) return;
    fs.rmSync(path.join(userDataDir, GPU_FALLBACK_FILENAME), { force: true });
  } catch {
    // best effort
  }
}

export interface DisableHardwareAccelerationDecision {
  disable: boolean;
  reason: string | null;
}

/**
 * Startup decision: force software rendering when the process was launched
 * with `--disable-gpu` or a non-expired GPU fallback marker is present.
 */
export function decideDisableHardwareAcceleration(options: {
  argv?: readonly string[];
  userDataDir?: string;
  nowMs?: number;
}): DisableHardwareAccelerationDecision {
  const argv = options.argv ?? [];
  if (argv.includes('--disable-gpu')) {
    return { disable: true, reason: 'cli:--disable-gpu' };
  }
  if (options.userDataDir) {
    const marker = readGpuFallbackMarker(options.userDataDir, options.nowMs);
    if (marker) return { disable: true, reason: marker.reason };
  }
  return { disable: false, reason: null };
}

export type GpuRecoveryAction =
  | 'invalidate-and-reload'
  | 'relaunch-software-rendering'
  | 'recovery-page';

/**
 * Decide what to do after a GPU process crash:
 *  - below threshold in the sliding window → invalidate + reload the window;
 *  - at/above threshold → relaunch once with software rendering if we are not
 *    already in software mode;
 *  - already in software mode (or relaunch already attempted) → recovery page.
 */
export function decideGpuRecovery(params: {
  crashesInWindow: number;
  threshold: number;
  softwareRenderingActive: boolean;
  relaunchAlreadyAttempted?: boolean;
}): GpuRecoveryAction {
  if (params.crashesInWindow < params.threshold) return 'invalidate-and-reload';
  if (!params.softwareRenderingActive && !params.relaunchAlreadyAttempted) {
    return 'relaunch-software-rendering';
  }
  return 'recovery-page';
}

export interface GpuCrashTrackerOptions {
  /** Sliding window length in ms. Default 60s. */
  windowMs?: number;
  /** Crash count that triggers software-rendering fallback. Default 2. */
  threshold?: number;
  now?: () => number;
}

export interface GpuCrashTracker {
  record(): { crashesInWindow: number; threshold: number };
  count(): number;
  reset(): void;
}

export function createGpuCrashTracker(options: GpuCrashTrackerOptions = {}): GpuCrashTracker {
  const windowMs = Math.max(1, options.windowMs ?? DEFAULT_GPU_CRASH_WINDOW_MS);
  const threshold = Math.max(1, options.threshold ?? DEFAULT_GPU_CRASH_THRESHOLD);
  const now = options.now ?? (() => Date.now());
  let timestamps: number[] = [];

  const prune = (currentMs: number): void => {
    const cutoff = currentMs - windowMs;
    timestamps = timestamps.filter((ts) => ts > cutoff);
  };

  return {
    record() {
      const currentMs = now();
      prune(currentMs);
      timestamps.push(currentMs);
      return { crashesInWindow: timestamps.length, threshold };
    },
    count() {
      prune(now());
      return timestamps.length;
    },
    reset() {
      timestamps = [];
    },
  };
}

export interface CancelableTimer {
  cancel(): void;
}

export interface TimerScheduler {
  (callback: () => void, ms: number): CancelableTimer;
}

export interface UnresponsiveWatchdogOptions {
  graceMs?: number;
  onTimeout: () => void;
  schedule?: TimerScheduler;
}

export interface UnresponsiveWatchdog {
  /** Arm the grace timer; returns true when a new timer was armed. */
  markUnresponsive(): boolean;
  /** Cancel a pending timer; returns true when one was pending. */
  markResponsive(): boolean;
  isPending(): boolean;
  dispose(): void;
}

export function createUnresponsiveWatchdog(
  options: UnresponsiveWatchdogOptions,
): UnresponsiveWatchdog {
  const graceMs = Math.max(1, options.graceMs ?? DEFAULT_UNRESPONSIVE_GRACE_MS);
  const schedule: TimerScheduler =
    options.schedule ??
    ((callback, ms) => {
      const handle = setTimeout(callback, ms);
      handle.unref?.();
      return { cancel: () => clearTimeout(handle) };
    });
  let pending: CancelableTimer | null = null;

  const cancel = (): boolean => {
    if (!pending) return false;
    const timer = pending;
    pending = null;
    timer.cancel();
    return true;
  };

  return {
    markUnresponsive(): boolean {
      if (pending) return false;
      pending = schedule(() => {
        pending = null;
        options.onTimeout();
      }, graceMs);
      return true;
    },
    markResponsive(): boolean {
      return cancel();
    },
    isPending(): boolean {
      return pending !== null;
    },
    dispose(): void {
      cancel();
    },
  };
}

export interface StabilityResetTimerOptions {
  delayMs?: number;
  onStable: () => void;
  schedule?: TimerScheduler;
}

export interface StabilityResetTimer {
  schedule(): void;
  cancel(): void;
  isPending(): boolean;
}

/**
 * Arms a one-shot timer after a successful load; if the page survives the
 * delay without another crash/load failure, `onStable` resets the budgets.
 */
export function createStabilityResetTimer(
  options: StabilityResetTimerOptions,
): StabilityResetTimer {
  const delayMs = Math.max(1, options.delayMs ?? DEFAULT_STABILITY_RESET_MS);
  const scheduleTimer: TimerScheduler =
    options.schedule ??
    ((callback, ms) => {
      const handle = setTimeout(callback, ms);
      handle.unref?.();
      return { cancel: () => clearTimeout(handle) };
    });
  let pending: CancelableTimer | null = null;

  const cancel = (): void => {
    if (!pending) return;
    const timer = pending;
    pending = null;
    timer.cancel();
  };

  return {
    schedule(): void {
      cancel();
      pending = scheduleTimer(() => {
        pending = null;
        options.onStable();
      }, delayMs);
    },
    cancel,
    isPending(): boolean {
      return pending !== null;
    },
  };
}
