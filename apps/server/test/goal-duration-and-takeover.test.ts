import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  DEFAULT_GOAL_DURATION_MINUTES,
  MIN_GOAL_DURATION_MINUTES,
  computeGoalActiveElapsedMs,
  type WsServerMessage,
} from '@super-agent/protocol';
import { SuperAgentDb } from '../src/db.js';
import { Orchestrator } from '../src/orchestrator.js';
import { PromptComposer, createMemoryPromptTemplateStorage } from '../src/prompt-composer.js';
import { GoalFileStore } from '../src/goals/goal-files.js';
import { initGoalSchema } from '../src/goals/goal-schema.js';
import { GoalService, computeActiveTimingPatch } from '../src/goals/goal-service.js';
import { GoalStore } from '../src/goals/goal-store.js';

/* ============================================================
   FIXTURES
   ============================================================ */

const MINUTE_MS = 60_000;

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function makeGitRepo(branch: string): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-goal-duration-repo-'));
  git(repo, ['init', '-q']);
  git(repo, ['checkout', '-q', '-b', branch]);
  git(repo, ['config', 'user.email', 'test@example.com']);
  git(repo, ['config', 'user.name', 'Goal Duration Test']);
  fs.writeFileSync(path.join(repo, 'README.md'), '# Goal Duration Test Repo\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  return repo;
}

interface CapturedTurn {
  sessionId: string;
  prompt: string;
}

interface TestContext {
  db: SuperAgentDb;
  projectId: string;
  repoPath: string;
  worktreesRoot: string;
  goalStore: GoalStore;
  orchestrator: Orchestrator;
  service: GoalService;
  broadcasts: WsServerMessage[];
  turns: CapturedTurn[];
}

function setup(branch = 'dev'): TestContext {
  const db = new SuperAgentDb(':memory:');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-goal-duration-'));
  const repoPath = makeGitRepo(branch);
  const worktreesRoot = path.join(root, 'worktrees');
  const goalsDir = path.join(root, 'goals');
  db.upsertNode({
    id: 'node-a',
    name: 'node-a',
    status: 'online',
    specs: {
      os: 'linux',
      arch: 'x64',
      runtime: 'host',
      cpuCores: 8,
      cpuLabel: 'Test CPU',
      ramTotalGb: 16,
      diskTotalGb: 128,
      cgroupLimited: false,
    },
    metrics: {
      cpuPct: 5,
      ramUsedGb: 2,
      ramFreeGb: 14,
      diskFreeGb: 100,
      gpu: null,
      activeOperators: 0,
      sampledAt: new Date().toISOString(),
    },
    defaultMaxConcurrency: 3,
  });
  const harness = db.createHarness({
    adapterId: 'claude-code',
    nodeId: 'node-a',
    name: 'Claude',
  });
  db.recordNodeHarnessProbe({
    nodeId: 'node-a',
    harnessId: 'claude-code',
    version: '1',
    models: [],
  });
  db.addCustomModel({
    harnessId: harness.id,
    id: 'test-model',
    name: 'Test Model',
    tier: 'balanced',
    enabled: true,
  });
  const project = db.createProject({
    name: 'Goal Duration Demo',
    repoPath,
    defaultBranch: branch,
    commanderHarnessId: harness.id,
    commanderModelId: 'test-model',
  });

  const broadcasts: WsServerMessage[] = [];
  const turns: CapturedTurn[] = [];
  const composer = new PromptComposer(createMemoryPromptTemplateStorage());
  const goalStore = new GoalStore(db.getRawDb());
  const goalFiles = new GoalFileStore(goalsDir);
  const orchestrator = new Orchestrator({
    db,
    harnessesRoot: path.join(root, 'harnesses'),
    uploadsDir: path.join(root, 'uploads'),
    worktreesRoot,
    apiBaseUrl: 'http://127.0.0.1:1',
    localNodeId: 'node-a',
    broadcast: (message) => broadcasts.push(message),
    promptComposer: composer,
    goalStore,
  });

  const internals = orchestrator as unknown as {
    harnessManager: {
      runTurn: (input: CapturedTurn) => string;
      cancelSession: () => void;
    };
  };
  internals.harnessManager.runTurn = (input) => {
    turns.push(input);
    return 'stub_req';
  };
  internals.harnessManager.cancelSession = () => {};

  const service = new GoalService({
    db,
    goalStore,
    goalFiles,
    promptComposer: composer,
    orchestrator,
    worktreesRoot,
    uploadsDir: path.join(root, 'uploads'),
    broadcast: (message) => broadcasts.push(message),
  });

  return { db, projectId: project.id, repoPath, worktreesRoot, goalStore, orchestrator, service, broadcasts, turns };
}

