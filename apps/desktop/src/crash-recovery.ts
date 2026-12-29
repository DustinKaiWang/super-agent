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

export const DESKTOP_USER_DATA_APP_NAME = 'SuperAgent';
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
