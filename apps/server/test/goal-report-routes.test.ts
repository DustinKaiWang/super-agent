import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Hono } from 'hono';
import { SuperAgentDb } from '../src/db.js';
import { Orchestrator } from '../src/orchestrator.js';
import { PromptComposer, createMemoryPromptTemplateStorage } from '../src/prompt-composer.js';
import { GoalFileStore } from '../src/goals/goal-files.js';
import { GoalStore } from '../src/goals/goal-store.js';
import { GoalService } from '../src/goals/goal-service.js';
import { createGoalRoutes } from '../src/goals/goal-routes.js';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function makeGitRepo(branch: string): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-goal-report-repo-'));
  git(repo, ['init', '-q']);
  git(repo, ['checkout', '-q', '-b', branch]);
  git(repo, ['config', 'user.email', 'test@example.com']);
  git(repo, ['config', 'user.name', 'Goal Report Test']);
  fs.writeFileSync(path.join(repo, 'README.md'), '# Goal Report Test\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  return repo;
}

interface TestContext {
  db: SuperAgentDb;
  projectId: string;
  repoPath: string;
  goalsDir: string;
  goalStore: GoalStore;
  goalFiles: GoalFileStore;
  service: GoalService;
  app: Hono;
}

function setup(): TestContext {
  const db = new SuperAgentDb(':memory:');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-goal-report-'));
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
    name: 'Goal Report Demo',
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
    harnessManager: {
      runTurn: () => string;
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
    broadcast: () => undefined,
  });
  const app = new Hono();
  app.route('/', createGoalRoutes({ db, goalStore, goalService: service }));

  return { db, projectId: project.id, repoPath, goalsDir, goalStore, goalFiles, service, app };
}

function makeCommander(ctx: TestContext): string {
  return ctx.db.createSession({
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
  }).id;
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

test('GET /api/goals/:goalId/report auto-generates report markdown and lists assets', async () => {
  const ctx = setup();
  const goal = await ctx.service.createGoal(ctx.projectId, {
    title: '报告自动生成',
    objective: '验证报告路由首次访问自动落盘',
    phases: [{ id: 'p1', title: '实现阶段', objective: '', gateType: 'auto' }],
    criteria: [{ id: 'c1', title: '构建通过', kind: 'manual', phaseId: 'p1' }],
  });
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  ctx.goalFiles.writeReportAsset(ctx.projectId, goal.id, 'flow.png', png);

  const reportFile = path.join(ctx.goalsDir, ctx.projectId, goal.id, 'reports', 'report.md');
  fs.rmSync(reportFile, { force: true });
  assert.equal(fs.existsSync(reportFile), false);

  const { res, json } = await requestJson(ctx.app, `/api/goals/${goal.id}/report`);
  assert.equal(res.status, 200);
  assert.equal(json.goalId, goal.id);
  assert.equal(json.title, '报告自动生成');
  assert.equal(json.status, 'draft');
  assert.equal(typeof json.path, 'string');
  assert.ok(String(json.path).endsWith(path.join('reports', 'report.md')));
  assert.match(String(json.markdown), /报告自动生成/);
  assert.match(String(json.markdown), /实现阶段/);
  assert.deepEqual(json.assets, ['assets/flow.png']);
  assert.ok(Number.isFinite(Date.parse(String(json.updatedAt))));
  assert.equal(fs.existsSync(reportFile), true);

  const missing = await requestJson(ctx.app, '/api/goals/goal-missing/report');
  assert.equal(missing.res.status, 404);
});

test('GET /api/goals/:goalId/report/asset serves images and blocks path traversal', async () => {
  const ctx = setup();
  const goal = await ctx.service.createGoal(ctx.projectId, {
    title: '报告资源访问',
    objective: '验证图片 MIME 与路径穿越拦截',
  });
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
  ctx.goalFiles.writeReportAsset(ctx.projectId, goal.id, 'shot.png', png);

  const ok = await ctx.app.request(
    `/api/goals/${goal.id}/report/asset?path=${encodeURIComponent('assets/shot.png')}`,
  );
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('content-type'), 'image/png');
  assert.equal(ok.headers.get('cache-control'), 'private, max-age=60');
  assert.equal(ok.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await ok.arrayBuffer()), png);

  const traversal = await ctx.app.request(
    `/api/goals/${goal.id}/report/asset?path=${encodeURIComponent('../report.md')}`,
  );
  assert.equal(traversal.status, 404);

  const nestedTraversal = await ctx.app.request(
    `/api/goals/${goal.id}/report/asset?path=${encodeURIComponent('assets/../../report.md')}`,
  );
  assert.equal(nestedTraversal.status, 404);

  const missingParam = await ctx.app.request(`/api/goals/${goal.id}/report/asset`);
  assert.equal(missingParam.status, 400);
});

