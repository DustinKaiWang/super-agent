import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_MAX_L1_ATTEMPTS,
  DEFAULT_MAX_L2_ATTEMPTS,
  SIDE_EFFECT_TOOL_NAMES,
  CommanderFailoverController,
  TurnSideEffectsTracker,
  classifyCommanderError,
  type FailoverHarnessCandidate,
} from './commander-failover.js';
import { buildObjectiveFactSkeleton } from './commander-handover.js';

/* ==================== A. 错误分级 ==================== */

function httpError(status: number, message: string): Error & { status: number } {
  const error = new Error(message) as Error & { status: number };
  error.status = status;
  return error;
}

test('classifyCommanderError marks retryable transport/quota failures', () => {
  const cases: Array<[unknown, string]> = [
    [httpError(429, 'Too Many Requests'), 'rate_limit'],
    [new Error('rate limit exceeded, retry later'), 'rate_limit'],
    [httpError(500, 'Internal Server Error'), 'upstream_5xx'],
    [httpError(502, 'Bad Gateway'), 'upstream_5xx'],
    [httpError(503, 'Service Unavailable'), 'upstream_5xx'],
    [httpError(504, 'Gateway Timeout'), 'upstream_5xx'],
    [new Error('Overloaded'), 'upstream_5xx'],
    [httpError(402, 'Payment Required'), 'quota_exhausted'],
    [new Error('insufficient_quota: 余额不足，请充值'), 'quota_exhausted'],
    [new Error('Your credit balance is too low'), 'quota_exhausted'],
    [httpError(401, 'Unauthorized'), 'auth_or_region'],
    [httpError(403, 'Forbidden'), 'auth_or_region'],
    [new Error('region blocked: not available in your country'), 'auth_or_region'],
    [new Error('connect ETIMEDOUT'), 'timeout'],
    [new Error('read ECONNRESET'), 'timeout'],
    [new Error('IDLE_TIMEOUT waiting for first token'), 'timeout'],
    [new Error('请求超时'), 'timeout'],
  ];

  for (const [error, expectedKind] of cases) {
    const classified = classifyCommanderError(error);
    assert.equal(classified.kind, expectedKind, `unexpected kind for ${String(error)}`);
    assert.equal(classified.retryable, true, `expected retryable for ${expectedKind}`);
  }
});

test('classifyCommanderError never marks user aborts or validation errors retryable', () => {
  const abortError = new Error('The operation was aborted');
  abortError.name = 'AbortError';

  const cancelled = new Error('Request cancelled by user');
  const badRequest = httpError(400, 'Bad Request: invalid JSON body');
  const validation = new Error('validation failed: operatorId is required');

  for (const error of [abortError, cancelled, badRequest, validation]) {
    const classified = classifyCommanderError(error);
    assert.equal(classified.retryable, false, `expected non-retryable for ${classified.kind}`);
  }

  assert.equal(classifyCommanderError(abortError).kind, 'aborted');
  assert.equal(classifyCommanderError(cancelled).kind, 'aborted');
  assert.equal(classifyCommanderError(badRequest).kind, 'invalid_input');
  assert.equal(classifyCommanderError(validation).kind, 'invalid_input');
  assert.equal(classifyCommanderError(badRequest).status, 400);
});

test('classifyCommanderError treats AbortSignal.timeout() as a retryable timeout', () => {
  // 真实运行时：AbortSignal.timeout() 抛出的 AbortError 消息里带 "due to timeout"。
  const signalTimeout = new Error('The operation was aborted due to timeout');
  signalTimeout.name = 'AbortError';
  const classified = classifyCommanderError(signalTimeout);
  assert.equal(classified.kind, 'timeout');
  assert.equal(classified.retryable, true);
});

test('classifyCommanderError degrades gracefully on odd inputs', () => {
  assert.equal(classifyCommanderError(null).retryable, false);
  assert.equal(classifyCommanderError(undefined).kind, 'unknown');
  assert.equal(classifyCommanderError('too many requests').kind, 'rate_limit');
  assert.equal(classifyCommanderError({ code: 'ETIMEDOUT' }).kind, 'timeout');
  assert.equal(classifyCommanderError({ response: { status: 503 } }).kind, 'upstream_5xx');
  const nested = new Error('outer', { cause: httpError(429, 'rate limited') });
  assert.equal(classifyCommanderError(nested).kind, 'rate_limit');

  const long = classifyCommanderError(new Error('boom ' + 'y'.repeat(2_000)));
  assert.ok(long.message.length <= 400, 'error text must stay compact');
});

