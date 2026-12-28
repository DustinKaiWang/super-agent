import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SessionLifecycleRegistry,
  terminateProcessTree,
  type TrackedChildProcess,
} from '../src/session-lifecycle.js';

function createFakeChild(pid = 4242) {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const killCalls: Array<NodeJS.Signals | number | undefined> = [];
  const child: TrackedChildProcess & {
    exitCode: number | null;
    killed: boolean;
    emitExit: (code?: number | null) => void;
    killCalls: Array<NodeJS.Signals | number | undefined>;
  } = {
    pid,
    exitCode: null,
    killed: false,
    killCalls,
    kill(signal) {
      killCalls.push(signal);
      this.killed = true;
      return true;
    },
    once(event, listener) {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
      return child;
    },
    emitExit(code = 0) {
      this.exitCode = code;
      const list = listeners.get('exit') ?? [];
      listeners.delete('exit');
      for (const fn of list) fn(code, null);
    },
  };
  return child;
}

function createFakeTimers() {
  const pending: Array<{ id: number; fn: () => void; ms: number; cleared: boolean }> = [];
  let nextId = 1;
  return {
    pending,
    setTimeoutFn: ((fn: () => void, ms?: number) => {
      const record = { id: nextId++, fn, ms: ms ?? 0, cleared: false };
      pending.push(record);
      return { unref() {} } as unknown as NodeJS.Timeout & { _id: number };
    }) as unknown as typeof setTimeout,
    clearTimeoutFn: ((handle: NodeJS.Timeout) => {
      const found = pending.find((p) => !p.cleared && handle !== undefined);
      if (found) found.cleared = true;
    }) as unknown as typeof clearTimeout,
    runAll() {
      for (const p of [...pending]) {
        if (!p.cleared) {
          p.cleared = true;
          p.fn();
        }
      }
    },
  };
}

