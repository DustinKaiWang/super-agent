import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { DiffFile, NodeMetrics, NodeSpecs, Session } from '@super-agent/protocol';
import { SuperAgentDb } from '../src/db.ts';
import { Orchestrator, popNextCommanderWakeup } from '../src/orchestrator.ts';
import {
  DEFAULT_OPERATOR_COMPLETION_BATCH_MS,
  OperatorCompletionBatcher,
  buildOperatorCompletionReceipt,
  formatOperatorCompletionReceipts,
  hasOtherRunningOperator,
  type OperatorCompletionReceipt,
} from '../src/operator-completion-batch.ts';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await delay(10);
  }
}

function session(id: string, title: string, summary = `${title} 完成`): Session {
  return {
    id,
    title,
    nodeId: 'node-a',
    harnessId: 'claude-code',
    modelId: 'claude-sonnet-4-6',
    branch: 'sa/op',
    summary,
  } as Session;
}

function diff(file: string, lineCount = 2): DiffFile[] {
  return [
    {
      file,
      kind: 'M',
      add: lineCount,
      del: 0,
      lines: Array.from({ length: lineCount }, (_, index) => ({
        type: 'add' as const,
        content: `line ${index}`,
      })),
    },
  ];
}

test('single Operator completion flushes immediately with zero delay', () => {
  const flushes: Array<{ commanderId: string; projectId: string; receipts: OperatorCompletionReceipt[] }> = [];
  const batcher = new OperatorCompletionBatcher({
    windowMs: DEFAULT_OPERATOR_COMPLETION_BATCH_MS,
    onFlush: (commanderId, projectId, receipts) => flushes.push({ commanderId, projectId, receipts }),
  });
  const receipt = buildOperatorCompletionReceipt(session('op-1', '任务一'), diff('src/a.ts'));
  batcher.submit('cmd-1', 'proj-1', receipt, false);

  assert.equal(flushes.length, 1, 'last/only Operator must trigger immediately');
  assert.deepEqual(flushes[0].receipts.map((r) => r.operatorId), ['op-1']);
  assert.match(formatOperatorCompletionReceipts(flushes[0].receipts), /Operator ID: op-1/);
  batcher.dispose();
});

