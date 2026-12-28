import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { NodeMetrics, NodeSpecs, Session } from '@super-agent/protocol';
import { SuperAgentDb } from '../src/db.ts';
import { Orchestrator } from '../src/orchestrator.ts';

const specs: NodeSpecs = {
  os: 'test-os',
  arch: 'test-arch',
  runtime: 'host',
  cpuCores: 1,
  cpuLabel: 'test-cpu',
  ramTotalGb: 1,
  diskTotalGb: 1,
  cgroupLimited: false,
};

const metrics: NodeMetrics = {
  cpuPct: 0,
  ramUsedGb: 0,
  ramFreeGb: 1,
  diskFreeGb: 1,
  gpu: null,
  activeOperators: 0,
  sampledAt: new Date().toISOString(),
};

function makeOrchestrator(): { db: SuperAgentDb; orchestrator: Orchestrator; root: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-orchestrator-safety-'));
  const db = new SuperAgentDb(':memory:');
  const orchestrator = new Orchestrator({
    db,
    harnessesRoot: path.join(root, 'harnesses'),
    uploadsDir: path.join(root, 'uploads'),
    worktreesRoot: path.join(root, 'worktrees'),
    apiBaseUrl: 'http://127.0.0.1:1',
    broadcast: () => {},
  });
  return { db, orchestrator, root };
}

function makeOperator(
  db: SuperAgentDb,
  projectId: string,
  repoPath: string,
  worktreePath: string,
): string {
  return db.createSession({
    projectId,
    role: 'operator',
    title: 'safety operator',
    nodeId: 'local-test',
    harnessId: 'claude-code',
    modelId: 'claude-x',
    branch: 'main',
    baseBranch: 'main',
    worktreePath,
    permissionLevel: 'workspace-auto',
    status: 'done',
  }).id;
}

test('deleteOperatorSession refuses to delete the main repository path', async () => {
  const { db, orchestrator, root } = makeOrchestrator();
  const harness = db.createHarness({ adapterId: 'claude-code', name: 'Claude Code', mode: 'cli' });
  const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-safety-repo-'));
  const project = await orchestrator.createProject({
    name: 'main-repo-guard',
    repoPath,
    defaultBranch: 'main',
    commanderHarnessId: harness.id,
    commanderModelId: 'claude-x',
  });
  const sentinel = path.join(repoPath, 'important.txt');
  fs.writeFileSync(sentinel, 'keep');
  const sessionId = makeOperator(db, project.id, repoPath, repoPath);

  const result = await orchestrator.deleteOperatorSession(sessionId);

  assert.equal(result.ok, true, 'the session record can still follow its existing cleanup contract');
  assert.equal(db.getSession(sessionId), null);
  assert.equal(fs.existsSync(sentinel), true);
  assert.equal(fs.readdirSync(repoPath).includes('important.txt'), true);
  assert.ok(root);
});

test('Commander cwd self-heals to the local repo when the old path is missing', async () => {
  const { db, orchestrator } = makeOrchestrator();
  const harness = db.createHarness({ adapterId: 'claude-code', name: 'Claude Code', mode: 'cli' });
  const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-safety-repo-'));
  const project = await orchestrator.createProject({
    name: 'local-cwd-heal',
    repoPath,
    defaultBranch: 'main',
    commanderHarnessId: harness.id,
    commanderModelId: 'claude-x',
  });
  const commander = db.getCommanderSession(project.id)!;
  const stalePath = path.join(repoPath, '..', `missing-${Date.now().toString(36)}`);
  db.updateSession(commander.id, { worktreePath: stalePath });

  await assert.rejects(() =>
    (orchestrator as unknown as {
      executeUserTurn: (
        session: typeof commander,
        text: string,
        source: 'user',
      ) => Promise<unknown>;
    }).executeUserTurn(db.getSession(commander.id)!, 'hello', 'user'),
  );

  assert.equal(db.getSession(commander.id)?.worktreePath, repoPath);
});

