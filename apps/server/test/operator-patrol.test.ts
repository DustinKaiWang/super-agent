import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { NodeMetrics, NodeSpecs, Session } from '@super-agent/protocol';
import { SuperAgentDb } from '../src/db.ts';
import {
  Orchestrator,
  popNextCommanderWakeup,
  type CommanderPendingWakeup,
} from '../src/orchestrator.ts';
import {
  DEFAULT_PATROL_SETTINGS,
  OperatorPatrolTracker,
  buildRefereePrompt,
  extractActionFingerprint,
  formatPatrolAlertMessage,
  parsePatrolSettings,
  parseRefereeVerdict,
  runPatrolReferee,
  type PatrolDigest,
} from '../src/operator-patrol.ts';

/* ==================== A. settings deserialization ==================== */

test('parsePatrolSettings fills defaults and survives bad input', () => {
  assert.equal(parsePatrolSettings(null).doomLoopWindow, 12);
  assert.equal(parsePatrolSettings('').refereeEnabled, true);
  assert.equal(DEFAULT_PATROL_SETTINGS.refereeEnabled, true);
  assert.equal(parsePatrolSettings('not-json').maxToolCallsPerTurn, 100);

  const partial = parsePatrolSettings('{"doomLoopWindow":20,"refereeEnabled":true}');
  assert.equal(partial.doomLoopWindow, 20);
  assert.equal(partial.refereeEnabled, true);
  assert.equal(partial.doomLoopThreshold, DEFAULT_PATROL_SETTINGS.doomLoopThreshold);

  // The referee is always-on: legacy rows that stored `false` normalize to true.
  assert.equal(parsePatrolSettings('{"refereeEnabled":false}').refereeEnabled, true);
  assert.equal(
    parsePatrolSettings('{"refereeEnabled":false,"refereeHarnessId":"h1"}').refereeHarnessId,
    'h1',
  );

  // Out-of-range values fall back to the full defaults (never throw).
  assert.deepEqual(parsePatrolSettings('{"doomLoopWindow":999}'), DEFAULT_PATROL_SETTINGS);
});

/* ==================== B. action fingerprints ==================== */

test('node -e with different quote styles yields the same command fingerprint', () => {
  const a = extractActionFingerprint('run_command', { command: 'node -e "console.log(1)"' });
  const b = extractActionFingerprint('bash', { command: "node   -e 'console.log(2)'" });
  assert.equal(a.fingerprint, 'cmd:node -e');
  assert.equal(a.fingerprint, b.fingerprint);
  assert.equal(a.isMutation, false);
});

test('command fingerprint strips path prefixes and numeric args', () => {
  const fp = extractActionFingerprint('exec_command', { command: '/usr/bin/pnpm 42 test --watch' });
  assert.equal(fp.fingerprint, 'cmd:pnpm test');
});

test('edit_file produces distinct mutation fingerprints per file', () => {
  const a = extractActionFingerprint('edit_file', { path: 'src/a/x.ts' });
  const b = extractActionFingerprint('edit_file', { file_path: 'src/b/y.ts' });
  assert.notEqual(a.fingerprint, b.fingerprint);
  assert.equal(a.fingerprint, 'edit:a/x.ts');
  assert.equal(b.fingerprint, 'edit:b/y.ts');
  assert.equal(a.isMutation, true);
  assert.equal(b.isMutation, true);
});

test('read tools and unknown tools are non-mutations', () => {
  const read = extractActionFingerprint('read_file', { path: 'src/app/main.ts' });
  assert.equal(read.fingerprint, 'read:app/main.ts');
  assert.equal(read.isMutation, false);

  const unknown = extractActionFingerprint('WebSearch', { query: 'x' });
  assert.equal(unknown.fingerprint, 'tool:websearch');
  assert.equal(unknown.isMutation, false);
});

/* ==================== B. tracker: doom loop ==================== */

