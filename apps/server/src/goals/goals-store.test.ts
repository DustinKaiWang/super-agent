import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { GoalHandoverSnapshot } from '@super-agent/protocol';
import { SuperAgentDb } from '../db.js';
import { GoalFileStore } from './goal-files.js';
import { initGoalSchema } from './goal-schema.js';
import { GoalStore, type CriterionResultInput } from './goal-store.js';

function tmpRepo(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sa-goal-repo-'));
}

function setup() {
  const db = new SuperAgentDb(':memory:');
  const project = db.createProject({
    name: 'Goal Demo',
    repoPath: tmpRepo(),
    defaultBranch: 'main',
  });
  const store = new GoalStore(db.getRawDb());
  return { db, project, store };
}

function makeSession(
  db: SuperAgentDb,
  projectId: string,
  overrides: Partial<Parameters<SuperAgentDb['createSession']>[0]> = {},
) {
  return db.createSession({
    projectId,
    role: 'operator',
    title: 'session',
    nodeId: 'node-a',
    harnessId: 'h',
    modelId: 'm',
    branch: 'b',
    baseBranch: 'main',
    permissionLevel: 'workspace-auto',
    ...overrides,
  });
}

/* ==================== schema & single-active invariant ==================== */

test('initGoalSchema is idempotent and creates all goal tables', () => {
  const { db } = setup();
  // Second call must not throw.
  initGoalSchema(db.getRawDb());
  const tables = (
    db
      .getRawDb()
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>
  ).map((row) => row.name);
  for (const name of ['goals', 'goal_phases', 'goal_todos', 'goal_criteria', 'goal_events']) {
    assert.ok(tables.includes(name), `expected table ${name}`);
  }
});

test('multiple active goals can coexist in one project (no single-active constraint)', () => {
  const { db, project, store } = setup();
  const first = store.createGoal(
    project.id,
    {
      title: 'First Goal',
      objective: 'Ship Wave 1C',
      nonGoals: ['No UI'],
      assumptions: ['Local SQLite'],
      planMd: '# Plan',
      phases: [{ title: 'Phase 1', objective: 'Build schema', gateType: 'auto' }],
      criteria: [{ title: 'Tests pass', kind: 'command', command: 'pnpm test', required: true }],
    },
    { integrationBranch: 'goal/first', baseBranch: 'main' },
  );
  assert.equal(first.status, 'draft');
  assert.equal(first.phases.length, 1);
  assert.equal(first.criteria.length, 1);
  assert.equal(first.usageSummary.totalInputTokens, 0);

  // A second (and third) active goal in the same project must be allowed.
  const second = store.createGoal(
    project.id,
    { title: 'Second Goal', objective: 'Run in parallel' },
    { integrationBranch: 'goal/second', baseBranch: 'main' },
  );
  assert.equal(second.status, 'draft');

  store.updateGoal(first.id, { status: 'running' });
  const third = store.createGoal(
    project.id,
    { title: 'Third Goal', objective: 'Also active' },
    { integrationBranch: 'goal/third', baseBranch: 'main' },
  );
  assert.equal(third.status, 'draft');

  // Backwards-compatible accessor still returns the most recently updated active goal.
  const pinUpdatedAt = (goalId: string, ts: string) => {
    db.getRawDb().prepare('UPDATE goals SET updated_at = ? WHERE id = ?').run(ts, goalId);
  };
  pinUpdatedAt(first.id, '2024-01-01T00:00:00.000Z');
  pinUpdatedAt(second.id, '2024-01-02T00:00:00.000Z');
  pinUpdatedAt(third.id, '2024-01-03T00:00:00.000Z');
  assert.equal(store.getActiveGoal(project.id)?.id, third.id);

  // listActiveGoals returns every active goal, excluding terminal ones.
  store.updateGoal(second.id, { status: 'merged', completedAt: new Date().toISOString() });
  const active = store.listActiveGoals(project.id);
  assert.deepEqual(
    active.map((g) => g.id).sort(),
    [first.id, third.id].sort(),
  );
  assert.equal(store.listGoals(project.id).length, 3);
  assert.equal(store.listGoals(project.id, { status: 'merged' }).length, 1);

  // Archiving every active goal empties the active set.
  store.updateGoal(first.id, { status: 'merged', completedAt: new Date().toISOString() });
  store.updateGoal(third.id, { status: 'aborted' });
  assert.equal(store.getActiveGoal(project.id), null);
  assert.deepEqual(store.listActiveGoals(project.id), []);
});

