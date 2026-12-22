import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Hono } from 'hono';
import { SuperAgentDb } from '../db.js';
import { Orchestrator } from '../orchestrator.js';
import { PromptComposer, createMemoryPromptTemplateStorage } from '../prompt-composer.js';
import { GoalFileStore } from './goal-files.js';
import { GoalStore } from './goal-store.js';
import { GoalService } from './goal-service.js';
import { createGoalRoutes } from './goal-routes.js';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function makeGitRepo(branch: string): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-goal-routes-repo-'));
  git(repo, ['init', '-q']);
  git(repo, ['checkout', '-q', '-b', branch]);
  git(repo, ['config', 'user.email', 'test@example.com']);
  git(repo, ['config', 'user.name', 'Goal Routes Test']);
  fs.writeFileSync(path.join(repo, 'README.md'), '# Goal Routes Test\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  return repo;
}

interface TestContext {
  db: SuperAgentDb;
  projectId: string;
  repoPath: string;
  goalStore: GoalStore;
  goalFiles: GoalFileStore;
  service: GoalService;
  app: Hono;
}

function setup(): TestContext {
  const db = new SuperAgentDb(':memory:');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-goal-routes-'));
  const repoPath = makeGitRepo('dev');
  const worktreesRoot = path.join(root, 'worktrees');
  const goalsDir = path.join(root, 'goals');
  const harness = db.createHarness({ adapterId: 'claude-code', name: 'Claude', mode: 'cli' });
  db.addCustomModel({
    harnessId: harness.id,
    id: 'test-model',
    name: 'Test Model',
    enabled: true,
  });
  const project = db.createProject({
    name: 'Goal Routes Demo',
    repoPath,
    defaultBranch: 'dev',
    commanderHarnessId: harness.id,
    commanderModelId: 'test-model',
  });

  const composer = new PromptComposer(createMemoryPromptTemplateStorage());
  const goalStore = new GoalStore(db.getRawDb());
  const goalFiles = new GoalFileStore(goalsDir);
  const orchestrator = new Orchestrator({
    db,
    harnessesRoot: path.join(root, 'harnesses'),
    uploadsDir: path.join(root, 'uploads'),
    worktreesRoot,
    apiBaseUrl: 'http://127.0.0.1:1',
    broadcast: () => undefined,
    promptComposer: composer,
    goalStore,
  });
  const internals = orchestrator as unknown as {
    harnessManager: { runTurn: () => string; cancelSession: () => void };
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
    uploadsDir: path.join(root, 'uploads'),
    broadcast: () => undefined,
  });
  const app = new Hono();
  app.route('/', createGoalRoutes({ db, goalStore, goalService: service }));

  return { db, projectId: project.id, repoPath, goalStore, goalFiles, service, app };
}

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

let goalSeq = 0;

async function makeGoal(ctx: TestContext, title: string): Promise<{ id: string }> {
  const n = ++goalSeq;
  return ctx.service.createGoal(ctx.projectId, {
    title,
    objective: `验证 ${title}`,
    // Phase ids are globally unique rows, so every Goal needs its own ids.
    phases: [{ id: `p${n}`, title: '阶段一', objective: '', gateType: 'auto' }],
  });
}

test('GET /api/projects/:projectId/goals returns activeGoals for parallel active Goals', async () => {
  const ctx = setup();
  const first = await makeGoal(ctx, '并行目标一');
  const second = await makeGoal(ctx, '并行目标二');

  const { res, json } = await requestJson(ctx.app, `/api/projects/${ctx.projectId}/goals`);
  assert.equal(res.status, 200);
  const activeGoals = json.activeGoals as Array<{ id: string; status: string }>;
  assert.ok(Array.isArray(activeGoals), 'activeGoals must be an array');
  assert.equal(activeGoals.length, 2);
  const ids = activeGoals.map((g) => g.id).sort();
  assert.deepEqual(ids, [first.id, second.id].sort());
  for (const g of activeGoals) assert.equal(g.status, 'draft');
  // `activeGoal` stays as the backwards-compatible single-Goal field.
  const legacy = json.activeGoal as { id: string } | null;
  assert.ok(legacy && ids.includes(legacy.id));
});

test('GET /api/goals/:goalId/transcript returns goalId, currentRunnerSessionId and sessions', async () => {
  const ctx = setup();
  const goal = await makeGoal(ctx, '会话记录');
  await ctx.service.startGoal(goal.id);

  const { res, json } = await requestJson(ctx.app, `/api/goals/${goal.id}/transcript`);
  assert.equal(res.status, 200);
  assert.equal(json.goalId, goal.id);
  assert.ok('currentRunnerSessionId' in json, 'currentRunnerSessionId key must be present');
  assert.ok(Array.isArray(json.sessions), 'sessions must be an array');

  const missing = await requestJson(ctx.app, '/api/goals/goal-missing/transcript');
  assert.equal(missing.res.status, 404);
});

test('POST /api/goals/:goalId/messages records the note without delivering while paused', async () => {
  const ctx = setup();
  const goal = await makeGoal(ctx, '暂停态消息');
  await ctx.service.startGoal(goal.id);
  const paused = await ctx.service.controlGoal(goal.id, {
    action: 'pause',
    note: '等待外部依赖',
  });
  assert.equal(paused.status, 'paused');

  const { res, json } = await requestJson(
    ctx.app,
    `/api/goals/${goal.id}/messages`,
    'POST',
    { text: '记一下这条参考', resume: false },
  );
  assert.equal(res.status, 200);
  assert.equal(json.ok, true);
  assert.equal(json.noteRecorded, true);
  assert.equal(json.delivered, false);
  assert.equal(ctx.goalStore.getGoal(goal.id)?.status, 'paused');

  const empty = await requestJson(ctx.app, `/api/goals/${goal.id}/messages`, 'POST', {
    text: '   ',
    resume: false,
  });
  assert.equal(empty.res.status, 400);
});

test('GET /api/goals/:goalId/artifact serves whitelisted files and blocks traversal/unknown types', async () => {
  const ctx = setup();
  const goal = await makeGoal(ctx, '资源预览');

  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
  fs.writeFileSync(path.join(ctx.repoPath, 'shot.png'), png);
  fs.writeFileSync(path.join(ctx.repoPath, 'viewer.html'), '<h1>hello</h1>');
  fs.writeFileSync(path.join(ctx.repoPath, 'secret.ts'), 'export const a = 1;\n');

  const pngRes = await ctx.app.request(
    `/api/goals/${goal.id}/artifact?path=${encodeURIComponent('shot.png')}`,
  );
  assert.equal(pngRes.status, 200);
  assert.equal(pngRes.headers.get('content-type'), 'image/png');
  assert.equal(pngRes.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await pngRes.arrayBuffer()), png);

  const htmlRes = await ctx.app.request(
    `/api/goals/${goal.id}/artifact?path=${encodeURIComponent('viewer.html')}`,
  );
  assert.equal(htmlRes.status, 200);
  assert.equal(htmlRes.headers.get('x-content-type-options'), 'nosniff');
  const csp = htmlRes.headers.get('content-security-policy') ?? '';
  assert.match(csp, /sandbox allow-scripts/);
  assert.doesNotMatch(csp, /allow-same-origin/);

  const traversal = await ctx.app.request(
    `/api/goals/${goal.id}/artifact?path=${encodeURIComponent('../../etc/passwd')}`,
  );
  assert.equal(traversal.status, 403);

  const unknownType = await ctx.app.request(
    `/api/goals/${goal.id}/artifact?path=${encodeURIComponent('secret.ts')}`,
  );
  assert.equal(unknownType.status, 403);
});