test('remote Commander cwd is never rewritten from local fs checks', async () => {
  const { db, orchestrator } = makeOrchestrator();
  db.upsertNode({
    id: 'remote-test',
    name: 'Remote',
    kind: 'remote',
    status: 'offline',
    specs,
    metrics,
  });
  const harness = db.createHarness({
    adapterId: 'claude-code',
    name: 'Remote Claude',
    mode: 'cli',
    nodeId: 'remote-test',
  });
  const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-safety-repo-'));
  const project = db.createProject({
    name: 'remote-cwd-guard',
    repoPath,
    defaultBranch: 'main',
    commanderHarnessId: harness.id,
    commanderModelId: 'claude-x',
  });
  const stalePath = path.join(repoPath, 'remote-worktree');
  const commander = db.createSession({
    projectId: project.id,
    role: 'commander',
    title: 'Commander',
    nodeId: 'remote-test',
    harnessId: harness.id,
    modelId: 'claude-x',
    branch: 'main',
    baseBranch: 'main',
    worktreePath: stalePath,
    permissionLevel: 'workspace-auto',
  });

  const session = await (orchestrator as unknown as {
    executeUserTurn: (
      session: typeof commander,
      text: string,
      source: 'user',
    ) => Promise<typeof commander>;
  }).executeUserTurn(db.getSession(commander.id)!, 'hello', 'user');

  assert.equal(session.worktreePath, stalePath);
  assert.equal(session.status, 'failed');
  assert.equal(fs.existsSync(stalePath), false);
});

test('deleteOperatorSession never removes a remote path on the local host', async () => {
  const { db, orchestrator } = makeOrchestrator();
  db.upsertNode({
    id: 'remote-delete',
    name: 'Remote Delete',
    kind: 'remote',
    status: 'offline',
    specs,
    metrics,
  });
  const harness = db.createHarness({ adapterId: 'claude-code', name: 'Remote Engine', mode: 'cli' });
  const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-safety-repo-'));
  const project = db.createProject({
    name: 'remote-delete-guard',
    repoPath,
    defaultBranch: 'main',
    commanderHarnessId: harness.id,
    commanderModelId: 'claude-x',
  });
  const remoteWorktreePath = path.join(repoPath, 'remote-worktree');
  fs.mkdirSync(remoteWorktreePath, { recursive: true });
  const sentinel = path.join(remoteWorktreePath, 'remote-data.txt');
  fs.writeFileSync(sentinel, 'do-not-delete');
  const sessionId = db.createSession({
    projectId: project.id,
    role: 'operator',
    title: 'remote operator',
    nodeId: 'remote-delete',
    harnessId: harness.id,
    modelId: 'claude-x',
    branch: 'main',
    baseBranch: 'main',
    worktreePath: remoteWorktreePath,
    permissionLevel: 'workspace-auto',
    status: 'done',
  }).id;

  const result = await orchestrator.deleteOperatorSession(sessionId);

  assert.equal(result.ok, true);
  assert.equal(db.getSession(sessionId), null);
  assert.equal(fs.existsSync(sentinel), true);
});

test('cleanupProjectOperators rechecks the session before reclaiming it', async () => {
  const { db, orchestrator } = makeOrchestrator();
  const harness = db.createHarness({ adapterId: 'claude-code', name: 'Claude Code', mode: 'cli' });
  const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-safety-repo-'));
  const project = db.createProject({
    name: 'race-guard',
    repoPath,
    defaultBranch: 'main',
    commanderHarnessId: harness.id,
    commanderModelId: 'claude-x',
  });
  db.createSession({
    projectId: project.id,
    role: 'commander',
    title: 'Commander',
    nodeId: 'local-test',
    harnessId: harness.id,
    modelId: 'claude-x',
    branch: 'main',
    baseBranch: 'main',
    permissionLevel: 'workspace-auto',
  });
  const sessionId = makeOperator(db, project.id, repoPath, repoPath);
  const checkedIds: string[] = [];
  const originalGetSession = db.getSession.bind(db);
  let raceInjected = false;
  (db as unknown as { getSession: (id: string) => unknown }).getSession = (id: string) => {
    if (!raceInjected && id === sessionId) {
      raceInjected = true;
      checkedIds.push(id);
      db.updateSession(id, { status: 'running' });
    }
    return originalGetSession(id);
  };

  const stats = await orchestrator.cleanupProjectOperators(project.id, 'all_finished');
  assert.equal(stats.deletedCount, 0);
  assert.equal(stats.reclaimedWorktrees, 0);
  assert.ok(checkedIds.includes(sessionId), 'the reclaim hook must be evaluated before deletion');
  assert.equal(db.getSession(sessionId)?.status, 'running');
  assert.ok(db.getSession(sessionId), 'a protected reactivated session must be skipped');
});