test('three concurrent Operator completions merge into one wakeup with zero lost receipts', async () => {
  const flushes: OperatorCompletionReceipt[][] = [];
  const batcher = new OperatorCompletionBatcher({
    windowMs: 5_000,
    onFlush: (_commanderId, _projectId, receipts) => flushes.push(receipts),
  });
  const receipts = [
    buildOperatorCompletionReceipt(session('op-1', '任务一', '完成\n第一只'), diff('src/a.ts')),
    buildOperatorCompletionReceipt(session('op-2', '任务二', '第二只完成'), diff('src/b.ts')),
    buildOperatorCompletionReceipt(session('op-3', '任务三', '第三只完成'), diff('src/c.ts')),
  ];

  batcher.submit('cmd-1', 'proj-1', receipts[0], true);
  batcher.submit('cmd-1', 'proj-1', receipts[1], true);
  assert.equal(flushes.length, 0, 'held while another Operator is still running');
  batcher.submit('cmd-1', 'proj-1', receipts[2], false);

  assert.equal(flushes.length, 1, 'last Operator flushes exactly one combined wakeup');
  assert.deepEqual(flushes[0].map((r) => r.operatorId), ['op-1', 'op-2', 'op-3']);
  const message = formatOperatorCompletionReceipts(flushes[0]);
  assert.match(message, /本批 3 只/);
  for (const receipt of receipts) {
    assert.match(message, new RegExp(receipt.operatorId));
    assert.match(message, new RegExp(receipt.title));
    assert.match(message, new RegExp(receipt.changedFiles[0].file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
  assert.match(message, /完成 第一只/);
  batcher.dispose();
});

test('consumed receipts are skipped on submit and again right before flushing a buffered bucket', () => {
  const flushes: OperatorCompletionReceipt[][] = [];
  const consumed = new Set<string>();
  const batcher = new OperatorCompletionBatcher({
    windowMs: 5_000,
    isConsumed: (receipt) => consumed.has(receipt.operatorId),
    onFlush: (_commanderId, _projectId, receipts) => flushes.push(receipts),
  });

  const op1 = buildOperatorCompletionReceipt(session('op-1', '任务一'), []);
  const op2 = buildOperatorCompletionReceipt(session('op-2', '任务二'), []);
  const op3 = buildOperatorCompletionReceipt(session('op-3', '任务三'), []);

  // op-1 already consumed → dropped at submit time.
  consumed.add('op-1');
  batcher.submit('cmd-1', 'proj-1', op1, true);
  batcher.submit('cmd-1', 'proj-1', op2, true);
  // op-3 is consumed while the bucket is buffered (Commander inspected it meanwhile).
  consumed.add('op-3');
  batcher.submit('cmd-1', 'proj-1', op3, false);

  assert.equal(flushes.length, 1, 'one combined flush');
  assert.deepEqual(flushes[0].map((r) => r.operatorId), ['op-2'], 'consumed receipts never re-wake');
  batcher.dispose();
});

test('a bucket whose receipts were all consumed flushes nothing at all', async () => {
  const flushes: OperatorCompletionReceipt[][] = [];
  const consumed = new Set<string>();
  const batcher = new OperatorCompletionBatcher({
    windowMs: 20,
    isConsumed: (receipt) => consumed.has(receipt.operatorId),
    onFlush: (_commanderId, _projectId, receipts) => flushes.push(receipts),
  });

  batcher.submit('cmd-1', 'proj-1', buildOperatorCompletionReceipt(session('op-1', '任务一'), []), true);
  consumed.add('op-1');
  batcher.flush('cmd-1');
  await delay(40);

  assert.equal(flushes.length, 0, 'no wakeup when everything was already consumed');
  batcher.dispose();
});

test('completion buffer flushes when the short window expires', async () => {
  const flushes: OperatorCompletionReceipt[][] = [];
  const batcher = new OperatorCompletionBatcher({
    windowMs: 25,
    onFlush: (_commanderId, _projectId, receipts) => flushes.push(receipts),
  });
  batcher.submit('cmd-1', 'proj-1', buildOperatorCompletionReceipt(session('op-1', '任务一'), []), true);
  batcher.submit('cmd-1', 'proj-1', buildOperatorCompletionReceipt(session('op-2', '任务二'), []), true);
  assert.equal(flushes.length, 0);
  await delay(60);
  assert.equal(flushes.length, 1);
  assert.deepEqual(flushes[0].map((r) => r.operatorId), ['op-1', 'op-2']);
  batcher.dispose();
});

test('hasOtherRunningOperator only matches running siblings under the same Commander', () => {
  const base = {
    id: 'op-1',
    role: 'operator' as const,
    status: 'running' as const,
    projectId: 'proj-1',
    parentSessionId: 'cmd-1',
  };
  const target = { projectId: 'proj-1', parentSessionId: 'cmd-1', excludeSessionId: 'op-1' };
  assert.equal(hasOtherRunningOperator([base, { ...base, id: 'op-2' }], target), true);
  assert.equal(hasOtherRunningOperator([base], target), false);
  assert.equal(
    hasOtherRunningOperator([base, { ...base, id: 'op-2', parentSessionId: 'cmd-2' }], target),
    false,
  );
  assert.equal(
    hasOtherRunningOperator([base, { ...base, id: 'op-2', status: 'done' }], target),
    false,
  );
  assert.equal(
    hasOtherRunningOperator([base, { ...base, id: 'op-2', projectId: 'proj-2' }], target),
    false,
  );
});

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
  sampledAt: '2026-01-01T00:00:00.000Z',
};

test('orchestrator coalesces three sibling completions into one Commander wakeup', async () => {
  const db = new SuperAgentDb(':memory:');
  db.upsertNode({ id: 'node-a', name: 'node-a', status: 'online', specs: SPECS, metrics: METRICS });
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-completion-'));
  const project = db.createProject({ name: 'p', repoPath: repo });
  const commander = db.createSession({
    projectId: project.id,
    role: 'commander',
    title: 'commander',
    nodeId: 'node-a',
    harnessId: 'claude-code',
    modelId: 'claude-sonnet-4-6',
    branch: project.defaultBranch,
    baseBranch: project.defaultBranch,
    worktreePath: '',
    permissionLevel: 'workspace-auto',
    status: 'running',
  });
  const operators = ['one', 'two', 'three'].map((name) =>
    db.createSession({
      projectId: project.id,
      role: 'operator',
      parentSessionId: commander.id,
      title: `task-${name}`,
      nodeId: 'node-a',
      harnessId: 'claude-code',
      modelId: 'claude-sonnet-4-6',
      branch: `sa/op-${name}`,
      baseBranch: project.defaultBranch,
      worktreePath: '',
      permissionLevel: 'workspace-auto',
      status: 'running',
    }),
  );
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-completion-orch-'));
  const orchestrator = new Orchestrator({
    db,
    harnessesRoot: path.join(root, 'harnesses'),
    uploadsDir: path.join(root, 'uploads'),
    worktreesRoot: path.join(root, 'worktrees'),
    apiBaseUrl: 'http://127.0.0.1:1',
    broadcast: () => {},
  });
  const handle = (
    orchestrator as unknown as { handleHarnessEvent: (harnessId: string, event: unknown) => Promise<void> }
  ).handleHarnessEvent.bind(orchestrator);

  for (const op of operators) {
    await handle('claude-code', {
      type: 'turn_completed',
      sessionId: op.id,
      providerSessionId: `ps-${op.id}`,
      text: 'done',
      summary: `${op.title} 完成`,
      usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, costUsd: null },
    });
  }

  const queue = (
    orchestrator as unknown as {
      commanderPendingQueue: Map<string, Array<{ prompt: string }>>;
    }
  ).commanderPendingQueue;
  const pending = queue.get(commander.id) ?? [];
  assert.equal(pending.length, 1, 'exactly one coalesced Commander wakeup');
  const prompt = pending[0].prompt;
  assert.match(prompt, /本批 3 只/);
  for (const op of operators) {
    assert.ok(prompt.includes(op.id), `missing receipt for ${op.id}`);
    assert.ok(prompt.includes(op.title), `missing title for ${op.title}`);
  }
  orchestrator.dispose();
});

test('inspect_operator on a finished Operator consumes its completion and suppresses the pending wakeup', async () => {
  const db = new SuperAgentDb(':memory:');
  db.upsertNode({ id: 'node-a', name: 'node-a', status: 'online', specs: SPECS, metrics: METRICS });
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-completion-consume-'));
  const project = db.createProject({ name: 'p', repoPath: repo });
  const commander = db.createSession({
    projectId: project.id,
    role: 'commander',
    title: 'commander',
    nodeId: 'node-a',
    harnessId: 'claude-code',
    modelId: 'claude-sonnet-4-6',
    branch: project.defaultBranch,
    baseBranch: project.defaultBranch,
    worktreePath: '',
    permissionLevel: 'workspace-auto',
    status: 'running',
  });
  const operator = db.createSession({
    projectId: project.id,
    role: 'operator',
    parentSessionId: commander.id,
    title: 'task-one',
    nodeId: 'node-a',
    harnessId: 'claude-code',
    modelId: 'claude-sonnet-4-6',
    branch: 'sa/op-one',
    baseBranch: project.defaultBranch,
    worktreePath: '',
    permissionLevel: 'workspace-auto',
    status: 'running',
  });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-completion-consume-root-'));
  const orchestrator = new Orchestrator({
    db,
    harnessesRoot: path.join(root, 'harnesses'),
    uploadsDir: path.join(root, 'uploads'),
    worktreesRoot: path.join(root, 'worktrees'),
    apiBaseUrl: 'http://127.0.0.1:1',
    broadcast: () => {},
  });
  const handle = (
    orchestrator as unknown as { handleHarnessEvent: (harnessId: string, event: unknown) => Promise<void> }
  ).handleHarnessEvent.bind(orchestrator);
  const pendingQueue = (
    orchestrator as unknown as { commanderPendingQueue: Map<string, Array<{ prompt: string }>> }
  ).commanderPendingQueue;

  await handle('claude-code', {
    type: 'turn_completed',
    sessionId: operator.id,
    providerSessionId: `ps-${operator.id}`,
    text: 'done',
    summary: 'task-one 完成',
    usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, costUsd: null },
  });
  assert.equal(db.getSession(operator.id)?.status, 'done');
  assert.equal((pendingQueue.get(commander.id) ?? []).length, 1, 'baseline: one wakeup queued');

  // Commander already inspected the finished Operator → completion is consumed.
  await orchestrator.inspectOperator(operator.id);

  // A late/duplicate completion receipt must not enqueue another wakeup.
  await handle('claude-code', {
    type: 'turn_completed',
    sessionId: operator.id,
    providerSessionId: `ps-${operator.id}`,
    text: 'done again',
    summary: 'task-one 完成',
    usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, costUsd: null },
  });
  assert.equal(
    (pendingQueue.get(commander.id) ?? []).length,
    0,
    'the buffered wakeup is pruned by inspect_operator and never re-queued',
  );
  orchestrator.dispose();
});