test('four identical node -e calls trigger doom_loop exactly once', () => {
  const tracker = new OperatorPatrolTracker();
  tracker.start('s1', { nowMs: 0 });

  const kindsPerCall: string[][] = [];
  for (let i = 1; i <= 5; i += 1) {
    const signals = tracker.recordToolCall(
      's1',
      'run_command',
      { command: `node -e "step(${i})"` },
      i * 10,
    );
    kindsPerCall.push(signals.map((s) => s.kind));
  }

  assert.deepEqual(kindsPerCall[0], []);
  assert.deepEqual(kindsPerCall[1], []);
  assert.deepEqual(kindsPerCall[2], []);
  assert.deepEqual(kindsPerCall[3], ['doom_loop'], '4th identical call triggers');
  assert.deepEqual(kindsPerCall[4], [], '5th call must not re-trigger');
});

test('editing 15 distinct files during refactor never triggers doom_loop', () => {
  const tracker = new OperatorPatrolTracker();
  tracker.start('s2', { nowMs: 0 });

  for (let i = 0; i < 15; i += 1) {
    const signals = tracker.recordToolCall(
      's2',
      'edit_file',
      { path: `src/mod${i}/file${i}.ts` },
      i * 10,
    );
    assert.deepEqual(signals, [], `edit #${i} must be clean`);
  }
});

test('write task with 12 consecutive non-write calls triggers doom_loop', () => {
  const tracker = new OperatorPatrolTracker();
  tracker.start('s3', { nowMs: 0 });

  let last: string[] = [];
  for (let i = 0; i < 12; i += 1) {
    const signals = tracker.recordToolCall('s3', 'grep', { query: `pattern-${i}` }, i * 10);
    last = signals.map((s) => s.kind);
    if (i < 11) assert.deepEqual(last, [], `early read #${i} must be clean`);
  }
  assert.deepEqual(last, ['doom_loop'], '12th consecutive non-write call triggers');
});

test('read-only task reading 12 distinct files does not false-positive', () => {
  const tracker = new OperatorPatrolTracker();
  tracker.start('s4', { readOnly: true, nowMs: 0 });

  for (let i = 0; i < 12; i += 1) {
    const signals = tracker.recordToolCall('s4', 'read_file', { path: `src/r/file${i}.ts` }, i * 10);
    assert.deepEqual(signals, [], `read-only call #${i} must not trigger`);
  }
});

/* ==================== B. string tool inputs & empty-target guard ==================== */

test('JSON-string inputs reading 4 distinct files never false-positive', () => {
  const tracker = new OperatorPatrolTracker();
  tracker.start('s-json-read', { nowMs: 0 });

  for (let i = 0; i < 4; i += 1) {
    const input = JSON.stringify({ file_path: `D:\\repo\\src\\file${i}.ts`, StartLine: 1 });
    const signals = tracker.recordToolCall('s-json-read', 'Read', input, i * 10);
    assert.deepEqual(signals, [], `JSON string read #${i} must be clean`);
  }
});

test('bare-string inputs reading 4 distinct files and running 4 commands never false-positive', () => {
  const tracker = new OperatorPatrolTracker();
  tracker.start('s-raw', { nowMs: 0 });

  for (let i = 0; i < 4; i += 1) {
    const readSignals = tracker.recordToolCall('s-raw', 'Read', `D:\\repo\\src\\file${i}.ts`, i * 10);
    assert.deepEqual(readSignals, [], `raw read #${i} must be clean`);
  }
  const commands = ['pnpm install', 'pnpm test', 'git status', 'ls -la'];
  for (let i = 0; i < commands.length; i += 1) {
    const cmdSignals = tracker.recordToolCall('s-raw', 'Bash', commands[i]!, 100 + i * 10);
    assert.deepEqual(cmdSignals, [], `raw command #${i} must be clean`);
  }
});