test('internal MCP goal list and report routes honor auth, goalId lookup, and latest-history fallback', async () => {
  const ctx = setup();
  const commanderSessionId = makeCommander(ctx);
  const first = await ctx.service.createGoal(ctx.projectId, {
    title: '历史目标一',
    objective: '第一条历史目标',
    phases: [{ id: 'g1-p1', title: '阶段一', objective: '', gateType: 'auto' }],
    criteria: [{ id: 'g1-c1', title: '人工核验', kind: 'manual', phaseId: 'g1-p1' }],
  });
  await ctx.service.controlGoal(first.id, { action: 'abort', note: 'done' });
  await new Promise((resolve) => setTimeout(resolve, 15));
  const second = await ctx.service.createGoal(ctx.projectId, {
    title: '历史目标二',
    objective: '第二条历史目标',
    phases: [
      { id: 'g2-p1', title: '阶段一', objective: '', gateType: 'auto' },
      { id: 'g2-p2', title: '阶段二', objective: '', gateType: 'auto' },
    ],
    criteria: [{ id: 'g2-c1', title: '人工核验', kind: 'manual', phaseId: 'g2-p1' }],
  });
  await ctx.service.controlGoal(second.id, { action: 'abort', note: 'done' });

  const explicit = await requestJson(
    ctx.app,
    `/api/internal/mcp/goal/report?commanderSessionId=${commanderSessionId}&goalId=${first.id}`,
  );
  assert.equal(explicit.res.status, 200);
  assert.equal(explicit.json.goalId, first.id);
  assert.equal(explicit.json.title, '历史目标一');
  assert.match(String(explicit.json.markdown), /历史目标一/);

  const fallback = await requestJson(
    ctx.app,
    `/api/internal/mcp/goal/report?commanderSessionId=${commanderSessionId}`,
  );
  assert.equal(fallback.res.status, 200);
  assert.equal(fallback.json.goalId, second.id);
  assert.equal(fallback.json.title, '历史目标二');

  const list = await requestJson(
    ctx.app,
    `/api/internal/mcp/goal/list?commanderSessionId=${commanderSessionId}`,
  );
  assert.equal(list.res.status, 200);
  assert.equal(list.json.projectId, ctx.projectId);
  const goals = list.json.goals as Array<Record<string, unknown>>;
  assert.equal(goals.length, 2);
  assert.deepEqual(
    goals.map((goal) => goal.id),
    [second.id, first.id],
  );
  assert.equal(goals[0].title, '历史目标二');
  assert.equal(goals[0].objective, '第二条历史目标');
  assert.equal(goals[0].phasesCount, 2);
  assert.equal(goals[0].donePhasesCount, 0);
  assert.equal(goals[0].criteriaCount, 1);
  assert.equal(goals[0].passedCriteriaCount, 0);
  assert.equal(goals[0].currentPhaseTitle, '阶段一');
  assert.equal(typeof goals[0].reportPath, 'string');
  assert.ok(String(goals[0].reportPath).endsWith(path.join('reports', 'report.md')));
  assert.equal(goals[0].finishedAt, null);

  const activeDraft = await ctx.service.createGoal(ctx.projectId, {
    title: '活跃草稿目标',
    objective: '用于验证 includeActive 过滤',
  });
  const withActive = await requestJson(
    ctx.app,
    `/api/internal/mcp/goal/list?commanderSessionId=${commanderSessionId}&limit=10`,
  );
  assert.equal((withActive.json.goals as unknown[]).length, 3);
  const withoutActive = await requestJson(
    ctx.app,
    `/api/internal/mcp/goal/list?commanderSessionId=${commanderSessionId}&includeActive=false`,
  );
  assert.equal((withoutActive.json.goals as unknown[]).length, 2);
  assert.ok(!(withoutActive.json.goals as Array<Record<string, unknown>>).some((goal) => goal.id === activeDraft.id));

  const unauthorized = await requestJson(ctx.app, '/api/internal/mcp/goal/list?commanderSessionId=');
  assert.equal(unauthorized.res.status, 400);
});

