/**
 * Idempotent main-window reveal coordinator.
 *
 * The desktop shell creates its BrowserWindow with `show: false` so the first
 * painted frame never flashes white. The classic approach — binding `show()`
 * to a single `ready-to-show` — is not reliable on Windows when the window is
 * frameless (`titleBarStyle: 'hidden'` + `titleBarOverlay`): the compositor
 * may suspend the first paint of a hidden window indefinitely, so
 * `ready-to-show` never fires and the splash screen stays up until the user
 * clicks the tray icon.
 *
 * This module coordinates four independent reveal paths, whichever fires
 * first wins, and every later signal becomes a no-op:
 *
 *   1. `ready-to-show`            → immediate (fast path, unchanged behaviour)
 *   2. `did-finish-load` + delay  → immediate after a short settle delay
 *   3. `did-fail-load`            → immediate (never trap the user on splash)
 *   4. hard timeout fallback      → forced reveal after `fallbackTimeoutMs`
 *
 * Pure TypeScript: no Electron import, so it is directly unit-testable.
 */

/** Minimal surface of the window we coordinate (satisfied by `BrowserWindow`). */
export interface WindowRevealTarget {
  isDestroyed(): boolean;
  show(): void;
  focus(): void;
  once(event: 'ready-to-show' | 'closed', listener: () => void): void;
  webContents: {
    once(
      event: 'did-finish-load' | 'did-fail-load',
      listener: (...args: unknown[]) => void,
    ): void;
  };
}

/** Opaque timer handle produced by `setTimer` and consumed by `clearTimer`. */
export type RevealTimerHandle = unknown;

/** Trigger path that caused the main window to be revealed. */
export type RevealTrigger =
  | 'ready-to-show'
  | 'did-finish-load'
  | 'did-fail-load'
  | 'fallback-timeout'
  | 'manual';

export interface WindowRevealOptions {
  /** Called exactly once, when the window is first revealed. */
  onReveal?: (trigger: RevealTrigger) => void;
  /** Optional lifecycle trace hook for startup diagnostics. */
  onEvent?: (
    event: 'ready-to-show' | 'did-finish-load' | 'did-fail-load' | 'reveal-skipped',
    detail?: Record<string, unknown>,
  ) => void;
  /** Settle delay after `did-finish-load` before revealing. Default 150ms. */
  finishLoadDelayMs?: number;
  /** Hard upper bound on how long the window may stay hidden. Default 3000ms. */
  fallbackTimeoutMs?: number;
  /** Injectable timer primitives (tests). Defaults to `setTimeout`/`clearTimeout`. */
  setTimer?: (callback: () => void, ms: number) => RevealTimerHandle;
  clearTimer?: (handle: RevealTimerHandle) => void;
}

export interface WindowRevealController {
  /** Reveal immediately (idempotent). */
  revealNow(): void;
  /** Drop every pending timer; no further automatic reveal can fire. */
  dispose(): void;
  /** Whether the window has already been revealed. */
  isRevealed(): boolean;
}

const DEFAULT_FINISH_LOAD_DELAY_MS = 150;
const DEFAULT_FALLBACK_TIMEOUT_MS = 3000;

/**
 * Default timer primitive used by `attachWindowReveal`.
 *
 * Intentionally keeps the timer ref'd: reveal timers are critical UI
 * transitions on Windows Electron where a hidden frameless window may never
 * emit `ready-to-show`, and an unref'd timer is not guaranteed to wake an idle
 * libuv/Chromium loop. Every timer is explicitly cleared on reveal or window
 * close so it can never keep the process alive.
 */
export function defaultSetTimer(callback: () => void, ms: number): RevealTimerHandle {
  return setTimeout(callback, ms);
}

function defaultClearTimer(handle: RevealTimerHandle): void {
  clearTimeout(handle as Parameters<typeof clearTimeout>[0]);
}

export function attachWindowReveal(
  target: WindowRevealTarget,
  options: WindowRevealOptions = {},
): WindowRevealController {
  const finishLoadDelayMs = options.finishLoadDelayMs ?? DEFAULT_FINISH_LOAD_DELAY_MS;
  const fallbackTimeoutMs = options.fallbackTimeoutMs ?? DEFAULT_FALLBACK_TIMEOUT_MS;
  const setTimer = options.setTimer ?? defaultSetTimer;
  const clearTimer = options.clearTimer ?? defaultClearTimer;

  let revealed = false;
  let disposed = false;
  const timers = new Set<RevealTimerHandle>();

  const schedule = (callback: () => void, ms: number): void => {
    const handle = setTimer(() => {
      timers.delete(handle);
      callback();
    }, ms);
    timers.add(handle);
  };

  const clearAllTimers = (): void => {
    for (const handle of timers) {
      clearTimer(handle);
    }
    timers.clear();
  };

  const reveal = (trigger: RevealTrigger): void => {
    if (revealed || disposed || target.isDestroyed()) {
      options.onEvent?.('reveal-skipped', {
        trigger,
        revealed,
        disposed,
        destroyed: target.isDestroyed(),
      });
      return;
    }
    revealed = true;
    clearAllTimers();
    target.show();
    target.focus();
    options.onReveal?.(trigger);
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    clearAllTimers();
  };

  // Fast path: the renderer painted its first frame.
  target.once('ready-to-show', () => {
    options.onEvent?.('ready-to-show', { alreadyRevealed: revealed });
    reveal('ready-to-show');
  });

  // Windows may never dispatch `ready-to-show` for a hidden frameless window;
  // once the document has finished loading there is nothing left to wait for
  // besides a short settle delay for the first paint.
  target.webContents.once('did-finish-load', () => {
    options.onEvent?.('did-finish-load', { delayMs: finishLoadDelayMs });
    schedule(() => reveal('did-finish-load'), finishLoadDelayMs);
  });

  // A failed load must never leave the user staring at the splash screen.
  target.webContents.once('did-fail-load', (...args: unknown[]) => {
    options.onEvent?.('did-fail-load', {
      errorCode: typeof args[1] === 'number' ? args[1] : undefined,
      errorDescription: typeof args[2] === 'string' ? args[2] : undefined,
    });
    reveal('did-fail-load');
  });

  // Hard upper bound: reveal even if no lifecycle event ever arrives.
  schedule(() => reveal('fallback-timeout'), fallbackTimeoutMs);

  // Torn down before it was ever shown — stop the timers so a late
  // `reveal()` cannot touch a destroyed window.
  target.once('closed', dispose);

  return {
    revealNow: () => reveal('manual'),
    dispose,
    isRevealed: () => revealed,
  };
}