test('4 distinct bash -lc wrapped commands never false-positive', () => {
  const tracker = new OperatorPatrolTracker();
  tracker.start('s-bash-lc', { nowMs: 0 });

  const commands = [
    '/bin/bash -lc "pnpm typecheck"',
    "/bin/bash -lc 'git status'",
    'bash -lc "pnpm --filter @super-agent/server typecheck"',
    "bash -lc 'ls -la apps/server'",
  ];
  for (let i = 0; i < commands.length; i += 1) {
    const signals = tracker.recordToolCall('s-bash-lc', 'Bash', commands[i]!, i * 10);
    assert.deepEqual(signals, [], `wrapped command #${i} must be clean`);
  }
  assert.equal(
    extractActionFingerprint('Bash', '/bin/bash -lc "pnpm typecheck"').fingerprint,
    'cmd:pnpm typecheck',
  );
  assert.equal(
    extractActionFingerprint('Bash', "bash -lc 'ls -la'").fingerprint,
    'cmd:ls -la',
  );
});

test('4 identical bash -lc wrapped commands still trigger doom_loop', () => {
  const tracker = new OperatorPatrolTracker();
  tracker.start('s-bash-lc-rep', { nowMs: 0 });

  for (let i = 1; i <= 4; i += 1) {
    const signals = tracker.recordToolCall('s-bash-lc-rep', 'Bash', 'bash -lc "pnpm test"', i * 10);
    if (i < 4) assert.deepEqual(signals, []);
    else assert.deepEqual(signals.map((s) => s.kind), ['doom_loop']);
  }
});

test('4 distinct truncated-JSON commands never false-positive', () => {
  const tracker = new OperatorPatrolTracker();
  tracker.start('s-truncated-json', { nowMs: 0 });

  const inputs = [
    '{"command":"cd .; pnpm typecheck',
    '{"command":"cd .; pnpm test --watch',
    '{"command":"cd .; git status --short',
    '{"command":"cd .; ls -la apps/server',
  ];
  for (let i = 0; i < inputs.length; i += 1) {
    const signals = tracker.recordToolCall('s-truncated-json', 'run_command', inputs[i]!, i * 10);
    assert.deepEqual(signals, [], `truncated JSON command #${i} must be clean`);
  }
  // The JSON shell and the leading `cd .;` prefix must not leak into the head.
  assert.equal(
    extractActionFingerprint('run_command', inputs[0]).fingerprint,
    'cmd:pnpm typecheck',
  );
  assert.equal(
    extractActionFingerprint('run_command', inputs[2]).fingerprint,
    'cmd:git status',
  );
});

test('same file read at different pagination offsets never false-positives', () => {
  const tracker = new OperatorPatrolTracker();
  tracker.start('s-page', { nowMs: 0 });

  const inputs = [
    JSON.stringify({ file_path: 'src/big.ts', offset: 1 }),
    JSON.stringify({ file_path: 'src/big.ts', offset: 201 }),
    JSON.stringify({ path: 'src/big.ts', StartLine: 401 }),
    JSON.stringify({ path: 'src/big.ts', start_line: 601 }),
  ];
  for (let i = 0; i < inputs.length; i += 1) {
    const signals = tracker.recordToolCall('s-page', 'read_file', inputs[i], i * 10);
    assert.deepEqual(signals, [], `paged read #${i} must be clean`);
  }
  assert.equal(
    extractActionFingerprint('Read', inputs[0]).fingerprint,
    'read:src/big.ts@1',
  );
  assert.equal(
    extractActionFingerprint('Read', inputs[1]).fingerprint,
    'read:src/big.ts@201',
  );
});

test('repeated JSON-string command 4 times precisely triggers doom_loop', () => {
  const tracker = new OperatorPatrolTracker();
  tracker.start('s-rep-json-cmd', { nowMs: 0 });

  const input = JSON.stringify({ command: 'pnpm test' });
  for (let i = 1; i <= 4; i += 1) {
    const signals = tracker.recordToolCall('s-rep-json-cmd', 'run_command', input, i * 10);
    if (i < 4) assert.deepEqual(signals, []);
    else assert.deepEqual(signals.map((s) => s.kind), ['doom_loop']);
  }
});

test('repeated bare-string command 4 times precisely triggers doom_loop', () => {
  const tracker = new OperatorPatrolTracker();
  tracker.start('s-rep-raw-cmd', { nowMs: 0 });

  for (let i = 1; i <= 4; i += 1) {
    const signals = tracker.recordToolCall('s-rep-raw-cmd', 'Bash', 'pnpm test', i * 10);
    if (i < 4) assert.deepEqual(signals, []);
    else assert.deepEqual(signals.map((s) => s.kind), ['doom_loop']);
  }
});

