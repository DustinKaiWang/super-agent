import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { GoalAnomalyKind, GoalDetail, GoalEvent } from '@super-agent/protocol';
import type { PatrolRefereeProvider } from '../operator-patrol.js';
import {
  DEFAULT_GOAL_PATROL_CONFIG,
  GoalPatrolService,
  buildGoalRefereePrompt,
  classifyGoalError,
  formatGoalEscalationMessage,
  parseGoalRefereeVerdict,
  runGoalPatrolReferee,
  type GoalPatrolDeps,
  type GoalRefereeContext,
} from './goal-patrol.js';

/* ============================================================
   FIXTURES
   ============================================================ */

const RUNNER_PROVIDER: PatrolRefereeProvider = {
  adapterId: 'codex',
  baseUrl: 'https://referee.example/v1',
  apiKey: 'sk-test',
  model: 'cheap-model',
};

const ANTHROPIC_PROVIDER: PatrolRefereeProvider = {
  adapterId: 'claude-code',
  baseUrl: 'https://anthropic.example/',
  apiKey: 'sk-ant',
  model: 'claude-cheap',
};

function makeGoal(overrides: Partial<GoalDetail> = {}): GoalDetail {
  return {
    id: 'goal-1',
    projectId: 'proj-1',
    title: '长程任务示例',
    status: 'running',
    objective: '完成图文报告生成器',
    nonGoals: [],
    assumptions: [],
    planMd: '',
    baseBranch: 'main',
    integrationBranch: 'goal/patrol',
    guardrails: {
      maxConcurrentOperators: 2,
      maxDispatches: 30,
      maxDurationMinutes: 240,
      consecutiveFailureLimit: 3,
      maxCostUsd: null,
    },
    mergePolicy: 'verify_then_human_merge',
    references: [],
    activeElapsedMs: 0,
    activeStartedAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T01:00:00.000Z',
    phases: [
      {
        id: 'p1',
        goalId: 'goal-1',
        seq: 0,
        title: '实现',
        objective: '实现核心模块',
        status: 'running',
        gateType: 'auto',
      },
    ],
    todos: [
      {
        id: 't1',
        goalId: 'goal-1',
        phaseId: 'p1',
        seq: 0,
        title: '实现生成器',
        status: 'in_progress',
        createdBy: 'runner',
        updatedAt: '2026-01-01T00:30:00.000Z',
      },
    ],
    criteria: [],
    usageSummary: {
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalCacheReadTokens: 0,
      totalCostUsd: null,
      dispatchCount: 0,
      runnerSessionCount: 1,
      operatorSessionCount: 0,
    },
    ...overrides,
  };
}

function makeEvent(seq: number, kind: GoalEvent['kind'], summary: string): GoalEvent {
  return {
    id: `e-${seq}`,
    goalId: 'goal-1',
    seq,
    kind,
    actor: 'system',
    summary,
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, seq)).toISOString(),
  };
}

interface Harness {
  deps: GoalPatrolDeps;
  service: GoalPatrolService;
  calls: {
    nudge: Array<{ goalId: string; prompt: string }>;
    retry: Array<{ goalId: string; reason: string }>;
    rotate: Array<{ goalId: string; reason: string }>;
    pause: Array<{ goalId: string; reason: string }>;
    events: Array<{ goalId: string; kind: string; summary: string; payload?: Record<string, unknown> }>;
    escalations: Array<{ projectId: string; goalId: string; brief: string }>;
  };
  state: {
    enabled: boolean;
    rotating: boolean;
    busy: boolean;
    activeOperators: number;
    lastActivityAt: number | null;
    provider: PatrolRefereeProvider | null;
    routeUnhealthy: boolean;
    goal: GoalDetail;
  };
  /** 前进假时钟（毫秒）。 */
  advance: (ms: number) => void;
  now: () => number;
}

