import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ACTIVE_GOAL_STATUSES,
  CreateGoalInputSchema,
  DEFAULT_GOAL_DURATION_MINUTES,
  DEFAULT_GOAL_EXTEND_MINUTES,
  DEFAULT_GOAL_GUARDRAILS,
  GoalControlActionSchema,
  GoalControlRequestSchema,
  GoalCriterionDraftSchema,
  GoalCriterionKindSchema,
  GoalCriterionSchema,
  GoalDetailSchema,
  GoalDraftBlueprintSchema,
  GoalEventKindSchema,
  GoalEventSchema,
  GoalGuardrailsSchema,
  GoalHandoverSnapshotSchema,
  GoalPlanResponseSchema,
  GoalSchema,
  GoalStatusSchema,
  MIN_GOAL_DURATION_MINUTES,
  SessionSchema,
  UpdateGoalInputSchema,
  WriteGoalReportInputSchema,
  WsServerMessageSchema,
  computeGoalActiveElapsedMs,
  isActiveGoalStatus,
  normalizeGoalDurationMinutes,
} from '../src/index.ts';

const baseGoal = {
  id: 'g1',
  projectId: 'p1',
  title: 'Goal',
  status: 'running' as const,
  objective: 'Ship it',
  baseBranch: 'main',
  integrationBranch: 'goal/g1',
  mergePolicy: 'verify_then_human_merge' as const,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
};

test('GoalGuardrailsSchema defaults and bounds', () => {
  const g = GoalGuardrailsSchema.parse({});
  assert.equal(g.maxConcurrentOperators, 2);
  assert.equal(g.maxDispatches, 30);
  assert.equal(g.maxDurationMinutes, 720);
  assert.equal(g.consecutiveFailureLimit, 3);
  assert.equal(g.maxCostUsd, undefined);

  assert.equal(GoalGuardrailsSchema.safeParse({ maxConcurrentOperators: 0 }).success, false);
  assert.equal(GoalGuardrailsSchema.safeParse({ maxConcurrentOperators: 7 }).success, false);
  assert.equal(GoalGuardrailsSchema.safeParse({ maxDispatches: 0 }).success, false);
  assert.equal(GoalGuardrailsSchema.safeParse({ maxDurationMinutes: 4 }).success, false);
  assert.equal(GoalGuardrailsSchema.safeParse({ consecutiveFailureLimit: 11 }).success, false);
  assert.equal(GoalGuardrailsSchema.safeParse({ maxCostUsd: -1 }).success, false);
  assert.equal(GoalGuardrailsSchema.parse({ maxCostUsd: null }).maxCostUsd, null);
  assert.equal(GoalGuardrailsSchema.parse({ maxCostUsd: 12.5 }).maxCostUsd, 12.5);
});

test('duration constants and DEFAULT_GOAL_GUARDRAILS use the 720-minute floor', () => {
  assert.equal(MIN_GOAL_DURATION_MINUTES, 720);
  assert.equal(DEFAULT_GOAL_DURATION_MINUTES, 720);
  assert.equal(DEFAULT_GOAL_EXTEND_MINUTES, 360);
  assert.equal(DEFAULT_GOAL_GUARDRAILS.maxDurationMinutes, 720);
  assert.equal(GoalGuardrailsSchema.parse({}).maxDurationMinutes, DEFAULT_GOAL_DURATION_MINUTES);
});

test('legacy persisted guardrails (240) still deserialize', () => {
  const legacy = GoalGuardrailsSchema.parse({
    maxConcurrentOperators: 2,
    maxDispatches: 30,
    maxDurationMinutes: 240,
    consecutiveFailureLimit: 3,
  });
  assert.equal(legacy.maxDurationMinutes, 240);

  const legacyGoal = GoalSchema.parse({
    ...baseGoal,
    guardrails: { maxDurationMinutes: 240 },
  });
  assert.equal(legacyGoal.guardrails.maxDurationMinutes, 240);
  // Legacy rows carry no active-timer fields; defaults keep them parseable.
  assert.equal(legacyGoal.activeElapsedMs, 0);
  assert.equal(legacyGoal.activeStartedAt, null);
});

