import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { emptyContextStats, type WsServerMessage } from '@super-agent/protocol';
import { SuperAgentDb } from '../src/db.ts';
import { GoalFileStore } from '../src/goals/goal-files.ts';
import { GoalService, GoalServiceError } from '../src/goals/goal-service.ts';
import { GoalStore } from '../src/goals/goal-store.ts';
import {
  GOAL_CONTEXT_LIMIT_TOKENS,
  Orchestrator,
  type OrchestratorGoalRotationInfo,
} from '../src/orchestrator.ts';
import { PromptComposer, createMemoryPromptTemplateStorage } from '../src/prompt-composer.ts';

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
  const root = makeTempDir('sa-goal-stale-guard-');
  const repoPath = makeTempDir('sa-goal-stale-repo-');
  const goalsDir = path.join(root, 'goals');
  const worktreesRoot = path.join(root, 'worktrees');
  const db = new SuperAgentDb(path.join(root, 'test.db'));
  openDbs.push(db);

  const broadcasts: WsServerMessage[] = [];
  const goalStore = new GoalStore(db.getRawDb());
  const goalFiles = new GoalFileStore(goalsDir);
  const promptComposer = new PromptComposer(createMemoryPromptTemplateStorage());
  const orchestrator = new Orchestrator({
    db,
    goalStore,
    harnessesRoot: path.join(root, 'harnesses'),
    uploadsDir: path.join(root, 'uploads'),
    worktreesRoot,
    apiBaseUrl: 'http://127.0.0.1:1',
    broadcast: (msg) => broadcasts.push(msg),
    promptComposer,
  });

  const harness = db.createHarness({
    adapterId: 'antigravity',
    name: 'Antigravity Test',
    enabled: true,
    models: [{ id: 'gemini-pro', name: 'Gemini Pro', enabled: true }],
  });

  const project = db.createProject({
    id: 'proj-stale-guard',
    name: 'Stale Guard Project',
    repoPath,
    defaultBranch: 'main',
  });

  const nodeId = `local-${os.hostname().toLowerCase().replace(/[^a-z0-9-]/g, '-')}`;
  const goal = goalStore.createGoal(
    project.id,
    {
      title: 'Stale Rotation Guard Goal',
      objective: 'Verify zombie runner wakeup and cascading rotation guards',
      phases: [{ id: 'p1', title: 'Phase 1' }],
      criteria: [{ title: 'Tests pass', kind: 'command', required: true }],
    },
    { baseBranch: 'main', integrationBranch: 'sa/goal/stale-guard' },
  );
  goalStore.updateGoal(goal.id, { status: 'running' });

  const r1 = db.createSession({
    id: 'runner-1',
    projectId: project.id,
    goalId: goal.id,
    role: 'commander',
    title: 'Goal Runner R1',
    nodeId,
    harnessId: harness.id,
    modelId: 'gemini-pro',
    branch: 'sa/goal/stale-guard',
    baseBranch: 'main',
    permissionLevel: 'workspace-auto',
    worktreePath: repoPath,
  });
  goalStore.updateGoal(goal.id, { runnerSessionId: r1.id });

  // Stub harness execution so tests never spawn real agents.
  const sentMessages: Array<{ sessionId: string; text: string }> = [];
  const cancelledSessions: string[] = [];
  const internals = orchestrator as unknown as {
    harnessManager: {
      runTurn: () => string;
      cancelSession: () => void;
    };
    sendUserMessage: (
      sessionId: string,
      text: string,
      attachments?: unknown,
      opts?: unknown,
    ) => Promise<void>;
    cancelSession: (sessionId: string) => void;
    handleGoalRunnerContext: (
      goalId: string,
      sessionId: string,
      projectId: string,
      stats: ReturnType<typeof emptyContextStats>,
      tacticalNotes: string,
    ) => void;
    enqueueCommanderWakeup: (
      commanderId: string,
      projectId: string,
      prompt: string,
    ) => void;
    drainCommanderPendingQueue: (sessionId: string) => void;
    commanderPendingQueue: Map<
      string,
      Array<{ prompt: string; dropIfNotRunningSessionId?: string }>
    >;
    emitGoalRotationNeeded: (info: OrchestratorGoalRotationInfo) => void;
    goalSoftWatermark: Map<string, { pct: number }>;
  };
  internals.harnessManager.runTurn = () => 'stub_req';
  internals.harnessManager.cancelSession = () => {};
  internals.cancelSession = (sessionId: string) => {
    cancelledSessions.push(sessionId);
  };
  const originalSendUserMessage = internals.sendUserMessage.bind(orchestrator);
  internals.sendUserMessage = async (sessionId, text) => {
    sentMessages.push({ sessionId, text });
  };

  const service = new GoalService({
    db,
    goalStore,
    goalFiles,
    promptComposer,
    orchestrator,
    worktreesRoot,
    uploadsDir: path.join(root, 'uploads'),
    broadcast: (msg) => broadcasts.push(msg),
  });

  return {
    db,
    goalStore,
    orchestrator,
    service,
    project,
    harness,
    goal,
    r1,
    nodeId,
    repoPath,
    sentMessages,
    cancelledSessions,
    broadcasts,
    internals,
    originalSendUserMessage,
  };
}