test('legacy idx_goals_one_active_per_project unique index is dropped on schema init', () => {
  const { db, project, store } = setup();
  const raw = db.getRawDb();
  // Simulate an older database that still carries the partial unique index.
  raw.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_goals_one_active_per_project
       ON goals(project_id)
       WHERE status IN ('draft', 'running', 'paused', 'waiting_human', 'ready_to_merge')`,
  );

  const first = store.createGoal(
    project.id,
    { title: 'Legacy First', objective: 'Before migration' },
    { integrationBranch: 'goal/legacy-1', baseBranch: 'main' },
  );

  // While the legacy index exists, a second active goal is rejected by SQLite.
  assert.throws(() =>
    store.createGoal(
      project.id,
      { title: 'Legacy Second', objective: 'Blocked by legacy index' },
      { integrationBranch: 'goal/legacy-2', baseBranch: 'main' },
    ),
  );

  // Re-running schema init drops the legacy index (automatic upgrade path).
  initGoalSchema(raw);
  const indexNames = (
    raw
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'goals'")
      .all() as Array<{ name: string }>
  ).map((r) => r.name);
  assert.ok(!indexNames.includes('idx_goals_one_active_per_project'));
  assert.ok(indexNames.includes('idx_goals_project_status'));

  const second = store.createGoal(
    project.id,
    { title: 'Legacy Second', objective: 'Now allowed after migration' },
    { integrationBranch: 'goal/legacy-2', baseBranch: 'main' },
  );
  assert.equal(second.status, 'draft');
  assert.deepEqual(
    store.listActiveGoals(project.id).map((g) => g.id).sort(),
    [first.id, second.id].sort(),
  );
});

test('listGoalRunnerSessionIds returns commander sessions of a goal oldest-first', () => {
  const { db, project, store } = setup();
  const goal = store.createGoal(
    project.id,
    { title: 'Runner Chain Goal', objective: 'Track runner sessions' },
    { integrationBranch: 'goal/chain', baseBranch: 'main' },
  );

  const runner1 = makeSession(db, project.id, {
    goalId: goal.id,
    role: 'commander',
    title: 'Runner 1',
    status: 'done',
  });
  // Operator sessions and other goals' runners must be excluded.
  makeSession(db, project.id, { goalId: goal.id, role: 'operator', title: 'Op 1' });
  const otherGoal = store.createGoal(
    project.id,
    { title: 'Other Goal', objective: 'Unrelated' },
    { integrationBranch: 'goal/other', baseBranch: 'main' },
  );
  makeSession(db, project.id, { goalId: otherGoal.id, role: 'commander', title: 'Other Runner' });

  const runner2 = makeSession(db, project.id, {
    goalId: goal.id,
    role: 'commander',
    title: 'Runner 2',
    status: 'running',
  });

  // Force distinct timestamps so ordering is deterministic.
  const raw = db.getRawDb();
  raw.prepare('UPDATE sessions SET created_at = ?, updated_at = ? WHERE id = ?').run(
    '2024-01-01T00:00:00.000Z',
    '2024-01-01T00:00:01.000Z',
    runner1.id,
  );
  raw.prepare('UPDATE sessions SET created_at = ?, updated_at = ? WHERE id = ?').run(
    '2024-01-02T00:00:00.000Z',
    '2024-01-02T00:00:01.000Z',
    runner2.id,
  );

  const sessions = store.listGoalRunnerSessionIds(goal.id);
  assert.deepEqual(
    sessions.map((s) => s.id),
    [runner1.id, runner2.id],
  );
  assert.equal(sessions[0].status, 'done');
  assert.equal(sessions[0].createdAt, '2024-01-01T00:00:00.000Z');
  assert.equal(sessions[0].updatedAt, '2024-01-01T00:00:01.000Z');
  assert.equal(sessions[1].status, 'running');
});

/* ==================== CRUD / privilege separation / gate ==================== */

test('GoalStore CRUD, runner todo upsert, phase updates and event log', () => {
  const { project, store } = setup();
  const detail = store.createGoal(
    project.id,
    {
      title: 'Goal CRUD',
      objective: 'Test store',
      phases: [
        { id: 'phase_1', title: 'Implement', objective: 'Write code', gateType: 'manual' },
      ],
      criteria: [
        { id: 'crit_req', title: 'Typecheck', kind: 'command', command: 'pnpm typecheck', required: true },
        { id: 'crit_opt', title: 'Optional artifact', kind: 'artifact', required: false },
      ],
    },
    { integrationBranch: 'goal/crud', baseBranch: 'main' },
  );

  const events0 = store.listGoalEvents(detail.id);
  assert.equal(events0.length, 1);
  assert.equal(events0[0].kind, 'created');
  assert.equal(events0[0].seq, 1);

  const updated = store.updateGoal(detail.id, {
    title: 'Goal CRUD v2',
    planMd: '# Updated plan',
    nonGoals: ['No remote'],
    assumptions: ['Node 22'],
    pauseReason: 'user_paused',
    baseline: {
      capturedAt: new Date().toISOString(),
      baseBranch: 'main',
      commitSha: 'abc123',
      checks: [{ title: 'typecheck', command: 'pnpm typecheck', exitCode: 0, passed: true }],
    },
    guardrails: {
      maxConcurrentOperators: 3,
      maxDispatches: 10,
      maxDurationMinutes: 60,
      consecutiveFailureLimit: 2,
      maxCostUsd: 5,
    },
  })!;
  assert.equal(updated.title, 'Goal CRUD v2');
  assert.equal(updated.planMd, '# Updated plan');
  assert.deepEqual(updated.nonGoals, ['No remote']);
  assert.deepEqual(updated.assumptions, ['Node 22']);
  assert.equal(updated.pauseReason, 'user_paused');
  assert.equal(updated.baseline?.commitSha, 'abc123');
  assert.equal(updated.guardrails.maxConcurrentOperators, 3);
  assert.equal(updated.guardrails.maxCostUsd, 5);

  // Runner todo upsert: create then update.
  const todo = store.upsertTodoByRunner(detail.id, {
    phaseId: 'phase_1',
    title: 'Implement store',
    detail: 'sqlite ledger',
  })!;
  assert.equal(todo.createdBy, 'runner');
  assert.equal(todo.status, 'pending');
  assert.equal(todo.phaseId, 'phase_1');

  const todoUpdated = store.upsertTodoByRunner(detail.id, {
    id: todo.id,
    title: 'Implement store',
    status: 'in_progress',
    resultSummary: 'halfway',
  })!;
  assert.equal(todoUpdated.id, todo.id);
  assert.equal(todoUpdated.status, 'in_progress');
  assert.equal(todoUpdated.resultSummary, 'halfway');
  assert.equal(todoUpdated.createdBy, 'runner');

  // Phase status updates auto-stamp startedAt / completedAt.
  const running = store.updatePhaseStatus(detail.id, 'phase_1', { status: 'running' })!;
  assert.equal(running.status, 'running');
  assert.ok(running.startedAt);
  const done = store.updatePhaseStatus(detail.id, 'phase_1', {
    status: 'done',
    summary: 'Implemented',
  })!;
  assert.equal(done.status, 'done');
  assert.equal(done.summary, 'Implemented');
  assert.ok(done.completedAt);

  // Event log with limit returns the most recent events in chronological order.
  store.appendGoalEvent(detail.id, {
    kind: 'phase_changed',
    actor: 'runner',
    summary: 'phase done',
    payload: { phaseId: 'phase_1' },
  });
  store.appendGoalEvent(detail.id, {
    kind: 'todo_updated',
    actor: 'runner',
    summary: 'todo updated',
  });
  const allEvents = store.listGoalEvents(detail.id);
  assert.equal(allEvents.length, 3);
  const limited = store.listGoalEvents(detail.id, 2);
  assert.deepEqual(
    limited.map((e) => e.kind),
    ['phase_changed', 'todo_updated'],
  );
  assert.equal(limited[1].seq, 3);
  assert.deepEqual(allEvents[1].payload, { phaseId: 'phase_1' });
});

test('recordCriterionResult cannot tamper with criteria and checkRequiredCriteriaPassed gates completion', () => {
  const { project, store } = setup();
  const detail = store.createGoal(
    project.id,
    {
      title: 'Criteria Gate',
      objective: 'Verify gate',
      criteria: [
        { id: 'crit_req', title: 'Build', kind: 'command', command: 'pnpm build', required: true },
        { id: 'crit_opt', title: 'Screenshot', kind: 'artifact', required: false },
      ],
    },
    { integrationBranch: 'goal/gate', baseBranch: 'main' },
  );

  let check = store.checkRequiredCriteriaPassed(detail.id);
  assert.equal(check.ok, false);
  assert.deepEqual(
    check.unpassed.map((c) => c.id),
    ['crit_req'],
  );

  // Attempt to tamper with immutable fields via extra payload properties.
  const tamperedInput = {
    status: 'passed',
    evidencePath: 'evidence/build.log',
    lastOutputExcerpt: 'all green',
    title: 'HACKED',
    command: 'echo hacked',
    required: false,
  } as unknown as CriterionResultInput;
  const recorded = store.recordCriterionResult(detail.id, 'crit_req', tamperedInput)!;
  assert.equal(recorded.status, 'passed');
  assert.equal(recorded.evidencePath, 'evidence/build.log');
  assert.equal(recorded.lastOutputExcerpt, 'all green');
  assert.ok(recorded.verifiedAt);
  assert.equal(recorded.title, 'Build');
  assert.equal(recorded.command, 'pnpm build');
  assert.equal(recorded.required, true);

  // Stored row must remain untampered after a fresh read.
  const fresh = store.getGoalDetail(detail.id)!.criteria.find((c) => c.id === 'crit_req')!;
  assert.equal(fresh.title, 'Build');
  assert.equal(fresh.command, 'pnpm build');
  assert.equal(fresh.required, true);

  // Optional criterion pending does not block completion.
  check = store.checkRequiredCriteriaPassed(detail.id);
  assert.equal(check.ok, true);
  assert.deepEqual(check.unpassed, []);

  // Failing the required criterion re-opens the gate.
  store.recordCriterionResult(detail.id, 'crit_req', { status: 'failed' });
  check = store.checkRequiredCriteriaPassed(detail.id);
  assert.equal(check.ok, false);
  assert.equal(check.unpassed.length, 1);

  // User-side criteria replacement resets the set.
  const replaced = store.replaceUserCriteria(detail.id, [
    { id: 'crit_new', title: 'New criterion', kind: 'manual', required: true },
  ]);
  assert.equal(replaced.length, 1);
  assert.equal(replaced[0].id, 'crit_new');
  assert.equal(replaced[0].status, 'pending');
  assert.equal(store.getGoalDetail(detail.id)!.criteria.length, 1);
});

/* ==================== sessions.goal_id usage & foreground isolation ==================== */

test('computeGoalUsageSummary aggregates sessions.goal_id usage and counts', () => {
  const { db, project, store } = setup();
  const goal = store.createGoal(
    project.id,
    { title: 'Usage Goal', objective: 'Track usage' },
    { integrationBranch: 'goal/usage', baseBranch: 'main' },
  );
  store.updateGoal(goal.id, { status: 'running' });

  const runner = makeSession(db, project.id, {
    goalId: goal.id,
    role: 'commander',
    title: 'Goal Runner',
    status: 'done',
  });
  const op1 = makeSession(db, project.id, {
    goalId: goal.id,
    role: 'operator',
    title: 'Op 1',
    status: 'done',
  });
  const op2 = makeSession(db, project.id, {
    goalId: goal.id,
    role: 'operator',
    title: 'Op 2',
    status: 'done',
  });
  const unrelated = makeSession(db, project.id, {
    role: 'commander',
    title: 'Foreground',
    status: 'done',
  });

  db.updateSession(runner.id, {
    addUsage: { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 50, costUsd: 1 },
  });
  db.updateSession(op1.id, {
    addUsage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 10, costUsd: 0.25 },
  });
  db.updateSession(op2.id, {
    addUsage: { inputTokens: 200, outputTokens: 20, cacheReadTokens: 5, costUsd: 0.5 },
  });
  db.updateSession(unrelated.id, {
    addUsage: { inputTokens: 9999, outputTokens: 9999, cacheReadTokens: 9999, costUsd: 99 },
  });

  const summary = store.computeGoalUsageSummary(goal.id);
  assert.equal(summary.totalInputTokens, 1300);
  assert.equal(summary.totalOutputTokens, 170);
  assert.equal(summary.totalCacheReadTokens, 65);
  assert.equal(summary.totalCostUsd, 1.75);
  assert.equal(summary.runnerSessionCount, 1);
  assert.equal(summary.operatorSessionCount, 2);
  assert.equal(summary.dispatchCount, 2);

  const detail = store.getGoalDetail(goal.id)!;
  assert.deepEqual(detail.usageSummary, summary);

  // No sessions with cost → nullable totalCostUsd stays null.
  store.updateGoal(goal.id, { status: 'merged', completedAt: new Date().toISOString() });
  const goal2 = store.createGoal(
    project.id,
    { title: 'No cost goal', objective: 'x' },
    { integrationBranch: 'goal/nocost', baseBranch: 'main' },
  );
  makeSession(db, project.id, { goalId: goal2.id, role: 'operator', title: 'op' });
  assert.equal(store.computeGoalUsageSummary(goal2.id).totalCostUsd, null);
});

test('foreground/background isolation for commander lookup, active counts and restart recovery', () => {
  const { db, project, store } = setup();
  const goal = store.createGoal(
    project.id,
    { title: 'Background Goal', objective: 'Run in background' },
    { integrationBranch: 'goal/bg', baseBranch: 'main' },
  );
  store.updateGoal(goal.id, { status: 'running' });

  const foregroundCommander = makeSession(db, project.id, {
    role: 'commander',
    title: 'Foreground Commander',
    status: 'idle',
  });
  // Created later than the foreground Commander → must still be excluded.
  const goalRunner = makeSession(db, project.id, {
    goalId: goal.id,
    role: 'commander',
    title: 'Goal Runner',
    status: 'running',
  });
  const goalOperator = makeSession(db, project.id, {
    goalId: goal.id,
    role: 'operator',
    title: 'Goal Operator',
    status: 'running',
  });

  assert.equal(db.getCommanderSession(project.id)?.id, foregroundCommander.id);
  assert.equal(db.getSession(goalRunner.id)?.goalId, goal.id);
  assert.equal(db.getSession(foregroundCommander.id)?.goalId, null);

  const foregroundList = db.listCommanderSessions(project.id);
  assert.deepEqual(
    foregroundList.map((s) => s.id),
    [foregroundCommander.id],
  );
  const allCommanderList = db.listCommanderSessions(project.id, { includeGoalRunners: true });
  assert.equal(allCommanderList.length, 2);

  // Default active count ignores background Goal Runner/operator.
  assert.equal(db.countProjectActiveSessions(project.id), 0);
  assert.equal(db.countProjectActiveSessions(project.id, { goalId: null }), 0);
  assert.equal(db.countProjectActiveSessions(project.id, { goalId: goal.id }), 2);
  assert.equal(db.countProjectActiveSessions(project.id, { scope: 'all' }), 2);

  const foregroundOp = makeSession(db, project.id, {
    role: 'operator',
    title: 'Foreground Operator',
    status: 'running',
  });
  assert.equal(db.countProjectActiveSessions(project.id), 1);
  assert.equal(db.countProjectActiveSessions(project.id, { scope: 'all' }), 3);
  assert.equal(db.countProjectActiveSessions(project.id, { goalId: goal.id }), 2);

  // Restart recovery pauses running Goals + writes a system event.
  const recovered = db.recoverStaleRunningSessions();
  assert.deepEqual(recovered.operators.slice().sort(), [goalOperator.id, foregroundOp.id].sort());
  assert.deepEqual(recovered.commanders, [goalRunner.id]);
  const pausedGoal = store.getGoal(goal.id)!;
  assert.equal(pausedGoal.status, 'paused');
  assert.equal(pausedGoal.pauseReason, 'control_plane_restart');
  const events = store.listGoalEvents(goal.id);
  assert.equal(events[events.length - 1].kind, 'paused');
  assert.equal(events[events.length - 1].actor, 'system');

  // Second recovery pass: terminal/idle sessions untouched, goal not re-paused.
  assert.deepEqual(db.recoverStaleRunningSessions(), { operators: [], commanders: [] });
});

test('pauseRunningGoalsForRestart only touches running goals and returns their ids', () => {
  const { db, project, store } = setup();
  const runningGoal = store.createGoal(
    project.id,
    { title: 'Running', objective: 'x' },
    { integrationBranch: 'goal/r', baseBranch: 'main' },
  );
  store.updateGoal(runningGoal.id, { status: 'running' });

  const pausedIds = store.pauseRunningGoalsForRestart();
  assert.deepEqual(pausedIds, [runningGoal.id]);
  const paused = store.getGoal(runningGoal.id)!;
  assert.equal(paused.status, 'paused');
  assert.equal(paused.pauseReason, 'control_plane_restart');
  assert.equal(store.pauseRunningGoalsForRestart().length, 0);

  // Draft goal is not touched.
  store.updateGoal(runningGoal.id, { status: 'aborted' });
  const draft = store.createGoal(
    project.id,
    { title: 'Draft', objective: 'y' },
    { integrationBranch: 'goal/d', baseBranch: 'main' },
  );
  assert.deepEqual(store.pauseRunningGoalsForRestart(), []);
  assert.equal(store.getGoal(draft.id)!.status, 'draft');
  db.close();
});

/* ==================== GoalFileStore ==================== */

test('GoalFileStore writes ledger, plan history, handovers and evidence atomically', () => {
  const { db, project, store } = setup();
  const goalsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-goals-files-'));
  try {
    const files = new GoalFileStore(goalsRoot);
    const detail = store.createGoal(
      project.id,
      {
        title: 'File Goal',
        objective: 'Persist artifacts',
        nonGoals: ['No deploy'],
        assumptions: ['Disk available'],
        planMd: '# Plan v1',
        phases: [{ id: 'p1', title: 'Phase One', objective: 'Do it', gateType: 'auto' }],
        criteria: [
          { id: 'c1', title: 'Tests pass', kind: 'command', command: 'pnpm test', required: true },
        ],
      },
      { integrationBranch: 'goal/files', baseBranch: 'main' },
    );
    store.upsertTodoByRunner(detail.id, { title: 'Runner todo' });
    store.appendGoalEvent(detail.id, {
      kind: 'started',
      actor: 'runner',
      summary: 'Goal started',
    });
    const fullDetail = store.getGoalDetail(detail.id)!;
    const events = store.listGoalEvents(detail.id);

    const ledgerPath = files.syncLedgerMarkdown(fullDetail, events);
    const goalDir = path.join(goalsRoot, project.id, detail.id);
    assert.equal(ledgerPath, path.join(goalDir, 'ledger.md'));
    assert.ok(fs.existsSync(ledgerPath));
    for (const sub of ['plan-history', 'handovers', 'evidence', 'reports']) {
      assert.ok(fs.existsSync(path.join(goalDir, sub)), `expected subdir ${sub}`);
    }
    // No leftover tmp files after atomic rename.
    assert.deepEqual(
      fs.readdirSync(goalDir).filter((name) => name.endsWith('.tmp')),
      [],
    );
    const ledger = files.readLedgerMarkdown(project.id, detail.id);
    assert.ok(ledger);
    assert.match(ledger!, /# File Goal/);
    assert.match(ledger!, /## Objective/);
    assert.match(ledger!, /No deploy/);
    assert.match(ledger!, /Disk available/);
    assert.match(ledger!, /## Phases/);
    assert.match(ledger!, /Phase One/);
    assert.match(ledger!, /## Todos/);
    assert.match(ledger!, /Runner todo/);
    assert.match(ledger!, /## Criteria/);
    assert.match(ledger!, /Tests pass/);
    assert.match(ledger!, /Goal started/);
    assert.equal(files.readLedgerMarkdown(project.id, 'missing-goal'), null);

    // Plan history increments versions.
    const v1 = files.savePlanVersion(project.id, detail.id, '# Plan v1');
    const v2 = files.savePlanVersion(project.id, detail.id, '# Plan v2');
    assert.equal(v1.version, 1);
    assert.equal(v2.version, 2);
    assert.equal(path.basename(v1.path), 'v1.md');
    assert.equal(fs.readFileSync(v2.path, 'utf8'), '# Plan v2');

    // Handover snapshots increment sequence and write json + md.
    const snapshot: GoalHandoverSnapshot = {
      goalId: detail.id,
      goalTitle: 'File Goal',
      status: 'running',
      objective: 'Persist artifacts',
      planMd: '# Plan v2',
      currentPhaseId: 'p1',
      phaseSummaries: [{ phaseId: 'p1', title: 'Phase One', status: 'running' }],
      openTodos: store.getGoalDetail(detail.id)!.todos.filter((t) => t.status !== 'done'),
      criteria: store.getGoalDetail(detail.id)!.criteria,
      tacticalSummary: 'Continue phase one.',
      generatedAt: new Date().toISOString(),
    };
    const h1 = files.saveHandoverSnapshot(project.id, detail.id, snapshot);
    const h2 = files.saveHandoverSnapshot(project.id, detail.id, snapshot);
    assert.equal(h1.seq, 1);
    assert.equal(h2.seq, 2);
    assert.deepEqual(JSON.parse(fs.readFileSync(h1.jsonPath, 'utf8')), snapshot);
    assert.match(fs.readFileSync(h1.mdPath, 'utf8'), /Continue phase one\./);

    // Evidence writing + reading + traversal defense.
    const rel = files.writeEvidenceFile(project.id, detail.id, 'baseline.json', '{"ok":true}');
    assert.equal(rel, 'evidence/baseline.json');
    assert.equal(
      files.readEvidenceFile(project.id, detail.id, rel),
      '{"ok":true}',
    );
    assert.equal(
      files.readEvidenceFile(project.id, detail.id, 'baseline.json'),
      '{"ok":true}',
    );

    const traversalName = files.writeEvidenceFile(
      project.id,
      detail.id,
      '../../evil.txt',
      'safe',
    );
    assert.equal(traversalName, 'evidence/evil.txt');
    assert.ok(fs.existsSync(path.join(goalDir, 'evidence', 'evil.txt')));
    assert.equal(fs.existsSync(path.join(goalsRoot, 'evil.txt')), false);

    // Path escape attempts are rejected.
    assert.equal(files.readEvidenceFile(project.id, detail.id, '../ledger.md'), null);
    assert.equal(files.readEvidenceFile(project.id, detail.id, 'evidence/../../ledger.md'), null);
    assert.equal(
      files.readEvidenceFile(project.id, detail.id, path.join(os.tmpdir(), 'secret.txt')),
      null,
    );
    assert.equal(files.readEvidenceFile(project.id, detail.id, 'evidence'), null);
    assert.equal(files.readEvidenceFile(project.id, detail.id, ''), null);

    // Sanitized project/goal segments cannot escape the goals root.
    assert.equal(files.readLedgerMarkdown('../..', '..'), null);

    // Prune removes old evidence while protecting baseline.json + keepFiles.
    files.writeEvidenceFile(project.id, detail.id, 'log1.txt', '1');
    files.writeEvidenceFile(project.id, detail.id, 'log2.txt', '2');
    files.writeEvidenceFile(project.id, detail.id, 'keep.txt', 'keep');
    const removed = files.pruneOldEvidence(project.id, detail.id, ['keep.txt']).sort();
    assert.deepEqual(removed, ['evil.txt', 'log1.txt', 'log2.txt']);
    assert.ok(fs.existsSync(path.join(goalDir, 'evidence', 'baseline.json')));
    assert.ok(fs.existsSync(path.join(goalDir, 'evidence', 'keep.txt')));
    assert.ok(fs.existsSync(ledgerPath));
  } finally {
    db.close();
    fs.rmSync(goalsRoot, { recursive: true, force: true });
  }
});

/* ==================== multimodal artifact references ==================== */

test('goal references persist, survive update, and infer kind from suffix', () => {
  const { project, store } = setup();
  const created = store.createGoal(
    project.id,
    {
      title: 'Reference Goal',
      objective: 'Persist reference artifacts',
      references: [
        { path: 'docs/home.png', note: '目标首页原型，排除分析与推演三项' },
        { path: 'docs/spec.html', kind: 'html', title: 'Spec' },
        { path: 'docs/report.md', id: 'ref_report' },
        { path: 'src/entry.ts' },
      ],
    },
    { integrationBranch: 'goal/refs', baseBranch: 'main' },
  );

  const refs = store.getGoal(created.id)!.references;
  assert.equal(refs.length, 4);
  // `id` is auto-assigned when omitted, and `kind` inferred from the suffix.
  assert.equal(refs[0].kind, 'image');
  assert.ok(refs[0].id.length > 0);
  assert.equal(refs[0].note, '目标首页原型，排除分析与推演三项');
  assert.equal(refs[1].kind, 'html');
  assert.equal(refs[1].title, 'Spec');
  assert.equal(refs[2].id, 'ref_report');
  assert.equal(refs[2].kind, 'document');
  assert.equal(refs[3].kind, 'other');
  // All ids are distinct so criteria can bind to them.
  assert.equal(new Set(refs.map((r) => r.id)).size, 4);

  // Update replaces the list; omitted `kind` is still inferred.
  const updated = store.updateGoal(created.id, {
    references: [{ path: 'docs/v2.webp', title: 'v2' }],
  })!;
  assert.equal(updated.references.length, 1);
  assert.equal(updated.references[0].kind, 'image');
  assert.equal(updated.references[0].title, 'v2');

  // Malformed entries are dropped rather than failing the whole write.
  const filtered = store.updateGoal(created.id, {
    references: [{ path: 'docs/ok.png' }, { path: '   ' } as never],
  })!;
  assert.equal(filtered.references.length, 1);
  assert.equal(filtered.references[0].path, 'docs/ok.png');

  // Persisted rows round-trip through a fresh store on the same db.
  assert.deepEqual(store.getGoalDetail(created.id)!.references, filtered.references);
});

test('criteria persist referenceIds and recordCriterionResult writes evidenceArtifacts', () => {
  const { project, store } = setup();
  const goal = store.createGoal(
    project.id,
    {
      title: 'Evidence Goal',
      objective: 'Attach evidence artifacts',
      references: [{ id: 'ref_home', path: 'docs/home.png' }],
      phases: [{ title: 'Phase 1', objective: 'Build', gateType: 'auto' }],
      criteria: [
        {
          id: 'crit_req',
          title: 'Home page matches reference',
          kind: 'artifact',
          required: true,
          referenceIds: ['ref_home'],
        },
      ],
    },
    { integrationBranch: 'goal/evidence', baseBranch: 'main' },
  );

  const criterion = store.getGoalDetail(goal.id)!.criteria.find((c) => c.id === 'crit_req')!;
  assert.deepEqual(criterion.referenceIds, ['ref_home']);
  assert.deepEqual(criterion.evidenceArtifacts, []);
  assert.equal(criterion.evidencePath, undefined);

  const recorded = store.recordCriterionResult(goal.id, 'crit_req', {
    status: 'passed',
    summary: 'Screenshots attached',
    evidenceArtifacts: [
      { path: 'evidence/home.png', title: 'home' },
      { path: 'evidence/home.html' },
    ],
  })!;
  assert.equal(recorded.status, 'passed');
  assert.equal(recorded.evidenceArtifacts.length, 2);
  assert.equal(recorded.evidenceArtifacts[0].kind, 'image');
  assert.equal(recorded.evidenceArtifacts[1].kind, 'html');
  // Legacy single path stays in sync with the first artifact.
  assert.equal(recorded.evidencePath, 'evidence/home.png');
  // referenceIds are untouched by result recording.
  assert.deepEqual(recorded.referenceIds, ['ref_home']);

  // Omitting evidenceArtifacts keeps previously recorded artifacts.
  const followUp = store.recordCriterionResult(goal.id, 'crit_req', {
    status: 'failed',
    summary: 'Regression',
  })!;
  assert.equal(followUp.evidenceArtifacts.length, 2);
  assert.equal(followUp.evidencePath, 'evidence/home.png');
  assert.equal(followUp.summary, 'Regression');
});

test('initGoalSchema migrates legacy goals/goal_criteria tables with artifact columns', () => {
  const rawDb = new DatabaseSync(':memory:');
  rawDb.exec(`
    CREATE TABLE goals (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'draft',
      objective TEXT NOT NULL DEFAULT '',
      non_goals_json TEXT NOT NULL DEFAULT '[]',
      assumptions_json TEXT NOT NULL DEFAULT '[]',
      plan_md TEXT NOT NULL DEFAULT '',
      base_branch TEXT NOT NULL DEFAULT 'main',
      integration_branch TEXT NOT NULL DEFAULT '',
      guardrails_json TEXT NOT NULL DEFAULT '{}',
      merge_policy TEXT NOT NULL DEFAULT 'verify_then_human_merge',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE goal_criteria (
      id TEXT PRIMARY KEY,
      goal_id TEXT NOT NULL,
      seq INTEGER NOT NULL DEFAULT 0,
      title TEXT NOT NULL,
      kind TEXT NOT NULL,
      command TEXT,
      required INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'pending',
      evidence_path TEXT,
      last_output_excerpt TEXT,
      verified_at TEXT
    );
    INSERT INTO goals (id, project_id, title, created_at, updated_at)
      VALUES ('goal_legacy', 'proj_legacy', 'Legacy', '2024-01-01T00:00:00.000Z', '2024-01-01T00:00:00.000Z');
    INSERT INTO goal_criteria (id, goal_id, title, kind)
      VALUES ('crit_legacy', 'goal_legacy', 'Legacy criterion', 'command');
  `);

  initGoalSchema(rawDb);
  initGoalSchema(rawDb); // idempotent

  const goalCols = (
    rawDb.prepare('PRAGMA table_info(goals)').all() as Array<{ name: string }>
  ).map((c) => c.name);
  const critCols = (
    rawDb.prepare('PRAGMA table_info(goal_criteria)').all() as Array<{ name: string }>
  ).map((c) => c.name);
  for (const col of ['references_json', 'base_repo_id']) {
    assert.ok(goalCols.includes(col), `expected goals.${col}`);
  }
  for (const col of ['reference_ids_json', 'evidence_artifacts_json', 'phase_id', 'summary']) {
    assert.ok(critCols.includes(col), `expected goal_criteria.${col}`);
  }

  // Legacy rows read back through the store with sane defaults.
  const store = new GoalStore(rawDb);
  const legacyGoal = store.getGoal('goal_legacy')!;
  assert.deepEqual(legacyGoal.references, []);
  const legacyCriterion = store.getGoalDetail('goal_legacy')!.criteria[0];
  assert.deepEqual(legacyCriterion.referenceIds, []);
  assert.deepEqual(legacyCriterion.evidenceArtifacts, []);

  // New writes work against the migrated table.
  store.recordCriterionResult('goal_legacy', 'crit_legacy', {
    status: 'passed',
    evidenceArtifacts: [{ path: 'evidence/legacy.png' }],
  });
  const after = store.getGoalDetail('goal_legacy')!.criteria[0];
  assert.equal(after.evidenceArtifacts[0].kind, 'image');
  assert.equal(after.evidenceArtifacts[0].path, 'evidence/legacy.png');

  rawDb.close();
});