test('repeated same file same line segment triggers doom_loop for JSON and raw inputs', () => {
  const jsonTracker = new OperatorPatrolTracker();
  jsonTracker.start('s-rep-json-read', { nowMs: 0 });
  const jsonInput = JSON.stringify({ file_path: 'src/a.ts', StartLine: 50 });
  for (let i = 1; i <= 4; i += 1) {
    const signals = jsonTracker.recordToolCall('s-rep-json-read', 'Read', jsonInput, i * 10);
    if (i < 4) assert.deepEqual(signals, []);
    else assert.deepEqual(signals.map((s) => s.kind), ['doom_loop']);
  }

  const rawTracker = new OperatorPatrolTracker();
  rawTracker.start('s-rep-raw-read', { nowMs: 0 });
  for (let i = 1; i <= 4; i += 1) {
    const signals = rawTracker.recordToolCall('s-rep-raw-read', 'Read', 'D:\\repo\\src\\a.ts', i * 10);
    if (i < 4) assert.deepEqual(signals, []);
    else assert.deepEqual(signals.map((s) => s.kind), ['doom_loop']);
  }
});

test('repeated empty or unparseable targets never false-positive', () => {
  const tracker = new OperatorPatrolTracker();
  tracker.start('s-empty', { nowMs: 0 });

  const badInputs: unknown[] = [undefined, null, '', '{}', JSON.stringify({})];
  for (const input of badInputs) {
    const readSignals = tracker.recordToolCall('s-empty', 'Read', input, 10);
    assert.deepEqual(readSignals, [], `empty read ${String(input)} must be clean`);
    const cmdSignals = tracker.recordToolCall('s-empty', 'Bash', input, 20);
    assert.deepEqual(cmdSignals, [], `empty command ${String(input)} must be clean`);
  }
});

/* ==================== B. tracker: budget ==================== */

test('maxToolCallsPerTurn triggers budget_exceeded once', () => {
  const tracker = new OperatorPatrolTracker({
    settings: { maxToolCallsPerTurn: 3, maxTurnDurationMs: 0 },
  });
  tracker.start('s5', { nowMs: 0 });

  assert.deepEqual(tracker.recordToolCall('s5', 'edit_file', { path: 'a/x.ts' }, 1), []);
  assert.deepEqual(tracker.recordToolCall('s5', 'edit_file', { path: 'a/y.ts' }, 2), []);
  const third = tracker.recordToolCall('s5', 'edit_file', { path: 'a/z.ts' }, 3);
  assert.deepEqual(third.map((s) => s.kind), ['budget_exceeded']);
  assert.deepEqual(tracker.recordToolCall('s5', 'edit_file', { path: 'a/w.ts' }, 4), []);
});

test('maxTurnDurationMs triggers budget_exceeded via checkDurationBudget', () => {
  const tracker = new OperatorPatrolTracker({
    settings: { maxToolCallsPerTurn: 0, maxTurnDurationMs: 1000 },
  });
  tracker.start('s6', { nowMs: 0 });

  assert.equal(tracker.checkDurationBudget('s6', 500), null);
  const fired = tracker.checkDurationBudget('s6', 1000);
  assert.equal(fired?.kind, 'budget_exceeded');
  assert.equal(tracker.checkDurationBudget('s6', 5000), null, 'deduped per turn');

  // Unknown sessions are ignored.
  assert.equal(tracker.checkDurationBudget('missing', 999_999), null);
});

/* ==================== C. referee verdict parsing ==================== */