test('popNextCommanderWakeup drops a wakeup whose receipts were all consumed and trims partial batches', () => {
  const receiptA = buildOperatorCompletionReceipt(session('op-1', '任务一'), diff('src/a.ts'));
  const receiptB = buildOperatorCompletionReceipt(session('op-2', '任务二'), diff('src/b.ts'));
  const getSession = () => ({ status: 'done' as const });

  // Both receipts consumed → the whole wakeup is dropped, nothing is delivered.
  const fullyConsumed = [
    {
      prompt: formatOperatorCompletionReceipts([receiptA, receiptB]),
      completionReceipts: [receiptA, receiptB],
    },
  ];
  const consumedAll = popNextCommanderWakeup(fullyConsumed, getSession, () => true);
  assert.equal(consumedAll.next, null);
  assert.equal(consumedAll.dropped.length, 1);
  assert.equal(fullyConsumed.length, 0);

  // Only op-1 consumed → the wakeup is re-rendered with op-2 alone.
  const halfConsumed = [
    {
      prompt: formatOperatorCompletionReceipts([receiptA, receiptB]),
      completionReceipts: [receiptA, receiptB],
    },
  ];
  const partial = popNextCommanderWakeup(halfConsumed, getSession, (id) => id === 'op-1');
  assert.ok(partial.next, 'the still-pending receipt must still be delivered');
  assert.deepEqual(partial.next?.completionReceipts?.map((r) => r.operatorId), ['op-2']);
  assert.ok(partial.next?.prompt.includes('op-2'));
  assert.ok(!partial.next?.prompt.includes('op-1'), 'consumed receipt must not be re-sent');
  assert.equal(partial.dropped.length, 0);

  // Nothing consumed → delivered verbatim.
  const untouched = [
    { prompt: formatOperatorCompletionReceipts([receiptA]), completionReceipts: [receiptA] },
  ];
  const verbatim = popNextCommanderWakeup(untouched, getSession, () => false);
  assert.equal(verbatim.next?.prompt, formatOperatorCompletionReceipts([receiptA]));
  assert.equal(verbatim.dropped.length, 0);
});

