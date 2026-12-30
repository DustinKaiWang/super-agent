import assert from 'node:assert/strict';
import test from 'node:test';
import {
  attachWindowReveal,
  defaultSetTimer,
  type RevealTimerHandle,
  type RevealTrigger,
  type WindowRevealTarget,
} from '../src/window-reveal.js';

/** Minimal stand-in for a BrowserWindow: records calls, fires listeners on demand. */
class FakeWindow implements WindowRevealTarget {
  shown = 0;
  focused = 0;
  destroyed = false;
  private listeners = new Map<string, Array<() => void>>();
  private webContentsListeners = new Map<string, Array<(...args: unknown[]) => void>>();

  webContents = {
    once: (event: 'did-finish-load' | 'did-fail-load', listener: (...args: unknown[]) => void) => {
      const list = this.webContentsListeners.get(event) ?? [];
      list.push(listener);
      this.webContentsListeners.set(event, list);
    },
  };

  isDestroyed(): boolean {
    return this.destroyed;
  }

  show(): void {
    this.shown += 1;
  }

  focus(): void {
    this.focused += 1;
  }

  once(event: 'ready-to-show' | 'closed', listener: () => void): void {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
  }

  /** Fire all listeners registered for a window event (once()-style: consume them). */
  emit(event: 'ready-to-show' | 'closed'): void {
    const list = this.listeners.get(event) ?? [];
    this.listeners.set(event, []);
    for (const listener of list) listener();
  }

  emitWebContents(event: 'did-finish-load' | 'did-fail-load', ...args: unknown[]): void {
    const list = this.webContentsListeners.get(event) ?? [];
    this.webContentsListeners.set(event, []);
    for (const listener of list) listener(...args);
  }
}

/** Deterministic timer queue used in place of setTimeout/clearTimeout. */
class FakeTimers {
  private nextHandle = 1;
  private pending = new Map<number, { callback: () => void; ms: number }>();

  set = (callback: () => void, ms: number): RevealTimerHandle => {
    const handle = this.nextHandle++;
    this.pending.set(handle, { callback, ms });
    return handle;
  };

  clear = (handle: RevealTimerHandle): void => {
    this.pending.delete(handle as number);
  };

  /** Number of still-scheduled timers. */
  get size(): number {
    return this.pending.size;
  }

  /** Run every timer scheduled with exactly this delay. */
  fireDelay(ms: number): void {
    const due = [...this.pending.entries()].filter(([, entry]) => entry.ms === ms);
    for (const [handle, entry] of due) {
      this.pending.delete(handle);
      entry.callback();
    }
  }

  /** Run everything that is still pending. */
  flush(): void {
    const due = [...this.pending.entries()];
    for (const [handle, entry] of due) {
      this.pending.delete(handle);
      entry.callback();
    }
  }
}

test('reveals immediately on ready-to-show and clears pending timers', () => {
  const win = new FakeWindow();
  const timers = new FakeTimers();
  const triggers: RevealTrigger[] = [];
  const events: string[] = [];

  const controller = attachWindowReveal(win, {
    onEvent: (event) => {
      events.push(event);
    },
    onReveal: (trigger) => {
      triggers.push(trigger);
    },
    setTimer: timers.set,
    clearTimer: timers.clear,
  });
  assert.equal(timers.size, 1, 'only the hard fallback is armed up front');

  win.emit('ready-to-show');

  assert.equal(win.shown, 1);
  assert.equal(win.focused, 1);
  assert.deepEqual(triggers, ['ready-to-show']);
  assert.deepEqual(events, ['ready-to-show']);
  assert.equal(controller.isRevealed(), true);
  assert.equal(timers.size, 0, 'all timers dropped once revealed');

  // Any later signal must be a no-op.
  win.emitWebContents('did-finish-load');
  win.emitWebContents('did-fail-load', -3, 'aborted');
  assert.equal(win.shown, 1);
  assert.deepEqual(triggers, ['ready-to-show']);
});

