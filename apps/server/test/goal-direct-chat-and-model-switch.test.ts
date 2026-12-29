import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Hono } from 'hono';
import type { NodeMetrics, NodeSpecs, WsServerMessage } from '@super-agent/protocol';
import { SuperAgentDb } from '../src/db.js';
import { Orchestrator } from '../src/orchestrator.js';
import { PromptComposer, createMemoryPromptTemplateStorage } from '../src/prompt-composer.js';
import { GoalFileStore } from '../src/goals/goal-files.js';
import { GoalStore } from '../src/goals/goal-store.js';
import { GoalService } from '../src/goals/goal-service.js';
import { createGoalRoutes } from '../src/goals/goal-routes.js';

/* ============================================================
   FIXTURES
   ============================================================ */

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function makeGitRepo(branch: string): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-goal-direct-chat-repo-'));
  git(repo, ['init', '-q']);
  git(repo, ['checkout', '-q', '-b', branch]);
  git(repo, ['config', 'user.email', 'test@example.com']);
  git(repo, ['config', 'user.name', 'Goal Direct Chat Test']);
  fs.writeFileSync(path.join(repo, 'README.md'), '# Goal Direct Chat Repo\n');
  fs.writeFileSync(
    path.join(repo, 'package.json'),
    JSON.stringify({ name: 'goal-direct-chat-repo', scripts: { build: 'node -e "process.exit(0)"' } }, null, 2),
  );
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  return repo;
}

const SPECS: NodeSpecs = {
  os: 'linux',
  arch: 'x64',
  runtime: 'host',
  cpuCores: 4,
  cpuLabel: 'Test CPU',
  ramTotalGb: 8,
  diskTotalGb: 64,
  cgroupLimited: false,
};

const METRICS: NodeMetrics = {
  cpuPct: 5,
  ramUsedGb: 1,
  ramFreeGb: 7,
  diskFreeGb: 50,
  gpu: null,
  activeOperators: 0,
  sampledAt: new Date('2026-01-01T00:00:00.000Z').toISOString(),
};

interface CapturedTurn {
  harnessId: string;
  sessionId: string;
  model: string;
  prompt: string;
  cwd: string;
  systemAppend?: string;
}

interface Ctx {
  db: SuperAgentDb;
  projectId: string;
  repoPath: string;
  goalStore: GoalStore;
  orchestrator: Orchestrator;
  service: GoalService;
  app: Hono;
  broadcasts: WsServerMessage[];
  turns: CapturedTurn[];
  claudeHarnessId: string;
  codexHarnessId: string;
  remoteHarnessId: string;
  handleEvent: (event: unknown) => Promise<void>;
}

function setup(): Ctx {
  const db = new SuperAgentDb(':memory:');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-goal-direct-chat-'));
  const repoPath = makeGitRepo('dev');
  const worktreesRoot = path.join(root, 'worktrees');
  const goalsDir = path.join(root, 'goals');

  db.upsertNode({
    id: 'local-node',
    name: 'Local Host',
    kind: 'local',
    status: 'online',
    specs: SPECS,
    metrics: METRICS,
  });
  db.upsertNode({
    id: 'remote-node',
    name: 'Remote Box',
    kind: 'remote',
    status: 'online',
    specs: SPECS,
    metrics: METRICS,
  });

  const claude = db.createHarness({
    adapterId: 'claude-code',
    name: 'Claude Local',
    mode: 'cli',
    nodeId: 'local-node',
  });
  db.addCustomModel({ harnessId: claude.id, id: 'claude-a', name: 'Claude A', enabled: true });
  db.addCustomModel({ harnessId: claude.id, id: 'claude-b', name: 'Claude B', enabled: true });

  const codex = db.createHarness({
    adapterId: 'codex',
    name: 'Codex Local',
    mode: 'cli',
    nodeId: 'local-node',
  });
  db.addCustomModel({ harnessId: codex.id, id: 'codex-a', name: 'Codex A', enabled: true });
  db.addCustomModel({ harnessId: codex.id, id: 'codex-b', name: 'Codex B', enabled: true });

  const remote = db.createHarness({
    adapterId: 'pi',
    name: 'Pi Remote',
    mode: 'sdk',
    nodeId: 'remote-node',
  });
  db.addCustomModel({ harnessId: remote.id, id: 'pi-remote', name: 'Pi Remote', enabled: true });

  const project = db.createProject({
    name: 'Goal Direct Chat',
    repoPath,
    defaultBranch: 'dev',
    commanderHarnessId: claude.id,
    commanderModelId: 'claude-a',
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
    broadcast: (message) => broadcasts.push(message),
    promptComposer: composer,
    goalStore,
  });

  const internals = orchestrator as unknown as {
    harnessManager: { runTurn: (input: CapturedTurn) => string; cancelSession: () => void };
    handleHarnessEvent: (harnessId: string, event: unknown) => Promise<void>;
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
    broadcast: (message) => broadcasts.push(message),
  });

  const app = new Hono();
  app.route('/', createGoalRoutes({ db, goalStore, goalService: service }));

  return {
    db,
    projectId: project.id,
    repoPath,
    goalStore,
    orchestrator,
    service,
    app,
    broadcasts,
    turns,
    claudeHarnessId: claude.id,
    codexHarnessId: codex.id,
    remoteHarnessId: remote.id,
    handleEvent: (event) => internals.handleHarnessEvent('test-harness', event),
  };
}