/* ==================== B. 副作用追踪器 ==================== */

test('TurnSideEffectsTracker records, lists, clears and isolates snapshots', () => {
  const tracker = new TurnSideEffectsTracker(() => '2024-05-01T00:00:00.000Z');
  assert.equal(tracker.hasSideEffects(), false);
  assert.deepEqual(tracker.list(), []);
  assert.equal(tracker.size, 0);

  tracker.record({ tool: ' dispatch_operator ', operatorId: ' op_1', summary: '后端补单测' });
  tracker.record({ tool: 'merge_operator_branch', operatorId: 'op_2', branch: 'op-2-bubble' });

  assert.equal(tracker.hasSideEffects(), true);
  assert.equal(tracker.size, 2);
  const listed = tracker.list();
  assert.deepEqual(listed[0], {
    tool: 'dispatch_operator',
    operatorId: 'op_1',
    summary: '后端补单测',
    branch: null,
    at: '2024-05-01T00:00:00.000Z',
  });
  assert.equal(listed[1].branch, 'op-2-bubble');

  // 返回的是浅拷贝：外部改写不影响内部状态。
  listed[0].summary = '篡改';
  listed.push({
    tool: 'x',
    operatorId: null,
    summary: null,
    branch: null,
    at: 'now',
  });
  assert.equal(tracker.list()[0].summary, '后端补单测');
  assert.equal(tracker.size, 2);

  tracker.clear();
  assert.equal(tracker.hasSideEffects(), false);
  assert.deepEqual(tracker.list(), []);

  assert.throws(() => tracker.record({ tool: '   ' }), /non-empty `tool`/);
});

test('TurnSideEffectsTracker ignores read-only tools via recordIfSideEffect', () => {
  const tracker = new TurnSideEffectsTracker();
  assert.ok(SIDE_EFFECT_TOOL_NAMES.has('dispatch_operator'));
  assert.equal(tracker.recordIfSideEffect({ tool: 'list_projects_metadata' }), false);
  assert.equal(tracker.recordIfSideEffect({ tool: 'inspect_operator', operatorId: 'op_1' }), false);
  assert.equal(tracker.hasSideEffects(), false);

  assert.equal(tracker.recordIfSideEffect({ tool: 'stop_operator', operatorId: 'op_1' }), true);
  assert.equal(tracker.size, 1);
});