/* ==================== queued message provenance & cleanup ==================== */

const QUEUE_USAGE = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: null };

function stubHarness(orchestrator: Orchestrator): void {
  const internal = orchestrator as unknown as {
    harnessManager: { runTurn: () => string; cancelSession: () => void };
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

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 10));
}

async function setupQueueScenario(broadcasts?: unknown[]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-queue-source-'));
  const db = new SuperAgentDb(':memory:');
  db.upsertNode({ id: 'node-a', name: 'node-a', status: 'online', specs, metrics });
  const orchestrator = new Orchestrator({
    db,
    harnessesRoot: path.join(root, 'harnesses'),
    uploadsDir: path.join(root, 'uploads'),
    worktreesRoot: path.join(root, 'worktrees'),
    apiBaseUrl: 'http://127.0.0.1:1',
    broadcast: (msg) => {
      broadcasts?.push(msg);
    },
  });
  stubHarness(orchestrator);
  const harness = db.createHarness({ adapterId: 'claude-code', nodeId: 'node-a', name: 'Claude' });
  db.addCustomModel({ harnessId: harness.id, id: 'claude-sonnet-4-6', enabled: true });
  const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-queue-repo-'));
  const project = await orchestrator.createProject({ name: 'queue-source', repoPath });
  const commander = orchestrator.createCommanderSession(project.id);
  return { db, orchestrator, project, commander, repoPath, harness };
}

function createQueueOperator(
  db: SuperAgentDb,
  project: { id: string },
  repoPath: string,
  harnessId: string,
  parentSessionId: string,
): Session {
  return db.createSession({
    projectId: project.id,
    role: 'operator',
    parentSessionId,
    title: 'queued operator',
    nodeId: 'node-a',
    harnessId,
    modelId: 'claude-sonnet-4-6',
    branch: 'main',
    baseBranch: 'main',
    worktreePath: repoPath,
    permissionLevel: 'workspace-auto',
    status: 'idle',
  });
}

test('queued messages retain their source across enqueue, dequeue, and steer', async () => {
  const { db, orchestrator, project, repoPath, harness, commander } = await setupQueueScenario();
  const operator = createQueueOperator(db, project, repoPath, harness.id, commander.id);
  const handle = handleHarnessEvent(orchestrator);

  await orchestrator.sendUserMessage(operator.id, 'active turn');
  const userQueued = await orchestrator.sendUserMessage(operator.id, 'user note');
  const commanderQueued = await orchestrator.sendUserMessage(
    operator.id,
    'commander follow-up',
    undefined,
    { source: 'commander' },
  );
  const patrolQueued = await orchestrator.sendUserMessage(operator.id, 'patrol note', undefined, {
    source: 'patrol',
  });
  const systemQueued = await orchestrator.sendUserMessage(operator.id, 'system note', undefined, {
    source: 'system',
  });
  assert.equal(
    userQueued.queued && commanderQueued.queued && patrolQueued.queued && systemQueued.queued,
    true,
  );
  assert.deepEqual(
    orchestrator.getSessionQueue(operator.id).map((item) => [item.text, item.source]),
    [
      ['user note', 'user'],
      ['commander follow-up', 'commander'],
      ['patrol note', 'patrol'],
      ['system note', 'system'],
    ],
  );

  await handle('claude-code', {
    type: 'turn_completed',
    sessionId: operator.id,
    providerSessionId: null,
    text: 'active done',
    summary: 'active done',
    usage: QUEUE_USAGE,
  });
  await flushMicrotasks();
  const userEvent = db
    .listSessionEvents(operator.id)
    .find((e) => e.type === 'user_msg' && e.payload.text === 'user note');
  assert.equal(userEvent?.payload.source, 'user', 'dequeued user item keeps the user source');

  await handle('claude-code', {
    type: 'turn_completed',
    sessionId: operator.id,
    providerSessionId: null,
    text: 'user done',
    summary: 'user done',
    usage: QUEUE_USAGE,
  });
  await flushMicrotasks();
  const commanderEvent = db
    .listSessionEvents(operator.id)
    .find((e) => e.type === 'commander_dispatch' && e.payload.text === 'commander follow-up');
  assert.equal(
    commanderEvent?.payload.source,
    'commander',
    'dequeued commander item keeps its source',
  );

  const patrolItem = orchestrator.getSessionQueue(operator.id).find((item) => item.source === 'patrol');
  assert.ok(patrolItem, 'patrol item should still be queued');
  const steered = await orchestrator.steerQueuedMessage(operator.id, patrolItem.id);
  assert.equal(steered.ok, true);
  const patrolEvent = db
    .listSessionEvents(operator.id)
    .find((e) => e.type === 'user_msg' && e.payload.text === 'patrol note');
  assert.equal(patrolEvent?.payload.source, 'patrol', 'steered patrol item keeps its source');
});