test('normalizeGoalDurationMinutes clamps and falls back to the default', () => {
  assert.equal(normalizeGoalDurationMinutes(), DEFAULT_GOAL_DURATION_MINUTES);
  assert.equal(normalizeGoalDurationMinutes(undefined), 720);
  assert.equal(normalizeGoalDurationMinutes(null), 720);
  assert.equal(normalizeGoalDurationMinutes(Number.NaN), 720);
  assert.equal(normalizeGoalDurationMinutes(Number.POSITIVE_INFINITY), 720);
  assert.equal(normalizeGoalDurationMinutes(Number.NEGATIVE_INFINITY), 720);

  assert.equal(normalizeGoalDurationMinutes(240), 720);
  assert.equal(normalizeGoalDurationMinutes(0), 720);
  assert.equal(normalizeGoalDurationMinutes(-30), 720);
  assert.equal(normalizeGoalDurationMinutes(720), 720);
  assert.equal(normalizeGoalDurationMinutes(721), 721);
  assert.equal(normalizeGoalDurationMinutes(1440.9), 1440);
});

test('GoalSchema exposes active-timer fields with backward-compatible defaults', () => {
  const goal = GoalSchema.parse(baseGoal);
  assert.equal(goal.activeElapsedMs, 0);
  assert.equal(goal.activeStartedAt, null);

  const running = GoalSchema.parse({
    ...baseGoal,
    activeElapsedMs: 120_000,
    activeStartedAt: '2026-01-01T00:00:00.000Z',
  });
  assert.equal(running.activeElapsedMs, 120_000);
  assert.equal(running.activeStartedAt, '2026-01-01T00:00:00.000Z');

  assert.equal(GoalSchema.safeParse({ ...baseGoal, activeElapsedMs: -1 }).success, false);
  assert.equal(GoalSchema.safeParse({ ...baseGoal, activeElapsedMs: 1.5 }).success, false);
  assert.equal(GoalSchema.safeParse({ ...baseGoal, activeStartedAt: 42 }).success, false);
});

test('computeGoalActiveElapsedMs grows only while running', () => {
  const start = Date.parse('2026-01-01T00:00:00.000Z');
  const now = start + 60_000;

  // running: banked base + the open segment
  assert.equal(
    computeGoalActiveElapsedMs(
      { status: 'running', activeElapsedMs: 1_000, activeStartedAt: new Date(start).toISOString() },
      now,
    ),
    61_000,
  );

  // every non-running status freezes at the banked base
  for (const status of [
    'draft',
    'paused',
    'waiting_human',
    'ready_to_merge',
    'merged',
    'aborted',
    'failed',
  ] as const) {
    assert.equal(
      computeGoalActiveElapsedMs(
        { status, activeElapsedMs: 1_000, activeStartedAt: new Date(start).toISOString() },
        now,
      ),
      1_000,
      `status ${status} must not accumulate`,
    );
  }

  // missing / null / unparseable / future timestamps fall back to the base
  assert.equal(computeGoalActiveElapsedMs({ status: 'running' }, now), 0);
  assert.equal(
    computeGoalActiveElapsedMs({ status: 'running', activeElapsedMs: 5_000, activeStartedAt: null }, now),
    5_000,
  );
  assert.equal(
    computeGoalActiveElapsedMs({ status: 'running', activeElapsedMs: 5_000, activeStartedAt: 'not-a-date' }, now),
    5_000,
  );
  assert.equal(
    computeGoalActiveElapsedMs(
      { status: 'running', activeElapsedMs: 5_000, activeStartedAt: new Date(now + 10_000).toISOString() },
      now,
    ),
    5_000,
  );
  // negative banked values are clamped to 0
  assert.equal(computeGoalActiveElapsedMs({ status: 'paused', activeElapsedMs: -50 }, now), 0);
  // fractional banked values truncate
  assert.equal(computeGoalActiveElapsedMs({ status: 'paused', activeElapsedMs: 10.9 }, now), 10);
});

