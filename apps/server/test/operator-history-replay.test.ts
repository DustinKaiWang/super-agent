import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { NodeMetrics, NodeSpecs } from '@super-agent/protocol';
import { SuperAgentDb } from '../src/db.ts';
import {
  buildInterruptedSessionRecoveryPrompt,
  Orchestrator,
  RECOVERY_FIRST_USER_MAX_LEN,
  RECOVERY_RECENT_MAX_MESSAGES,
  RECOVERY_RECENT_MESSAGE_MAX_LEN,
  RECOVERY_TOTAL_MAX_LEN,
} from '../src/orchestrator.ts';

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

const USAGE = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: null };

interface CapturedTurn {
  prompt: string;
  providerSessionId: string | null;
}

function makeHarness(db: SuperAgentDb, nodeId = 'node-a') {
  db.upsertNode({ id: nodeId, name: nodeId, status: 'online', specs: SPECS, metrics: METRICS });
  const harness = db.createHarness({ adapterId: 'claude-code', nodeId, name: 'Claude' });
  const modelId = 'claude-sonnet-4-6';
  db.addCustomModel({ harnessId: harness.id, id: modelId, enabled: true });
  return { harnessId: harness.id, modelId };
}

function makeOrchestrator(db: SuperAgentDb): { orchestrator: Orchestrator; turns: CapturedTurn[] } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-replay-'));
  const orchestrator = new Orchestrator({
    db,
    harnessesRoot: path.join(root, 'harnesses'),
    uploadsDir: path.join(root, 'uploads'),
    worktreesRoot: path.join(root, 'worktrees'),
    apiBaseUrl: 'http://127.0.0.1:1',
    broadcast: () => {},
  });
  const turns: CapturedTurn[] = [];
  const internal = orchestrator as unknown as {
    harnessManager: {
      runTurn: (input: { prompt: string; providerSessionId: string | null }) => string;
      cancelSession: () => void;
    };
  };
  internal.harnessManager.runTurn = (input) => {
    turns.push({ prompt: input.prompt, providerSessionId: input.providerSessionId });
    return 'stub_req';
  };
  internal.harnessManager.cancelSession = () => {};
  return { orchestrator, turns };
}

function handleHarnessEvent(orchestrator: Orchestrator) {
  return (
    orchestrator as unknown as {
      handleHarnessEvent: (harnessId: string, event: unknown) => Promise<void>;
    }
  ).handleHarnessEvent.bind(orchestrator);
}

function turnCompleted(sessionId: string, text: string, providerSessionId: string | null) {
  return {
    type: 'turn_completed' as const,
    sessionId,
    providerSessionId,
    text,
    summary: text,
    usage: USAGE,
  };
}

async function setup() {
  const db = new SuperAgentDb(':memory:');
  makeHarness(db);
  const { orchestrator, turns } = makeOrchestrator(db);
  const project = await orchestrator.createProject({
    name: 'demo',
    repoPath: fs.mkdtempSync(path.join(os.tmpdir(), 'sa-replay-repo-')),
  });
  const session = orchestrator.createCommanderSession(project.id);
  return { db, orchestrator, project, session, turns };
}

/* ---------------------------------------------------------------- pure fn */

test('recovery prompt is a no-op for empty / user-less history', () => {
  assert.equal(buildInterruptedSessionRecoveryPrompt('现在做这个', []), '现在做这个');
  assert.equal(
    buildInterruptedSessionRecoveryPrompt('现在做这个', [{ role: 'assistant', text: '上一轮的答复' }]),
    '现在做这个',
    'no original user task ⇒ nothing to resume',
  );
  assert.equal(
    buildInterruptedSessionRecoveryPrompt('现在做这个', [{ role: 'user', text: '   ' }]),
    '现在做这个',
  );
});