test('a failed turn purges non-user queued messages and keeps user items', async () => {
  const broadcasts: Array<{ type?: string; sessionId?: string; queue?: Array<{ text?: string }> }> = [];
  const { db, orchestrator, project, repoPath, harness, commander } = await setupQueueScenario(broadcasts);
  const operator = createQueueOperator(db, project, repoPath, harness.id, commander.id);
  const handle = handleHarnessEvent(orchestrator);

  await orchestrator.sendUserMessage(operator.id, 'active turn');
  await orchestrator.sendUserMessage(operator.id, 'user follow-up');
  await orchestrator.sendUserMessage(operator.id, 'commander follow-up', undefined, {
    source: 'commander',
  });
  await orchestrator.sendUserMessage(operator.id, 'system note', undefined, { source: 'system' });

  broadcasts.length = 0;
  await handle('claude-code', {
    type: 'error',
    sessionId: operator.id,
    code: 'API_ERROR',
    message: 'boom',
  });

  assert.equal(db.getSession(operator.id)!.status, 'failed');
  assert.deepEqual(
    orchestrator.getSessionQueue(operator.id).map((item) => [item.text, item.source]),
    [['user follow-up', 'user']],
  );
  const queueBroadcast = broadcasts.find(
    (msg) => msg.type === 'session.queue' && msg.sessionId === operator.id,
  );
  assert.ok(queueBroadcast, 'purging non-user items must broadcast session.queue');
  assert.deepEqual(queueBroadcast!.queue?.map((item) => item.text), ['user follow-up']);
});

test('IDLE_TIMEOUT purges non-user queued messages and keeps user items', async () => {
  const { db, orchestrator, project, repoPath, harness, commander } = await setupQueueScenario();
  const operator = createQueueOperator(db, project, repoPath, harness.id, commander.id);
  await orchestrator.sendUserMessage(operator.id, 'active turn');
  await orchestrator.sendUserMessage(operator.id, 'user follow-up');
  await orchestrator.sendUserMessage(operator.id, 'commander follow-up', undefined, {
    source: 'commander',
  });

  await (
    orchestrator as unknown as {
      handleOperatorIdleTimeout: (info: {
        sessionId: string;
        phase: 'model';
        idleMs: number;
        openTools: number;
      }) => Promise<void>;
    }
  ).handleOperatorIdleTimeout({
    sessionId: operator.id,
    phase: 'model',
    idleMs: 300_000,
    openTools: 0,
  });

  assert.equal(db.getSession(operator.id)!.status, 'failed');
  assert.deepEqual(
    orchestrator.getSessionQueue(operator.id).map((item) => [item.text, item.source]),
    [['user follow-up', 'user']],
  );
});

test('patrol abort purges non-user queued messages and keeps user items', async () => {
  const { db, orchestrator, project, repoPath, harness, commander } = await setupQueueScenario();
  const operator = createQueueOperator(db, project, repoPath, harness.id, commander.id);
  await orchestrator.sendUserMessage(operator.id, 'active turn');
  await orchestrator.sendUserMessage(operator.id, 'user follow-up');
  await orchestrator.sendUserMessage(operator.id, 'system note', undefined, { source: 'system' });

  (
    orchestrator as unknown as {
      abortOperatorForPatrol: (
        session: Session,
        reason: string,
        signal: { kind: 'budget_exceeded'; detail: string; elapsedMs: number },
        toolCalls: number,
        failedToolCalls: number,
      ) => void;
    }
  ).abortOperatorForPatrol(
    db.getSession(operator.id)!,
    'tool budget exceeded',
    { kind: 'budget_exceeded', detail: 'tool budget exceeded', elapsedMs: 1000 },
    300,
    0,
  );

  assert.equal(db.getSession(operator.id)!.status, 'failed');
  assert.deepEqual(
    orchestrator.getSessionQueue(operator.id).map((item) => [item.text, item.source]),
    [['user follow-up', 'user']],
  );
});

