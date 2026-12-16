import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { NodeMetrics, NodeSpecs } from '@super-agent/protocol';
import { SuperAgentDb } from '../src/db.ts';
import { Orchestrator } from '../src/orchestrator.ts';

const SPECS: NodeSpecs = {
  os: 'linux',
  arch: 'x64',
  runtime: 'host',
  cpuCores: 8,
  cpuLabel: 'Test CPU',
  ramTotalGb: 16,
  diskTotalGb: 128,
  cgroupLimited: false,
};

const METRICS: NodeMetrics = {
  cpuPct: 5,
  ramUsedGb: 2,
  ramFreeGb: 14,
  diskFreeGb: 100,
  gpu: null,
  activeOperators: 0,
  sampledAt: new Date('2026-01-01T00:00:00.000Z').toISOString(),
};

function addNode(db: SuperAgentDb, id: string): void {
  db.upsertNode({ id, name: id, status: 'online', specs: SPECS, metrics: METRICS });
}

function makeOrchestrator(db: SuperAgentDb): Orchestrator {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-queue-'));
  return new Orchestrator({
    db,
    harnessesRoot: path.join(root, 'harnesses'),
    uploadsDir: path.join(root, 'uploads'),
    worktreesRoot: path.join(root, 'worktrees'),
    apiBaseUrl: 'http://127.0.0.1:1',
    broadcast: () => {},
  });
}

function makeRepo(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sa-queue-repo-'));
}

function stubHarness(orchestrator: Orchestrator): void {
  const internal = orchestrator as unknown as {
    harnessManager: {
      runTurn: () => string;
      cancelSession: () => void;
      compactSession: () => Promise<unknown>;
    };
  };
  internal.harnessManager.runTurn = () => 'stub_req';
  internal.harnessManager.cancelSession = () => {};
}

function handleHarnessEvent(orchestrator: Orchestrator) {
  return (
    orchestrator as unknown as {
      handleHarnessEvent: (harnessId: string, event: unknown) => Promise<void>;
    }
  ).handleHarnessEvent.bind(orchestrator);
}

const USAGE = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: null };

function turnCompleted(sessionId: string, text: string) {
  return {
    type: 'turn_completed' as const,
    sessionId,
    providerSessionId: 'ps_after',
    text,
    summary: text,
    usage: USAGE,
  };
}

function cancelled(sessionId: string) {
  return { type: 'error' as const, sessionId, code: 'CANCELLED', message: '已取消' };
}

function userMsgTexts(db: SuperAgentDb, sessionId: string): string[] {
  return db
    .listSessionEvents(sessionId)
    .filter((e) => e.type === 'user_msg')
    .map((e) => String(e.payload.text));
}

async function setup() {
  const db = new SuperAgentDb(':memory:');
  addNode(db, 'node-a');
  const orchestrator = makeOrchestrator(db);
  stubHarness(orchestrator);
  // Register a real engine card so executeUserTurn reaches the stubbed harness
  // instead of the "no engine configured" guard.
  db.createHarness({ adapterId: 'claude-code', nodeId: 'node-a', name: 'Claude' });
  const project = await orchestrator.createProject({ name: 'demo', repoPath: makeRepo() });
  const session = orchestrator.createCommanderSession(project.id);
  return { db, orchestrator, project, session };
}

