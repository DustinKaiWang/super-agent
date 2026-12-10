import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { HarnessManager, type HarnessEvent } from '@super-agent/node-runtime';

/**
 * Regression tests for the P0 crash: spawning a harness whose executable is
 * missing (e.g. no system Python -> ENOENT) used to raise an uncaught 'error'
 * event on the child process and take down the whole backend.
 *
 * The fixtures below point at executables that are guaranteed not to exist.
 * `./__nonexistent_python__/python3` also exercises the friendly bilingual
 * "missing system Python" message branch in the runner.
 */

function makeBrokenHarnessRoot(manifestId: string, command: string[]): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `sa-harness-${manifestId}-`));
  // Harnesses live as root/<harness-id>/manifest.json per the discovery layout.
  const dir = path.join(root, manifestId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({ id: manifestId, name: manifestId, command }),
  );
  return root;
}

const UNCAUGHT: unknown[] = [];
process.on('uncaughtException', (err) => {
  UNCAUGHT.push(err);
});

/** Wait until `predicate` becomes true or `timeoutMs` elapses (fails then). */
async function waitFor(predicate: () => boolean, timeoutMs = 5_000, what = 'condition'): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test('probe() fails fast with a friendly message when the harness runtime is missing', async () => {
  const root = makeBrokenHarnessRoot('no-python-probe', [
    './__nonexistent_python__/python3',
    '-u',
    'adapter.py',
  ]);
  const manager = new HarnessManager(root);
  try {
    const start = Date.now();
    await assert.rejects(
      () => manager.probe('no-python-probe', undefined, 15_000),
      (err: Error) => /Python/i.test(err.message),
    );
    const elapsed = Date.now() - start;
    // Must reject via spawn_error long before the 15s probe timeout.
    assert.ok(elapsed < 5_000, `probe() took ${elapsed}ms, expected a fast failure`);
    assert.equal(UNCAUGHT.length, 0);
  } finally {
    manager.disposeAll();
  }
});

test('runTurn() reports a spawn_error event to sessions instead of crashing', async () => {
  const root = makeBrokenHarnessRoot('no-python-turn', [
    './__nonexistent_python__/python3',
    '-u',
    'adapter.py',
  ]);
  const manager = new HarnessManager(root);
  const forwarded: { harnessId: string; event: HarnessEvent }[] = [];
  manager.on('event', (item: { harnessId: string; event: HarnessEvent }) => {
    forwarded.push(item);
  });
  try {
    const reqId = manager.runTurn({
      harnessId: 'no-python-turn',
      sessionId: 'sess-1',
      model: 'test-model',
      cwd: root,
      permissionLevel: 'read-only',
      prompt: 'hello',
    });
    assert.ok(reqId.startsWith('turn_'));

    await waitFor(
      () =>
        forwarded.some(
          (item) =>
            item.harnessId === 'no-python-turn' &&
            item.event.type === 'error' &&
            item.event.code === 'spawn_error',
        ),
      5_000,
      'spawn_error event',
    );

    const spawnErrors = forwarded.filter(
      (item) => item.event.type === 'error' && item.event.code === 'spawn_error',
    );
    assert.equal(spawnErrors.length, 1, 'spawn_error must be emitted exactly once per attempt');
    assert.match(spawnErrors[0].event.message, /Python/i);
    assert.equal(UNCAUGHT.length, 0);
  } finally {
    manager.disposeAll();
  }
});

test('state stays consistent: repeated probes after a failed spawn still fail fast', async () => {
  const root = makeBrokenHarnessRoot('no-python-retry', ['__nonexistent_python_bin__']);
  const manager = new HarnessManager(root);
  try {
    for (let i = 0; i < 2; i++) {
      await assert.rejects(
        () => manager.probe('no-python-retry', undefined, 15_000),
        (err: Error) => /no-python-retry/.test(err.message),
      );
    }
    assert.equal(UNCAUGHT.length, 0);
  } finally {
    manager.disposeAll();
  }
});