test('GoalControlActionSchema and GoalEventKindSchema expose extend / takeover', () => {
  assert.deepEqual([...GoalControlActionSchema.options], [
    'pause',
    'resume',
    'abort',
    'approve_gate',
    'merge',
    'extend_duration',
    'takeover',
  ]);
  assert.equal(GoalControlActionSchema.safeParse('retry').success, false);

  assert.equal(GoalEventKindSchema.safeParse('guardrail_extended').success, true);
  assert.equal(GoalEventKindSchema.safeParse('commander_takeover').success, true);
  assert.equal(GoalEventKindSchema.safeParse('guardrail_extend').success, false);

  const ev = GoalEventSchema.parse({
    id: 'e1',
    goalId: 'g1',
    seq: 1,
    kind: 'guardrail_extended',
    actor: 'commander',
    summary: '延长 360 分钟',
    createdAt: '2026-01-01T00:00:00Z',
  });
  assert.equal(ev.kind, 'guardrail_extended');
});

test('GoalControlRequestSchema validates extend / takeover parameters', () => {
  // legacy requests keep working with no extra parameters
  const legacy = GoalControlRequestSchema.parse({ action: 'pause' });
  assert.equal(legacy.action, 'pause');
  assert.equal(legacy.extraMinutes, undefined);
  assert.equal(legacy.maxDurationMinutes, undefined);
  assert.equal(legacy.wakeup, undefined);

  const extend = GoalControlRequestSchema.parse({
    action: 'extend_duration',
    extraMinutes: 360,
    maxDurationMinutes: 1440,
    wakeup: true,
    note: '继续推进',
  });
  assert.equal(extend.extraMinutes, 360);
  assert.equal(extend.maxDurationMinutes, 1440);
  assert.equal(extend.wakeup, true);

  const takeover = GoalControlRequestSchema.parse({ action: 'takeover', phaseId: 'p1' });
  assert.equal(takeover.action, 'takeover');
  assert.equal(takeover.phaseId, 'p1');

  assert.equal(GoalControlRequestSchema.safeParse({ action: 'start' }).success, false);
  assert.equal(
    GoalControlRequestSchema.safeParse({ action: 'extend_duration', extraMinutes: 0 }).success,
    false,
  );
  assert.equal(
    GoalControlRequestSchema.safeParse({ action: 'extend_duration', extraMinutes: 10081 }).success,
    false,
  );
  assert.equal(
    GoalControlRequestSchema.safeParse({ action: 'extend_duration', extraMinutes: 1.5 }).success,
    false,
  );
  assert.equal(
    GoalControlRequestSchema.safeParse({ action: 'extend_duration', maxDurationMinutes: 240 }).success,
    false,
  );
  assert.equal(
    GoalControlRequestSchema.safeParse({ action: 'extend_duration', maxDurationMinutes: 43201 }).success,
    false,
  );
  assert.equal(
    GoalControlRequestSchema.safeParse({ action: 'takeover', wakeup: 'yes' }).success,
    false,
  );
});

test('GoalStatusSchema accepts all statuses and rejects unknown', () => {
  for (const s of GoalStatusSchema.options) {
    assert.equal(GoalStatusSchema.safeParse(s).success, true);
  }
  assert.equal(GoalStatusSchema.safeParse('done').success, false);
});

test('ACTIVE_GOAL_STATUSES and isActiveGoalStatus', () => {
  assert.deepEqual([...ACTIVE_GOAL_STATUSES], [
    'draft',
    'running',
    'paused',
    'waiting_human',
    'ready_to_merge',
  ]);
  assert.equal(isActiveGoalStatus('draft'), true);
  assert.equal(isActiveGoalStatus('ready_to_merge'), true);
  assert.equal(isActiveGoalStatus('merged'), false);
  assert.equal(isActiveGoalStatus('aborted'), false);
  assert.equal(isActiveGoalStatus('failed'), false);
  assert.equal(isActiveGoalStatus('bogus'), false);
});

