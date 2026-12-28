import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Session, SessionEvent } from '@super-agent/protocol';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { NodeMetrics, NodeSpecs } from '@super-agent/protocol';
import { SuperAgentDb } from '../src/db.ts';
import {
  Orchestrator,
  assertOperatorScope,
  summarizeOperatorLiveProgress,
  summarizeOperatorRecentMessages,
} from '../src/orchestrator.ts';

function ev(
  seq: number,
  type: SessionEvent['type'],
  payload: Record<string, unknown>,
  createdAt: string,
): SessionEvent {
  return { id: `e${seq}`, sessionId: 'op-1', seq, type, payload, usage: null, createdAt };
}

function opSession(projectId: string, role: Session['role'] = 'operator'): Session {
  return { role, projectId } as unknown as Session;
}

/* ==================== summarizeOperatorLiveProgress ==================== */

test('summarizeOperatorLiveProgress: empty events returns zeroed snapshot', () => {
  const res = summarizeOperatorLiveProgress('running', [], 1_000);
  assert.deepEqual(res, {
    toolCalls: 0,
    failedToolCalls: 0,
    elapsedMs: 0,
    idleMs: 0,
    startedAt: null,
    lastActivityAt: null,
    recentActions: [],
  });
});

test('summarizeOperatorLiveProgress: only counts the latest round', () => {
  const events: SessionEvent[] = [
    ev(1, 'user_msg', { text: 'first' }, '2026-01-01T00:00:00.000Z'),
    ev(2, 'tool_call', { callId: 'c1', tool: 'run_command' }, '2026-01-01T00:00:01.000Z'),
    ev(3, 'tool_result', { callId: 'c1', isError: false }, '2026-01-01T00:00:02.000Z'),
    ev(4, 'user_msg', { text: 'second' }, '2026-01-01T00:01:00.000Z'),
    ev(5, 'tool_call', { callId: 'c2', tool: 'edit_file' }, '2026-01-01T00:01:01.000Z'),
    ev(6, 'tool_result', { callId: 'c2', isError: true }, '2026-01-01T00:01:05.000Z'),
  ];
  const nowMs = Date.parse('2026-01-01T00:01:15.000Z');
  const res = summarizeOperatorLiveProgress('running', events, nowMs);

  assert.equal(res.startedAt, '2026-01-01T00:01:00.000Z');
  assert.equal(res.lastActivityAt, '2026-01-01T00:01:05.000Z');
  assert.equal(res.toolCalls, 1);
  assert.equal(res.failedToolCalls, 1);
  assert.equal(res.elapsedMs, 15_000);
  assert.equal(res.idleMs, 10_000);
  assert.deepEqual(res.recentActions, ['edit_file (failed)']);
});

test('summarizeOperatorLiveProgress: completed round uses last activity for elapsed, idle 0', () => {
  const events: SessionEvent[] = [
    ev(1, 'user_msg', { text: 'go' }, '2026-01-01T00:00:00.000Z'),
    ev(2, 'tool_call', { callId: 'c1', tool: 'run_command' }, '2026-01-01T00:00:02.000Z'),
    ev(3, 'tool_result', { callId: 'c1', isError: false }, '2026-01-01T00:00:05.000Z'),
  ];
  const res = summarizeOperatorLiveProgress('done', events, Date.parse('2026-01-01T01:00:00.000Z'));
  assert.equal(res.elapsedMs, 5_000);
  assert.equal(res.idleMs, 0);
  assert.equal(res.toolCalls, 1);
  assert.equal(res.failedToolCalls, 0);
});

test('summarizeOperatorLiveProgress: pending tool call renders (running)', () => {
  const events: SessionEvent[] = [
    ev(1, 'user_msg', { text: 'go' }, '2026-01-01T00:00:00.000Z'),
    ev(2, 'tool_call', { callId: 'c1', tool: 'run_command' }, '2026-01-01T00:00:01.000Z'),
  ];
  const res = summarizeOperatorLiveProgress('running', events, Date.parse('2026-01-01T00:00:03.000Z'));
  assert.deepEqual(res.recentActions, ['run_command (running)']);
});

