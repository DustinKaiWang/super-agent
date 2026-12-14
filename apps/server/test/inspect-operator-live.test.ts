import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Session, SessionEvent } from '@super-agent/protocol';
import { assertOperatorScope, summarizeOperatorLiveProgress } from '../src/orchestrator.ts';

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