test('POST /api/internal/mcp/goal/verify-criterion runs command, persists evidence, advances phase, and refreshes report.md', async () => {
  const ctx = setup();
  const commanderSessionId = makeCommander(ctx);
  const goal = await ctx.service.createGoal(ctx.projectId, {
    title: '命令直跑验收',
    objective: '验证内部 MCP 验收路由端到端闭环',
    phases: [
      { id: 'p1', title: '阶段一', objective: '', gateType: 'auto' },
      { id: 'p2', title: '阶段二', objective: '', gateType: 'auto' },
    ],
    criteria: [
      {
        id: 'c1',
        title: '输出 ok',
        kind: 'command',
        command: "node -e \"console.log('ok')\"",
        phaseId: 'p1',
        required: true,
      },
      { id: 'c2', title: '阶段二核验', kind: 'manual', phaseId: 'p2', required: true },
    ],
  });
  await ctx.service.startGoal(goal.id);
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  ctx.goalFiles.writeReportAsset(ctx.projectId, goal.id, 'timeline.png', png);

  const { res, json } = await requestJson(
    ctx.app,
    '/api/internal/mcp/goal/verify-criterion',
    'POST',
    { commanderSessionId, goalId: goal.id, criterionId: 'c1' },
  );
  assert.equal(res.status, 200);
  assert.equal(json.exitCode, 0);
  assert.equal(json.status, 'passed');
  assert.equal(json.evidencePath, 'evidence/c1.log');
  assert.match(String(json.lastOutputExcerpt), /ok/);
  assert.equal((json.criterion as Record<string, unknown>).status, 'passed');
  const autoAdvanced = json.autoAdvanced as Record<string, unknown>;
  assert.equal(autoAdvanced.completedPhaseId, 'p1');
  assert.equal(autoAdvanced.nextPhaseId, 'p2');
  const goalJson = json.goal as { phases: Array<{ id: string; status: string }> };
  assert.equal(goalJson.phases.find((phase) => phase.id === 'p1')?.status, 'done');
  assert.equal(goalJson.phases.find((phase) => phase.id === 'p2')?.status, 'running');

  const evidencePath = path.join(ctx.goalsDir, ctx.projectId, goal.id, 'evidence', 'c1.log');
  assert.ok(fs.existsSync(evidencePath));
  assert.match(fs.readFileSync(evidencePath, 'utf8'), /ok/);

  const reportPath = path.join(ctx.goalsDir, ctx.projectId, goal.id, 'reports', 'report.md');
  assert.ok(fs.existsSync(reportPath));
  const markdown = fs.readFileSync(reportPath, 'utf8');
  assert.match(markdown, /命令直跑验收/);
  assert.match(markdown, /evidence\/c1\.log/);
  assert.match(markdown, /assets\/timeline\.png/);

  const missingCriterion = await requestJson(
    ctx.app,
    '/api/internal/mcp/goal/verify-criterion',
    'POST',
    { commanderSessionId, goalId: goal.id },
  );
  assert.equal(missingCriterion.res.status, 400);
});