test('GoalSchema parses with defaults', () => {
  const goal = GoalSchema.parse(baseGoal);
  assert.deepEqual(goal.nonGoals, []);
  assert.deepEqual(goal.assumptions, []);
  assert.equal(goal.planMd, '');
  assert.equal(goal.guardrails.maxConcurrentOperators, 2);
  assert.equal(goal.guardrails.maxDispatches, 30);
  assert.equal(goal.baseline, undefined);
  assert.equal(goal.integrationWorktreePath, undefined);
});

test('GoalCriterionSchema required defaults true and status defaults pending', () => {
  const c = GoalCriterionSchema.parse({
    id: 'c1',
    goalId: 'g1',
    seq: 1,
    title: 'tests pass',
    kind: 'command',
    command: 'pnpm test',
  });
  assert.equal(c.required, true);
  assert.equal(c.status, 'pending');
  assert.equal(
    GoalCriterionSchema.safeParse({
      id: 'c1',
      goalId: 'g1',
      seq: 1,
      title: 'x',
      kind: 'bogus',
    }).success,
    false,
  );
});

test('GoalEventSchema parses with optional payload', () => {
  const ev = GoalEventSchema.parse({
    id: 'e1',
    goalId: 'g1',
    seq: 1,
    kind: 'created',
    actor: 'user',
    summary: 'goal created',
    createdAt: '2026-01-01T00:00:00Z',
  });
  assert.equal(ev.payload, undefined);
  assert.equal(ev.kind, 'created');

  const withPayload = GoalEventSchema.parse({ ...ev, payload: { phaseId: 'ph1' } });
  assert.equal(withPayload.payload?.phaseId, 'ph1');
});

test('GoalDetailSchema parses nested collections and usage summary defaults', () => {
  const detail = GoalDetailSchema.parse({
    ...baseGoal,
    phases: [
      { id: 'ph1', goalId: 'g1', seq: 1, title: 'P1', objective: 'O' },
    ],
    todos: [
      {
        id: 't1',
        goalId: 'g1',
        seq: 1,
        title: 'T1',
        createdBy: 'runner',
        updatedAt: '2026-01-01T00:00:00Z',
      },
    ],
    criteria: [],
    usageSummary: {},
  });
  assert.equal(detail.phases[0]?.status, 'pending');
  assert.equal(detail.phases[0]?.gateType, 'auto');
  assert.equal(detail.todos[0]?.status, 'pending');
  assert.equal(detail.usageSummary.totalInputTokens, 0);
  assert.equal(detail.usageSummary.totalCostUsd, null);
});

test('CreateGoalInputSchema supports the full 6 elements and optional hints', () => {
  const input = CreateGoalInputSchema.parse({
    title: 'Goal',
    objective: 'Obj',
    nonGoals: ['no rewrite'],
    assumptions: ['node 22'],
    planMd: '# Plan',
    phases: [{ title: 'Phase 1', objective: 'Do it' }],
    criteria: [{ title: 'Tests', kind: 'command', command: 'pnpm test' }],
    baseBranch: 'dev',
    runnerHarnessId: 'claude-code',
    runnerModelId: 'm1',
    guardrails: { maxConcurrentOperators: 3 },
    mergePolicy: 'manual_branch_only',
  });
  assert.equal(input.phases[0]?.title, 'Phase 1');
  assert.equal(input.criteria[0]?.required, true);
  assert.equal(input.guardrails?.maxConcurrentOperators, 3);
  assert.equal(input.guardrails?.maxDispatches, 30);
  assert.equal(input.mergePolicy, 'manual_branch_only');

  const minimal = CreateGoalInputSchema.parse({ title: 'T', objective: 'O' });
  assert.deepEqual(minimal.phases, []);
  assert.deepEqual(minimal.criteria, []);
  assert.equal(CreateGoalInputSchema.safeParse({ title: '', objective: 'O' }).success, false);
});

test('UpdateGoalInputSchema accepts partial updates', () => {
  assert.deepEqual(UpdateGoalInputSchema.parse({}), {});
  const upd = UpdateGoalInputSchema.parse({ title: 'New', pauseReason: null });
  assert.equal(upd.title, 'New');
  assert.equal(upd.pauseReason, null);
});

