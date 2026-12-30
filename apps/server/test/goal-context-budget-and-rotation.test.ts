import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import {
  emptyContextStats,
  type GoalDetail,
  type GoalEvent,
  type WsServerMessage,
} from '@super-agent/protocol';
import { COMMANDER_COMPACT_SETTING_KEY } from '../src/context-compact.ts';
import { SuperAgentDb } from '../src/db.ts';
import {
  DEFAULT_GOAL_PATROL_CONFIG,
  GoalPatrolService,
  type GoalPatrolDeps,
} from '../src/goals/goal-patrol.ts';
import { GoalStore } from '../src/goals/goal-store.ts';
import {
  GOAL_CONTEXT_HARD_WATERMARK_PCT,
  GOAL_CONTEXT_LIMIT_TOKENS,
  GOAL_CONTEXT_NATIVE_COMPACT_PCT,
  GOAL_CONTEXT_SOFT_WATERMARK_PCT,
  Orchestrator,
  type OrchestratorGoalRotationInfo,
} from '../src/orchestrator.ts';
import {
  GOAL_RUNNER_PLAN_INJECTION_MAX_CHARS,
  buildGoalDynamicStateHeader,
  truncateGoalRunnerPlan,
} from '../src/prompt-composer.ts';

const tempPaths: string[] = [];
const openDbs: SuperAgentDb[] = [];