const GOAL_INPUT = {
  title: '直聊与切换 Runner 测试',
  objective: '验证全状态直聊与中途切换 Runner 模型/引擎',
  planMd: '# Direct Chat Plan',
  phases: [{ id: 'p1', title: '实现阶段', objective: '推进中', gateType: 'auto' }],
  criteria: [{ id: 'c1', title: 'Build green', kind: 'command', command: 'node -e "process.exit(0)"', required: true }],
};

async function requestJson(
  app: Hono,
  route: string,
  method = 'GET',
  body?: unknown,
): Promise<{ res: Response; json: Record<string, unknown> }> {
  const res = await app.request(route, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { res, json: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

async function settleRunnerIdle(ctx: Ctx, sessionId: string): Promise<void> {
  await ctx.handleEvent({
    type: 'error',
    sessionId,
    code: 'CANCELLED',
    message: 'settle test turn',
  });
}

async function createDraftGoal(ctx: Ctx): Promise<string> {
  const goal = await ctx.service.createGoal(ctx.projectId, GOAL_INPUT);
  return goal.id;
}

/** Start a Goal so it has a real Runner session + integration worktree, then pause it. */
async function createPausedGoal(ctx: Ctx): Promise<{ goalId: string; runnerSessionId: string }> {
  const goal = await ctx.service.createGoal(ctx.projectId, GOAL_INPUT, { autoStart: true });
  const detail = ctx.goalStore.getGoalDetail(goal.id)!;
  const runnerId = detail.runnerSessionId!;
  await settleRunnerIdle(ctx, runnerId);
  await ctx.service.controlGoal(goal.id, { action: 'pause', note: 'test pause' });
  await settleRunnerIdle(ctx, runnerId);
  return { goalId: goal.id, runnerSessionId: runnerId };
}

/* ============================================================
   ① Direct chat in EVERY non-running status
   ============================================================ */

for (const status of ['draft', 'paused', 'waiting_human', 'ready_to_merge', 'failed'] as const) {
  test(`sendGoalMessage delivers directly in ${status} without changing goal.status`, async () => {
    const ctx = setup();
    let goalId: string;
    let runnerSessionId: string | null = null;
    if (status === 'draft') {
      goalId = await createDraftGoal(ctx);
    } else if (status === 'paused') {
      const paused = await createPausedGoal(ctx);
      goalId = paused.goalId;
      runnerSessionId = paused.runnerSessionId;
    } else if (status === 'waiting_human') {
      const goal = await ctx.service.createGoal(ctx.projectId, GOAL_INPUT, { autoStart: true });
      goalId = goal.id;
      const oldRunner = ctx.goalStore.getGoalDetail(goalId)!.runnerSessionId!;
      // Simulate a terminal Runner error -> waiting_human, old Runner session failed.
      await ctx.handleEvent({
        type: 'error',
        sessionId: oldRunner,
        code: 'provider_error',
        message: 'upstream 503',
      });
      assert.equal(ctx.goalStore.getGoalDetail(goalId)!.status, 'waiting_human');
    } else {
      goalId = await createDraftGoal(ctx);
      ctx.goalStore.updateGoal(goalId, { status });
    }

    const turnsBefore = ctx.turns.length;
    const result = await ctx.service.sendGoalMessage(goalId, { text: `你好（${status}）` });

    assert.equal(result.ok, true);
    assert.equal(result.delivered, true);
    assert.equal(result.noteRecorded, true);
    assert.equal(result.resumed, false);
    assert.equal(result.mode, 'queue');
    assert.equal(result.goalStatus, status);
    assert.ok(result.runnerSessionId, 'a Runner session must exist after direct chat');

    const detail = ctx.goalStore.getGoalDetail(goalId)!;
    assert.equal(detail.status, status, 'direct chat must never mutate goal.status');

    // A real Runner turn was dispatched with the direct-chat mode header.
    const newTurns = ctx.turns.slice(turnsBefore);
    assert.equal(newTurns.length, 1);
    assert.match(newTurns[0]!.prompt, /用户直接对话模式/);
    assert.match(newTurns[0]!.prompt, new RegExp(`当前状态：${status}`));

    // Note persisted as a Goal event.
    const events = ctx.goalStore.listGoalEvents(goalId);
    assert.ok(events.some((event) => event.kind === 'resumed' && event.actor === 'user'));

    if (runnerSessionId) {
      assert.equal(result.runnerSessionId, runnerSessionId, 'usable paused Runner is reused');
    }
  });
}

test('draft Goal with a cleaned-up integration worktree falls back to project.repoPath', async () => {
  const ctx = setup();
  const goalId = await createDraftGoal(ctx);
  ctx.goalStore.updateGoal(goalId, {
    integrationWorktreePath: path.join(os.tmpdir(), 'sa-does-not-exist-worktree-xyz'),
  });

  const result = await ctx.service.sendGoalMessage(goalId, { text: '讨论一下方案' });
  assert.equal(result.delivered, true);
  const detail = ctx.goalStore.getGoalDetail(goalId)!;
  assert.equal(detail.status, 'draft');
  const runner = ctx.db.getSession(result.runnerSessionId!)!;
  assert.equal(runner.worktreePath, ctx.repoPath);
  const turn = ctx.turns.at(-1)!;
  assert.equal(turn.cwd, ctx.repoPath);
});

test('direct chat on a waiting_human Goal replaces a failed Runner session', async () => {
  const ctx = setup();
  const goal = await ctx.service.createGoal(ctx.projectId, GOAL_INPUT, { autoStart: true });
  const goalId = goal.id;
  const oldRunner = ctx.goalStore.getGoalDetail(goalId)!.runnerSessionId!;
  await ctx.handleEvent({
    type: 'error',
    sessionId: oldRunner,
    code: 'provider_error',
    message: 'upstream 503',
  });
  assert.equal(ctx.goalStore.getGoalDetail(goalId)!.status, 'waiting_human');

  const result = await ctx.service.sendGoalMessage(goalId, { text: '帮我看看报错' });
  assert.equal(result.delivered, true);
  assert.equal(result.goalStatus, 'waiting_human');
  assert.notEqual(result.runnerSessionId, oldRunner);
  assert.equal(ctx.goalStore.getGoalDetail(goalId)!.status, 'waiting_human');
  assert.match(ctx.turns.at(-1)!.prompt, /用户直接对话模式/);
});

test('direct chat on non-running Goal never suppresses errors into status changes or patrol', async () => {
  const ctx = setup();
  const goalId = await createDraftGoal(ctx);
  ctx.goalStore.updateGoal(goalId, { status: 'paused' });

  const result = await ctx.service.sendGoalMessage(goalId, { text: '测试异常' });
  await ctx.handleEvent({
    type: 'error',
    sessionId: result.runnerSessionId!,
    code: 'provider_error',
    message: 'direct chat failed',
  });

  const detail = ctx.goalStore.getGoalDetail(goalId)!;
  assert.equal(detail.status, 'paused');
  const escalated = ctx.goalStore
    .listGoalEvents(goalId)
    .filter((event) => event.kind === 'escalated');
  assert.equal(escalated.length, 0);
});

/* ============================================================
   ② noteOnly / resume compatibility
   ============================================================ */

test('noteOnly: true only records the note and does not deliver to the Runner', async () => {
  const ctx = setup();
  const goalId = await createDraftGoal(ctx);
  const turnsBefore = ctx.turns.length;

  const result = await ctx.service.sendGoalMessage(goalId, { text: '仅记备注', noteOnly: true });
  assert.equal(result.delivered, false);
  assert.equal(result.noteRecorded, true);
  assert.equal(result.resumed, false);
  assert.equal(result.goalStatus, 'draft');
  assert.equal(ctx.turns.length, turnsBefore);
  assert.equal(ctx.goalStore.getGoalDetail(goalId)!.status, 'draft');

  // Route accepts noteOnly through the POST /messages schema.
  const route = await requestJson(ctx.app, `/api/goals/${goalId}/messages`, 'POST', {
    text: '路由仅记备注',
    noteOnly: true,
  });
  assert.equal(route.res.status, 200);
  assert.equal(route.json.delivered, false);
  assert.equal(ctx.turns.length, turnsBefore);
});

test('resume: true resumes paused / failed Goals into running and wakes the Runner', async () => {
  for (const status of ['paused', 'failed'] as const) {
    const ctx = setup();
    const paused = await createPausedGoal(ctx);
    if (status === 'failed') {
      ctx.goalStore.updateGoal(paused.goalId, { status: 'failed' });
    }
    const turnsBefore = ctx.turns.length;
    const result = await ctx.service.sendGoalMessage(paused.goalId, {
      text: '继续推进',
      resume: true,
    });
    assert.equal(result.delivered, true);
    assert.equal(result.resumed, true);
    assert.equal(result.goalStatus, 'running');
    assert.equal(ctx.goalStore.getGoalDetail(paused.goalId)!.status, 'running');
    assert.ok(ctx.turns.length > turnsBefore, 'resume wakes the Runner with a turn');
  }
});

/* ============================================================
   ③ PATCH runner harness / model switching
   ============================================================ */

test('PATCH /api/goals/:id rejects missing or remote-node Runner harnesses with 400', async () => {
  const ctx = setup();
  const goalId = await createDraftGoal(ctx);

  const remote = await requestJson(ctx.app, `/api/goals/${goalId}`, 'PATCH', {
    runnerHarnessId: ctx.remoteHarnessId,
    runnerModelId: 'pi-remote',
  });
  assert.equal(remote.res.status, 400);
  assert.match(String(remote.json.error), /远端节点/);

  const missing = await requestJson(ctx.app, `/api/goals/${goalId}`, 'PATCH', {
    runnerHarnessId: 'harness-does-not-exist',
  });
  assert.equal(missing.res.status, 400);

  const unchanged = ctx.goalStore.getGoalDetail(goalId)!;
  assert.equal(unchanged.runnerHarnessId, null);
});

test('same-engine model switch updates the bound Runner session and next direct chat uses the new model', async () => {
  const ctx = setup();
  const { goalId, runnerSessionId } = await createPausedGoal(ctx);
  assert.equal(ctx.goalStore.getGoalDetail(goalId)!.status, 'paused');

  const patch = await requestJson(ctx.app, `/api/goals/${goalId}`, 'PATCH', {
    runnerModelId: 'claude-b',
  });
  assert.equal(patch.res.status, 200);
  const patched = patch.json.goal as Record<string, unknown>;
  assert.equal(patched.runnerModelId, 'claude-b');
  assert.equal(patched.runnerHarnessId, ctx.claudeHarnessId);
  assert.equal(patched.runnerSessionId, runnerSessionId);

  const session = ctx.db.getSession(runnerSessionId)!;
  assert.equal(session.modelId, 'claude-b');
  assert.ok(
    ctx.broadcasts.some(
      (msg) => msg.type === 'goal.updated' && msg.goal.id === goalId,
    ),
    'switching the Runner model broadcasts goal.updated',
  );

  const turnsBefore = ctx.turns.length;
  const result = await ctx.service.sendGoalMessage(goalId, { text: '换模型后继续' });
  assert.equal(result.delivered, true);
  assert.equal(result.runnerSessionId, runnerSessionId);
  assert.equal(result.goalStatus, 'paused');
  const newTurns = ctx.turns.slice(turnsBefore);
  assert.equal(newTurns.length, 1);
  assert.equal(newTurns[0]!.harnessId, 'claude-code');
  assert.equal(newTurns[0]!.model, 'claude-b');
  assert.match(newTurns[0]!.prompt, /用户直接对话模式/);
});

test('cross-engine harness switch unbinds the old session and next direct chat starts on the new engine/model', async () => {
  const ctx = setup();
  const { goalId, runnerSessionId } = await createPausedGoal(ctx);
  const oldSessionBefore = ctx.db.getSession(runnerSessionId);
  assert.ok(oldSessionBefore);

  const patch = await requestJson(ctx.app, `/api/goals/${goalId}`, 'PATCH', {
    runnerHarnessId: ctx.codexHarnessId,
    runnerModelId: 'codex-b',
  });
  assert.equal(patch.res.status, 200);
  const patched = patch.json.goal as Record<string, unknown>;
  assert.equal(patched.runnerHarnessId, ctx.codexHarnessId);
  assert.equal(patched.runnerModelId, 'codex-b');
  assert.equal(patched.runnerSessionId, null, 'old engine session pointer is unbound');
  // History of the old Runner session is preserved.
  assert.ok(ctx.db.getSession(runnerSessionId));
  assert.ok(
    ctx.broadcasts.some((msg) => msg.type === 'goal.updated' && msg.goal.id === goalId),
  );

  const turnsBefore = ctx.turns.length;
  const result = await ctx.service.sendGoalMessage(goalId, { text: '换引擎后继续' });
  assert.equal(result.delivered, true);
  assert.equal(result.goalStatus, 'paused');
  assert.ok(result.runnerSessionId);
  assert.notEqual(result.runnerSessionId, runnerSessionId);

  const newRunner = ctx.db.getSession(result.runnerSessionId!)!;
  assert.equal(newRunner.harnessId, ctx.codexHarnessId);
  assert.equal(newRunner.modelId, 'codex-b');

  const newTurns = ctx.turns.slice(turnsBefore);
  assert.equal(newTurns.length, 1);
  assert.equal(newTurns[0]!.harnessId, 'codex');
  assert.equal(newTurns[0]!.model, 'codex-b');
  assert.equal(newTurns[0]!.sessionId, result.runnerSessionId);
  assert.match(newTurns[0]!.prompt, /用户直接对话模式/);
  // New Runner inherits the Goal state summary / plan in its system prompt.
  assert.match(newTurns[0]!.systemAppend ?? '', /Direct Chat Plan/);
  // Goal status is still untouched.
  assert.equal(ctx.goalStore.getGoalDetail(goalId)!.status, 'paused');
});

test('harness-only PATCH adopts the new engine default model instead of a stale old model', async () => {
  const ctx = setup();
  const { goalId } = await createPausedGoal(ctx);

  const patch = await requestJson(ctx.app, `/api/goals/${goalId}`, 'PATCH', {
    runnerHarnessId: ctx.codexHarnessId,
  });
  assert.equal(patch.res.status, 200);
  const patched = patch.json.goal as Record<string, unknown>;
  assert.equal(patched.runnerHarnessId, ctx.codexHarnessId);
  assert.ok(
    patched.runnerModelId === 'codex-a' || patched.runnerModelId === 'codex-b',
    `expected a codex default model, got ${String(patched.runnerModelId)}`,
  );
});