test('cancel aborts controller, invokes stream teardown safely, and is idempotent', () => {
  const timers = createFakeTimers();
  const groupKills: Array<{ pid: number; signal: NodeJS.Signals }> = [];
  const registry = new SessionLifecycleRegistry({
    platform: 'linux',
    graceMs: 2_500,
    killProcessGroup: (pid, signal) => groupKills.push({ pid, signal }),
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  const entry = registry.register('sess-1');
  let interrupted = 0;
  let closed = 0;
  let returned = 0;
  registry.attachStream(entry, {
    interrupt: () => {
      interrupted += 1;
      return Promise.reject(new Error('stream broken'));
    },
    close: () => {
      closed += 1;
      throw new Error('sync close error');
    },
    return: () => {
      returned += 1;
      return Promise.resolve({ done: true, value: undefined });
    },
  });

  const child = createFakeChild(777);
  registry.attachChild(entry, child);

  assert.equal(registry.cancel('sess-1'), true);
  assert.equal(entry.abortController.signal.aborted, true);
  assert.equal(interrupted, 1);
  assert.equal(closed, 1);
  assert.equal(returned, 1);
  assert.deepEqual(groupKills, [{ pid: 777, signal: 'SIGTERM' }]);

  // Idempotent second cancel does not duplicate signals or stream calls.
  assert.equal(registry.cancel('sess-1'), true);
  assert.equal(interrupted, 1);
  assert.deepEqual(groupKills, [{ pid: 777, signal: 'SIGTERM' }]);

  // Grace timer escalates to SIGKILL when child has not exited.
  timers.runAll();
  assert.deepEqual(groupKills, [
    { pid: 777, signal: 'SIGTERM' },
    { pid: 777, signal: 'SIGKILL' },
  ]);

  registry.cleanup('sess-1', entry);
  assert.equal(registry.has('sess-1'), false);
});

test('terminateProcessTree clears escalation timer on early exit and uses taskkill on win32', () => {
  const posixTimers = createFakeTimers();
  const groupKills: Array<{ pid: number; signal: NodeJS.Signals }> = [];
  const posixChild = createFakeChild(888);
  terminateProcessTree(posixChild, {
    platform: 'linux',
    graceMs: 2_000,
    killProcessGroup: (pid, signal) => groupKills.push({ pid, signal }),
    setTimeoutFn: posixTimers.setTimeoutFn,
    clearTimeoutFn: posixTimers.clearTimeoutFn,
  });
  posixChild.emitExit(0);
  posixTimers.runAll();
  assert.deepEqual(groupKills, [{ pid: 888, signal: 'SIGTERM' }]);

  const winTimers = createFakeTimers();
  const winTreeKills: number[] = [];
  const winChild = createFakeChild(999);
  terminateProcessTree(winChild, {
    platform: 'win32',
    graceMs: 2_000,
    forceKillWindowsTree: (pid) => winTreeKills.push(pid),
    setTimeoutFn: winTimers.setTimeoutFn,
    clearTimeoutFn: winTimers.clearTimeoutFn,
  });
  assert.deepEqual(winChild.killCalls, ['SIGTERM']);
  winTimers.runAll();
  assert.deepEqual(winTreeKills, [999]);
  assert.deepEqual(winChild.killCalls, ['SIGTERM', 'SIGKILL']);
});

test('late attach after cancel terminates immediately and stale cleanup keeps newer entry', () => {
  const timers = createFakeTimers();
  const groupKills: Array<{ pid: number; signal: NodeJS.Signals }> = [];
  const registry = new SessionLifecycleRegistry({
    platform: 'linux',
    graceMs: 2_500,
    killProcessGroup: (pid, signal) => groupKills.push({ pid, signal }),
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  const first = registry.register('sess-race');
  registry.cancel('sess-race');
  let lateInterrupted = 0;
  registry.attachStream(first, {
    interrupt: () => {
      lateInterrupted += 1;
    },
  });
  const lateChild = createFakeChild(1234);
  registry.attachChild(first, lateChild);
  assert.equal(lateInterrupted, 1);
  assert.deepEqual(groupKills, [{ pid: 1234, signal: 'SIGTERM' }]);

  const second = registry.register('sess-race');
  registry.cleanup('sess-race', first);
  assert.equal(registry.has('sess-race'), true);
  registry.cleanup('sess-race', second);
  assert.equal(registry.has('sess-race'), false);
});

test('cleanup after cancel keeps escalation timer alive while child is still running', () => {
  // POSIX: SIGKILL escalation still fires if cleanup() runs before child exits.
  const posixTimers = createFakeTimers();
  const groupKills: Array<{ pid: number; signal: NodeJS.Signals }> = [];
  const posixRegistry = new SessionLifecycleRegistry({
    platform: 'linux',
    graceMs: 2_500,
    killProcessGroup: (pid, signal) => groupKills.push({ pid, signal }),
    setTimeoutFn: posixTimers.setTimeoutFn,
    clearTimeoutFn: posixTimers.clearTimeoutFn,
  });

  const posixEntry = posixRegistry.register('sess-cleanup-posix');
  const posixChild = createFakeChild(5555);
  posixRegistry.attachChild(posixEntry, posixChild);

  assert.equal(posixRegistry.cancel('sess-cleanup-posix'), true);
  posixRegistry.cleanup('sess-cleanup-posix', posixEntry);
  assert.equal(posixRegistry.has('sess-cleanup-posix'), false);
  assert.deepEqual(groupKills, [{ pid: 5555, signal: 'SIGTERM' }]);

  posixTimers.runAll();
  assert.deepEqual(groupKills, [
    { pid: 5555, signal: 'SIGTERM' },
    { pid: 5555, signal: 'SIGKILL' },
  ]);

  // Win32: taskkill /T /F + SIGKILL still fire if cleanup() runs before child exits.
  const winTimers = createFakeTimers();
  const winTreeKills: number[] = [];
  const winRegistry = new SessionLifecycleRegistry({
    platform: 'win32',
    graceMs: 2_500,
    forceKillWindowsTree: (pid) => winTreeKills.push(pid),
    setTimeoutFn: winTimers.setTimeoutFn,
    clearTimeoutFn: winTimers.clearTimeoutFn,
  });

  const winEntry = winRegistry.register('sess-cleanup-win');
  const winChild = createFakeChild(6666);
  winRegistry.attachChild(winEntry, winChild);

  assert.equal(winRegistry.cancel('sess-cleanup-win'), true);
  winRegistry.cleanup('sess-cleanup-win', winEntry);
  assert.equal(winRegistry.has('sess-cleanup-win'), false);
  assert.deepEqual(winChild.killCalls, ['SIGTERM']);

  winTimers.runAll();
  assert.deepEqual(winTreeKills, [6666]);
  assert.deepEqual(winChild.killCalls, ['SIGTERM', 'SIGKILL']);

  // Once child has already exited, cleanup() clears the escalation timer normally.
  const exitedTimers = createFakeTimers();
  const exitedKills: Array<{ pid: number; signal: NodeJS.Signals }> = [];
  const exitedRegistry = new SessionLifecycleRegistry({
    platform: 'linux',
    graceMs: 2_500,
    killProcessGroup: (pid, signal) => exitedKills.push({ pid, signal }),
    setTimeoutFn: exitedTimers.setTimeoutFn,
    clearTimeoutFn: exitedTimers.clearTimeoutFn,
  });

  const exitedEntry = exitedRegistry.register('sess-cleanup-exited');
  const exitedChild = createFakeChild(7777);
  exitedRegistry.attachChild(exitedEntry, exitedChild);
  assert.equal(exitedRegistry.cancel('sess-cleanup-exited'), true);
  exitedChild.emitExit(0);
  exitedRegistry.cleanup('sess-cleanup-exited', exitedEntry);
  exitedTimers.runAll();
  assert.deepEqual(exitedKills, [{ pid: 7777, signal: 'SIGTERM' }]);
});

test('cancel() whose stream.return() ends iteration normally still marks the turn aborted', async () => {
  const registry = new SessionLifecycleRegistry({
    platform: 'linux',
    graceMs: 2_500,
    killProcessGroup: () => {},
  });
  const entry = registry.register('sess-stream-return');

  let returned = 0;
  let closed = false;
  let step = 0;
  const messages = [
    { type: 'system', subtype: 'init' },
    { type: 'result', result: 'late result that must not look like success' },
  ];
  const stream = {
    [Symbol.asyncIterator]() {
      return this;
    },
    async next() {
      if (closed || step >= messages.length) return { done: true, value: undefined };
      return { done: false, value: messages[step++] };
    },
    async return() {
      returned += 1;
      closed = true;
      return { done: true, value: undefined };
    },
  };
  registry.attachStream(entry, stream);

  const received: unknown[] = [];
  for await (const msg of stream) {
    received.push(msg);
    // User stop lands mid-stream: stream.return() resolves the loop normally
    // instead of throwing, so cancellation must be detected via the signal.
    registry.cancel('sess-stream-return');
  }

  assert.equal(returned, 1);
  assert.equal(received.length, 1);
  assert.equal(entry.abortController.signal.aborted, true);
  registry.cleanup('sess-stream-return', entry);
});