test('parseRefereeVerdict handles plain JSON, fenced JSON and invalid output', () => {
  assert.deepEqual(parseRefereeVerdict('{"action":"CONTINUE","reason":"一切正常"}'), {
    action: 'CONTINUE',
    reason: '一切正常',
  });

  const fenced = parseRefereeVerdict('```json\n{"action":"ABORT_AND_REPORT","reason":"陷入死循环"}\n```');
  assert.equal(fenced.action, 'ABORT_AND_REPORT');
  assert.equal(fenced.reason, '陷入死循环');

  const junk = parseRefereeVerdict('the model rambled without json');
  assert.equal(junk.action, 'WARN_COMMANDER');
  assert.match(junk.reason, /无法解析/);

  // Unknown action is treated as unparseable.
  const badAction = parseRefereeVerdict('{"action":"DESTROY","reason":"x"}');
  assert.equal(badAction.action, 'WARN_COMMANDER');
});

/* ==================== C. referee HTTP client ==================== */

const DIGEST: PatrolDigest = {
  operatorId: 'op-1',
  title: '修复登录流程',
  anomalyKind: 'doom_loop',
  anomalyDetail: '重复执行 node -e',
  elapsedMs: 60_000,
  toolCalls: 8,
  failedToolCalls: 2,
  recentActions: ['node -e', 'node -e', 'node -e'],
  recentMessages: ['正在重试', '仍然失败'],
};

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

test('runPatrolReferee parses an OpenAI-style CONTINUE verdict', async () => {
  let calledUrl = '';
  const fetchImpl = (async (url: string) => {
    calledUrl = String(url);
    return jsonResponse({
      choices: [{ message: { content: '{"action":"CONTINUE","reason":"进展正常"}' } }],
    });
  }) as unknown as typeof fetch;

  const result = await runPatrolReferee({
    digest: DIGEST,
    provider: { adapterId: 'deepseek', baseUrl: 'https://api.example.com/v1', apiKey: 'k', model: 'm' },
    fetchImpl,
  });

  assert.equal(result.action, 'CONTINUE');
  assert.equal(result.usedReferee, true);
  assert.ok(calledUrl.endsWith('/chat/completions'));
});

test('runPatrolReferee parses an OpenAI-style ABORT_AND_REPORT verdict', async () => {
  const fetchImpl = (async () =>
    jsonResponse({
      choices: [{ message: { content: '{"action":"ABORT_AND_REPORT","reason":"确认陷入死循环"}' } }],
    })) as unknown as typeof fetch;

  const result = await runPatrolReferee({
    digest: DIGEST,
    provider: { adapterId: 'codex', baseUrl: 'https://relay.example.com', apiKey: 'k', model: 'm' },
    fetchImpl,
  });

  assert.equal(result.action, 'ABORT_AND_REPORT');
  assert.equal(result.reason, '确认陷入死循环');
  assert.equal(result.usedReferee, true);
});

test('runPatrolReferee uses the Anthropic endpoint for claude-code', async () => {
  let calledUrl = '';
  const fetchImpl = (async (url: string) => {
    calledUrl = String(url);
    return jsonResponse({
      content: [{ type: 'text', text: '{"action":"WARN_COMMANDER","reason":"需要指挥官关注"}' }],
    });
  }) as unknown as typeof fetch;

  const result = await runPatrolReferee({
    digest: DIGEST,
    provider: { adapterId: 'claude-code', baseUrl: 'https://api.anthropic.com', apiKey: 'k', model: 'claude-haiku' },
    fetchImpl,
  });

  assert.equal(result.action, 'WARN_COMMANDER');
  assert.equal(result.usedReferee, true);
  assert.ok(calledUrl.endsWith('/v1/messages'));
});

test('runPatrolReferee degrades safely on network error', async () => {
  const fetchImpl = (async () => {
    throw new Error('network down');
  }) as unknown as typeof fetch;

  const result = await runPatrolReferee({
    digest: DIGEST,
    provider: { adapterId: 'deepseek', baseUrl: 'https://api.example.com/v1', apiKey: 'k', model: 'm' },
    fetchImpl,
  });

  assert.equal(result.action, 'WARN_COMMANDER');
  assert.equal(result.usedReferee, false);
  assert.equal(result.reason, DIGEST.anomalyDetail);
});

/* ==================== C. referee prompt ==================== */