test('summarizeOperatorLiveProgress: recentActions capped at 3 and each ≤80 chars without leaking output', () => {
  const hugeOutput = 'x'.repeat(4000);
  const events: SessionEvent[] = [
    ev(1, 'user_msg', { text: 'go' }, '2026-01-01T00:00:00.000Z'),
    ev(2, 'tool_call', { callId: 'a', tool: 'run_command' }, '2026-01-01T00:00:01.000Z'),
    ev(3, 'tool_result', { callId: 'a', output: hugeOutput, isError: false }, '2026-01-01T00:00:02.000Z'),
    ev(4, 'tool_call', { callId: 'b', tool: 'edit_file' }, '2026-01-01T00:00:03.000Z'),
    ev(5, 'tool_result', { callId: 'b', isError: true }, '2026-01-01T00:00:04.000Z'),
    ev(6, 'tool_call', { callId: 'c', tool: 'read_file' }, '2026-01-01T00:00:05.000Z'),
    ev(7, 'tool_result', { callId: 'c', isError: false }, '2026-01-01T00:00:06.000Z'),
    ev(8, 'error', { code: 'BOOM', message: 'y'.repeat(400) }, '2026-01-01T00:00:07.000Z'),
  ];
  const res = summarizeOperatorLiveProgress('running', events, Date.parse('2026-01-01T00:00:10.000Z'));

  assert.equal(res.recentActions.length, 3);
  assert.deepEqual(res.recentActions, [
    'edit_file (failed)',
    'read_file (ok)',
    `error: ${'y'.repeat(73)}`,
  ]);
  for (const action of res.recentActions) {
    assert.ok(action.length <= 80, `action too long: ${action.length}`);
    assert.ok(!action.includes('xxxxxxxx'), 'must not leak verbose tool output');
  }
});

test('summarizeOperatorLiveProgress: only the first user message bounds the round when it is the latest', () => {
  const events: SessionEvent[] = [
    ev(1, 'user_msg', { text: 'go' }, '2026-01-01T00:00:00.000Z'),
    ev(2, 'tool_call', { callId: 'c1', tool: 'run_command' }, '2026-01-01T00:00:02.000Z'),
  ];
  const res = summarizeOperatorLiveProgress('running', events, Date.parse('2026-01-01T00:00:10.000Z'));
  assert.equal(res.startedAt, '2026-01-01T00:00:00.000Z');
  assert.equal(res.elapsedMs, 10_000);
  assert.equal(res.idleMs, 8_000);
});

/* ==================== assertOperatorScope ==================== */

test('assertOperatorScope: same-project Operator is allowed', () => {
  assert.deepEqual(assertOperatorScope(opSession('proj-a'), 'proj-a'), { ok: true });
});

test('assertOperatorScope: empty caller project id does not restrict', () => {
  assert.deepEqual(assertOperatorScope(opSession('proj-a'), ''), { ok: true });
  assert.deepEqual(assertOperatorScope(opSession('proj-a'), undefined), { ok: true });
});

test('assertOperatorScope: cross-project Operator is rejected with 403', () => {
  const res = assertOperatorScope(opSession('proj-b'), 'proj-a');
  assert.equal(res.ok, false);
  assert.equal(res.ok === false && res.status, 403);
  assert.equal(res.ok === false && res.error, '无权跨项目访问或操作其他项目的 Operator');
});

test('assertOperatorScope: non-Operator (Commander) session is rejected with 403', () => {
  const res = assertOperatorScope(opSession('proj-a', 'commander'), 'proj-a');
  assert.equal(res.ok, false);
  assert.equal(res.ok === false && res.status, 403);
  assert.equal(res.ok === false && res.error, '目标会话不是 Operator，禁止通过 Operator 工具操作');
});

test('assertOperatorScope: missing session returns 404', () => {
  const res = assertOperatorScope(null, 'proj-a');
  assert.equal(res.ok, false);
  assert.equal(res.ok === false && res.status, 404);
  assert.equal(res.ok === false && res.error, '未找到指定 Operator');
});

/* ==================== summarizeOperatorRecentMessages ==================== */

test('summarizeOperatorRecentMessages: empty events returns empty list', () => {
  assert.deepEqual(summarizeOperatorRecentMessages([], 3), []);
});

test('summarizeOperatorRecentMessages: keeps only conversation/error events in order', () => {
  const events: SessionEvent[] = [
    ev(1, 'user_msg', { text: '帮我修复登录' }, '2026-01-01T00:00:00.000Z'),
    ev(2, 'tool_call', { callId: 'c1', tool: 'run_command' }, '2026-01-01T00:00:01.000Z'),
    ev(3, 'tool_result', { callId: 'c1', output: 'secret-stdout', isError: false }, '2026-01-01T00:00:02.000Z'),
    ev(4, 'assistant_msg', { text: '我先看看代码' }, '2026-01-01T00:00:03.000Z'),
    ev(5, 'error', { code: 'BOOM', message: '构建失败' }, '2026-01-01T00:00:04.000Z'),
  ];
  const res = summarizeOperatorRecentMessages(events, 5);
  assert.deepEqual(
    res.map((m) => m.role),
    ['user', 'assistant', 'error'],
  );
  assert.equal(res[0].text, '帮我修复登录');
  assert.equal(res[1].text, '我先看看代码');
  assert.equal(res[2].text, '构建失败');
  // Tool stdout must never leak through.
  for (const m of res) assert.ok(!m.text.includes('secret-stdout'));
});

