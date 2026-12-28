import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ProjectWriteLockManager } from '../src/project-write-lock.ts';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('acquire on an idle project returns an idempotent release callback', async () => {
  const manager = new ProjectWriteLockManager();
  const release = await manager.acquire('proj-a', 'holder-a', {
    reason: 'operator write',
  });

  const status = manager.getStatus('proj-a');
  assert.equal(status.projectId, 'proj-a');
  assert.equal(status.holderId, 'holder-a');
  assert.equal(status.reason, 'operator write');
  assert.equal(status.queueLength, 0);
  assert.deepEqual(status.queuedHolderIds, []);
  assert.equal(typeof status.acquiredAt, 'string');
  assert.equal(Number.isNaN(Date.parse(status.acquiredAt ?? '')), false);
  assert.equal(manager.isLocked('proj-a'), true);

  release();
  release();
  assert.equal(manager.release('proj-a', 'holder-a'), false);
  assert.equal(manager.isLocked('proj-a'), false);
  assert.deepEqual(manager.getStatus('proj-a'), {
    projectId: 'proj-a',
    holderId: null,
    queueLength: 0,
    queuedHolderIds: [],
  });
});

test('three concurrent writers execute in strict FIFO order without overlap', async () => {
  const manager = new ProjectWriteLockManager();
  const events: string[] = [];
  let activeWriters = 0;
  let maxActiveWriters = 0;

  const firstRelease = await manager.acquire('proj-a', 'writer-1');
  activeWriters += 1;
  maxActiveWriters = Math.max(maxActiveWriters, activeWriters);
  events.push('start:writer-1');

  const runQueuedWriter = async (holderId: string, holdMs: number): Promise<void> => {
    const release = await manager.acquire('proj-a', holderId);
    activeWriters += 1;
    maxActiveWriters = Math.max(maxActiveWriters, activeWriters);
    assert.equal(activeWriters, 1, 'writers must not overlap');
    events.push(`start:${holderId}`);
    await delay(holdMs);
    events.push(`end:${holderId}`);
    activeWriters -= 1;
    release();
  };

  const second = runQueuedWriter('writer-2', 15);
  const third = runQueuedWriter('writer-3', 15);

  assert.equal(manager.getStatus('proj-a').queueLength, 2);
  assert.deepEqual(manager.getStatus('proj-a').queuedHolderIds, [
    'writer-2',
    'writer-3',
  ]);

  events.push('end:writer-1');
  activeWriters -= 1;
  firstRelease();
  await Promise.all([second, third]);

  assert.deepEqual(events, [
    'start:writer-1',
    'end:writer-1',
    'start:writer-2',
    'end:writer-2',
    'start:writer-3',
    'end:writer-3',
  ]);
  assert.equal(maxActiveWriters, 1);
  assert.equal(manager.isLocked('proj-a'), false);
});

test('tryAcquire succeeds only when the project is idle and unqueued', async () => {
  const manager = new ProjectWriteLockManager();

  const first = manager.tryAcquire('proj-a', 'holder-a', 'git init');
  assert.notEqual(first, null);
  if (first === null) return;

  assert.equal(manager.isLocked('proj-a'), true);
  assert.equal(manager.getStatus('proj-a').holderId, 'holder-a');
  assert.equal(manager.getStatus('proj-a').reason, 'git init');
  assert.equal(manager.tryAcquire('proj-a', 'holder-b'), null);
  assert.equal(manager.release('proj-a', 'someone-else'), false);
  assert.equal(manager.release('proj-a', 'holder-a'), true);

  first();
  assert.equal(manager.isLocked('proj-a'), false);

  const second = manager.tryAcquire('proj-a', 'holder-b');
  assert.notEqual(second, null);
  if (second === null) return;

  const waiting = manager.acquire('proj-a', 'holder-c');
  assert.deepEqual(manager.getStatus('proj-a').queuedHolderIds, ['holder-c']);
  assert.equal(manager.tryAcquire('proj-a', 'holder-d'), null);

  second();
  const waitingRelease = await waiting;
  assert.equal(manager.getStatus('proj-a').holderId, 'holder-c');
  waitingRelease();
  assert.equal(manager.isLocked('proj-a'), false);
});

test('pre-aborted signals reject immediately without acquiring or queueing', async () => {
  const manager = new ProjectWriteLockManager();
  const controller = new AbortController();
  controller.abort(new Error('already cancelled'));

  await assert.rejects(
    manager.acquire('proj-a', 'holder-a', { signal: controller.signal }),
    /already cancelled/,
  );
  assert.equal(manager.isLocked('proj-a'), false);
  assert.deepEqual(manager.getStatus('proj-a'), {
    projectId: 'proj-a',
    holderId: null,
    queueLength: 0,
    queuedHolderIds: [],
  });
});

test('aborting a middle waiter removes only that waiter and advances the queue', async () => {
  const manager = new ProjectWriteLockManager();
  const firstRelease = await manager.acquire('proj-a', 'holder-1');
  const order: string[] = [];

  const second = manager.acquire('proj-a', 'holder-2').then((release) => {
    order.push('holder-2');
    release();
  });

  const controller = new AbortController();
  const thirdOutcome = manager
    .acquire('proj-a', 'holder-3', { signal: controller.signal })
    .then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    );

  const fourth = manager.acquire('proj-a', 'holder-4').then((release) => {
    order.push('holder-4');
    release();
  });

  assert.deepEqual(manager.getStatus('proj-a').queuedHolderIds, [
    'holder-2',
    'holder-3',
    'holder-4',
  ]);

  controller.abort(new Error('cancelled middle waiter'));
  const thirdResult = await thirdOutcome;
  assert.equal(thirdResult.ok, false);
  if (!thirdResult.ok) {
    assert.ok(thirdResult.error instanceof Error);
    assert.match(thirdResult.error.message, /cancelled middle waiter/);
  }

  assert.deepEqual(manager.getStatus('proj-a').queuedHolderIds, [
    'holder-2',
    'holder-4',
  ]);

  firstRelease();
  await Promise.all([second, fourth]);
  assert.deepEqual(order, ['holder-2', 'holder-4']);
  assert.equal(manager.isLocked('proj-a'), false);
});

