import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Hono } from 'hono';
import type { WsServerMessage } from '@super-agent/protocol';
import { SuperAgentDb } from '../db.js';
import { Orchestrator } from '../orchestrator.js';
import { PromptComposer, createMemoryPromptTemplateStorage } from '../prompt-composer.js';
import { GoalFileStore } from './goal-files.js';
import { GoalService } from './goal-service.js';
import { GoalStore } from './goal-store.js';
import { createGoalRoutes } from './goal-routes.js';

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
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-goal-draft-repo-'));
  git(repo, ['init', '-q']);
  git(repo, ['checkout', '-q', '-b', branch]);
  git(repo, ['config', 'user.email', 'test@example.com']);
  git(repo, ['config', 'user.name', 'Goal Draft Test']);
  fs.writeFileSync(path.join(repo, 'README.md'), '# Goal Draft Repo\n');
  fs.writeFileSync(
    path.join(repo, 'package.json'),
    JSON.stringify({ name: 'goal-draft-repo', scripts: { build: 'node -e "process.exit(0)"' } }),
  );
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  return repo;
}

interface TestContext {
  db: SuperAgentDb;
  projectId: string;
  goalsDir: string;
  goalStore: GoalStore;
  service: GoalService;
  broadcasts: WsServerMessage[];
  commanderSessionId: string;
  app: Hono;
}

function setup(branch = 'dev'): TestContext {
  const db = new SuperAgentDb(':memory:');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-goal-draft-'));
  const repoPath = makeGitRepo(branch);
  const worktreesRoot = path.join(root, 'worktrees');
  const goalsDir = path.join(root, 'goals');
  const harness = db.createHarness({ adapterId: 'claude-code', name: 'Claude', mode: 'cli' });
  db.addCustomModel({ harnessId: harness.id, id: 'test-model', name: 'Test Model', enabled: true });
  const project = db.createProject({
    name: 'Goal Draft Demo',
    repoPath,
    defaultBranch: branch,
    commanderHarnessId: harness.id,
    commanderModelId: 'test-model',
  });

  const broadcasts: WsServerMessage[] = [];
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
    harnessManager: {
      runTurn: (input: { sessionId: string; prompt: string }) => string;
      cancelSession: () => void;
    };
  };
  internals.harnessManager.runTurn = () => 'stub_req';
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

  const commanderSessionId = db.createSession({
    projectId: project.id,
    role: 'commander',
    title: 'Commander',
    nodeId: 'local-test',
    harnessId: harness.id,
    modelId: 'test-model',
    branch,
    baseBranch: branch,
    worktreePath: repoPath,
    permissionLevel: 'workspace-auto',
    status: 'idle',
  }).id;

  const app = new Hono();
  app.route(
    '/',
    createGoalRoutes({ db, goalStore, goalService: service }),
  );

  return {
    db,
    projectId: project.id,
    goalsDir,
    goalStore,
    service,
    broadcasts,
    commanderSessionId,
    app,
  };
}