test('GoalDraftBlueprintSchema parses AI draft output', () => {
  const bp = GoalDraftBlueprintSchema.parse({
    title: 'T',
    objective: 'O',
    planMd: 'plan',
    phases: [{ title: 'P' }],
    criteria: [{ title: 'C', kind: 'manual' }],
  });
  assert.equal(bp.phases.length, 1);
  assert.equal(bp.nonGoals.length, 0);
});

test('GoalHandoverSnapshotSchema enforces tacticalSummary <= 600 chars', () => {
  const snap = GoalHandoverSnapshotSchema.parse({
    goalId: 'g1',
    goalTitle: 'G',
    status: 'running',
    objective: 'O',
    planMd: 'P',
    tacticalSummary: 'short',
    generatedAt: '2026-01-01T00:00:00Z',
  });
  assert.equal(snap.openTodos.length, 0);
  assert.equal(snap.phaseSummaries.length, 0);
  assert.equal(
    GoalHandoverSnapshotSchema.safeParse({
      ...snap,
      tacticalSummary: 'x'.repeat(601),
    }).success,
    false,
  );
  assert.equal(
    GoalHandoverSnapshotSchema.safeParse({
      ...snap,
      tacticalSummary: 'x'.repeat(600),
    }).success,
    true,
  );
});

test('GoalControlActionSchema enumerates valid actions', () => {
  for (const action of ['pause', 'resume', 'abort', 'approve_gate', 'merge'] as const) {
    assert.equal(GoalControlActionSchema.safeParse(action).success, true);
  }
  assert.equal(GoalControlActionSchema.safeParse('retry').success, false);
});

test('SessionSchema stays backward compatible with and without goalId', () => {
  const base = {
    id: 's1',
    projectId: 'p1',
    role: 'operator' as const,
    parentSessionId: null,
    title: 'Session',
    status: 'idle' as const,
    nodeId: 'n1',
    harnessId: 'claude-code',
    modelId: 'm1',
    providerSessionId: null,
    branch: 'b1',
    baseBranch: 'main',
    worktreePath: null,
    permissionLevel: 'workspace-auto' as const,
    summary: '',
    diff: [],
    usage: {},
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  };
  const legacy = SessionSchema.parse(base);
  assert.equal(legacy.goalId, undefined);

  const withGoal = SessionSchema.parse({ ...base, goalId: 'g1' });
  assert.equal(withGoal.goalId, 'g1');

  const withNull = SessionSchema.parse({ ...base, goalId: null });
  assert.equal(withNull.goalId, null);

  // goalTitle is optional/nullable so Operator rows can surface the goal title.
  assert.equal(legacy.goalTitle, undefined);

  const withTitle = SessionSchema.parse({ ...base, goalId: 'g1', goalTitle: '长程任务' });
  assert.equal(withTitle.goalTitle, '长程任务');

  const withNullTitle = SessionSchema.parse({ ...base, goalId: 'g1', goalTitle: null });
  assert.equal(withNullTitle.goalTitle, null);

  assert.equal(
    SessionSchema.safeParse({ ...base, goalId: 'g1', goalTitle: 42 }).success,
    false,
  );
});

test('WsServerMessageSchema parses new goal and prompt template events', () => {
  const detail = GoalDetailSchema.parse({
    ...baseGoal,
    phases: [],
    todos: [],
    criteria: [],
    usageSummary: {},
  });

  const updated = WsServerMessageSchema.parse({
    type: 'goal.updated',
    projectId: 'p1',
    goal: detail,
  });
  assert.equal(updated.type, 'goal.updated');

  const updatedNull = WsServerMessageSchema.parse({
    type: 'goal.updated',
    projectId: 'p1',
    goal: null,
  });
  assert.equal(updatedNull.type, 'goal.updated');

  const event = WsServerMessageSchema.parse({
    type: 'goal.event',
    projectId: 'p1',
    goalId: 'g1',
    event: {
      id: 'e1',
      goalId: 'g1',
      seq: 1,
      kind: 'started',
      actor: 'commander',
      summary: 'started',
      createdAt: '2026-01-01T00:00:00Z',
    },
  });
  assert.equal(event.type, 'goal.event');

  const approval = WsServerMessageSchema.parse({
    type: 'goal.approval_required',
    projectId: 'p1',
    goalId: 'g1',
    reason: 'gate',
    actions: ['approve_gate', 'abort'],
  });
  assert.equal(approval.type, 'goal.approval_required');

  const templates = WsServerMessageSchema.parse({
    type: 'settings.promptTemplates.updated',
    templates: [],
  });
  assert.equal(templates.type, 'settings.promptTemplates.updated');
});