function makeHarness(
  overrides: {
    goal?: Partial<GoalDetail>;
    config?: Partial<typeof DEFAULT_GOAL_PATROL_CONFIG>;
    provider?: PatrolRefereeProvider | null;
    fetchImpl?: typeof fetch;
    retryBackoffMs?: number[];
  } = {},
): Harness {
  let clock = 1_000_000;
  const calls: Harness['calls'] = {
    nudge: [],
    retry: [],
    rotate: [],
    pause: [],
    events: [],
    escalations: [],
  };
  const state: Harness['state'] = {
    enabled: true,
    rotating: false,
    busy: false,
    activeOperators: 0,
    lastActivityAt: null,
    provider: overrides.provider === undefined ? null : overrides.provider,
    routeUnhealthy: false,
    goal: makeGoal(overrides.goal),
  };

  const deps: GoalPatrolDeps = {
    isPatrolEnabled: () => state.enabled,
    resolveRefereeProvider: () => state.provider,
    listRunningGoals: () => [state.goal],
    getGoalDetail: (goalId) => (goalId === state.goal.id ? state.goal : null),
    isGoalRotating: () => state.rotating,
    isGoalRunnerBusy: () => state.busy,
    getGoalActiveOperatorCount: () => state.activeOperators,
    getGoalRunnerLastActivityAt: () => state.lastActivityAt,
    getGoalRecentEvents: () => [makeEvent(1, 'started', 'Goal 已启动')],
    getGoalRunnerRecentMessages: () => [{ role: 'assistant', text: '正在实现生成器' }],
    isRunnerRouteUnhealthy: () => state.routeUnhealthy,
    nudgeGoalRunner: async (goalId, prompt) => {
      calls.nudge.push({ goalId, prompt });
      return true;
    },
    retryGoalRunner: async (goalId, reason) => {
      calls.retry.push({ goalId, reason });
      return true;
    },
    rotateGoalRunner: async (goalId, reason) => {
      calls.rotate.push({ goalId, reason });
      return true;
    },
    pauseGoalForEscalation: (goalId, reason) => {
      calls.pause.push({ goalId, reason });
    },
    recordPatrolEvent: (goalId, kind, summary, payload) => {
      calls.events.push({ goalId, kind, summary, payload });
    },
    escalateToMainCommander: async (projectId, goalId, brief) => {
      calls.escalations.push({ projectId, goalId, brief });
      return true;
    },
    fetchImpl: overrides.fetchImpl,
  };

  const service = new GoalPatrolService(deps, {
    ...overrides.config,
    retryBackoffMs: overrides.retryBackoffMs ?? overrides.config?.retryBackoffMs ?? [1, 1],
    now: () => clock,
  });

  return {
    deps,
    service,
    calls,
    state,
    advance: (ms: number) => {
      clock += ms;
    },
    now: () => clock,
  };
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function openAiResponse(action: string, reason: string): Response {
  return new Response(
    JSON.stringify({
      choices: [{ message: { content: `{"action":"${action}","reason":"${reason}"}` } }],
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

function anthropicResponse(action: string, reason: string): Response {
  return new Response(
    JSON.stringify({
      content: [{ type: 'text', text: `{"action":"${action}","reason":"${reason}"}` }],
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

/* ============================================================
   A. classifyGoalError
   ============================================================ */

test('classifyGoalError: 瞬态故障归为 transient', () => {
  assert.equal(classifyGoalError('429', 'Too Many Requests'), 'transient');
  assert.equal(classifyGoalError(null, 'request timeout after 60s'), 'transient');
  assert.equal(classifyGoalError('ETIMEDOUT', ''), 'transient');
  assert.equal(classifyGoalError(undefined, 'HTTP 503 service unavailable'), 'transient');
  assert.equal(classifyGoalError('ECONNRESET', 'socket hang up'), 'transient');
  assert.equal(classifyGoalError('RUNNER_START_FAILED', 'no available route'), 'transient');
  assert.equal(classifyGoalError(null, '无可用路由，请稍后再试'), 'transient');
  assert.equal(classifyGoalError(null, 'provider overloaded'), 'transient');
  assert.equal(classifyGoalError(null, 'rate limit exceeded'), 'transient');
});

test('classifyGoalError: 鉴权/预算/护栏/合并类归为 complex', () => {
  assert.equal(classifyGoalError(null, 'HTTP 401 unauthorized'), 'complex');
  assert.equal(classifyGoalError('403', 'forbidden'), 'complex');
  assert.equal(classifyGoalError(null, 'invalid api key provided'), 'complex');
  assert.equal(classifyGoalError('budget_limit', '超出预算'), 'complex');
  assert.equal(classifyGoalError('duration_limit', ''), 'complex');
  assert.equal(classifyGoalError('dispatch_limit', ''), 'complex');
  assert.equal(classifyGoalError(null, 'consecutive_failures reached'), 'complex');
  assert.equal(classifyGoalError('merge_failed', ''), 'complex');
});

test('classifyGoalError: 复杂标记优先于瞬态噪声，其余为 ambiguous', () => {
  // 配额耗尽的报错里常常带 "timeout" 噪声，不能被误判为瞬态。
  assert.equal(classifyGoalError('budget_limit', 'request timeout'), 'complex');
  assert.equal(classifyGoalError(null, 'something odd happened'), 'ambiguous');
  assert.equal(classifyGoalError(null, null), 'ambiguous');
  assert.equal(classifyGoalError('', ''), 'ambiguous');
});

/* ============================================================
   B. parseGoalRefereeVerdict
   ============================================================ */

test('parseGoalRefereeVerdict 解析纯 JSON', () => {
  const verdict = parseGoalRefereeVerdict('{"action":"NUDGE_RUNNER","reason":"Runner 停顿，续推即可"}');
  assert.deepEqual(verdict, { action: 'NUDGE_RUNNER', reason: 'Runner 停顿，续推即可' });
});

test('parseGoalRefereeVerdict 解析 markdown 代码块包裹的 JSON', () => {
  const raw = '这是裁决：\n```json\n{"action":"ROTATE_RUNNER","reason":"原路由连续 429"}\n```\n完毕';
  const verdict = parseGoalRefereeVerdict(raw);
  assert.equal(verdict.action, 'ROTATE_RUNNER');
  assert.equal(verdict.reason, '原路由连续 429');
});

test('parseGoalRefereeVerdict 非法输出降级到 fallback', () => {
  assert.equal(parseGoalRefereeVerdict('完全不是 JSON').action, 'ESCALATE_COMMANDER');
  assert.equal(parseGoalRefereeVerdict('{oops').action, 'ESCALATE_COMMANDER');
  assert.equal(parseGoalRefereeVerdict('{"action":"DO_SOMETHING","reason":"x"}').action, 'ESCALATE_COMMANDER');
  assert.equal(parseGoalRefereeVerdict('').action, 'ESCALATE_COMMANDER');
  assert.equal(parseGoalRefereeVerdict('garbage', 'NUDGE_RUNNER').action, 'NUDGE_RUNNER');
  assert.equal(parseGoalRefereeVerdict('[]', 'IGNORE').action, 'IGNORE');
  // 缺少 reason 时给出兜底文案而不是空串。
  assert.equal(parseGoalRefereeVerdict('{"action":"IGNORE"}').reason.length > 0, true);
});

/* ============================================================
   C. buildGoalRefereePrompt
   ============================================================ */

function makeRefereeContext(overrides: Partial<GoalRefereeContext> = {}): GoalRefereeContext {
  return {
    goalId: 'goal-1',
    goalTitle: '长程任务示例',
    goalStatus: 'running',
    phaseSummary: 'Phase 1/1「实现」running',
    todoSummary: '进行中 1：实现生成器',
    anomalyKind: 'runner_stalled',
    errorClass: 'transient',
    errorCode: 'STALL',
    errorMessage: 'Runner 长时间无输出',
    stallDurationMs: 200_000,
    recentEvents: [
      { kind: 'started', summary: 'Goal 已启动' },
      { kind: 'todo_updated', summary: 'todo t1 -> in_progress' },
    ],
    runnerMessages: [{ role: 'assistant', text: '正在实现生成器' }],
    healsAttempted: 1,
    healActions: ['NUDGE_RUNNER'],
    ...overrides,
  };
}

test('buildGoalRefereePrompt 包含关键上下文且 user 截断 ≤1600 字符', () => {
  const { system, user } = buildGoalRefereePrompt(makeRefereeContext());
  assert.match(system, /ESCALATE_COMMANDER/);
  assert.match(system, /单行 JSON|一行 JSON/);
  assert.match(system, /不改代码/);
  assert.match(user, /长程任务示例/);
  assert.match(user, /Phase 1\/1「实现」running/);
  assert.match(user, /实现生成器/);
  assert.match(user, /runner_stalled/);
  assert.match(user, /僵死时长/);
  assert.match(user, /todo_updated/);
  assert.match(user, /正在实现生成器/);
  assert.match(user, /NUDGE_RUNNER/);
  assert.ok(user.length <= 1600, `user prompt 超长: ${user.length}`);

  const huge = buildGoalRefereePrompt(
    makeRefereeContext({
      goalTitle: 'T'.repeat(500),
      errorMessage: 'E'.repeat(2000),
      recentEvents: Array.from({ length: 40 }, (_, i) => ({
        kind: 'todo_updated',
        summary: 'S'.repeat(200) + i,
      })),
      runnerMessages: [
        { role: 'assistant', text: 'M'.repeat(2000) },
        { role: 'assistant', text: 'N'.repeat(2000) },
      ],
    }),
  );
  assert.ok(huge.user.length <= 1600, `user prompt 未截断: ${huge.user.length}`);
});

/* ============================================================
   D. runGoalPatrolReferee (fail-open)
   ============================================================ */

test('runGoalPatrolReferee 走 OpenAI 兼容 /chat/completions', async () => {
  let seenUrl = '';
  let seenBody: Record<string, unknown> = {};
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    seenUrl = String(url);
    seenBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    return openAiResponse('RETRY_RUNNER', '瞬态 429，退避重试即可');
  }) as unknown as typeof fetch;

  const result = await runGoalPatrolReferee({
    context: makeRefereeContext(),
    provider: RUNNER_PROVIDER,
    fetchImpl,
  });

  assert.equal(seenUrl, 'https://referee.example/v1/chat/completions');
  assert.equal(seenBody.temperature, 0);
  assert.equal(seenBody.max_tokens, 160);
  assert.equal(result.action, 'RETRY_RUNNER');
  assert.equal(result.usedReferee, true);
});

test('runGoalPatrolReferee 走 Anthropic /v1/messages（claude-code）', async () => {
  let seenUrl = '';
  let seenBody: Record<string, unknown> = {};
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    seenUrl = String(url);
    seenBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    return anthropicResponse('ESCALATE_COMMANDER', '需求歧义，需主 Commander 决策');
  }) as unknown as typeof fetch;

  const result = await runGoalPatrolReferee({
    context: makeRefereeContext(),
    provider: ANTHROPIC_PROVIDER,
    fetchImpl,
  });

  assert.equal(seenUrl, 'https://anthropic.example/v1/messages');
  assert.equal(seenBody.temperature, 0);
  assert.equal(seenBody.max_tokens, 160);
  assert.equal(result.action, 'ESCALATE_COMMANDER');
  assert.equal(result.usedReferee, true);
});

test('runGoalPatrolReferee fail-open：网络异常 / 非 2xx / 超时都不抛错', async () => {
  const throwing = (async () => {
    throw new Error('network down');
  }) as unknown as typeof fetch;

  const networkFail = await runGoalPatrolReferee({
    context: makeRefereeContext(),
    provider: RUNNER_PROVIDER,
    fetchImpl: throwing,
  });
  assert.equal(networkFail.action, 'ESCALATE_COMMANDER');
  assert.equal(networkFail.usedReferee, false);

  const httpFail = await runGoalPatrolReferee({
    context: makeRefereeContext(),
    provider: RUNNER_PROVIDER,
    fallbackAction: 'NUDGE_RUNNER',
    fetchImpl: (async () => new Response('boom', { status: 500 })) as unknown as typeof fetch,
  });
  assert.equal(httpFail.action, 'NUDGE_RUNNER');
  assert.equal(httpFail.usedReferee, false);

  const timeoutFail = await runGoalPatrolReferee({
    context: makeRefereeContext(),
    provider: RUNNER_PROVIDER,
    timeoutMs: 5,
    fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
      await new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
      throw new Error('unreachable');
    }) as unknown as typeof fetch,
  });
  assert.equal(timeoutFail.action, 'ESCALATE_COMMANDER');
  assert.equal(timeoutFail.usedReferee, false);
});

/* ============================================================
   E. formatGoalEscalationMessage
   ============================================================ */

test('formatGoalEscalationMessage 紧凑（≤600 字符）且含关键信息', () => {
  const text = formatGoalEscalationMessage({
    goalId: 'goal-1',
    goalTitle: '长程任务示例',
    goalStatus: 'running',
    phaseSummary: 'Phase 2/4「实现」running',
    todoSummary: '进行中 2：实现生成器、补充测试',
    anomalyKind: 'runner_stalled',
    errorClass: 'transient',
    errorCode: 'STALL',
    errorMessage: 'Runner 长时间无输出',
    stallDurationMs: 200_000,
    healsAttempted: 2,
    healActions: ['NUDGE_RUNNER', 'ROTATE_RUNNER'],
    reason: '僵死自愈预算已耗尽',
  });

  assert.match(text, /\[巡查官 · 长程任务异常升级\]/);
  assert.match(text, /长程任务示例/);
  assert.match(text, /goal-1/);
  assert.match(text, /Phase 2\/4/);
  assert.match(text, /实现生成器/);
  assert.match(text, /Runner 僵死停顿/);
  assert.match(text, /续推 Runner×1/);
  assert.match(text, /轮转 Runner×1/);
  assert.match(text, /goal_get_active/);
  assert.match(text, /goal_control/);
  assert.ok(text.length <= 600, `升级消息超长: ${text.length}`);

  const huge = formatGoalEscalationMessage({
    goalId: 'goal-1',
    goalTitle: 'T'.repeat(400),
    goalStatus: 'running',
    phaseSummary: 'P'.repeat(400),
    todoSummary: 'D'.repeat(400),
    anomalyKind: 'merge_failed',
    errorMessage: 'E'.repeat(400),
    healsAttempted: 0,
    healActions: [],
    reason: 'R'.repeat(400),
  });
  assert.ok(huge.length <= 600, `升级消息未截断: ${huge.length}`);
});

/* ============================================================
   F. GoalPatrolService — 瞬态错误退避自愈
   ============================================================ */

test('瞬态 runner_error：第 1 次 RETRY、第 2 次 ROTATE、第 3 次超限升级', async () => {
  const h = makeHarness({ retryBackoffMs: [1, 1] });

  const first = await h.service.handleAnomaly({
    goalId: 'goal-1',
    kind: 'runner_error',
    errorCode: '429',
    errorMessage: 'rate limit exceeded',
  });
  assert.equal(first.outcome, 'healed');
  assert.equal(first.action, 'RETRY_RUNNER');
  assert.equal(first.scheduledDelayMs, 1);
  await wait(15);
  assert.equal(h.calls.retry.length, 1);
  assert.equal(h.calls.rotate.length, 0);
  assert.equal(h.calls.events.at(-1)?.kind, 'patrol_healed');
  assert.match(h.calls.events.at(-1)?.summary ?? '', /退避/);

  // 冷却期过后再爆：第 2 次在路由健康时仍原地重试。
  h.advance(DEFAULT_GOAL_PATROL_CONFIG.healCooldownMs + 1_000);
  const second = await h.service.handleAnomaly({
    goalId: 'goal-1',
    kind: 'runner_error',
    errorCode: '503',
    errorMessage: 'service unavailable',
  });
  assert.equal(second.outcome, 'healed');
  assert.equal(second.action, 'RETRY_RUNNER');
  await wait(15);
  assert.equal(h.calls.retry.length, 2);

  // 冷却期过后再爆：第 3 次才走轮转。
  h.advance(DEFAULT_GOAL_PATROL_CONFIG.healCooldownMs + 1_000);
  const third = await h.service.handleAnomaly({
    goalId: 'goal-1',
    kind: 'runner_error',
    errorCode: 'ETIMEDOUT',
    errorMessage: 'request timeout',
  });
  assert.equal(third.outcome, 'healed');
  assert.equal(third.action, 'ROTATE_RUNNER');
  await wait(15);
  assert.equal(h.calls.rotate.length, 1);

  // 第 4 次：同类自愈预算（maxHealsPerKind = 3）耗尽 → 升级主 Commander。
  h.advance(DEFAULT_GOAL_PATROL_CONFIG.healCooldownMs + 1_000);
  const fourth = await h.service.handleAnomaly({
    goalId: 'goal-1',
    kind: 'runner_error',
    errorCode: '503',
    errorMessage: 'service unavailable',
  });
  assert.equal(fourth.outcome, 'escalated');
  assert.equal(fourth.action, 'ESCALATE_COMMANDER');
  assert.equal(h.calls.escalations.length, 1);
  assert.equal(h.calls.pause.length, 1);
  assert.equal(h.calls.events.at(-1)?.kind, 'patrol_escalated');
  assert.match(h.calls.escalations[0].brief, /巡查官 · 长程任务异常升级/);
  assert.equal(h.calls.escalations[0].projectId, 'proj-1');
});

test('原路由不健康时瞬态错误首次仍原地重试，连续第二次才 ROTATE', async () => {
  const h = makeHarness({ retryBackoffMs: [1, 1] });
  h.state.routeUnhealthy = true;

  const first = await h.service.handleAnomaly({
    goalId: 'goal-1',
    kind: 'runner_error',
    errorCode: 'ECONNRESET',
    errorMessage: 'socket hang up',
  });
  assert.equal(first.outcome, 'healed');
  assert.equal(first.action, 'RETRY_RUNNER');
  await wait(15);
  assert.equal(h.calls.retry.length, 1);
  assert.equal(h.calls.rotate.length, 0);

  h.advance(DEFAULT_GOAL_PATROL_CONFIG.healCooldownMs + 1_000);
  const second = await h.service.handleAnomaly({
    goalId: 'goal-1',
    kind: 'runner_error',
    errorCode: 'ECONNRESET',
    errorMessage: 'socket hang up',
  });
  assert.equal(second.outcome, 'healed');
  assert.equal(second.action, 'ROTATE_RUNNER');
  await wait(15);
  assert.equal(h.calls.rotate.length, 1);
});

test('Goal 不在 running 状态时不介入', async () => {
  const h = makeHarness({ goal: { status: 'waiting_human' } });
  const result = await h.service.handleAnomaly({
    goalId: 'goal-1',
    kind: 'runner_error',
    errorCode: '429',
    errorMessage: 'rate limit',
  });
  assert.equal(result.outcome, 'ignored');
  assert.equal(h.calls.retry.length, 0);
  assert.equal(h.calls.escalations.length, 0);
});

test('同一错误短时连爆（冷却期内）直接升级而不是继续重试', async () => {
  const h = makeHarness({ retryBackoffMs: [1, 1] });

  await h.service.handleAnomaly({
    goalId: 'goal-1',
    kind: 'runner_error',
    errorCode: '429',
    errorMessage: 'rate limit',
  });
  await wait(15);

  // 不推进时钟：仍在 healCooldownMs 内。
  const again = await h.service.handleAnomaly({
    goalId: 'goal-1',
    kind: 'runner_error',
    errorCode: '429',
    errorMessage: 'rate limit',
  });
  assert.equal(again.outcome, 'escalated');
  assert.match(again.reason, /冷却/);
  assert.equal(h.calls.escalations.length, 1);
});

/* ============================================================
   G. GoalPatrolService — 复杂错误直接升级
   ============================================================ */

for (const kind of ['consecutive_failures', 'merge_failed', 'guardrail_exceeded', 'criterion_stuck'] as const) {
  test(`复杂异常 ${kind} 直接升级主 Commander，不盲目重试`, async () => {
    const h = makeHarness();
    const result = await h.service.handleAnomaly({
      goalId: 'goal-1',
      kind: kind as GoalAnomalyKind,
      errorCode: kind,
      errorMessage: `${kind} happened`,
    });
    assert.equal(result.outcome, 'escalated');
    assert.equal(h.calls.retry.length, 0);
    assert.equal(h.calls.rotate.length, 0);
    assert.equal(h.calls.nudge.length, 0);
    assert.equal(h.calls.escalations.length, 1);
    assert.equal(h.calls.pause.length, 1);
    assert.equal(h.calls.events.at(-1)?.kind, 'patrol_escalated');
  });
}

test('401 / budget_limit 之类的 complex 错误码不重试，直接升级', async () => {
  for (const [code, message] of [
    ['401', 'unauthorized'],
    ['budget_limit', '预算耗尽'],
  ] as const) {
    const h = makeHarness();
    const result = await h.service.handleAnomaly({
      goalId: 'goal-1',
      kind: 'runner_error',
      errorCode: code,
      errorMessage: message,
    });
    assert.equal(result.outcome, 'escalated');
    assert.equal(h.calls.retry.length, 0);
    assert.equal(h.calls.rotate.length, 0);
    assert.equal(h.calls.escalations.length, 1);
  }
});

test('merge_failed 在非 running 状态不强改 Goal（不调用 pause）', async () => {
  const h = makeHarness({ goal: { status: 'ready_to_merge' } });
  const result = await h.service.handleAnomaly({
    goalId: 'goal-1',
    kind: 'merge_failed',
    errorCode: 'merge_failed',
    errorMessage: 'git merge conflict',
  });
  assert.equal(result.outcome, 'escalated');
  assert.equal(h.calls.pause.length, 0);
  assert.equal(h.calls.escalations.length, 1);
});

/* ============================================================
   H. GoalPatrolService — 僵死心跳
   ============================================================ */

test('runner_stalled：空闲未超阈值忽略，前两次 nudge，第三次 rotate，第四次升级', async () => {
  const h = makeHarness();
  h.state.lastActivityAt = h.now() - 30_000;

  const notYet = await h.service.handleAnomaly({
    goalId: 'goal-1',
    kind: 'runner_stalled',
    idleMs: 30_000,
  });
  assert.equal(notYet.outcome, 'ignored');
  assert.equal(notYet.reason, 'not_stalled');
  assert.equal(h.calls.nudge.length, 0);

  const nudged = await h.service.handleAnomaly({
    goalId: 'goal-1',
    kind: 'runner_stalled',
    idleMs: DEFAULT_GOAL_PATROL_CONFIG.stallIdleMs + 1_000,
  });
  assert.equal(nudged.outcome, 'healed');
  assert.equal(nudged.action, 'NUDGE_RUNNER');
  assert.equal(h.calls.nudge.length, 1);
  assert.match(h.calls.nudge[0].prompt, /巡查官续推/);
  assert.match(h.calls.nudge[0].prompt, /Goal/);
  assert.equal(h.calls.events.at(-1)?.kind, 'patrol_healed');

  h.advance(DEFAULT_GOAL_PATROL_CONFIG.healCooldownMs + 1_000);
  const nudgedAgain = await h.service.handleAnomaly({
    goalId: 'goal-1',
    kind: 'runner_stalled',
    idleMs: DEFAULT_GOAL_PATROL_CONFIG.stallIdleMs + 5_000,
  });
  assert.equal(nudgedAgain.outcome, 'healed');
  assert.equal(nudgedAgain.action, 'NUDGE_RUNNER');
  assert.equal(h.calls.nudge.length, 2);
  assert.equal(h.calls.rotate.length, 0);

  h.advance(DEFAULT_GOAL_PATROL_CONFIG.healCooldownMs + 1_000);
  const rotated = await h.service.handleAnomaly({
    goalId: 'goal-1',
    kind: 'runner_stalled',
    idleMs: DEFAULT_GOAL_PATROL_CONFIG.stallIdleMs + 9_000,
  });
  assert.equal(rotated.outcome, 'healed');
  assert.equal(rotated.action, 'ROTATE_RUNNER');
  assert.equal(h.calls.rotate.length, 1);

  // 第 4 次：僵死自愈预算耗尽 → 升级。
  h.advance(DEFAULT_GOAL_PATROL_CONFIG.healCooldownMs + 1_000);
  const escalated = await h.service.handleAnomaly({
    goalId: 'goal-1',
    kind: 'runner_stalled',
    idleMs: DEFAULT_GOAL_PATROL_CONFIG.stallIdleMs + 12_000,
  });
  assert.equal(escalated.outcome, 'escalated');
  assert.equal(h.calls.escalations.length, 1);
});

test('runner_stalled：有在途 Operator / Runner 正忙 / 正在轮转时跳过', async () => {
  const stalled = { goalId: 'goal-1', kind: 'runner_stalled' as const, idleMs: 600_000 };

  const busy = makeHarness();
  busy.state.busy = true;
  assert.equal((await busy.service.handleAnomaly(stalled)).reason, 'runner_busy');

  const operators = makeHarness();
  operators.state.activeOperators = 1;
  assert.equal((await operators.service.handleAnomaly(stalled)).reason, 'operators_active');

  const rotating = makeHarness();
  rotating.state.rotating = true;
  assert.equal((await rotating.service.handleAnomaly(stalled)).reason, 'runner_rotating');

  for (const h of [busy, operators, rotating]) {
    assert.equal(h.calls.nudge.length, 0);
    assert.equal(h.calls.rotate.length, 0);
    assert.equal(h.calls.escalations.length, 0);
  }
});

test('scanStalledGoals 只对空闲超阈值的 running Goal 触发', async () => {
  const h = makeHarness();
  h.state.lastActivityAt = h.now() - 60_000;

  await h.service.scanStalledGoals();
  assert.equal(h.calls.nudge.length, 0);

  h.state.lastActivityAt = h.now() - (DEFAULT_GOAL_PATROL_CONFIG.stallIdleMs + 10_000);
  await h.service.scanStalledGoals();
  assert.equal(h.calls.nudge.length, 1);

  h.state.lastActivityAt = h.now() - (DEFAULT_GOAL_PATROL_CONFIG.stallIdleMs + 10_000);
  h.state.goal.status = 'paused';
  await h.service.scanStalledGoals();
  assert.equal(h.calls.nudge.length, 1);
});

/* ============================================================
   I. GoalPatrolService — Referee 介入
   ============================================================ */

test('僵死时 Referee 判定 ESCALATE_COMMANDER → 升级主 Commander', async () => {
  const h = makeHarness({
    provider: RUNNER_PROVIDER,
    fetchImpl: (async () => openAiResponse('ESCALATE_COMMANDER', '需求歧义，需主 Commander 裁决')) as unknown as typeof fetch,
  });

  const result = await h.service.handleAnomaly({
    goalId: 'goal-1',
    kind: 'runner_stalled',
    idleMs: DEFAULT_GOAL_PATROL_CONFIG.stallIdleMs + 1_000,
  });
  assert.equal(result.outcome, 'escalated');
  assert.equal(h.calls.escalations.length, 1);
  assert.equal(h.calls.nudge.length, 0);
  assert.match(h.calls.escalations[0].brief, /Referee|巡查官 判定|升级/);
});

test('僵死时 Referee 判定 IGNORE → 跳过并更新检查时间戳避免反复打扰', async () => {
  const h = makeHarness({
    provider: RUNNER_PROVIDER,
    fetchImpl: (async () => openAiResponse('IGNORE', 'Runner 仍在正常推进')) as unknown as typeof fetch,
  });

  const idleMs = DEFAULT_GOAL_PATROL_CONFIG.stallIdleMs + 1_000;
  const first = await h.service.handleAnomaly({ goalId: 'goal-1', kind: 'runner_stalled', idleMs });
  assert.equal(first.outcome, 'ignored');
  assert.equal(first.action, 'IGNORE');
  assert.equal(h.calls.nudge.length, 0);
  assert.equal(h.calls.escalations.length, 0);

  // 30 秒后再次扫描：被 IGNORE 静默窗口挡住，不再打 Referee。
  h.advance(30_000);
  const second = await h.service.handleAnomaly({ goalId: 'goal-1', kind: 'runner_stalled', idleMs });
  assert.equal(second.outcome, 'ignored');
  assert.equal(second.reason, 'stall_ignored_recently');

  // 静默窗口过后会重新评估。
  h.advance(DEFAULT_GOAL_PATROL_CONFIG.stallIdleMs);
  const third = await h.service.handleAnomaly({ goalId: 'goal-1', kind: 'runner_stalled', idleMs });
  assert.equal(third.action, 'IGNORE');
  assert.equal(h.calls.escalations.length, 0);
});

test('僵死时 Referee 判定 ROTATE_RUNNER → 轮转 Runner 并记自愈事件', async () => {
  const h = makeHarness({
    provider: RUNNER_PROVIDER,
    fetchImpl: (async () => openAiResponse('ROTATE_RUNNER', 'Runner 卡死无响应')) as unknown as typeof fetch,
  });

  const result = await h.service.handleAnomaly({
    goalId: 'goal-1',
    kind: 'runner_stalled',
    idleMs: DEFAULT_GOAL_PATROL_CONFIG.stallIdleMs + 1_000,
  });
  assert.equal(result.outcome, 'healed');
  assert.equal(result.action, 'ROTATE_RUNNER');
  assert.equal(h.calls.rotate.length, 1);
  assert.equal(h.calls.events.at(-1)?.kind, 'patrol_healed');
});

test('ambiguous 错误由 Referee 裁决 RETRY_RUNNER 时立即自愈', async () => {
  const h = makeHarness({
    provider: RUNNER_PROVIDER,
    fetchImpl: (async () => openAiResponse('RETRY_RUNNER', '一次性故障，可重试')) as unknown as typeof fetch,
  });

  const result = await h.service.handleAnomaly({
    goalId: 'goal-1',
    kind: 'runner_error',
    errorCode: 'WEIRD',
    errorMessage: 'something odd happened',
  });
  assert.equal(result.outcome, 'healed');
  assert.equal(result.action, 'RETRY_RUNNER');
  assert.equal(h.calls.retry.length, 1);
  assert.equal(h.calls.events.at(-1)?.kind, 'patrol_healed');
});

test('ambiguous 错误且 Referee 不可用（fail-open）→ 升级主 Commander', async () => {
  const h = makeHarness({
    provider: RUNNER_PROVIDER,
    fetchImpl: (async () => {
      throw new Error('referee down');
    }) as unknown as typeof fetch,
  });

  const result = await h.service.handleAnomaly({
    goalId: 'goal-1',
    kind: 'runner_error',
    errorCode: 'WEIRD',
    errorMessage: 'something odd happened',
  });
  assert.equal(result.outcome, 'escalated');
  assert.equal(h.calls.retry.length, 0);
  assert.equal(h.calls.escalations.length, 1);
});

test('ambiguous 错误且未配置 Referee → 直接升级', async () => {
  const h = makeHarness({ provider: null });
  const result = await h.service.handleAnomaly({
    goalId: 'goal-1',
    kind: 'runner_error',
    errorCode: 'WEIRD',
    errorMessage: 'something odd happened',
  });
  assert.equal(result.outcome, 'escalated');
  assert.equal(h.calls.escalations.length, 1);
});

/* ============================================================
   J. GoalPatrolService — 预算、取消与开关
   ============================================================ */

test('cancelPendingForGoal 取消挂起的退避重试定时器', async () => {
  const h = makeHarness({ retryBackoffMs: [10_000, 10_000] });

  const result = await h.service.handleAnomaly({
    goalId: 'goal-1',
    kind: 'runner_error',
    errorCode: '429',
    errorMessage: 'rate limit',
  });
  assert.equal(result.outcome, 'healed');
  assert.equal(result.scheduledDelayMs, 10_000);

  h.service.cancelPendingForGoal('goal-1');
  // 即便时钟快进也不会触发（定时器已清理）。
  h.advance(20_000);
  await wait(10);
  assert.equal(h.calls.retry.length, 0);
  assert.equal(h.calls.escalations.length, 0);
});

test('resetGoalBudget 在手工 resume 后恢复自愈预算与冷却', async () => {
  const h = makeHarness({ retryBackoffMs: [1, 1] });

  for (let i = 0; i < DEFAULT_GOAL_PATROL_CONFIG.maxHealsPerKind; i += 1) {
    const healed = await h.service.handleAnomaly({
      goalId: 'goal-1',
      kind: 'runner_error',
      errorCode: '429',
      errorMessage: 'rate limit',
    });
    assert.equal(healed.outcome, 'healed');
    await wait(15);
    h.advance(DEFAULT_GOAL_PATROL_CONFIG.healCooldownMs + 1_000);
  }

  const exhausted = await h.service.handleAnomaly({
    goalId: 'goal-1',
    kind: 'runner_error',
    errorCode: '429',
    errorMessage: 'rate limit',
  });
  assert.equal(exhausted.outcome, 'escalated');
  assert.equal(h.calls.escalations.length, 1);

  // 手工 resume 后预算复位：恢复自愈能力。
  h.service.resetGoalBudget('goal-1');
  h.advance(DEFAULT_GOAL_PATROL_CONFIG.escalationCooldownMs + 1_000);
  const healedAgain = await h.service.handleAnomaly({
    goalId: 'goal-1',
    kind: 'runner_error',
    errorCode: '429',
    errorMessage: 'rate limit',
  });
  assert.equal(healedAgain.outcome, 'healed');
  assert.equal(healedAgain.action, 'RETRY_RUNNER');
});

test('升级冷却去重：冷却期内不重复唤醒主 Commander', async () => {
  const h = makeHarness();

  const first = await h.service.handleAnomaly({
    goalId: 'goal-1',
    kind: 'consecutive_failures',
    errorCode: 'consecutive_failures',
    errorMessage: '连续失败 3 次',
  });
  assert.equal(first.outcome, 'escalated');
  assert.equal(h.calls.escalations.length, 1);

  h.advance(1_000);
  const second = await h.service.handleAnomaly({
    goalId: 'goal-1',
    kind: 'consecutive_failures',
    errorCode: 'consecutive_failures',
    errorMessage: '连续失败 4 次',
  });
  assert.equal(second.outcome, 'ignored');
  assert.equal(second.reason, 'escalation_cooldown');
  assert.equal(h.calls.escalations.length, 1);

  h.advance(DEFAULT_GOAL_PATROL_CONFIG.escalationCooldownMs + 1_000);
  const third = await h.service.handleAnomaly({
    goalId: 'goal-1',
    kind: 'consecutive_failures',
    errorCode: 'consecutive_failures',
    errorMessage: '连续失败 5 次',
  });
  assert.equal(third.outcome, 'escalated');
  assert.equal(h.calls.escalations.length, 2);
});

test('patrolEnabled=false 时巡查官完全不介入', async () => {
  const h = makeHarness();
  h.state.enabled = false;

  const result = await h.service.handleAnomaly({
    goalId: 'goal-1',
    kind: 'runner_error',
    errorCode: '429',
    errorMessage: 'rate limit',
  });
  assert.deepEqual(result, { outcome: 'ignored', action: 'IGNORE', reason: 'patrol_disabled' });

  h.state.lastActivityAt = h.now() - 999_999;
  await h.service.scanStalledGoals();

  assert.equal(h.calls.retry.length, 0);
  assert.equal(h.calls.nudge.length, 0);
  assert.equal(h.calls.escalations.length, 0);
});

test('自愈动作执行失败时升级主 Commander', async () => {
  const h = makeHarness({ provider: null });
  h.deps.nudgeGoalRunner = async () => false;

  const result = await h.service.handleAnomaly({
    goalId: 'goal-1',
    kind: 'runner_stalled',
    idleMs: DEFAULT_GOAL_PATROL_CONFIG.stallIdleMs + 1_000,
  });
  assert.equal(result.outcome, 'escalated');
  assert.equal(h.calls.escalations.length, 1);
});

test('start / stop 心跳定时器可重复调用且不漏定时器', async () => {
  const h = makeHarness({ config: { pollIntervalMs: 5 } });
  h.state.lastActivityAt = h.now() - (DEFAULT_GOAL_PATROL_CONFIG.stallIdleMs + 1_000);

  h.service.start();
  h.service.start();
  await wait(30);
  h.service.stop();
  h.service.stop();

  assert.ok(h.calls.nudge.length >= 1);
  const after = h.calls.nudge.length;
  await wait(20);
  assert.equal(h.calls.nudge.length, after);
});