test('Scenario A: rotation rebinds Operator parentSessionId to R2 and redirects stale R1 wakeups', async () => {
  const ctx = makeFixture();
  const op = ctx.db.createSession({
    id: 'op-from-r1',
    projectId: ctx.project.id,
    goalId: ctx.goal.id,
    role: 'operator',
    parentSessionId: ctx.r1.id,
    title: 'In-flight Operator from R1',
    nodeId: ctx.nodeId,
    harnessId: ctx.harness.id,
    modelId: 'gemini-pro',
    branch: 'sa/op/r1',
    baseBranch: 'sa/goal/stale-guard',
    permissionLevel: 'workspace-auto',
    worktreePath: ctx.repoPath,
  });
  ctx.db.updateSession(op.id, { status: 'running' });

  const rotation = await ctx.service.rotateGoalRunnerContext(ctx.goal.id, {
    reason: 'context_92pct',
    tacticalNotes: 'Rotate R1 -> R2',
    expectedRunnerSessionId: ctx.r1.id,
  });

  assert.equal(rotation.oldRunnerSessionId, ctx.r1.id);
  const r2Id = rotation.runnerSessionId;
  assert.notEqual(r2Id, ctx.r1.id);

  // Operator parentSessionId is rebound and persisted in SQLite.
  assert.equal(ctx.db.getSession(op.id)?.parentSessionId, r2Id);

  // Handover event records the rebound Operator ID.
  const events = ctx.goalStore.listGoalEvents(ctx.goal.id);
  const handoverEvt = events.find((e) => e.kind === 'handover');
  assert.ok(handoverEvt);
  assert.deepEqual(
    (handoverEvt.payload as { reboundOperatorIds?: string[] })?.reboundOperatorIds,
    [op.id],
  );

  // Defense-in-depth: even if a wakeup still targets stale R1, it redirects to R2.
  ctx.sentMessages.length = 0;
  ctx.internals.enqueueCommanderWakeup(
    ctx.r1.id,
    ctx.project.id,
    'Operator completion receipt',
  );
  assert.equal(ctx.sentMessages.length, 1);
  assert.equal(ctx.sentMessages[0].sessionId, r2Id);
  assert.ok(!ctx.sentMessages.some((m) => m.sessionId === ctx.r1.id));

  // Pending queue on stale R1 also redirects to R2 on drain.
  ctx.sentMessages.length = 0;
  ctx.internals.commanderPendingQueue.set(ctx.r1.id, [{ prompt: 'Queued wakeup on R1' }]);
  ctx.internals.drainCommanderPendingQueue(ctx.r1.id);
  assert.equal(ctx.internals.commanderPendingQueue.has(ctx.r1.id), false);
  assert.equal(ctx.sentMessages.length, 1);
  assert.equal(ctx.sentMessages[0].sessionId, r2Id);

  // Terminal Goal drops wakeups completely instead of waking either Runner.
  ctx.sentMessages.length = 0;
  ctx.goalStore.updateGoal(ctx.goal.id, { status: 'merged' });
  ctx.internals.enqueueCommanderWakeup(
    ctx.r1.id,
    ctx.project.id,
    'Late receipt after merge',
  );
  assert.equal(ctx.sentMessages.length, 0);
});