test('GoalCriterionSchema accepts nullable phaseId', () => {
  const bound = GoalCriterionSchema.parse({
    id: 'c1',
    goalId: 'g1',
    phaseId: 'ph1',
    seq: 1,
    title: 'tests pass',
    kind: 'command',
    command: 'pnpm test',
  });
  assert.equal(bound.phaseId, 'ph1');

  const overall = GoalCriterionSchema.parse({
    id: 'c2',
    goalId: 'g1',
    phaseId: null,
    seq: 2,
    title: 'manual check',
    kind: 'manual',
  });
  assert.equal(overall.phaseId, null);

  const omitted = GoalCriterionSchema.parse({
    id: 'c3',
    goalId: 'g1',
    seq: 3,
    title: 'build',
    kind: 'command',
    command: 'pnpm build',
  });
  assert.equal(omitted.phaseId, undefined);
});

test('GoalCriterionDraftSchema accepts phaseId and positive phaseSeq', () => {
  const byPhaseId = GoalCriterionDraftSchema.parse({
    title: 'lint',
    kind: 'command',
    command: 'pnpm lint',
    phaseId: 'ph1',
  });
  assert.equal(byPhaseId.phaseId, 'ph1');
  assert.equal(byPhaseId.required, true);

  const byPhaseSeq = GoalCriterionDraftSchema.parse({
    title: 'build',
    kind: 'command',
    command: 'pnpm build',
    phaseSeq: 2,
  });
  assert.equal(byPhaseSeq.phaseSeq, 2);

  const overall = GoalCriterionDraftSchema.parse({
    title: 'manual',
    kind: 'manual',
    phaseId: null,
    phaseSeq: null,
  });
  assert.equal(overall.phaseId, null);
  assert.equal(overall.phaseSeq, null);

  for (const bad of [0, -1, 1.5]) {
    assert.throws(() => GoalCriterionDraftSchema.parse({ title: 'x', kind: 'manual', phaseSeq: bad }));
  }
});

test('GoalDraftBlueprintSchema and CreateGoalInputSchema pass through phase bindings', () => {
  const blueprint = GoalDraftBlueprintSchema.parse({
    title: 'T',
    objective: 'O',
    planMd: 'plan',
    phases: [{ title: 'P1' }, { title: 'P2' }],
    criteria: [
      { title: 'C1', kind: 'command', command: 'pnpm test', phaseSeq: 1, required: true },
      { title: 'C2', kind: 'manual', phaseId: null, required: false },
    ],
  });
  assert.equal(blueprint.criteria[0]?.phaseSeq, 1);
  assert.equal(blueprint.criteria[1]?.phaseId, null);

  const create = CreateGoalInputSchema.parse({
    title: 'T',
    objective: 'O',
    phases: [{ id: 'ph2', title: 'P2' }, { title: 'P1' }],
    criteria: [
      { title: 'C1', kind: 'command', command: 'pnpm test', phaseId: 'ph2' },
      { title: 'C2', kind: 'manual', phaseSeq: 1 },
    ],
  });
  assert.equal(create.criteria?.[0]?.phaseId, 'ph2');
  assert.equal(create.criteria?.[1]?.phaseSeq, 1);
});