test('buildRefereePrompt stays compact and names the allowed actions', () => {
  const { system, user } = buildRefereePrompt(DIGEST);
  assert.ok(system.length + user.length <= 800);
  assert.match(system, /ABORT_AND_REPORT/);
  assert.match(user, /修复登录流程/);
});

/* ==================== D. alert formatting ==================== */

test('formatPatrolAlertMessage includes key info and stays concise', () => {
  const msg = formatPatrolAlertMessage({
    operatorId: 'op-1',
    title: '修复登录流程',
    kind: 'budget_exceeded',
    detail: '单轮工具调用已达 60 次',
    action: 'ABORT_AND_REPORT',
    elapsedMs: 1_200_000,
    toolCalls: 60,
    failedToolCalls: 3,
    recentActions: ['node -e', 'edit_file'],
    aborted: true,
  });

  assert.match(msg, /自动熔断止损/);
  assert.match(msg, /修复登录流程/);
  assert.match(msg, /预算超限/);
  assert.match(msg, /60 次/);
  assert.ok(msg.length <= 220, `message too long: ${msg.length}`);
});

test('formatPatrolAlertMessage uses the warning header when not aborted', () => {
  const msg = formatPatrolAlertMessage({
    operatorId: 'op-2',
    title: '重构模块',
    kind: 'doom_loop',
    detail: '重复动作检测',
    action: 'WARN_COMMANDER',
    elapsedMs: 5_000,
    toolCalls: 4,
    failedToolCalls: 0,
  });
  assert.match(msg, /运行异常预警/);
  assert.match(msg, /重复动作死循环/);
  assert.ok(msg.length <= 220);
});

/* ==================== E. Commander queue drain (stale patrol alerts) ==================== */

test('popNextCommanderWakeup drops stale patrol alerts of finished Operators but delivers receipts', () => {
  const sessions = new Map<string, Pick<Session, 'status'>>([
    ['op-done', { status: 'done' }],
    ['op-running', { status: 'running' }],
  ]);
  const queue: CommanderPendingWakeup[] = [
    { prompt: '[预警 · 运行异常] op-done', dropIfNotRunningSessionId: 'op-done' },
    { prompt: '[预警 · 运行异常] op-gone', dropIfNotRunningSessionId: 'op-gone' },
    { prompt: '[系统事件 · Operator 完成回执] op-done' },
    { prompt: '[预警 · 运行异常] op-running', dropIfNotRunningSessionId: 'op-running' },
  ];

  const { next, dropped } = popNextCommanderWakeup(queue, (id) => sessions.get(id));
  assert.deepEqual(
    dropped.map((d) => d.prompt),
    ['[预警 · 运行异常] op-done', '[预警 · 运行异常] op-gone'],
    'alerts for finished/missing sessions are dropped',
  );
  assert.equal(next?.prompt, '[系统事件 · Operator 完成回执] op-done', 'completion receipt survives');
  assert.deepEqual(
    queue,
    [{ prompt: '[预警 · 运行异常] op-running', dropIfNotRunningSessionId: 'op-running' }],
    'alert for a still-running Operator stays queued behind',
  );

  // Fully stale queue drains to nothing (Commander is not woken at all).
  const stale: CommanderPendingWakeup[] = [
    { prompt: 'a', dropIfNotRunningSessionId: 'x' },
    { prompt: 'b', dropIfNotRunningSessionId: 'y' },
  ];
  const empty = popNextCommanderWakeup(stale, () => null);
  assert.equal(empty.next, null);
  assert.equal(empty.dropped.length, 2);
  assert.equal(stale.length, 0);
});

/* ==================== F. referee model pool boundary ==================== */

function makePatrolOrchestrator(db: SuperAgentDb): Orchestrator {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-patrol-pool-'));
  return new Orchestrator({
    db,
    harnessesRoot: path.join(root, 'harnesses'),
    uploadsDir: path.join(root, 'uploads'),
    worktreesRoot: path.join(root, 'worktrees'),
    apiBaseUrl: 'http://127.0.0.1:1',
    broadcast: () => {},
  });
}