test('running session queues messages FIFO and auto-consumes after the turn ends', async () => {
  const { db, orchestrator, session } = await setup();
  const handle = handleHarnessEvent(orchestrator);

  const first = await orchestrator.sendUserMessage(session.id, 'first');
  assert.equal(first.queued, false);
  assert.equal(db.getSession(session.id)!.status, 'running');

  const a = await orchestrator.sendUserMessage(session.id, 'A');
  const b = await orchestrator.sendUserMessage(session.id, 'B');
  assert.equal(a.queued, true);
  assert.equal(b.queued, true);
  assert.deepEqual(orchestrator.getSessionQueue(session.id).map((i) => i.text), ['A', 'B']);

  // Natural end of the first turn auto-runs the head (A).
  await handle('claude-code', turnCompleted(session.id, 'first-done'));
  assert.deepEqual(orchestrator.getSessionQueue(session.id).map((i) => i.text), ['B']);
  assert.ok(userMsgTexts(db, session.id).includes('A'), 'A should have been executed');
  assert.equal(db.getSession(session.id)!.status, 'running');

  // Ending A auto-runs B.
  await handle('claude-code', turnCompleted(session.id, 'A-done'));
  assert.deepEqual(orchestrator.getSessionQueue(session.id), []);
  assert.ok(userMsgTexts(db, session.id).includes('B'), 'B should have been executed');

  // Ending B leaves the session idle with an empty queue.
  await handle('claude-code', turnCompleted(session.id, 'B-done'));
  assert.equal(db.getSession(session.id)!.status, 'idle');
});

test("mode 'interrupt' aborts the current turn, runs immediately, and keeps the rest of the queue", async () => {
  const { db, orchestrator, session } = await setup();
  const handle = handleHarnessEvent(orchestrator);

  await orchestrator.sendUserMessage(session.id, 'first');
  await orchestrator.sendUserMessage(session.id, 'A');
  await orchestrator.sendUserMessage(session.id, 'B');
  assert.deepEqual(orchestrator.getSessionQueue(session.id).map((i) => i.text), ['A', 'B']);

  const interrupt = await orchestrator.sendUserMessage(session.id, 'C', undefined, { mode: 'interrupt' });
  assert.equal(interrupt.queued, false);
  assert.equal(interrupt.interrupted, true);
  assert.deepEqual(orchestrator.getSessionQueue(session.id).map((i) => i.text), ['A', 'B']);
  assert.ok(userMsgTexts(db, session.id).includes('C'), 'interrupt message must execute immediately');

  // The aborted turn's terminal must NOT consume the old queue head nor clobber status.
  await handle('claude-code', cancelled(session.id));
  assert.deepEqual(orchestrator.getSessionQueue(session.id).map((i) => i.text), ['A', 'B']);
  assert.equal(db.getSession(session.id)!.status, 'running');

  // The interrupt turn finishing consumes the original head A.
  await handle('claude-code', turnCompleted(session.id, 'C-done'));
  assert.deepEqual(orchestrator.getSessionQueue(session.id).map((i) => i.text), ['B']);
  assert.ok(userMsgTexts(db, session.id).includes('A'));
});

test("mode 'interrupt' works when harness silently terminates aborted turn without CANCELLED event", async () => {
  const { db, orchestrator, session } = await setup();
  const handle = handleHarnessEvent(orchestrator);

  await orchestrator.sendUserMessage(session.id, 'first');
  await orchestrator.sendUserMessage(session.id, 'A');

  const interrupt = await orchestrator.sendUserMessage(session.id, 'C', undefined, { mode: 'interrupt' });
  assert.equal(interrupt.queued, false);
  assert.equal(interrupt.interrupted, true);

  // Silent-cancel adapters (antigravity/codex/deepseek) emit no CANCELLED event for the aborted turn.
  // When the interrupt turn finishes, it must complete and auto-consume A without getting stuck.
  await handle('antigravity', turnCompleted(session.id, 'C-done'));
  assert.deepEqual(orchestrator.getSessionQueue(session.id), []);
  assert.ok(userMsgTexts(db, session.id).includes('A'), 'A should auto-consume after interrupt turn finishes');
  assert.equal(db.getSession(session.id)!.status, 'running');

  await handle('antigravity', turnCompleted(session.id, 'A-done'));
  assert.equal(db.getSession(session.id)!.status, 'idle');
});