test('summarizeOperatorRecentMessages: commander_dispatch counts as a user message', () => {
  const events: SessionEvent[] = [
    ev(1, 'commander_dispatch', { text: '来自 Commander 的派发' }, '2026-01-01T00:00:00.000Z'),
  ];
  const res = summarizeOperatorRecentMessages(events, 3);
  assert.equal(res.length, 1);
  assert.equal(res[0].role, 'user');
  assert.equal(res[0].text, '来自 Commander 的派发');
});

test('summarizeOperatorRecentMessages: limit is clamped to 0..10 and takes the tail', () => {
  const events: SessionEvent[] = Array.from({ length: 15 }, (_, i) =>
    ev(i + 1, 'assistant_msg', { text: `msg-${i}` }, `2026-01-01T00:00:${String(i).padStart(2, '0')}.000Z`),
  );

  assert.deepEqual(summarizeOperatorRecentMessages(events, 0), []);

  const three = summarizeOperatorRecentMessages(events, 3);
  assert.equal(three.length, 3);
  assert.deepEqual(
    three.map((m) => m.text),
    ['msg-12', 'msg-13', 'msg-14'],
  );

  // Over-limit (99) is clamped to the max 10.
  assert.equal(summarizeOperatorRecentMessages(events, 99).length, 10);
});

test('summarizeOperatorRecentMessages: text is whitespace-collapsed and non-delivery messages truncate to 300 chars', () => {
  const events: SessionEvent[] = [
    ev(1, 'assistant_msg', { text: `  lots   of\n\n  spaces ${'a'.repeat(400)}  ` }, '2026-01-01T00:00:00.000Z'),
    // A trailing message makes event 1 an intermediate (non-delivery) message.
    ev(2, 'assistant_msg', { text: 'final delivery' }, '2026-01-01T00:00:01.000Z'),
  ];
  const res = summarizeOperatorRecentMessages(events, 3);
  assert.equal(res.length, 2);
  assert.ok(res[0].text.length <= 300, `text too long: ${res[0].text.length}`);
  assert.ok(!res[0].text.includes('  '), 'consecutive whitespace must be collapsed');
  assert.ok(res[0].text.startsWith('lots of spaces'), 'leading/trailing whitespace stripped');
  assert.equal(res[1].text, 'final delivery');
});

test('summarizeOperatorRecentMessages: last assistant message keeps up to 2800 chars, others stay at 300', () => {
  const longIntermediate = `intermediate ${'b'.repeat(600)}`;
  const longDelivery = `delivery ${'c'.repeat(3000)}`;
  const events: SessionEvent[] = [
    ev(1, 'user_msg', { text: 'do the task' }, '2026-01-01T00:00:00.000Z'),
    ev(2, 'assistant_msg', { text: longIntermediate }, '2026-01-01T00:00:01.000Z'),
    ev(3, 'assistant_msg', { text: longDelivery }, '2026-01-01T00:00:02.000Z'),
  ];

  const res = summarizeOperatorRecentMessages(events, 3);
  assert.equal(res.length, 3);
  assert.equal(res[1].text.length, 300, 'intermediate assistant message stays short');
  assert.ok(res[2].text.length > 300, 'delivery message must exceed the short budget');
  assert.ok(res[2].text.length <= 2800, `delivery text too long: ${res[2].text.length}`);
  assert.equal(res[2].text.length, 2800);
  assert.ok(res[2].text.startsWith('delivery c'));
});

test('summarizeOperatorRecentMessages: delivery budget only applies inside the returned window', () => {
  const huge = `early ${'d'.repeat(3000)}`;
  const events: SessionEvent[] = [
    ev(1, 'assistant_msg', { text: huge }, '2026-01-01T00:00:00.000Z'),
    ev(2, 'error', { code: 'BOOM', message: 'boom' }, '2026-01-01T00:00:01.000Z'),
  ];

  // limit=1 → window holds only the error, so the early assistant message is dropped.
  const onlyError = summarizeOperatorRecentMessages(events, 1);
  assert.deepEqual(onlyError.map((m) => m.role), ['error']);

  // limit=2 → the assistant message is the (only) assistant entry in the window.
  const both = summarizeOperatorRecentMessages(events, 2);
  assert.equal(both[0].role, 'assistant');
  assert.equal(both[0].text.length, 2800);
});