test('Scenario B: handleGoalRunnerContext ignores stale R1 high contextTokens', () => {
  const ctx = makeFixture();
  const r2 = ctx.db.createSession({
    id: 'runner-2',
    projectId: ctx.project.id,
    goalId: ctx.goal.id,
    role: 'commander',
    title: 'Goal Runner R2',
    nodeId: ctx.nodeId,
    harnessId: ctx.harness.id,
    modelId: 'gemini-pro',
    branch: 'sa/goal/stale-guard',
    baseBranch: 'main',
    permissionLevel: 'workspace-auto',
    worktreePath: ctx.repoPath,
  });
  ctx.goalStore.updateGoal(ctx.goal.id, { runnerSessionId: r2.id });

  const emitted: OrchestratorGoalRotationInfo[] = [];
  ctx.orchestrator.onGoalRotationNeeded((info) => {
    emitted.push(info);
  });

  // Stale R1 reports >= 95% utilization: must NOT record soft watermark or trigger rotation.
  ctx.internals.handleGoalRunnerContext(
    ctx.goal.id,
    ctx.r1.id,
    ctx.project.id,
    {
      ...emptyContextStats(),
      contextTokens: Math.round(GOAL_CONTEXT_LIMIT_TOKENS * 0.96),
      contextLimit: GOAL_CONTEXT_LIMIT_TOKENS,
    },
    'stale turn summary',
  );
  assert.equal(emitted.length, 0);
  assert.equal(ctx.internals.goalSoftWatermark.has(ctx.goal.id), false);

  // Active R2 reporting high utilization DOES trigger rotation with sessionId = R2.
  ctx.internals.handleGoalRunnerContext(
    ctx.goal.id,
    r2.id,
    ctx.project.id,
    {
      ...emptyContextStats(),
      contextTokens: Math.round(GOAL_CONTEXT_LIMIT_TOKENS * 0.96),
      contextLimit: GOAL_CONTEXT_LIMIT_TOKENS,
    },
    'active turn summary',
  );
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].sessionId, r2.id);
});

test('Scenario C: onGoalRotationNeeded and rotateGoalRunnerContext reject stale sessionId', async () => {
  const ctx = makeFixture();
  const r2 = ctx.db.createSession({
    id: 'runner-2',
    projectId: ctx.project.id,
    goalId: ctx.goal.id,
    role: 'commander',
    title: 'Goal Runner R2',
    nodeId: ctx.nodeId,
    harnessId: ctx.harness.id,
    modelId: 'gemini-pro',
    branch: 'sa/goal/stale-guard',
    baseBranch: 'main',
    permissionLevel: 'workspace-auto',
    worktreePath: ctx.repoPath,
  });
  ctx.db.updateSession(r2.id, { status: 'running' });
  ctx.goalStore.updateGoal(ctx.goal.id, { runnerSessionId: r2.id });

  // Stale rotation event naming R1 must be ignored and must not kill R2.
  ctx.internals.emitGoalRotationNeeded({
    goalId: ctx.goal.id,
    sessionId: ctx.r1.id,
    projectId: ctx.project.id,
    contextTokens: Math.round(GOAL_CONTEXT_LIMIT_TOKENS * 0.95),
    utilization: 0.95,
    reason: 'context_92pct',
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(ctx.goalStore.getGoal(ctx.goal.id)?.runnerSessionId, r2.id);
  assert.deepEqual(ctx.cancelledSessions, []);

  // Direct rotateGoalRunnerContext with stale expectedRunnerSessionId throws 409.
  await assert.rejects(
    () =>
      ctx.service.rotateGoalRunnerContext(ctx.goal.id, {
        expectedRunnerSessionId: ctx.r1.id,
        reason: 'context_92pct',
      }),
    (err: unknown) => err instanceof GoalServiceError && err.status === 409,
  );
  assert.equal(ctx.goalStore.getGoal(ctx.goal.id)?.runnerSessionId, r2.id);
  assert.deepEqual(ctx.cancelledSessions, []);
});