test('TurnSideEffectsTracker effects feed buildObjectiveFactSkeleton without duplication', () => {
  const tracker = new TurnSideEffectsTracker(() => '2024-05-01T00:00:00.000Z');
  tracker.record({ tool: 'dispatch_operator', operatorId: 'op_3', summary: '后端补单测' });
  tracker.record({ tool: 'merge_operator_branch', operatorId: 'op_2', branch: 'op-2-bubble' });
  tracker.record({ tool: 'stop_operator', operatorId: 'op_1', summary: '用户要求暂停' });

  const effects = tracker.toFactSkeletonEffects();
  assert.deepEqual(
    effects.map((e) => e.outcome),
    ['已派发', '已合并', '已停止'],
  );
  assert.equal(effects[1].summary, '分支 op-2-bubble');

  const skeleton = buildObjectiveFactSkeleton({
    projectName: '鹈鹕',
    workBranch: 'main',
    turnSideEffects: effects,
  });
  assert.match(skeleton, /### 本轮已落地操作（严禁重复执行）/);
  assert.match(skeleton, /- 已派发（`dispatch_operator`） Operator `op_3` — 后端补单测/);
  assert.match(skeleton, /- 已合并（`merge_operator_branch`） Operator `op_2` — 分支 op-2-bubble/);
  assert.match(skeleton, /- 已停止（`stop_operator`） Operator `op_1` — 用户要求暂停/);
});

/* ==================== C. 故障转移控制器 ==================== */

const CHAIN: FailoverHarnessCandidate[] = [
  { harnessId: 'claude-code', credentials: ['cred_a1', 'cred_a2'] },
  { harnessId: 'codex-cli', credentials: ['cred_b1', 'cred_b2'], modelId: 'gpt-5-codex' },
  { harnessId: 'antigravity-cli', credentials: ['cred_c1'] },
];

function makeController(overrides: Partial<ConstructorParameters<typeof CommanderFailoverController>[0]> = {}) {
  return new CommanderFailoverController({
    primaryHarnessId: 'claude-code',
    currentCredentialId: 'cred_a1',
    currentModelId: 'claude-opus-4-6',
    harnessChain: CHAIN,
    // 这些用例覆盖 L1 兼容档（显式开启同引擎换凭据）；默认值见下面的默认预算用例。
    maxL1Attempts: 1,
    maxL2Attempts: 1,
    now: () => '2024-05-01T00:00:00.000Z',
    ...overrides,
  });
}

test('default guardrail budgets are L1 = 0 (disabled) and L2 = 1', () => {
  assert.equal(DEFAULT_MAX_L1_ATTEMPTS, 0);
  assert.equal(DEFAULT_MAX_L2_ATTEMPTS, 1);
  // 裸建控制器（不传预算）走默认：不开启同引擎凭据互转。
  const controller = new CommanderFailoverController({
    primaryHarnessId: 'claude-code',
    currentCredentialId: 'cred_a1',
    currentModelId: 'claude-opus-4-6',
    harnessChain: CHAIN,
    now: () => '2024-05-01T00:00:00.000Z',
  });
  assert.deepEqual(controller.limits, { maxL1: 0, maxL2: 1 });
  assert.equal(controller.activeHarness, 'claude-code');
  assert.equal(controller.activeCredential, 'cred_a1');
  assert.equal(controller.primary, 'claude-code');
  assert.equal(controller.sticky, null);
});

test('default (L1 disabled): failure skips credential switching and goes straight to L2', () => {
  const controller = new CommanderFailoverController({
    primaryHarnessId: 'claude-code',
    currentCredentialId: 'cred_a1',
    currentModelId: 'claude-opus-4-6',
    harnessChain: CHAIN,
    now: () => '2024-05-01T00:00:00.000Z',
  });

  const decision = controller.decide({ error: httpError(429, 'Too Many Requests') });
  assert.equal(decision.action, 'switch_harness', 'L1 must be skipped by default');
  assert.equal(decision.level, 'L2');
  assert.equal(decision.fromCredentialId, 'cred_a1');
  assert.equal(decision.targetHarnessId, 'codex-cli');
  assert.equal(decision.targetCredentialId, 'cred_b1');
  assert.equal(decision.targetModelId, 'gpt-5-codex');
  assert.deepEqual(decision.attempts, { l1: 0, l2: 1 });
  assert.equal(controller.activeHarness, 'codex-cli');
});

test('default (L1 disabled): no fallback harness aborts immediately with the limit reason', () => {
  const controller = new CommanderFailoverController({
    primaryHarnessId: 'claude-code',
    currentCredentialId: 'cred_a1',
    harnessChain: [{ harnessId: 'claude-code', credentials: ['cred_a1', 'cred_a2'] }],
  });

  const decision = controller.decide({ error: httpError(429, 'Too Many Requests') });
  assert.equal(decision.action, 'abort');
  assert.equal(decision.limitReached, true);
  assert.equal(decision.targetHarnessId, null);
  assert.deepEqual(decision.attempts, { l1: 0, l2: 0 }, 'no budget consumed without a target');
  assert.match(decision.reason, /已达上限（L1 0\/0，L2 0\/1）/);
  assert.equal(controller.activeCredential, 'cred_a1', 'credential must not change');
});

test('L1 remains available when maxL1Attempts is explicitly set (back-compat)', () => {
  const controller = makeController({ maxL1Attempts: 1, maxL2Attempts: 0 });
  const decision = controller.decide({ error: httpError(429, 'Too Many Requests') });
  assert.equal(decision.action, 'switch_credential');
  assert.equal(decision.level, 'L1');
  assert.equal(decision.targetCredentialId, 'cred_a2');
  assert.deepEqual(decision.attempts, { l1: 1, l2: 0 });
});

test('L1: rate limit switches to the next credential on the same harness', () => {
  const controller = makeController();
  const decision = controller.decide({ error: httpError(429, 'Too Many Requests') });

  assert.equal(decision.action, 'switch_credential');
  assert.equal(decision.level, 'L1');
  assert.equal(decision.errorKind, 'rate_limit');
  assert.equal(decision.fromHarnessId, 'claude-code');
  assert.equal(decision.fromCredentialId, 'cred_a1');
  assert.equal(decision.targetHarnessId, 'claude-code');
  assert.equal(decision.targetCredentialId, 'cred_a2');
  assert.equal(decision.targetModelId, 'claude-opus-4-6');
  assert.equal(decision.sticky, null, 'L1 must not create sticky state');
  assert.equal(decision.requiresHandover, false);
  assert.equal(decision.markPreviousAsInterrupted, false);
  assert.equal(decision.nonRetryable, false);
  assert.equal(decision.limitReached, false);
  assert.deepEqual(decision.attempts, { l1: 1, l2: 0 });

  assert.equal(controller.activeCredential, 'cred_a2');
  assert.equal(controller.activeHarness, 'claude-code');
});

test('L1 → L2 escalation happens in the same turn, then circuit-breaks to abort', () => {
  const controller = makeController();

  // 第 1 次失败：L1 换凭据。
  const first = controller.decide({ error: httpError(503, 'Service Unavailable') });
  assert.equal(first.level, 'L1');
  assert.equal(first.targetCredentialId, 'cred_a2');

  // 第 2 次失败：同 Harness 已无备选凭据，升级到 L2 跨 Harness。
  const second = controller.decide({ error: httpError(503, 'Service Unavailable') });
  assert.equal(second.action, 'switch_harness');
  assert.equal(second.level, 'L2');
  assert.equal(second.fromHarnessId, 'claude-code');
  assert.equal(second.targetHarnessId, 'codex-cli');
  assert.equal(second.targetCredentialId, 'cred_b1');
  assert.equal(second.targetModelId, 'gpt-5-codex');
  assert.equal(second.requiresHandover, true);
  assert.deepEqual(second.attempts, { l1: 1, l2: 1 });
  assert.equal(second.sticky?.activeHarnessId, 'codex-cli');
  assert.equal(second.sticky?.primaryHarnessId, 'claude-code');
  assert.equal(second.sticky?.primaryRecovered, false);

  // 第 3 次失败：两级上限均已耗尽 → 熔断，交给用户决定（绝不死循环）。
  const third = controller.decide({ error: httpError(503, 'Service Unavailable') });
  assert.equal(third.action, 'abort');
  assert.equal(third.level, null);
  assert.equal(third.limitReached, true);
  assert.equal(third.nonRetryable, false);
  assert.equal(third.targetHarnessId, null);
  assert.match(third.reason, /已达上限（L1 1\/1，L2 1\/1）/);

  // 继续失败也不会再消耗预算（幂等熔断）。
  const fourth = controller.decide({ error: httpError(503, 'Service Unavailable') });
  assert.equal(fourth.action, 'abort');
  assert.equal(fourth.limitReached, true);
  assert.deepEqual(controller.attempts, { l1: 1, l2: 1 });
});

test('L2 skips unavailable harnesses and follows the configured chain order', () => {
  const controller = makeController({
    harnessChain: [
      { harnessId: 'claude-code', credentials: ['cred_a1'] },
      { harnessId: 'codex-cli', credentials: ['cred_b1'], available: false },
      { harnessId: 'antigravity-cli', credentials: ['cred_c1'], modelId: 'gemini-3-pro' },
    ],
  });

  const decision = controller.decide({ error: httpError(429, 'Too Many Requests') });
  assert.equal(decision.level, 'L2');
  assert.equal(decision.targetHarnessId, 'antigravity-cli');
  assert.equal(decision.targetModelId, 'gemini-3-pro');
  assert.equal(controller.activeHarness, 'antigravity-cli');
});

test('L2 without any eligible fallback harness aborts with the limit reason', () => {
  const controller = makeController({ harnessChain: [{ harnessId: 'claude-code' }] });
  const decision = controller.decide({ error: httpError(429, 'Too Many Requests') });
  assert.equal(decision.action, 'abort');
  assert.equal(decision.limitReached, true);
  assert.equal(decision.targetHarnessId, null);
  assert.equal(controller.sticky, null);
});

test('maxL1Attempts / maxL2Attempts overrides are honoured', () => {
  const controller = makeController({
    maxL1Attempts: 2,
    maxL2Attempts: 2,
    harnessChain: [
      { harnessId: 'claude-code', credentials: ['cred_a1', 'cred_a2', 'cred_a3'] },
      { harnessId: 'codex-cli', credentials: ['cred_b1', 'cred_b2'] },
      { harnessId: 'antigravity-cli', credentials: ['cred_c1'] },
    ],
  });

  const l1a = controller.decide({ error: httpError(429, 'rpm exceeded') });
  const l1b = controller.decide({ error: httpError(429, 'rpm exceeded') });
  assert.equal(l1a.targetCredentialId, 'cred_a2');
  assert.equal(l1b.targetCredentialId, 'cred_a3');
  assert.equal(l1b.level, 'L1');

  const l1c = controller.decide({ error: httpError(429, 'rpm exceeded') });
  assert.equal(l1c.action, 'switch_harness');
  assert.equal(l1c.targetHarnessId, 'codex-cli');

  const l2b = controller.decide({ error: httpError(502, 'Bad Gateway') });
  assert.equal(l2b.action, 'switch_harness');
  assert.equal(l2b.targetHarnessId, 'antigravity-cli');
  assert.deepEqual(controller.attempts, { l1: 2, l2: 2 });

  const aborted = controller.decide({ error: httpError(502, 'Bad Gateway') });
  assert.equal(aborted.action, 'abort');
  assert.equal(aborted.limitReached, true);
});

test('non-retryable errors never trigger a switch or consume budget', () => {
  const controller = makeController();
  const abortError = new Error('The operation was aborted');
  abortError.name = 'AbortError';

  const aborted = controller.decide({ error: abortError });
  assert.equal(aborted.action, 'abort');
  assert.equal(aborted.nonRetryable, true);
  assert.equal(aborted.limitReached, false);
  assert.match(aborted.reason, /用户主动中止/);
  assert.deepEqual(controller.attempts, { l1: 0, l2: 0 });

  const invalid = controller.decide({ error: httpError(400, 'Bad Request: unknown field') });
  assert.equal(invalid.action, 'abort');
  assert.equal(invalid.nonRetryable, true);
  assert.match(invalid.reason, /参数 \/ 校验错误/);
  assert.deepEqual(controller.attempts, { l1: 0, l2: 0 });

  const unknown = controller.decide({ error: new Error('???') });
  assert.equal(unknown.action, 'abort');
  assert.equal(unknown.nonRetryable, true);
  assert.deepEqual(controller.attempts, { l1: 0, l2: 0 });

  // 预算未被消耗：后续真实可转移故障仍能正常走 L1。
  const retryable = controller.decide({ error: httpError(429, 'Too Many Requests') });
  assert.equal(retryable.level, 'L1');
});

test('guardrail ②: sticky failover never auto-switches back to the primary harness', () => {
  // 每个 Harness 只给一个凭据，让 L2 成为唯一可行路径（便于断言黏性）。
  const controller = makeController({
    harnessChain: [
      { harnessId: 'claude-code', credentials: ['cred_a1'] },
      { harnessId: 'codex-cli', credentials: ['cred_b1'] },
      { harnessId: 'antigravity-cli', credentials: ['cred_c1'] },
    ],
  });

  // 触发 L2。
  const switched = controller.decide({ error: httpError(503, 'Service Unavailable') });
  assert.equal(switched.action, 'switch_harness');
  assert.equal(controller.activeHarness, 'codex-cli');

  // 主引擎恢复：只置位提示，绝不自动回切。
  const sticky = controller.markPrimaryHealthy();
  assert.equal(sticky?.primaryRecovered, true);
  assert.equal(sticky?.primaryRecoveredAt, '2024-05-01T00:00:00.000Z');
  assert.equal(controller.activeHarness, 'codex-cli', 'markPrimaryHealthy must not switch back');
  assert.equal(controller.sticky?.activeHarnessId, 'codex-cli');

  // 下一条用户消息：resetTurn 清空计数但保留黏性。
  controller.resetTurn();
  assert.deepEqual(controller.attempts, { l1: 0, l2: 0 });
  assert.equal(controller.activeHarness, 'codex-cli');
  assert.equal(controller.sticky?.primaryRecovered, true);

  // 备选引擎再次失败：顺延到链上其它备选，也不会回到主引擎。
  const next = controller.decide({ error: httpError(429, 'Too Many Requests') });
  assert.equal(next.level, 'L2');
  assert.equal(next.targetHarnessId, 'antigravity-cli');
  assert.notEqual(next.targetHarnessId, 'claude-code');

  // 用户显式点击「切回主引擎」才回切。
  controller.clearSticky();
  assert.equal(controller.sticky, null);
  assert.equal(controller.activeHarness, 'claude-code');
  assert.equal(controller.activeCredential, 'cred_a1');

  // 重复标记恢复在非黏性状态下是无害的 no-op。
  assert.equal(controller.markPrimaryHealthy(), null);
});

test('resetTurn re-arms the per-message budget but keeps sticky state', () => {
  const controller = makeController();
  controller.decide({ error: httpError(429, 'Too Many Requests') });
  const l2 = controller.decide({ error: httpError(429, 'Too Many Requests') });
  assert.equal(l2.level, 'L2');
  const blocked = controller.decide({ error: httpError(429, 'Too Many Requests') });
  assert.equal(blocked.action, 'abort');

  controller.resetTurn();
  assert.deepEqual(controller.attempts, { l1: 0, l2: 0 });
  assert.equal(controller.activeHarness, 'codex-cli');

  // 新一轮仍可再获得 1 次 L1 + 1 次 L2，且仍然不会回到主引擎。
  const fresh = controller.decide({ error: httpError(429, 'Too Many Requests') });
  assert.equal(fresh.level, 'L1');
  assert.equal(fresh.targetHarnessId, 'codex-cli');
  const freshL2 = controller.decide({ error: httpError(429, 'Too Many Requests') });
  assert.equal(freshL2.level, 'L2');
  assert.equal(freshL2.targetHarnessId, 'antigravity-cli');
});

test('guardrail ③: partial output marks the previous bubble as interrupted', () => {
  const controller = makeController();
  const clean = controller.decide({
    error: httpError(429, 'Too Many Requests'),
    hasEmittedPartialOutput: false,
  });
  assert.equal(clean.markPreviousAsInterrupted, false);

  const partial = controller.decide({
    error: httpError(503, 'Service Unavailable'),
    hasEmittedPartialOutput: true,
  });
  assert.equal(partial.action, 'switch_harness');
  assert.equal(partial.markPreviousAsInterrupted, true);

  const partialAbort = controller.decide({
    error: httpError(503, 'Service Unavailable'),
    hasEmittedPartialOutput: true,
  });
  assert.equal(partialAbort.action, 'abort');
  assert.equal(partialAbort.markPreviousAsInterrupted, true, 'abort must also preserve the flag');
});

test('L2 handover surfaces pending side effects so nothing is executed twice', () => {
  const tracker = new TurnSideEffectsTracker(() => '2024-05-01T00:00:00.000Z');
  tracker.record({ tool: 'dispatch_operator', operatorId: 'op_3', summary: '后端补单测' });

  const controller = makeController({
    harnessChain: [
      { harnessId: 'claude-code', credentials: ['cred_a1'] },
      { harnessId: 'codex-cli', credentials: ['cred_b1'] },
    ],
  });
  const decision = controller.decide({
    error: httpError(503, 'Service Unavailable'),
    sideEffects: tracker,
  });

  assert.equal(decision.level, 'L2');
  assert.equal(decision.pendingSideEffects, 1);
  assert.equal(decision.requiresHandover, true);

  // L1 阶段虽不换引擎，但存在副作用时同样要求注入交接事实（防重）。
  const l1Controller = makeController();
  const l1 = l1Controller.decide({
    error: httpError(429, 'Too Many Requests'),
    sideEffects: tracker,
  });
  assert.equal(l1.level, 'L1');
  assert.equal(l1.pendingSideEffects, 1);
  assert.equal(l1.requiresHandover, true);

  // 无副作用时 L1 不需要交接材料。
  const cleanL1 = makeController().decide({ error: httpError(429, 'Too Many Requests') });
  assert.equal(cleanL1.requiresHandover, false);
});

test('primary harness is auto-inserted into the chain when omitted', () => {
  const controller = makeController({ harnessChain: [{ harnessId: 'codex-cli' }] });
  const l2 = controller.decide({ error: httpError(503, 'Service Unavailable') });
  assert.equal(l2.action, 'switch_harness');
  assert.equal(l2.targetHarnessId, 'codex-cli');
  assert.equal(l2.sticky?.primaryHarnessId, 'claude-code');
});

test('controller tolerates an unknown harness id and missing credentials', () => {
  const controller = new CommanderFailoverController({
    primaryHarnessId: '   ',
    harnessChain: [{ harnessId: 'codex-cli' }],
  });
  assert.equal(controller.primary, 'unknown-harness');
  assert.equal(controller.activeCredential, null);

  const l2 = controller.decide({ error: httpError(429, 'Too Many Requests') });
  assert.equal(l2.action, 'switch_harness');
  assert.equal(l2.targetHarnessId, 'codex-cli');
  assert.equal(l2.targetCredentialId, null);
  assert.equal(l2.sticky?.activeHarnessId, 'codex-cli');
});