test('a completion receipt buffered in commanderPendingQueue is dropped when the Commander inspects the Operator before draining', async () => {
  const db = new SuperAgentDb(':memory:');
  db.upsertNode({ id: 'node-a', name: 'node-a', status: 'online', specs: SPECS, metrics: METRICS });
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-completion-drain-'));
  const project = db.createProject({ name: 'p', repoPath: repo });
  const commander = db.createSession({
    projectId: project.id,
    role: 'commander',
    title: 'commander',
    nodeId: 'node-a',
    harnessId: 'claude-code',
    modelId: 'claude-sonnet-4-6',
    branch: project.defaultBranch,
    baseBranch: project.defaultBranch,
    worktreePath: '',
    permissionLevel: 'workspace-auto',
    status: 'running',
  });
  const operator = db.createSession({
    projectId: project.id,
    role: 'operator',
    parentSessionId: commander.id,
    title: 'task-one',
    nodeId: 'node-a',
    harnessId: 'claude-code',
    modelId: 'claude-sonnet-4-6',
    branch: 'sa/op-drain',
    baseBranch: project.defaultBranch,
    worktreePath: '',
    permissionLevel: 'workspace-auto',
    status: 'running',
  });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-completion-drain-root-'));
  const orchestrator = new Orchestrator({
    db,
    harnessesRoot: path.join(root, 'harnesses'),
    uploadsDir: path.join(root, 'uploads'),
    worktreesRoot: path.join(root, 'worktrees'),
    apiBaseUrl: 'http://127.0.0.1:1',
    broadcast: () => {},
  });
  const internal = orchestrator as unknown as {
    harnessManager: { runTurn: () => string; cancelSession: () => void };
    commanderPendingQueue: Map<string, Array<{ prompt: string; completionReceipts?: OperatorCompletionReceipt[] }>>;
  };
  internal.harnessManager.runTurn = () => 'stub_req';
  internal.harnessManager.cancelSession = () => {};
  db.createHarness({ adapterId: 'claude-code', nodeId: 'node-a', name: 'Claude' });
  const handle = (
    orchestrator as unknown as { handleHarnessEvent: (harnessId: string, event: unknown) => Promise<void> }
  ).handleHarnessEvent.bind(orchestrator);

  await handle('claude-code', {
    type: 'turn_completed',
    sessionId: operator.id,
    providerSessionId: `ps-${operator.id}`,
    text: 'done',
    summary: 'task-one 完成',
    usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, costUsd: null },
  });
  assert.equal(db.getSession(operator.id)?.status, 'done');
  const queued = internal.commanderPendingQueue.get(commander.id) ?? [];
  assert.equal(queued.length, 1, 'Commander is busy → the receipt waits in the pending queue');
  assert.deepEqual(
    (queued[0].completionReceipts ?? []).map((r) => r.operatorId),
    [operator.id],
    'the queued wakeup must remember which Operator it belongs to',
  );

  // Commander reads the finished Operator while its own turn is still running.
  await orchestrator.inspectOperator(operator.id);
  assert.equal(
    (internal.commanderPendingQueue.get(commander.id) ?? []).length,
    0,
    'inspect_operator must evict the buffered receipt from commanderPendingQueue',
  );

  // The Commander turn ends and drains its pending wakeups → nothing is delivered.
  const before = db.listSessionEvents(commander.id).length;
  await handle('claude-code', {
    type: 'turn_completed',
    sessionId: commander.id,
    providerSessionId: `ps-${commander.id}`,
    text: 'commander done',
    summary: 'commander done',
    usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, costUsd: null },
  });
  assert.equal(db.getSession(commander.id)?.status, 'idle');
  const newEvents = db.listSessionEvents(commander.id).slice(before);
  assert.equal(
    newEvents.filter((e) => e.type === 'user_msg').length,
    0,
    'no user_msg (receipt wakeup) may be started for an already-consumed Operator',
  );
  orchestrator.dispose();
});