test('a timed-out middle waiter is removed and does not block later waiters', async () => {
  const manager = new ProjectWriteLockManager();
  const firstRelease = await manager.acquire('proj-a', 'holder-1');
  const order: string[] = [];

  const second = manager.acquire('proj-a', 'holder-2').then((release) => {
    order.push('holder-2');
    release();
  });

  const thirdOutcome = manager
    .acquire('proj-a', 'holder-3', { timeoutMs: 25 })
    .then(
      (release) => {
        order.push('holder-3');
        release();
        return { ok: true as const };
      },
      (error: unknown) => ({ ok: false as const, error }),
    );

  const fourth = manager.acquire('proj-a', 'holder-4').then((release) => {
    order.push('holder-4');
    release();
  });

  assert.deepEqual(manager.getStatus('proj-a').queuedHolderIds, [
    'holder-2',
    'holder-3',
    'holder-4',
  ]);

  const thirdResult = await thirdOutcome;
  assert.equal(thirdResult.ok, false);
  if (!thirdResult.ok) {
    assert.ok(thirdResult.error instanceof Error);
    assert.equal(thirdResult.error.name, 'TimeoutError');
    assert.match(thirdResult.error.message, /timed out/i);
  }

  assert.deepEqual(manager.getStatus('proj-a').queuedHolderIds, [
    'holder-2',
    'holder-4',
  ]);

  firstRelease();
  await Promise.all([second, fourth]);
  assert.deepEqual(order, ['holder-2', 'holder-4']);
  assert.equal(manager.isLocked('proj-a'), false);
});

test('different projects are fully independent', async () => {
  const manager = new ProjectWriteLockManager();
  const releaseA = await manager.acquire('proj-a', 'holder-1');
  const releaseB = await manager.acquire('proj-b', 'holder-1');

  assert.equal(manager.getStatus('proj-a').holderId, 'holder-1');
  assert.equal(manager.getStatus('proj-b').holderId, 'holder-1');

  const waitingB = manager.acquire('proj-b', 'holder-2');
  assert.deepEqual(manager.getStatus('proj-a').queuedHolderIds, []);
  assert.deepEqual(manager.getStatus('proj-b').queuedHolderIds, ['holder-2']);

  releaseA();
  assert.equal(manager.isLocked('proj-a'), false);
  assert.equal(manager.getStatus('proj-b').holderId, 'holder-1');

  releaseB();
  const releaseB2 = await waitingB;
  assert.equal(manager.getStatus('proj-b').holderId, 'holder-2');
  releaseB2();
  assert.equal(manager.isLocked('proj-b'), false);
});

test('onHolderChange fires on every transition and callback errors are isolated', async () => {
  const transitions: Array<[string, string | null]> = [];
  const manager = new ProjectWriteLockManager({
    onHolderChange: (projectId, holderId) => {
      transitions.push([projectId, holderId]);
      throw new Error('persistence failed');
    },
  });

  const firstRelease = await manager.acquire('proj-a', 'holder-1');
  const second = manager.acquire('proj-a', 'holder-2');

  firstRelease();
  const secondRelease = await second;
  secondRelease();

  assert.deepEqual(transitions, [
    ['proj-a', 'holder-1'],
    ['proj-a', 'holder-2'],
    ['proj-a', null],
  ]);
  assert.equal(manager.isLocked('proj-a'), false);
});

test('duplicate holders are rejected and resetProject clears holder and waiters', async () => {
  const transitions: Array<[string, string | null]> = [];
  const manager = new ProjectWriteLockManager({
    onHolderChange: (projectId, holderId) => {
      transitions.push([projectId, holderId]);
    },
  });

  const firstRelease = await manager.acquire('proj-a', 'holder-a');

  await assert.rejects(
    manager.acquire('proj-a', 'holder-a'),
    (error: unknown) =>
      error instanceof Error &&
      error.message === 'Write lock already held by holder-a',
  );

  const second = manager.acquire('proj-a', 'holder-b');
  await assert.rejects(
    manager.acquire('proj-a', 'holder-b'),
    (error: unknown) =>
      error instanceof Error && /already queued/.test(error.message),
  );

  const third = manager.acquire('proj-a', 'holder-c');
  const pending = Promise.allSettled([second, third]);

  manager.resetProject('proj-a', 'project deleted');
  const results = await pending;
  for (const result of results) {
    assert.equal(result.status, 'rejected');
    if (result.status === 'rejected') {
      assert.ok(result.reason instanceof Error);
      assert.match(result.reason.message, /reset.*project deleted/i);
    }
  }

  assert.equal(manager.isLocked('proj-a'), false);
  assert.deepEqual(manager.getStatus('proj-a'), {
    projectId: 'proj-a',
    holderId: null,
    queueLength: 0,
    queuedHolderIds: [],
  });
  assert.equal(manager.release('proj-a', 'holder-a'), false);

  const freshRelease = await manager.acquire('proj-a', 'holder-a');
  firstRelease();
  assert.equal(manager.getStatus('proj-a').holderId, 'holder-a');
  freshRelease();
  assert.equal(manager.isLocked('proj-a'), false);

  assert.deepEqual(transitions, [
    ['proj-a', 'holder-a'],
    ['proj-a', null],
    ['proj-a', 'holder-a'],
    ['proj-a', null],
  ]);
});