after(() => {
  for (const db of openDbs) {
    try {
      db.close();
    } catch {
      // ignore already-closed handles
    }
  }
  for (const tempPath of tempPaths) {
    fs.rmSync(tempPath, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempPaths.push(dir);
  return dir;
}

function makeFixture() {
  const root = makeTempDir('sa-goal-ctx-');
  const repoPath = makeTempDir('sa-goal-ctx-repo-');
  const db = new SuperAgentDb(path.join(root, 'test.db'));
  openDbs.push(db);
  const goalStore = new GoalStore(db.getRawDb());
  const broadcasts: WsServerMessage[] = [];
  const orchestrator = new Orchestrator({
    db,
    goalStore,
    harnessesRoot: path.join(root, 'harnesses'),
    uploadsDir: path.join(root, 'uploads'),
    worktreesRoot: path.join(root, 'worktrees'),
    apiBaseUrl: 'http://127.0.0.1:1',
    broadcast: (msg) => broadcasts.push(msg),
  });

  const harness = db.createHarness({
    adapterId: 'antigravity',
    name: 'Antigravity Test',
    enabled: true,
  });

  const project = db.createProject({
    id: 'proj-ctx',
    name: 'Context Project',
    repoPath,
    defaultBranch: 'main',
  });

  const nodeId = `local-${os.hostname().toLowerCase()}`;
  const commander = db.createSession({
    id: 'cmd-ctx',
    projectId: project.id,
    role: 'commander',
    title: 'Commander',
    nodeId,
    harnessId: harness.id,
    modelId: 'gemini-pro',
    branch: 'main',
    baseBranch: 'main',
    permissionLevel: 'workspace-auto',
  });

  const goal = goalStore.createGoal(
    project.id,
    {
      title: 'Long Running Goal',
      objective: 'Verify dynamic context budget',
      phases: [{ id: 'p1', title: 'Phase 1' }],
      criteria: [{ title: 'Tests pass', kind: 'command', required: true }],
    },
    { baseBranch: 'main', integrationBranch: 'sa/goal/ctx' },
  );
  goalStore.updateGoal(goal.id, { status: 'running' });

  const runner = db.createSession({
    id: 'runner-ctx',
    projectId: project.id,
    goalId: goal.id,
    role: 'commander',
    title: 'Goal Runner',
    nodeId,
    harnessId: harness.id,
    modelId: 'gemini-pro',
    branch: 'sa/goal/ctx',
    baseBranch: 'main',
    permissionLevel: 'workspace-auto',
  });
  goalStore.updateGoal(goal.id, { runnerSessionId: runner.id });

  const rotations: OrchestratorGoalRotationInfo[] = [];
  orchestrator.onGoalRotationNeeded((info) => {
    rotations.push(info);
  });

  const resolveAutoCompact = (sessionId: string, contextLimit?: number | null) => {
    const s = db.getSession(sessionId)!;
    return (orchestrator as unknown as {
      resolveSessionAutoCompactThreshold(
        session: typeof s,
        adapterId: string,
        contextLimit?: number | null,
      ): number | null;
    }).resolveSessionAutoCompactThreshold(s, 'antigravity', contextLimit);
  };

  const triggerGoalContext = (contextTokens: number, contextLimit: number | null = null) => {
    const stats = {
      ...emptyContextStats(),
      contextTokens,
      contextLimit,
    };
    db.updateSessionContextStats(runner.id, stats);
    (orchestrator as unknown as {
      handleGoalRunnerContext(
        goalId: string,
        sessionId: string,
        projectId: string,
        stats: typeof stats,
        tacticalNotes: string,
      ): void;
    }).handleGoalRunnerContext(goal.id, runner.id, project.id, stats, 'notes');
  };

  return {
    db,
    goalStore,
    orchestrator,
    project,
    commander,
    goal,
    runner,
    rotations,
    resolveAutoCompact,
    triggerGoalContext,
  };
}

test('Goal Runner effective context limit follows Commander hierarchy and model cap', () => {
  const f = makeFixture();
  assert.equal(GOAL_CONTEXT_LIMIT_TOKENS, 256_000);
  assert.equal(GOAL_CONTEXT_SOFT_WATERMARK_PCT, 0.75);
  assert.equal(GOAL_CONTEXT_NATIVE_COMPACT_PCT, 0.75);
  assert.equal(GOAL_CONTEXT_HARD_WATERMARK_PCT, 0.92);

  // Default (no global setting, no project override) -> 256K ('large')
  assert.equal(f.orchestrator.resolveGoalRunnerContextLimit(f.db.getSession(f.runner.id)!), 256_000);

  // Global default 'standard' -> 120K
  f.db.setSetting(COMMANDER_COMPACT_SETTING_KEY, 'standard');
  assert.equal(f.orchestrator.resolveGoalRunnerContextLimit(f.db.getSession(f.runner.id)!), 120_000);

  // Project foreground Commander override ('large') wins over global 'standard'
  f.db.updateSession(f.commander.id, { contextCompactLevel: 'large' });
  assert.equal(f.orchestrator.resolveGoalRunnerContextLimit(f.db.getSession(f.runner.id)!), 256_000);

  // Smaller model context limit caps effective limit: min(256K, 128K) = 128K
  assert.equal(
    f.orchestrator.resolveGoalRunnerContextLimit(f.db.getSession(f.runner.id)!, 128_000),
    128_000,
  );

  // 'xlarge' caps at 512K and is still bounded by a smaller model limit: min(512K, 200K) = 200K
  f.db.updateSession(f.commander.id, { contextCompactLevel: 'xlarge' });
  assert.equal(f.orchestrator.resolveGoalRunnerContextLimit(f.db.getSession(f.runner.id)!), 512_000);
  assert.equal(
    f.orchestrator.resolveGoalRunnerContextLimit(f.db.getSession(f.runner.id)!, 200_000),
    200_000,
  );

  // 'max' level uses known model limit (1M)
  f.db.updateSession(f.commander.id, { contextCompactLevel: 'max' });
  f.db.updateSession(f.runner.id, { modelId: 'gemini-pro[1m]' });
  assert.equal(f.orchestrator.resolveGoalRunnerContextLimit(f.db.getSession(f.runner.id)!), 1_000_000);
});

test('native auto-compact threshold is strictly below hard rotation watermark across tiers', () => {
  const f = makeFixture();

  // large (256K): native 192K < hard 235.52K
  f.db.updateSession(f.commander.id, { contextCompactLevel: 'large' });
  const largeNative = f.resolveAutoCompact(f.runner.id, 300_000);
  assert.equal(largeNative, 192_000);
  assert.ok(largeNative! < Math.floor(256_000 * GOAL_CONTEXT_HARD_WATERMARK_PCT));

  // xlarge (512K) with 1M model: effective 512K, native 384K < hard 471,040
  f.db.updateSession(f.commander.id, { contextCompactLevel: 'xlarge' });
  const xlargeSession = f.db.getSession(f.runner.id)!;
  f.db.updateSession(f.runner.id, { modelId: 'gemini-pro[1m]' });
  assert.equal(
    f.orchestrator.resolveGoalRunnerContextLimit(f.db.getSession(f.runner.id)!, 1_000_000),
    512_000,
  );
  const xlargeNative = f.resolveAutoCompact(f.runner.id, 1_000_000);
  assert.equal(xlargeNative, 384_000);
  assert.equal(Math.floor(512_000 * GOAL_CONTEXT_HARD_WATERMARK_PCT), 471_040);
  assert.ok(xlargeNative! < 471_040);
  f.db.updateSession(f.runner.id, { modelId: xlargeSession.modelId });

  // standard (120K): native 90K < hard 110.4K
  f.db.updateSession(f.commander.id, { contextCompactLevel: 'standard' });
  const standardNative = f.resolveAutoCompact(f.runner.id, 200_000);
  assert.equal(standardNative, 90_000);
  assert.ok(standardNative! < Math.floor(120_000 * GOAL_CONTEXT_HARD_WATERMARK_PCT));

  // max with 1M model: native 750K < hard 920K
  f.db.updateSession(f.commander.id, { contextCompactLevel: 'max' });
  const maxNative = f.resolveAutoCompact(f.runner.id, 1_000_000);
  assert.equal(maxNative, 750_000);
  assert.ok(maxNative! < Math.floor(1_000_000 * GOAL_CONTEXT_HARD_WATERMARK_PCT));
});

test('256K tier never rotates at 105K/150K/192K and rotates only at 92% hard fallback', () => {
  const f = makeFixture();
  f.db.updateSession(f.commander.id, { contextCompactLevel: 'large' });

  // 105K and 150K must neither rotate nor block dispatch
  f.triggerGoalContext(105_000, null);
  assert.equal(f.rotations.length, 0);
  assert.equal(f.orchestrator.checkGoalDispatchGuardrails(f.goal.id).ok, true);

  f.triggerGoalContext(150_000, null);
  assert.equal(f.rotations.length, 0);
  assert.equal(f.orchestrator.checkGoalDispatchGuardrails(f.goal.id).ok, true);

  // 192K (75% soft watermark): native /compact territory, never kills session
  f.triggerGoalContext(192_000, null);
  assert.equal(f.rotations.length, 0);
  assert.equal(f.orchestrator.checkGoalDispatchGuardrails(f.goal.id).ok, true);

  // 235_520 (92% hard watermark): last-resort rotation & dispatch guardrail triggered
  f.triggerGoalContext(235_520, null);
  assert.equal(f.rotations.length, 1);
  assert.equal(f.rotations[0].reason, 'context_92pct');
  const guard = f.orchestrator.checkGoalDispatchGuardrails(f.goal.id);
  assert.equal(guard.ok, false);
  assert.equal(guard.code, 'context_watermark');
});

test('goal-patrol widens stallIdleMs to 5m and avoids premature ROTATE_RUNNER', async () => {
  assert.equal(DEFAULT_GOAL_PATROL_CONFIG.stallIdleMs, 300_000);

  let clock = 1_000_000;
  const actions: string[] = [];
  const goal: GoalDetail = {
    id: 'g-patrol',
    projectId: 'p-patrol',
    title: 'Patrol Goal',
    objective: 'Keep warm cache',
    baseBranch: 'main',
    integrationBranch: 'sa/goal/p',
    status: 'running',
    nonGoals: [],
    assumptions: [],
    references: [],
    guardrails: {
      maxConcurrentOperators: 2,
      maxDispatches: 20,
      maxDurationMinutes: 60,
      maxCostUsd: null,
      consecutiveFailureLimit: 3,
    },
    usageSummary: {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      totalCostUsd: 0,
      turnCount: 0,
      dispatchCount: 0,
    },
    phases: [],
    todos: [],
    criteria: [],
    createdAt: new Date(clock).toISOString(),
    updatedAt: new Date(clock).toISOString(),
    activeElapsedMs: 0,
    runnerSessionId: 'r-1',
    runnerHarnessId: 'agy-test',
    runnerModelId: 'gemini-pro',
  };

  const deps: GoalPatrolDeps = {
    isPatrolEnabled: () => true,
    resolveRefereeProvider: () => null,
    listRunningGoals: () => [goal],
    getGoalDetail: () => goal,
    isGoalRotating: () => false,
    isGoalRunnerBusy: () => false,
    getGoalActiveOperatorCount: () => 0,
    getGoalRunnerLastActivityAt: () => clock - 180_000,
    getGoalRecentEvents: () => [] as GoalEvent[],
    getGoalRunnerRecentMessages: () => [],
    isRunnerRouteUnhealthy: () => true,
    nudgeGoalRunner: async () => {
      actions.push('nudge');
      return true;
    },
    retryGoalRunner: async () => {
      actions.push('retry');
      return true;
    },
    rotateGoalRunner: async () => {
      actions.push('rotate');
      return true;
    },
    pauseGoalForEscalation: () => {},
    recordPatrolEvent: () => {},
    escalateToMainCommander: () => true,
  };

  const patrol = new GoalPatrolService(deps, { now: () => clock, retryBackoffMs: [1, 1] });

  // 180s idle is below the new 300s threshold -> ignored
  const notStalled = await patrol.handleAnomaly({
    goalId: goal.id,
    kind: 'runner_stalled',
    idleMs: 180_000,
  });
  assert.equal(notStalled.outcome, 'ignored');
  assert.equal(notStalled.reason, 'not_stalled');

  // 1st and 2nd idle >= 300s -> both NUDGE_RUNNER (never ROTATE_RUNNER)
  const firstNudge = await patrol.handleAnomaly({
    goalId: goal.id,
    kind: 'runner_stalled',
    idleMs: 301_000,
  });
  assert.equal(firstNudge.action, 'NUDGE_RUNNER');

  clock += DEFAULT_GOAL_PATROL_CONFIG.healCooldownMs + 1_000;
  const secondNudge = await patrol.handleAnomaly({
    goalId: goal.id,
    kind: 'runner_stalled',
    idleMs: 305_000,
  });
  assert.equal(secondNudge.action, 'NUDGE_RUNNER');
  assert.deepEqual(actions, ['nudge', 'nudge']);

  // Single transient error even with unhealthy route retries first instead of rotating
  patrol.resetGoalBudget(goal.id);
  const firstError = await patrol.handleAnomaly({
    goalId: goal.id,
    kind: 'runner_error',
    errorCode: 'ECONNRESET',
    errorMessage: 'transient blip',
  });
  assert.equal(firstError.action, 'RETRY_RUNNER');
});

test('plan.md prefix cap is 8K keeping head/tail and dynamic header prefers native /compact', () => {
  assert.equal(GOAL_RUNNER_PLAN_INJECTION_MAX_CHARS, 8_000);
  const tailMarker = 'FINAL_PHASE_TAIL_CHECK';
  const plan = `# Plan Header\n${'内容条目。\n'.repeat(2_000)}\n${tailMarker}`;
  const truncated = truncateGoalRunnerPlan(plan);
  assert.ok(truncated.length <= 8_000);
  assert.ok(truncated.startsWith('# Plan Header'));
  assert.ok(truncated.includes(tailMarker));
  assert.ok(truncated.includes('goal_get_active'));

  const goal = {
    id: 'g-1',
    projectId: 'p-1',
    title: 'Goal',
    objective: 'Obj',
    baseBranch: 'main',
    integrationBranch: 'sa/goal/1',
    status: 'running',
    nonGoals: [],
    assumptions: [],
    references: [],
    guardrails: {
      maxConcurrentOperators: 2,
      maxDispatches: 20,
      maxDurationMinutes: 60,
      maxCostUsd: null,
      consecutiveFailureLimit: 3,
    },
    usageSummary: {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      totalCostUsd: 0,
      turnCount: 0,
      dispatchCount: 0,
    },
    phases: [],
    todos: [],
    criteria: [],
    createdAt: '',
    updatedAt: '',
    activeElapsedMs: 0,
  } as GoalDetail;

  const header = buildGoalDynamicStateHeader(goal, { contextUsagePct: 76, softWatermark: true });
  assert.ok(header.includes('/compact'));
  assert.ok(header.includes('92%'));
});