test('summarizeOperatorRecentMessages: default limit is 3', () => {
  const events: SessionEvent[] = Array.from({ length: 5 }, (_, i) =>
    ev(i + 1, 'user_msg', { text: `u${i}` }, `2026-01-01T00:00:0${i}.000Z`),
  );
  assert.equal(summarizeOperatorRecentMessages(events).length, 3);
});

/* ==================== consumed completion lifecycle ==================== */

const LIVE_SPECS: NodeSpecs = {
  os: 'linux',
  arch: 'x64',
  runtime: 'host',
  cpuCores: 8,
  cpuLabel: 'Test CPU',
  ramTotalGb: 16,
  diskTotalGb: 128,
  cgroupLimited: false,
};

const LIVE_METRICS: NodeMetrics = {
  cpuPct: 5,
  ramUsedGb: 2,
  ramFreeGb: 14,
  diskFreeGb: 100,
  gpu: null,
  activeOperators: 0,
  sampledAt: '2026-01-01T00:00:00.000Z',
};

const LIVE_USAGE = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, costUsd: null };

async function waitForLive(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('a re-run Operator clears its consumed marker so the next completion receipt is delivered again', async () => {
  const db = new SuperAgentDb(':memory:');
  db.upsertNode({ id: 'node-a', name: 'node-a', status: 'online', specs: LIVE_SPECS, metrics: LIVE_METRICS });
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-inspect-consume-'));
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
    branch: 'sa/op-rework',
    baseBranch: project.defaultBranch,
    worktreePath: '',
    permissionLevel: 'workspace-auto',
    status: 'running',
  });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-inspect-consume-root-'));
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

  // First round: Operator finishes, Commander inspects it while its own turn runs.
  await handle('claude-code', {
    type: 'turn_completed',
    sessionId: operator.id,
    providerSessionId: `ps-${operator.id}`,
    text: 'done',
    summary: 'task-one 完成',
    usage: LIVE_USAGE,
  });
  assert.equal(db.getSession(operator.id)?.status, 'done');
  await orchestrator.inspectOperator(operator.id);

  // A duplicate/very late completion for the SAME terminal run stays suppressed.
  await handle('claude-code', {
    type: 'turn_completed',
    sessionId: operator.id,
    providerSessionId: `ps-${operator.id}`,
    text: 'done (dup)',
    summary: 'task-one 完成',
    usage: LIVE_USAGE,
  });

  // Commander finishes its turn → no receipt wakeup may start (already consumed).
  const before = db.listSessionEvents(commander.id).length;
  await handle('claude-code', {
    type: 'turn_completed',
    sessionId: commander.id,
    providerSessionId: `ps-${commander.id}`,
    text: 'commander done',
    summary: 'commander done',
    usage: LIVE_USAGE,
  });
  const receiptMsgs = (after: number) =>
    db
      .listSessionEvents(commander.id)
      .slice(after)
      .map((e) => String((e.payload as { text?: unknown }).text ?? ''))
      .filter((text) => text.includes('Operator 完成回执'));
  assert.equal(receiptMsgs(before).length, 0, 'consumed receipt must never wake the Commander');

  // Rework: the Operator starts a genuinely new turn → consumed marker is cleared.
  await orchestrator.sendUserMessage(operator.id, '请再改一版', undefined, { source: 'commander' });
  assert.equal(db.getSession(operator.id)?.status, 'running');

  const beforeSecond = db.listSessionEvents(commander.id).length;
  await handle('claude-code', {
    type: 'turn_completed',
    sessionId: operator.id,
    providerSessionId: `ps-${operator.id}-2`,
    text: 'done again',
    summary: 'task-one 第二轮完成',
    usage: LIVE_USAGE,
  });
  await handle('claude-code', {
    type: 'turn_completed',
    sessionId: commander.id,
    providerSessionId: `ps-${commander.id}`,
    text: 'commander done',
    summary: 'commander done',
    usage: LIVE_USAGE,
  });
  await waitForLive(() => receiptMsgs(beforeSecond).length > 0);
  const secondRound = receiptMsgs(beforeSecond);
  assert.equal(secondRound.length, 1, 'a genuinely new completion must be delivered exactly once');
  assert.ok(secondRound[0].includes(operator.id));
  orchestrator.dispose();
});