test('Commander pending wakeups drain after a non-manual error-to-idle transition', async () => {
  const { db, orchestrator, project, commander } = await setupQueueScenario();
  const handle = handleHarnessEvent(orchestrator);
  const internal = orchestrator as unknown as {
    enqueueCommanderWakeup: (commanderId: string, projectId: string, prompt: string) => void;
    commanderPendingQueue: Map<string, Array<{ prompt: string }>>;
  };
  const enqueueWakeup = internal.enqueueCommanderWakeup.bind(orchestrator);

  await orchestrator.sendUserMessage(commander.id, 'commander active turn');
  assert.equal(db.getSession(commander.id)!.status, 'running');
  enqueueWakeup(commander.id, project.id, 'wakeup one');
  enqueueWakeup(commander.id, project.id, 'wakeup two');
  assert.equal(internal.commanderPendingQueue.get(commander.id)?.length, 2);

  await handle('claude-code', {
    type: 'error',
    sessionId: commander.id,
    code: 'CANCELLED',
    message: 'provider aborted',
  });
  await flushMicrotasks();

  const pending = internal.commanderPendingQueue.get(commander.id);
  assert.equal(pending?.length, 1, 'only one pending wakeup starts per idle transition');
  assert.equal(pending?.[0].prompt, 'wakeup two');
  assert.equal(db.getSession(commander.id)!.status, 'running');
  const dispatches = db
    .listSessionEvents(commander.id)
    .filter((e) => e.type === 'commander_dispatch');
  assert.deepEqual(
    dispatches.map((e) => e.payload.text),
    ['wakeup one'],
  );

  await handle('claude-code', {
    type: 'turn_completed',
    sessionId: commander.id,
    providerSessionId: null,
    text: 'wakeup one done',
    summary: 'wakeup one done',
    usage: QUEUE_USAGE,
  });
  await flushMicrotasks();
  assert.equal(internal.commanderPendingQueue.get(commander.id)?.length ?? 0, 0);
  assert.equal(db.getSession(commander.id)!.status, 'running');
  const afterDispatches = db
    .listSessionEvents(commander.id)
    .filter((e) => e.type === 'commander_dispatch');
  assert.deepEqual(
    afterDispatches.map((e) => e.payload.text),
    ['wakeup one', 'wakeup two'],
  );
});

test('manual Commander cancel keeps pending wakeups parked', async () => {
  const { db, orchestrator, project, commander } = await setupQueueScenario();
  const handle = handleHarnessEvent(orchestrator);
  const internal = orchestrator as unknown as {
    enqueueCommanderWakeup: (commanderId: string, projectId: string, prompt: string) => void;
    commanderPendingQueue: Map<string, Array<{ prompt: string }>>;
  };
  const enqueueWakeup = internal.enqueueCommanderWakeup.bind(orchestrator);

  await orchestrator.sendUserMessage(commander.id, 'commander active turn');
  enqueueWakeup(commander.id, project.id, 'wakeup parked');
  orchestrator.cancelSession(commander.id);

  await handle('claude-code', {
    type: 'error',
    sessionId: commander.id,
    code: 'CANCELLED',
    message: 'cancelled',
  });
  await flushMicrotasks();

  assert.equal(internal.commanderPendingQueue.get(commander.id)?.length, 1);
  assert.equal(db.getSession(commander.id)!.status, 'idle');
  const dispatches = db
    .listSessionEvents(commander.id)
    .filter((e) => e.type === 'commander_dispatch');
  assert.deepEqual(dispatches.map((e) => e.payload.text), []);
  const activeTurn = db
    .listSessionEvents(commander.id)
    .find((e) => e.type === 'user_msg' && e.payload.text === 'commander active turn');
  assert.ok(activeTurn, 'the active turn was started before the manual cancel');
});