test('DELETE removes a queued message and steer runs a specific item first', async () => {
  const { db, orchestrator, session } = await setup();
  const handle = handleHarnessEvent(orchestrator);

  await orchestrator.sendUserMessage(session.id, 'first');
  const a = await orchestrator.sendUserMessage(session.id, 'A');
  const b = await orchestrator.sendUserMessage(session.id, 'B');
  assert.equal(a.queued && b.queued, true);

  // Withdraw A.
  const removed = orchestrator.removeQueuedMessage(session.id, a.queued ? a.item.id : '');
  assert.deepEqual(removed.map((i) => i.text), ['B']);

  const c = await orchestrator.sendUserMessage(session.id, 'C');
  assert.equal(c.queued, true);
  assert.deepEqual(orchestrator.getSessionQueue(session.id).map((i) => i.text), ['B', 'C']);

  // Steer C: pulled out of the queue and executed ahead of B.
  const steered = await orchestrator.steerQueuedMessage(session.id, c.queued ? c.item.id : '');
  assert.equal(steered.ok, true);
  assert.deepEqual(steered.queue.map((i) => i.text), ['B']);
  assert.ok(userMsgTexts(db, session.id).includes('C'));

  await handle('claude-code', cancelled(session.id));
  assert.deepEqual(orchestrator.getSessionQueue(session.id).map((i) => i.text), ['B']);

  await handle('claude-code', turnCompleted(session.id, 'C-done'));
  assert.deepEqual(orchestrator.getSessionQueue(session.id), []);
  assert.ok(userMsgTexts(db, session.id).includes('B'));
});

test('manual cancelSession keeps the queue and does not auto-consume', async () => {
  const { db, orchestrator, session } = await setup();
  const handle = handleHarnessEvent(orchestrator);

  await orchestrator.sendUserMessage(session.id, 'first');
  await orchestrator.sendUserMessage(session.id, 'A');
  assert.deepEqual(orchestrator.getSessionQueue(session.id).map((i) => i.text), ['A']);

  const cancelledSession = orchestrator.cancelSession(session.id);
  assert.equal(cancelledSession?.status, 'idle');
  assert.deepEqual(orchestrator.getSessionQueue(session.id).map((i) => i.text), ['A']);

  // Even a graceful terminal from the aborted turn must not consume the queue.
  await handle('claude-code', turnCompleted(session.id, 'aborted'));
  assert.deepEqual(orchestrator.getSessionQueue(session.id).map((i) => i.text), ['A']);
  assert.ok(!userMsgTexts(db, session.id).includes('A'), 'queued A must not run after manual stop');
});

test('queued results expose queueItemId/position and queue-start notifications identify items', async () => {
  const { orchestrator, session } = await setup();
  const handle = handleHarnessEvent(orchestrator);
  const started: Array<{
    sessionId: string;
    queueItemId: string;
    reason: 'dequeue' | 'interrupt';
    item: { id: string; text: string };
  }> = [];
  const unsub = orchestrator.onQueuedMessageStarted((info) => {
    started.push(info);
  });

  await orchestrator.sendUserMessage(session.id, 'first');
  const a = await orchestrator.sendUserMessage(session.id, 'A');
  const b = await orchestrator.sendUserMessage(session.id, 'B');
  assert.equal(a.queued, true);
  assert.equal(b.queued, true);
  if (a.queued && b.queued) {
    assert.equal(a.queueItemId, a.item.id);
    assert.equal(a.position, 1);
    assert.equal(b.queueItemId, b.item.id);
    assert.equal(b.position, 2);

    const steered = await orchestrator.steerQueuedMessage(session.id, b.queueItemId);
    assert.equal(steered.ok, true);
    assert.equal(started.length, 1);
    assert.equal(started[0]?.sessionId, session.id);
    assert.equal(started[0]?.queueItemId, b.queueItemId);
    assert.equal(started[0]?.reason, 'interrupt');
    assert.equal(started[0]?.item.text, 'B');

    await handle('claude-code', cancelled(session.id));
    await handle('claude-code', turnCompleted(session.id, 'B-done'));
    assert.equal(started.length, 2);
    assert.equal(started[1]?.queueItemId, a.queueItemId);
    assert.equal(started[1]?.reason, 'dequeue');
    assert.equal(started[1]?.item.text, 'A');
  }
  unsub();
});