/** Move the open running segment `minutes` into the past (simulates elapsed work). */
function backdateActiveStart(ctx: TestContext, goalId: string, minutes: number): void {
  const startedAt = new Date(Date.now() - minutes * MINUTE_MS).toISOString();
  ctx.goalStore.updateGoal(goalId, { activeStartedAt: startedAt });
}

function makeForegroundCommander(ctx: TestContext): string {
  const session = ctx.db.createSession({
    projectId: ctx.projectId,
    role: 'commander',
    title: 'Commander',
    nodeId: 'local-test',
    harnessId: 'harness-test',
    modelId: 'test-model',
    branch: 'dev',
    baseBranch: 'dev',
    worktreePath: ctx.repoPath,
    permissionLevel: 'workspace-auto',
    status: 'idle',
  });
  return session.id;
}

function assertCloseTo(actual: number, expected: number, toleranceMs: number, label: string): void {
  assert.ok(
    Math.abs(actual - expected) <= toleranceMs,
    `${label}: expected ~${expected}ms (±${toleranceMs}), got ${actual}ms`,
  );
}

/* ============================================================
   ① DURATION DEFAULTS / CLAMPING / LEGACY ROWS
   ============================================================ */

test('new Goals default to 720m, shorter guardrails are clamped up, legacy 240 rows still read', async () => {
  const ctx = setup();

  const defaulted = await ctx.service.createGoal(ctx.projectId, {
    title: '默认时长',
    objective: '不传 guardrails 时默认 720 分钟',
  });
  assert.equal(defaulted.guardrails.maxDurationMinutes, DEFAULT_GOAL_DURATION_MINUTES);
  assert.equal(defaulted.guardrails.maxDurationMinutes, 720);
  assert.equal(defaulted.activeElapsedMs, 0);
  assert.equal(defaulted.activeStartedAt, null);

  const clamped = await ctx.service.createGoal(ctx.projectId, {
    title: '夹紧时长',
    objective: '显式传入 120 分钟应被抬到 720',
    guardrails: {
      maxConcurrentOperators: 2,
      maxDispatches: 30,
      maxDurationMinutes: 120,
      consecutiveFailureLimit: 3,
      maxCostUsd: null,
    },
  });
  assert.equal(clamped.guardrails.maxDurationMinutes, MIN_GOAL_DURATION_MINUTES);

  const updated = await ctx.service.updateGoal(clamped.id, {
    guardrails: { ...clamped.guardrails, maxDurationMinutes: 60 },
  });
  assert.equal(updated.guardrails.maxDurationMinutes, MIN_GOAL_DURATION_MINUTES);

  // Legacy database: no active-time columns at all, and a 240-minute guardrail.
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
    INSERT INTO goals (id, project_id, title, guardrails_json, created_at, updated_at)
      VALUES (
        'goal_legacy', 'proj_legacy', 'Legacy',
        '{"maxConcurrentOperators":2,"maxDispatches":30,"maxDurationMinutes":240,"consecutiveFailureLimit":3,"maxCostUsd":null}',
        '2024-01-01T00:00:00.000Z', '2024-01-01T00:00:00.000Z'
      );
  `);
  initGoalSchema(rawDb);
  initGoalSchema(rawDb); // idempotent

  const columns = (rawDb.prepare('PRAGMA table_info(goals)').all() as Array<{ name: string }>).map(
    (col) => col.name,
  );
  assert.ok(columns.includes('active_elapsed_ms'));
  assert.ok(columns.includes('active_started_at'));

  const legacyStore = new GoalStore(rawDb);
  const legacy = legacyStore.getGoal('goal_legacy')!;
  assert.equal(legacy.guardrails.maxDurationMinutes, 240, '老库 240 行必须仍可反序列化');
  assert.equal(legacy.activeElapsedMs, 0);
  assert.equal(legacy.activeStartedAt, null);

  // A NULL open-segment column degrades to "not running", never throws.
  rawDb.prepare('UPDATE goals SET active_started_at = NULL, active_elapsed_ms = 0 WHERE id = ?').run('goal_legacy');
  const nulled = legacyStore.getGoal('goal_legacy')!;
  assert.equal(nulled.activeElapsedMs, 0);
  assert.equal(nulled.activeStartedAt, null);
  rawDb.close();
});

/* ============================================================
   ② ACTIVE TIMING (pure helper + real transitions)
   ============================================================ */

test('computeActiveTimingPatch banks, opens and closes running segments', () => {
  const nowIso = '2026-01-01T12:00:00.000Z';

  // running → paused: bank the open segment, close it.
  const banked = computeActiveTimingPatch(
    { status: 'running', activeElapsedMs: 60_000, activeStartedAt: '2026-01-01T11:00:00.000Z' },
    'paused',
    nowIso,
  );
  assert.equal(banked.activeElapsedMs, 60_000 + 60 * MINUTE_MS);
  assert.equal(banked.activeStartedAt, null);

  // paused → running: keep the banked total, open a fresh segment.
  const opened = computeActiveTimingPatch(
    { status: 'paused', activeElapsedMs: 900_000, activeStartedAt: null },
    'running',
    nowIso,
  );
  assert.equal(opened.activeElapsedMs, 900_000);
  assert.equal(opened.activeStartedAt, nowIso);

  // running → running: never restart the open segment.
  const kept = computeActiveTimingPatch(
    { status: 'running', activeElapsedMs: 900_000, activeStartedAt: '2026-01-01T11:30:00.000Z' },
    'running',
    nowIso,
  );
  assert.equal(kept.activeStartedAt, '2026-01-01T11:30:00.000Z');

  // Legacy running row without a segment start: initialise one.
  const initialised = computeActiveTimingPatch(
    { status: 'running', activeElapsedMs: 0, activeStartedAt: null },
    'running',
    nowIso,
  );
  assert.equal(initialised.activeStartedAt, nowIso);

  // non-running → non-running: no dangling open segment.
  const closed = computeActiveTimingPatch(
    { status: 'waiting_human', activeElapsedMs: 900_000, activeStartedAt: '2026-01-01T11:30:00.000Z' },
    'aborted',
    nowIso,
  );
  assert.equal(closed.activeElapsedMs, 900_000);
  assert.equal(closed.activeStartedAt, null);
});

test('active time excludes paused periods: 10m run + 20h pause + 5m run = 15m and never trips duration_limit', async () => {
  const ctx = setup();
  const goal = await ctx.service.createGoal(ctx.projectId, {
    title: '活跃计时',
    objective: '暂停/休眠时长绝不计入时长守卫',
  });

  const started = await ctx.service.startGoal(goal.id);
  assert.equal(started.status, 'running');
  assert.ok(started.activeStartedAt, 'running Goal 必须有 open segment');
  assert.equal(started.activeElapsedMs, 0);

  // running 10m → pause
  backdateActiveStart(ctx, goal.id, 10);
  const paused = await ctx.service.controlGoal(goal.id, { action: 'pause' });
  assert.equal(paused.status, 'paused');
  assert.equal(paused.activeStartedAt, null);
  assertCloseTo(paused.activeElapsedMs, 10 * MINUTE_MS, 10_000, 'banked after first run');

  // 20h of paused / hibernating wall-clock time never counts.
  assert.equal(
    computeGoalActiveElapsedMs(paused, Date.now() + 20 * 60 * MINUTE_MS),
    paused.activeElapsedMs,
  );

  // resume → running 5m → pause again
  const resumed = await ctx.service.controlGoal(goal.id, { action: 'resume' });
  assert.equal(resumed.status, 'running');
  assert.ok(resumed.activeStartedAt);
  assert.equal(resumed.activeElapsedMs, paused.activeElapsedMs, 'resume 不得丢失已累计活跃耗时');
  backdateActiveStart(ctx, goal.id, 5);
  const pausedAgain = await ctx.service.controlGoal(goal.id, { action: 'pause' });
  assertCloseTo(pausedAgain.activeElapsedMs, 15 * MINUTE_MS, 15_000, 'total active time');
  assert.equal(pausedAgain.activeStartedAt, null);

  // A Goal created 20h ago with only 15m of active work must pass the guardrail
  // (the old wall-clock check would have blocked it with duration_limit).
  ctx.db
    .getRawDb()
    .prepare('UPDATE goals SET created_at = ? WHERE id = ?')
    .run(new Date(Date.now() - 20 * 60 * MINUTE_MS).toISOString(), goal.id);
  await ctx.service.controlGoal(goal.id, { action: 'resume' });

  const guard = ctx.service.checkDispatchGuardrails(goal.id);
  assert.equal(guard.ok, true, `expected guardrail to pass, got ${guard.code ?? ''}: ${guard.error ?? ''}`);
  assert.notEqual(guard.code, 'duration_limit');
});

/* ============================================================
   ③ EXTEND DURATION (any time)
   ============================================================ */

test('extend_duration hot-updates a running Goal without interrupting the Runner', async () => {
  const ctx = setup();
  const goal = await ctx.service.createGoal(ctx.projectId, {
    title: '运行中延长',
    objective: '热更新上限，不打断 Runner',
  });
  await ctx.service.startGoal(goal.id);
  const before = ctx.goalStore.getGoalDetail(goal.id)!;
  const turnsBefore = ctx.turns.length;

  const extended = await ctx.service.controlGoal(goal.id, {
    action: 'extend_duration',
    extraMinutes: 360,
    note: '还要跑很久',
  });
  assert.equal(extended.status, 'running');
  assert.equal(extended.guardrails.maxDurationMinutes, 720 + 360);
  assert.equal(extended.activeStartedAt, before.activeStartedAt, '运行中延长不得重置 open segment');
  assert.equal(ctx.turns.length, turnsBefore, '运行中延长不得唤醒/打断 Runner');

  const event = ctx.goalStore.listGoalEvents(goal.id).at(-1)!;
  assert.equal(event.kind, 'guardrail_extended');
  assert.equal(event.payload?.previousMaxDurationMinutes, 720);
  assert.equal(event.payload?.maxDurationMinutes, 1080);
  assert.equal(event.payload?.addedMinutes, 360);
  assert.equal(event.payload?.note, '还要跑很久');

  // An explicit ceiling below the 720 floor is raised, never rejected.
  const explicit = await ctx.service.controlGoal(goal.id, {
    action: 'extend_duration',
    maxDurationMinutes: 720,
  });
  assert.equal(explicit.guardrails.maxDurationMinutes, 720);
  assert.equal(explicit.status, 'running');
});

test('extend_duration wakes a paused / waiting_human Goal and clears a duration guard freeze', async () => {
  const ctx = setup();
  const goal = await ctx.service.createGoal(ctx.projectId, {
    title: '暂停后延长',
    objective: '延长并自动唤醒',
  });
  await ctx.service.startGoal(goal.id);
  await ctx.service.controlGoal(goal.id, { action: 'pause' });
  ctx.goalStore.updateGoal(goal.id, { pauseReason: 'duration_limit' });
  const turnsBefore = ctx.turns.length;

  const woken = await ctx.service.controlGoal(goal.id, { action: 'extend_duration' });
  assert.equal(woken.status, 'running');
  assert.equal(woken.pauseReason, null, '时长守卫阻断的 pauseReason 必须清空');
  assert.ok(woken.activeStartedAt, '唤醒后必须开启新的 running segment');
  assert.equal(woken.guardrails.maxDurationMinutes, 720 + 360, '默认延长 360 分钟');
  assert.ok(ctx.turns.length > turnsBefore, '唤醒必须真正拉起 Runner');

  const kinds = ctx.goalStore.listGoalEvents(goal.id).map((event) => event.kind);
  assert.ok(kinds.includes('guardrail_extended'));
  assert.ok(kinds.includes('resumed'));

  // waiting_human + wakeup:false only extends (no Runner wake-up).
  await ctx.service.requestHumanDecision(goal.id, { reason: '需要人工确认' });
  const waiting = ctx.goalStore.getGoalDetail(goal.id)!;
  assert.equal(waiting.status, 'waiting_human');
  const turnsWhileWaiting = ctx.turns.length;
  const quiet = await ctx.service.controlGoal(goal.id, {
    action: 'extend_duration',
    extraMinutes: 60,
    wakeup: false,
  });
  assert.equal(quiet.status, 'waiting_human');
  assert.equal(quiet.guardrails.maxDurationMinutes, 1080 + 60);
  assert.equal(ctx.turns.length, turnsWhileWaiting);

  // Terminal Goals refuse extension.
  const aborted = await ctx.service.controlGoal(goal.id, { action: 'abort' });
  assert.equal(aborted.status, 'aborted');
  await assert.rejects(
    () => ctx.service.controlGoal(goal.id, { action: 'extend_duration' }),
    /无法延长时长/,
  );
});

/* ============================================================
   ④ COMMANDER TAKEOVER
   ============================================================ */

test('takeover freezes the active clock, parks the Goal and resume hands it back to the Runner', async () => {
  const ctx = setup();
  const goal = await ctx.service.createGoal(ctx.projectId, {
    title: 'Commander 接手',
    objective: '随时接手再交回',
  });
  await ctx.service.startGoal(goal.id);
  backdateActiveStart(ctx, goal.id, 10);

  const taken = await ctx.service.controlGoal(goal.id, {
    action: 'takeover',
    note: '我来改',
  });
  assert.equal(taken.status, 'paused');
  assert.equal(taken.pauseReason, 'commander_takeover');
  assert.equal(taken.activeStartedAt, null);
  assertCloseTo(taken.activeElapsedMs, 10 * MINUTE_MS, 10_000, '接手时结算活跃耗时');
  assert.ok(taken.integrationBranch);
  assert.ok(taken.integrationWorktreePath, '接手时必须确保集成 worktree 可用');

  const event = ctx.goalStore.listGoalEvents(goal.id).at(-1)!;
  assert.equal(event.kind, 'commander_takeover');
  assert.equal(event.payload?.previousStatus, 'running');
  assert.equal(event.payload?.integrationBranch, taken.integrationBranch);
  assert.equal(event.payload?.note, '我来改');

  // Frozen: an hour of Commander-driven work never burns the duration budget.
  assert.equal(
    computeGoalActiveElapsedMs(taken, Date.now() + 60 * MINUTE_MS),
    taken.activeElapsedMs,
  );

  const resumed = await ctx.service.controlGoal(goal.id, { action: 'resume' });
  assert.equal(resumed.status, 'running');
  assert.equal(resumed.pauseReason, null);
  assert.ok(resumed.activeStartedAt);
  assert.equal(resumed.activeElapsedMs, taken.activeElapsedMs, '交回 Runner 不得丢失已累计耗时');
});

/* ============================================================
   ⑤ TARGETED DISPATCH TO A GOAL INTEGRATION BRANCH
   ============================================================ */

test('a front Commander can dispatch an Operator bound to a Goal integration branch', async () => {
  const ctx = setup();
  const goal = await ctx.service.createGoal(ctx.projectId, {
    title: '定向派单',
    objective: 'Commander 接手后直接派 Operator 到集成分支',
  });
  // Draft Goal: no integration worktree yet — targeted dispatch must create it.
  assert.equal(goal.integrationWorktreePath ?? null, null);

  const commanderId = makeForegroundCommander(ctx);
  const op = await ctx.orchestrator.dispatchOperatorFromCommander({
    projectId: ctx.projectId,
    commanderSessionId: commanderId,
    title: '定向 Operator',
    prompt: '在 Goal 集成分支上继续实现',
    goalId: goal.id,
  });

  const bound = ctx.goalStore.getGoal(goal.id)!;
  assert.ok(bound.integrationBranch);
  assert.ok(bound.integrationWorktreePath, '定向派单必须确保 Goal 集成 worktree');
  assert.equal(op.goalId, goal.id);
  assert.equal(op.baseBranch, bound.integrationBranch);

  // Without `goalId` the legacy behaviour is untouched: no Goal binding.
  const plain = await ctx.orchestrator.dispatchOperatorFromCommander({
    projectId: ctx.projectId,
    commanderSessionId: commanderId,
    title: '普通 Operator',
    prompt: '与 Goal 无关',
  });
  assert.equal(plain.goalId ?? null, null);
  assert.equal(plain.baseBranch, 'dev');
});