test('GoalCriterionKindSchema accepts agent and stays compatible with legacy kinds', () => {
  assert.equal(GoalCriterionKindSchema.safeParse('agent').success, true);
  for (const legacy of ['command', 'artifact', 'manual']) {
    assert.equal(GoalCriterionKindSchema.safeParse(legacy).success, true);
  }
  assert.equal(GoalCriterionKindSchema.safeParse('automatic').success, false);
});

test('GoalCriterionDraftSchema defaults kind to agent without a command', () => {
  const draft = GoalCriterionDraftSchema.parse({ title: '验收方式自由编写：页面能打开且数据正确' });
  assert.equal(draft.kind, 'agent');
  assert.equal(draft.command, undefined);
  assert.equal(draft.required, true);

  const explicit = GoalCriterionDraftSchema.parse({ title: 'x', kind: 'agent' });
  assert.equal(explicit.kind, 'agent');

  // Legacy command drafts keep working unchanged.
  const legacy = GoalCriterionDraftSchema.parse({
    title: 'tests pass',
    kind: 'command',
    command: 'pnpm test',
  });
  assert.equal(legacy.kind, 'command');
  assert.equal(legacy.command, 'pnpm test');

  assert.equal(GoalCriterionDraftSchema.safeParse({ title: 'x', kind: 'bogus' }).success, false);
});

test('GoalCriterionSchema supports agent self-judged results with note and evidence', () => {
  const criterion = GoalCriterionSchema.parse({
    id: 'c1',
    goalId: 'g1',
    seq: 1,
    title: '报告包含三端影响面分析',
    kind: 'agent',
    status: 'passed',
    summary: '已核对报告章节，覆盖三端',
    evidencePath: 'evidence/report.md',
    lastOutputExcerpt: 'sections: main/node/web',
  });
  assert.equal(criterion.kind, 'agent');
  assert.equal(criterion.status, 'passed');
  assert.equal(criterion.summary, '已核对报告章节，覆盖三端');
  assert.equal(criterion.evidencePath, 'evidence/report.md');

  // status only takes passed/failed/pending, and kind defaults to agent when omitted.
  for (const status of ['passed', 'failed', 'pending'] as const) {
    assert.equal(
      GoalCriterionSchema.parse({ id: 'c', goalId: 'g', seq: 1, title: 't', status }).status,
      status,
    );
  }
  assert.equal(GoalCriterionSchema.safeParse({ id: 'c', goalId: 'g', seq: 1, title: 't', status: 'skipped' }).success, false);

  const defaulted = GoalCriterionSchema.parse({ id: 'c2', goalId: 'g1', seq: 2, title: '自由验收' });
  assert.equal(defaulted.kind, 'agent');
  assert.equal(defaulted.status, 'pending');
  assert.equal(defaulted.command, undefined);
});

test('GoalPlanResponseSchema validates plan read payload', () => {
  const withPath = GoalPlanResponseSchema.parse({
    goalId: 'g1',
    planMd: '# Plan',
    planPath: 'goals/g1/plan.md',
  });
  assert.equal(withPath.planPath, 'goals/g1/plan.md');

  const withoutPath = GoalPlanResponseSchema.parse({ goalId: 'g1', planMd: '' });
  assert.equal(withoutPath.planMd, '');
  assert.equal(withoutPath.planPath, undefined);

  assert.equal(GoalPlanResponseSchema.parse({ goalId: 'g1', planMd: '', planPath: null }).planPath, null);
  assert.equal(GoalPlanResponseSchema.safeParse({ planMd: '# Plan' }).success, false);
  assert.equal(GoalPlanResponseSchema.safeParse({ goalId: 'g1' }).success, false);
  assert.equal(GoalPlanResponseSchema.safeParse({ goalId: 'g1', planMd: 1 }).success, false);
});

test('WriteGoalReportInputSchema requires non-empty markdown content', () => {
  const input = WriteGoalReportInputSchema.parse({ content: '# 报告\n完成' });
  assert.equal(input.content, '# 报告\n完成');

  for (const bad of [{}, { content: '' }, { content: 123 }, { content: null }]) {
    assert.equal(WriteGoalReportInputSchema.safeParse(bad).success, false);
  }
});