function addPatrolNode(db: SuperAgentDb): void {
  const specs: NodeSpecs = {
    os: 'linux',
    arch: 'x64',
    runtime: 'host',
    cpuCores: 8,
    cpuLabel: 'Test CPU',
    ramTotalGb: 16,
    diskTotalGb: 128,
    cgroupLimited: false,
  };
  const metrics: NodeMetrics = {
    cpuPct: 5,
    ramUsedGb: 2,
    ramFreeGb: 14,
    diskFreeGb: 100,
    gpu: null,
    activeOperators: 0,
    sampledAt: new Date('2026-01-01T00:00:00.000Z').toISOString(),
  };
  db.upsertNode({
    id: 'node-a',
    name: 'node-a',
    status: 'online',
    specs,
    metrics,
    defaultMaxConcurrency: 3,
  });
}

test('patrol referee only resolves models in the Operator dispatch pool and SDK harnesses', () => {
  const db = new SuperAgentDb(':memory:');
  addPatrolNode(db);
  // CLI engine with an enabled model would be first in catalog order; patrol
  // must still skip it because referee calls need an SDK HTTP endpoint.
  const cli = db.createHarness({
    adapterId: 'antigravity',
    nodeId: 'node-a',
    name: 'Antigravity',
    mode: 'cli',
    baseUrl: 'http://cli.invalid',
    apiKey: 'k',
  });
  db.addCustomModel({
    harnessId: cli.id,
    id: 'gemini-4-neon-high',
    enabled: true,
    tier: 'fast',
  });
  const sdk = db.createHarness({
    adapterId: 'deepseek',
    nodeId: 'node-a',
    name: 'DeepSeek',
    mode: 'sdk',
    baseUrl: 'http://sdk.invalid',
    apiKey: 'k',
  });
  // Catalog-only model sorts before the enabled one; an explicit refereeModelId
  // pointing at it must not let patrol bypass the pool.
  db.addCustomModel({ harnessId: sdk.id, id: 'aaa-reserved-model', enabled: false, tier: 'fast' });
  db.addCustomModel({ harnessId: sdk.id, id: 'deepseek-v4.1-flash', enabled: true, tier: 'fast' });

  const orchestrator = makePatrolOrchestrator(db);
  const internal = orchestrator as unknown as {
    resolveRefereeProvider: (settings: typeof DEFAULT_PATROL_SETTINGS) => { adapterId: string; model: string } | null;
  };
  const explicit = internal.resolveRefereeProvider({
    ...DEFAULT_PATROL_SETTINGS,
    refereeHarnessId: sdk.id,
    refereeModelId: 'aaa-reserved-model',
  });
  assert.equal(explicit?.adapterId, 'deepseek');
  assert.equal(explicit?.model, 'deepseek-v4.1-flash');

  const auto = internal.resolveRefereeProvider(DEFAULT_PATROL_SETTINGS);
  assert.equal(auto?.adapterId, 'deepseek');
  assert.equal(auto?.model, 'deepseek-v4.1-flash');
});

test('patrol referee returns null when a harness has no model in the Operator pool', () => {
  const db = new SuperAgentDb(':memory:');
  addPatrolNode(db);
  const sdk = db.createHarness({
    adapterId: 'deepseek',
    nodeId: 'node-a',
    name: 'DeepSeek',
    mode: 'sdk',
    baseUrl: 'http://sdk.invalid',
    apiKey: 'k',
  });
  db.addCustomModel({ harnessId: sdk.id, id: 'gemini-4-neon-high', enabled: false, tier: 'fast', baseUrl: 'http://sdk.invalid', apiKey: 'k' });

  const orchestrator = makePatrolOrchestrator(db);
  const internal = orchestrator as unknown as {
    resolveRefereeProvider: (settings: typeof DEFAULT_PATROL_SETTINGS) => { model: string } | null;
  };
  const resolved = internal.resolveRefereeProvider({
    ...DEFAULT_PATROL_SETTINGS,
    refereeHarnessId: sdk.id,
    refereeModelId: '',
  });
  assert.equal(resolved, null);
});