async function requestJson(
  app: Hono,
  route: string,
  method: string,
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

type GoalDetailLike = {
  id: string;
  title: string;
  objective: string;
  planMd: string;
  status: string;
  phases: Array<{ id: string; seq: number; title: string; status: string }>;
  criteria: Array<{ id: string; title: string; phaseId: string | null }>;
};

function draftCall(ctx: TestContext, overrides: Record<string, unknown> = {}) {
  return requestJson(ctx.app, '/api/internal/mcp/goal/draft', 'POST', {
    commanderSessionId: ctx.commanderSessionId,
    projectId: ctx.projectId,
    prompt: '为项目补充健康检查接口并确保测试通过',
    ...overrides,
  });
}

/* ============================================================
   1. FIRST DRAFT PERSISTS + BROADCASTS + getActiveGoal + phaseId BINDING
   ============================================================ */

test('goal_draft persists a draft Goal, broadcasts goal.updated, and binds criteria via phaseSeq', async () => {
  const ctx = setup();
  const before = ctx.broadcasts.filter((m) => m.type === 'goal.updated').length;
  assert.equal(ctx.goalStore.getActiveGoal(ctx.projectId), null);

  const res = await draftCall(ctx, {
    title: '健康检查接口',
    objective: '新增 /health 接口并通过验收',
    phases: [
      { title: '调研', objective: '梳理现状', gateType: 'auto' },
      { title: '实现', objective: '完成改动', gateType: 'auto' },
    ],
    criteria: [
      {
        title: '构建通过',
        kind: 'command',
        command: 'node -e "process.exit(0)"',
        phaseSeq: 1,
        required: true,
      },
      { title: '人工验收', kind: 'manual', phaseSeq: 2, required: true },
    ],
  });
  assert.equal(res.res.status, 200);

  const goal = res.json.goal as GoalDetailLike;
  assert.ok(goal?.id, 'goal_draft must return the persisted Goal');
  assert.equal(goal.status, 'draft');
  assert.equal(goal.title, '健康检查接口');
  assert.equal(goal.phases.length, 2);
  assert.equal(goal.criteria.length, 2);
  // phaseSeq (1-based ordinal) must resolve against the freshly created phases.
  assert.equal(goal.criteria[0].phaseId, goal.phases[0].id);
  assert.equal(goal.criteria[1].phaseId, goal.phases[1].id);

  // Persisted and visible as the project's active Goal (draft counts as active).
  const active = ctx.goalStore.getActiveGoal(ctx.projectId);
  assert.equal(active?.id, goal.id);
  assert.equal(active?.status, 'draft');
  assert.equal(ctx.goalStore.getGoalDetail(goal.id)?.phases.length, 2);

  // Draft response still carries the normalized blueprint for the caller.
  const draft = res.json.draft as { title: string; phases: unknown[]; criteria: unknown[] };
  assert.equal(draft.title, '健康检查接口');
  assert.equal(draft.phases.length, 2);

  // Real-time push so the floating card renders without a manual refresh.
  const after = ctx.broadcasts.filter((m) => m.type === 'goal.updated');
  assert.ok(after.length > before, 'goal_draft must broadcast goal.updated');
  const last = after[after.length - 1] as { goal?: { id: string } };
  assert.equal(last.goal?.id, goal.id);

  // Internal MCP state endpoint sees the draft Goal immediately.
  const state = await requestJson(
    ctx.app,
    `/api/internal/mcp/goal/state?commanderSessionId=${encodeURIComponent(ctx.commanderSessionId)}`,
    'GET',
  );
  assert.equal(state.res.status, 200);
  assert.equal((state.json.goal as { id: string }).id, goal.id);

  // Goal files (plan + ledger) were synced for the draft Goal.
  const ledger = path.join(ctx.goalsDir, ctx.projectId, goal.id, 'ledger.md');
  assert.ok(fs.existsSync(ledger), 'ledger.md should be synced for the draft Goal');
});

/* ============================================================
   2. SECOND CALL UPDATES THE DRAFT GOAL IN PLACE (NO DUPLICATES)
   ============================================================ */

test('goal_draft updates an existing draft Goal in place without duplicating phases/criteria', async () => {
  const ctx = setup();
  const first = await draftCall(ctx, {
    title: '第一版草稿',
    objective: '第一次目标',
    phases: [
      { title: '调研', objective: '', gateType: 'auto' },
      { title: '实现', objective: '', gateType: 'auto' },
    ],
    criteria: [
      { title: '构建通过', kind: 'command', command: 'node -e "process.exit(0)"', phaseSeq: 1 },
      { title: '人工验收', kind: 'manual', phaseSeq: 2 },
    ],
  });
  const goalId = (first.json.goal as GoalDetailLike).id;

  const second = await draftCall(ctx, {
    title: '第二版草稿',
    objective: '第二次目标',
    planMd: '# Plan v2',
    phases: [
      { title: '调研', objective: '', gateType: 'auto' },
      { title: '实现', objective: '', gateType: 'auto' },
      { title: '收口', objective: '', gateType: 'manual' },
    ],
    criteria: [
      { title: '类型检查通过', kind: 'command', command: 'node -e "process.exit(0)"', phaseSeq: 3 },
      { title: '人工验收', kind: 'manual', phaseSeq: 2 },
    ],
  });
  assert.equal(second.res.status, 200);
  const updated = second.json.goal as GoalDetailLike;
  assert.equal(updated.id, goalId, 'must reuse the existing draft Goal id');
  assert.equal(updated.title, '第二版草稿');
  assert.equal(updated.objective, '第二次目标');
  assert.equal(updated.planMd, '# Plan v2');
  assert.equal(updated.phases.length, 3);
  assert.equal(updated.criteria.length, 2);
  assert.equal(updated.criteria[0].title, '类型检查通过');
  assert.equal(updated.criteria[0].phaseId, updated.phases[2].id);
  assert.equal(updated.criteria[1].phaseId, updated.phases[1].id);

  // Ordinal phase ids are preserved so UI references stay stable.
  const firstPhases = (first.json.goal as GoalDetailLike).phases;
  assert.equal(updated.phases[0].id, firstPhases[0].id);
  assert.equal(updated.phases[1].id, firstPhases[1].id);

  // Single Goal only, no duplicated rows in the store.
  assert.equal(ctx.goalStore.listGoals(ctx.projectId).length, 1);
  const detail = ctx.goalStore.getGoalDetail(goalId)!;
  assert.equal(detail.phases.length, 3);
  assert.equal(detail.criteria.length, 2);
});

/* ============================================================
   3. NON-DRAFT ACTIVE GOAL BLOCKS RE-DRAFTING WITH 409
   ============================================================ */

test('goal_draft rejects with 409 active_goal_exists when another active Goal is not a draft', async () => {
  const ctx = setup();
  const first = await draftCall(ctx, { title: '进行中的任务', objective: '跑起来' });
  const goalId = (first.json.goal as GoalDetailLike).id;
  ctx.goalStore.updateGoal(goalId, { status: 'running' });

  const blocked = await draftCall(ctx, { title: '新任务', objective: '想重新起草' });
  assert.equal(blocked.res.status, 409);
  assert.ok(String(blocked.json.error).includes('进行中的长程任务'));
  assert.equal(blocked.json.code, 'active_goal_exists');

  // The running Goal is untouched.
  const detail = ctx.goalStore.getGoalDetail(goalId)!;
  assert.equal(detail.status, 'running');
  assert.equal(detail.title, '进行中的任务');
});

/* ============================================================
   4. STARTING A PERSISTED DRAFT VIA controlGoal('start')
   ============================================================ */

test('a persisted draft Goal can be started through /api/goals/:id/control action=start', async () => {
  const ctx = setup();
  const drafted = await draftCall(ctx, {
    title: '健康检查接口',
    objective: '新增 /health 接口并通过验收',
    phases: [{ title: '实现', objective: '写接口', gateType: 'auto' }],
    criteria: [
      {
        title: '构建通过',
        kind: 'command',
        command: 'node -e "process.exit(0)"',
        phaseSeq: 1,
        required: true,
      },
    ],
  });
  const goal = drafted.json.goal as GoalDetailLike;
  assert.equal(goal.status, 'draft');

  const start = await requestJson(ctx.app, `/api/goals/${goal.id}/control`, 'POST', {
    action: 'start',
  });
  assert.equal(start.res.status, 200);
  const started = start.json.goal as {
    status: string;
    runnerSessionId: string;
    integrationWorktreePath: string;
    phases: Array<{ status: string }>;
  };
  assert.equal(started.status, 'running');
  assert.ok(started.runnerSessionId);
  assert.ok(fs.existsSync(started.integrationWorktreePath));
  assert.ok(started.phases.some((phase) => phase.status === 'running'));

  // Once running, a new draft is rejected with 409 instead of clobbering it.
  const again = await draftCall(ctx, { title: '另一个任务', objective: '重叠起草' });
  assert.equal(again.res.status, 409);
  assert.equal(again.json.code, 'active_goal_exists');
});