test('recovery prompt keeps the first user task and the current prompt', () => {
  const out = buildInterruptedSessionRecoveryPrompt('继续', [
    { role: 'user', text: '实现登录限流' },
    { role: 'assistant', text: '已读到 auth.ts' },
    { role: 'user', text: '先别改测试' },
  ]);
  assert.match(out, /## 上一轮中断上下文恢复/);
  assert.match(out, /不要把本轮消息当作一个全新空会话/);
  assert.match(out, /实现登录限流/);
  assert.match(out, /已读到 auth\.ts/);
  assert.match(out, /先别改测试/);
  assert.ok(out.endsWith('继续'), 'current prompt must be appended last');
  assert.ok(out.includes('### 本轮最新消息'));
});

test('recovery prompt truncates the original task and keeps ≤4 recent messages of ≤500 chars', () => {
  const longFirst = 'A'.repeat(RECOVERY_FIRST_USER_MAX_LEN + 500);
  const history = [
    { role: 'user' as const, text: longFirst },
    ...Array.from({ length: 8 }, (_, i) => ({
      role: (i % 2 === 0 ? 'assistant' : 'user') as 'assistant' | 'user',
      text: `msg-${i}-${'B'.repeat(RECOVERY_RECENT_MESSAGE_MAX_LEN + 100)}`,
    })),
  ];
  const out = buildInterruptedSessionRecoveryPrompt('继续', history);
  assert.ok(out.includes('已截断'), 'long anchor must be marked as truncated');
  assert.ok(!out.includes('A'.repeat(RECOVERY_FIRST_USER_MAX_LEN + 1)));
  for (let i = 0; i < 4; i += 1) {
    assert.ok(!out.includes(`msg-${i}-`), `oldest recent message msg-${i} must be dropped`);
  }
  for (let i = 4; i < 8; i += 1) {
    assert.ok(out.includes(`msg-${i}-`), `recent message msg-${i} must be kept`);
  }
  assert.ok(!out.includes('B'.repeat(RECOVERY_RECENT_MESSAGE_MAX_LEN + 1)));
  assert.equal(
    history.slice(1).filter((m) => out.includes(m.text.slice(0, 8))).length,
    RECOVERY_RECENT_MAX_MESSAGES,
  );
});

test('recovery prompt output never exceeds the hard total budget', () => {
  const history = [
    { role: 'user' as const, text: 'X'.repeat(4000) },
    { role: 'assistant' as const, text: 'Y'.repeat(900) },
    { role: 'user' as const, text: 'Z'.repeat(900) },
  ];
  const out = buildInterruptedSessionRecoveryPrompt('W'.repeat(2000), history);
  assert.ok(out.length <= RECOVERY_TOTAL_MAX_LEN, `got ${out.length}`);
});

test('recovery prompt falls back to the raw prompt when the budget cannot fit', () => {
  const out = buildInterruptedSessionRecoveryPrompt('current', [{ role: 'user', text: 'task' }], {
    totalMaxLen: 10,
  });
  assert.equal(out, 'current');
});

/* ------------------------------------------------------ orchestrator path */

test('first turn with no history gets the raw prompt verbatim', async () => {
  const { orchestrator, session, turns } = await setup();
  await orchestrator.sendUserMessage(session.id, '首轮消息');
  assert.equal(turns.length, 1);
  assert.equal(turns[0].prompt, '首轮消息');
});

test('a session that already has a provider session id is not replayed', async () => {
  const { orchestrator, session, turns } = await setup();
  const handle = handleHarnessEvent(orchestrator);
  await orchestrator.sendUserMessage(session.id, '第一轮');
  await handle('claude-code', turnCompleted(session.id, '第一轮完成', 'ps_live_1'));
  await orchestrator.sendUserMessage(session.id, '第二轮');
  assert.equal(turns.length, 2);
  assert.equal(turns[1].providerSessionId, 'ps_live_1');
  assert.equal(turns[1].prompt, '第二轮', 'engine keeps its own memory ⇒ no replay');
});

test('lost provider session replays the original task exactly once', async () => {
  const { orchestrator, session, turns } = await setup();
  const handle = handleHarnessEvent(orchestrator);
  // Turn 1 ran but crashed before a provider session handle was persisted.
  await orchestrator.sendUserMessage(session.id, '原始任务：给登录接口加限流');
  await handle('claude-code', turnCompleted(session.id, '已定位到 auth.ts', null));

  await orchestrator.sendUserMessage(session.id, '接着把限流阈值调到 100');

  assert.equal(turns.length, 2);
  assert.ok(turns[1].providerSessionId === null);
  const prompt = turns[1].prompt;
  assert.match(prompt, /## 上一轮中断上下文恢复/);
  assert.equal(
    prompt.split('原始任务：给登录接口加限流').length - 1,
    1,
    'original task appears once (no duplicate replay)',
  );
  assert.match(prompt, /已定位到 auth\.ts/);
  assert.equal(
    prompt.split('接着把限流阈值调到 100').length - 1,
    1,
    'current message appears exactly once',
  );
  assert.ok(prompt.endsWith('接着把限流阈值调到 100'));
});

test('a new_conversation divider stops the replay from crossing it', async () => {
  const { orchestrator, session, turns } = await setup();
  const handle = handleHarnessEvent(orchestrator);
  await orchestrator.sendUserMessage(session.id, '旧任务：重构支付模块');
  await handle('claude-code', turnCompleted(session.id, '旧轮答复', null));

  // 「新对话」 clears the provider session handle and writes a new_conversation divider.
  const reset = orchestrator.resetCommanderContext(session.id);
  assert.equal(reset.ok, true);

  await orchestrator.sendUserMessage(session.id, '全新问题');
  assert.equal(turns.at(-1)?.prompt, '全新问题', 'cleared memory must not be resurrected');
  assert.ok(!turns.at(-1)?.prompt.includes('旧任务'));
});

test('an engine_switched divider also stops the replay', async () => {
  const { db, orchestrator, session, turns } = await setup();
  const handle = handleHarnessEvent(orchestrator);
  await orchestrator.sendUserMessage(session.id, '旧引擎任务');
  await handle('claude-code', turnCompleted(session.id, '旧引擎答复', null));

  // Engine switch: provider handle cleared + engine_switched divider is emitted.
  db.appendSessionEvent({
    sessionId: session.id,
    type: 'divider',
    payload: { dividerKind: 'engine_switched', dividerText: '已切换引擎' },
    dividerKind: 'engine_switched',
    dividerText: '已切换引擎',
  });

  await orchestrator.sendUserMessage(session.id, '切换后的第一问');
  assert.equal(turns.at(-1)?.prompt, '切换后的第一问');
  assert.ok(!turns.at(-1)?.prompt.includes('旧引擎任务'));
});