test('reveals after did-finish-load settle delay, then stays idempotent', () => {
  const win = new FakeWindow();
  const timers = new FakeTimers();
  const triggers: RevealTrigger[] = [];
  attachWindowReveal(win, {
    onReveal: (trigger) => {
      triggers.push(trigger);
    },
    finishLoadDelayMs: 150,
    fallbackTimeoutMs: 3000,
    setTimer: timers.set,
    clearTimer: timers.clear,
  });

  // Windows starves ready-to-show: only did-finish-load shows up.
  win.emitWebContents('did-finish-load');
  assert.equal(win.shown, 0, 'not revealed before the settle delay elapses');

  timers.fireDelay(150);
  assert.equal(win.shown, 1);
  assert.equal(win.focused, 1);
  assert.deepEqual(triggers, ['did-finish-load']);

  // Late events / timers must not reveal a second time.
  win.emit('ready-to-show');
  win.emitWebContents('did-fail-load', -2, 'failed');
  timers.fireDelay(3000);
  assert.equal(win.shown, 1);
  assert.equal(win.focused, 1);
  assert.deepEqual(triggers, ['did-finish-load']);
});

test('hard fallback timeout forces the reveal when no event ever fires', () => {
  const win = new FakeWindow();
  const timers = new FakeTimers();
  const triggers: RevealTrigger[] = [];
  const controller = attachWindowReveal(win, {
    onReveal: (trigger) => {
      triggers.push(trigger);
    },
    fallbackTimeoutMs: 3000,
    setTimer: timers.set,
    clearTimer: timers.clear,
  });

  assert.equal(win.shown, 0);
  timers.fireDelay(3000);

  assert.equal(win.shown, 1);
  assert.equal(win.focused, 1);
  assert.deepEqual(triggers, ['fallback-timeout']);
  assert.equal(controller.isRevealed(), true);
  assert.equal(timers.size, 0);
});

test('did-fail-load reveals immediately instead of trapping the user on splash', () => {
  const win = new FakeWindow();
  const timers = new FakeTimers();
  const triggers: RevealTrigger[] = [];
  attachWindowReveal(win, {
    onReveal: (trigger) => {
      triggers.push(trigger);
    },
    setTimer: timers.set,
    clearTimer: timers.clear,
  });

  win.emitWebContents('did-fail-load', -105, 'ERR_NAME_NOT_RESOLVED');

  assert.equal(win.shown, 1);
  assert.equal(win.focused, 1);
  assert.deepEqual(triggers, ['did-fail-load']);
  assert.equal(timers.size, 0, 'fallback timers cleaned up on failure reveal');
});

test('closed disposes the coordinator so pending timers never touch a dead window', () => {
  const win = new FakeWindow();
  const timers = new FakeTimers();
  let reveals = 0;
  const controller = attachWindowReveal(win, {
    onReveal: () => {
      reveals += 1;
    },
    setTimer: timers.set,
    clearTimer: timers.clear,
  });

  assert.equal(timers.size, 1, 'the hard fallback timer is armed');
  win.destroyed = true;
  win.emit('closed');

  assert.equal(timers.size, 0, 'all timers cleared on close');
  assert.equal(controller.isRevealed(), false);

  // Even a stale callback / late event must not resurrect a destroyed window.
  timers.flush();
  win.emit('ready-to-show');
  assert.equal(win.shown, 0);
  assert.equal(reveals, 0);
});

test('revealNow() reveals early and suppresses every later path', () => {
  const win = new FakeWindow();
  const timers = new FakeTimers();
  const triggers: RevealTrigger[] = [];
  const controller = attachWindowReveal(win, {
    onReveal: (trigger) => {
      triggers.push(trigger);
    },
    setTimer: timers.set,
    clearTimer: timers.clear,
  });

  controller.revealNow();
  assert.equal(win.shown, 1);
  assert.equal(win.focused, 1);
  assert.deepEqual(triggers, ['manual']);
  assert.equal(controller.isRevealed(), true);
  assert.equal(timers.size, 0);

  // Second manual call is a no-op, as is every lifecycle signal afterwards.
  controller.revealNow();
  win.emit('ready-to-show');
  win.emitWebContents('did-finish-load');
  timers.flush();
  assert.equal(win.shown, 1);
  assert.equal(win.focused, 1);
  assert.deepEqual(triggers, ['manual']);
});

test('defaultSetTimer keeps the reveal timer ref\'d so Electron never suspends it', () => {
  const handle = defaultSetTimer(() => {}, 10_000) as {
    hasRef?: () => boolean;
  };
  try {
    if (typeof handle.hasRef === 'function') {
      assert.equal(handle.hasRef(), true, 'reveal timer must remain ref\'d');
    }
  } finally {
    clearTimeout(handle as Parameters<typeof clearTimeout>[0]);
  }
});