test('control: an un-consumed receipt buffered in commanderPendingQueue is delivered when the Commander turn ends', async () => {
  const db = new SuperAgentDb(':memory:');
  db.upsertNode({ id: 'node-a', name: 'node-a', status: 'online', specs: SPECS, metrics: METRICS });
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-completion-drain-ctl-'));
  const project = db.createProject({ name: 'p', repoPath: repo });
  const commander = db.createSession({
    projectId: project.id,
    role: 'commander',
    title: 'commander',
    nodeId: 'node-a',
    harnessId: 'claude-code',
    modelId: 'claude-sonnet-4-6',
    branch: project.defaultBranch,
    baseBranch: project.defaultBranch,
    worktreePath: '',
    permissionLevel: 'workspace-auto',
    status: 'running',
  });
  const operator = db.createSession({
    projectId: project.id,
    role: 'operator',
    parentSessionId: commander.id,
    title: 'task-two',
    nodeId: 'node-a',
    harnessId: 'claude-code',
    modelId: 'claude-sonnet-4-6',
    branch: 'sa/op-drain-ctl',
    baseBranch: project.defaultBranch,
    worktreePath: '',
    permissionLevel: 'workspace-auto',
    status: 'running',
  });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-completion-drain-ctl-root-'));
  const orchestrator = new Orchestrator({
    db,
    harnessesRoot: path.join(root, 'harnesses'),
    uploadsDir: path.join(root, 'uploads'),
    worktreesRoot: path.join(root, 'worktrees'),
    apiBaseUrl: 'http://127.0.0.1:1',
    broadcast: () => {},
  });
  const internal = orchestrator as unknown as {
    harnessManager: { runTurn: () => string; cancelSession: () => void };
  };
  internal.harnessManager.runTurn = () => 'stub_req';
  internal.harnessManager.cancelSession = () => {};
  db.createHarness({ adapterId: 'claude-code', nodeId: 'node-a', name: 'Claude' });
  const handle = (
    orchestrator as unknown as { handleHarnessEvent: (harnessId: string, event: unknown) => Promise<void> }
  ).handleHarnessEvent.bind(orchestrator);

  await handle('claude-code', {
    type: 'turn_completed',
    sessionId: operator.id,
    providerSessionId: `ps-${operator.id}`,
    text: 'done',
    summary: 'task-two 完成',
    usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, costUsd: null },
  });
  await handle('claude-code', {
    type: 'turn_completed',
    sessionId: commander.id,
    providerSessionId: `ps-${commander.id}`,
    text: 'commander done',
    summary: 'commander done',
    usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, costUsd: null },
  });
  // The wakeup is delivered as a commander-dispatched turn, so the receipt lands
  // in whichever event type carries the prompt text.
  const readReceipts = () =>
    db
      .listSessionEvents(commander.id)
      .map((e) => String((e.payload as { text?: unknown }).text ?? ''))
      .filter((text) => text.includes('Operator 完成回执'));
  await waitFor(() => readReceipts().length > 0);
  const receipts = readReceipts();
  assert.equal(receipts.length, 1, 'the receipt must still be delivered once when not consumed');
  assert.ok(receipts[0].includes(operator.id));
  orchestrator.dispose();
});
