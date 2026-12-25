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

test('GET /api/goals/:goalId/report returns a minimal placeholder before the Agent writes a report', async () => {
  const ctx = setup();
  const goal = await ctx.service.createGoal(ctx.projectId, {
    title: '报告自动生成',
    objective: '验证未写报告前只返回占位说明',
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
  assert.equal(json.hasAgentReport, false);
  assert.equal(typeof json.path, 'string');
  assert.ok(String(json.path).endsWith(path.join('reports', 'report.md')));
  assert.match(String(json.markdown), /报告自动生成/);
  assert.match(String(json.markdown), /草稿/);
  assert.match(String(json.markdown), /暂无阶段进展报告/);
  assert.match(String(json.markdown), /「计划」/);
  // No fabricated phase/criteria checklist before the Agent writes a report.
  assert.doesNotMatch(String(json.markdown), /实现阶段/);
  assert.doesNotMatch(String(json.markdown), /构建通过/);
  assert.doesNotMatch(String(json.markdown), /## 阶段状态/);
  assert.doesNotMatch(String(json.markdown), /## 验收标准/);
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

test('POST /api/internal/mcp/goal/verify-criterion runs command, persists evidence, advances phase, and keeps placeholder report', async () => {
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
  assert.match(markdown, /暂无阶段进展报告/);
  // No fabricated checklist until the Agent writes a report via goal_write_report.
  assert.doesNotMatch(markdown, /## 阶段状态/);
  assert.doesNotMatch(markdown, /## 验收标准/);
  assert.doesNotMatch(markdown, /evidence\/c1\.log/);
  const reportResponse = await requestJson(ctx.app, `/api/goals/${goal.id}/report`);
  assert.equal(reportResponse.json.hasAgentReport, false);
  assert.deepEqual(reportResponse.json.assets, ['assets/timeline.png']);

  const missingCriterion = await requestJson(
    ctx.app,
    '/api/internal/mcp/goal/verify-criterion',
    'POST',
    { commanderSessionId, goalId: goal.id },
  );
  assert.equal(missingCriterion.res.status, 400);
});
test('GET /api/goals/:goalId/plan serves the complete synthesized plan blueprint and 404s when missing', async () => {
  const ctx = setup();
  const goal = await ctx.service.createGoal(ctx.projectId, {
    title: '计划读取',
    objective: '验证 plan.md 与路由都输出完整计划蓝图',
    nonGoals: ['不改动前端控制台'],
    assumptions: ['Node 22 可用'],
    // Deliberately short and without acceptance criteria: plan.md and the route
    // must still synthesize the structured contract into the full blueprint.
    planMd: '# Plan v1\n\n- 先做后端',
    phases: [
      { id: 'p1', title: '实现', objective: '完成后端实现', gateType: 'auto' },
      { id: 'p2', title: '验收', objective: '人工确认收口', gateType: 'manual' },
    ],
    criteria: [
      {
        id: 'c1',
        title: '构建通过',
        kind: 'command',
        command: 'pnpm build',
        phaseId: 'p1',
      },
      { id: 'c2', title: '人工确认', kind: 'manual', phaseId: 'p2' },
      { id: 'c3', title: '整体回归', kind: 'agent' },
    ],
  });

  // plan.md on disk is the complete synthesized blueprint, even when planMd is short.
  const planFile = path.join(ctx.goalsDir, ctx.projectId, goal.id, 'plan.md');
  assert.ok(fs.existsSync(planFile));
  const diskPlan = fs.readFileSync(planFile, 'utf8');
  for (const expected of [
    '验证 plan.md 与路由都输出完整计划蓝图',
    '不改动前端控制台',
    'Node 22 可用',
    '### P1. 实现',
    '### P2. 验收',
    '构建通过',
    'pnpm build',
    '人工确认',
    '整体回归',
    'Plan v1',
  ]) {
    assert.ok(diskPlan.includes(expected), `plan.md missing ${expected}`);
  }

  const fromFile = await requestJson(ctx.app, `/api/goals/${goal.id}/plan`);
  assert.equal(fromFile.res.status, 200);
  assert.equal(fromFile.json.goalId, goal.id);
  assert.equal(fromFile.json.planPath, planFile);
  const fromFilePlan = String(fromFile.json.planMd);
  for (const expected of [
    '验证 plan.md 与路由都输出完整计划蓝图',
    '不改动前端控制台',
    'Node 22 可用',
    '实现',
    '验收',
    '构建通过',
    'pnpm build',
    '人工确认',
    '整体回归',
    'Plan v1',
  ]) {
    assert.ok(fromFilePlan.includes(expected), `GET plan missing ${expected}`);
  }

  // Editing the plan keeps `plan.md` current without dropping the contract.
  await ctx.service.updateGoal(goal.id, { planMd: '# Plan v2\n\n- 改为先写测试' });
  const updated = await requestJson(ctx.app, `/api/goals/${goal.id}/plan`);
  assert.equal(updated.res.status, 200);
  assert.match(String(updated.json.planMd), /Plan v2/);
  assert.match(String(updated.json.planMd), /验证 plan\.md 与路由都输出完整计划蓝图/);
  assert.match(String(updated.json.planMd), /构建通过/);
  assert.match(String(updated.json.planMd), /整体回归/);

  // Without `plan.md` the route falls back to the stored `goal.planMd`.
  fs.rmSync(planFile, { force: true });
  const fallback = await requestJson(ctx.app, `/api/goals/${goal.id}/plan`);
  assert.equal(fallback.res.status, 200);
  assert.equal(fallback.json.planPath, null);
  assert.match(String(fallback.json.planMd), /Plan v2/);
  assert.match(String(fallback.json.planMd), /不改动前端控制台/);
  assert.match(String(fallback.json.planMd), /pnpm build/);

  const missing = await requestJson(ctx.app, '/api/goals/goal-missing/plan');
  assert.equal(missing.res.status, 404);
});

test('POST /api/internal/mcp/goal/write-report allows the project Commander, keeps runner scoping, rejects empty content, and survives later syncs', async () => {
  const ctx = setup();
  const commanderSessionId = makeCommander(ctx);
  const goal = await ctx.service.createGoal(ctx.projectId, {
    title: 'Agent 自写报告',
    objective: '验证自由格式报告落盘且不被模板覆盖',
    phases: [{ id: 'p1', title: '实现', objective: '', gateType: 'auto' }],
    criteria: [{ id: 'c1', title: '人工确认', kind: 'manual', phaseId: 'p1', required: true }],
  });
  const started = await ctx.service.startGoal(goal.id);
  const runnerId = started.runnerSessionId!;

  // The foreground Commander may write any Goal of its own project (takeover
  // flow), while a Goal Runner stays scoped to its own Goal.
  const otherGoal = await ctx.service.createGoal(ctx.projectId, {
    title: '另一目标',
    objective: '用于校验 Goal 级隔离',
  });
  const commanderWrite = await requestJson(ctx.app, '/api/internal/mcp/goal/write-report', 'POST', {
    commanderSessionId,
    goalId: otherGoal.id,
    content: '# Commander 接手后写的报告',
  });
  assert.equal(commanderWrite.res.status, 200);

  const forbidden = await requestJson(ctx.app, '/api/internal/mcp/goal/write-report', 'POST', {
    commanderSessionId: runnerId,
    goalId: otherGoal.id,
    content: '# 不该落盘',
  });
  assert.equal(forbidden.res.status, 403);
  assert.match(String(forbidden.json.error), /无权操作其他 Goal/);

  // Empty content is rejected by the shared schema.
  const empty = await requestJson(ctx.app, '/api/internal/mcp/goal/write-report', 'POST', {
    commanderSessionId: runnerId,
    goalId: goal.id,
    content: '   ',
  });
  assert.equal(empty.res.status, 400);

  // Before the Runner writes a report, the route exposes only the placeholder.
  const beforeWrite = await requestJson(ctx.app, `/api/goals/${goal.id}/report`);
  assert.equal(beforeWrite.res.status, 200);
  assert.equal(beforeWrite.json.hasAgentReport, false);
  assert.match(String(beforeWrite.json.markdown), /暂无阶段进展报告/);
  assert.doesNotMatch(String(beforeWrite.json.markdown), /人工确认/);

  const written = await requestJson(ctx.app, '/api/internal/mcp/goal/write-report', 'POST', {
    commanderSessionId: runnerId,
    goalId: goal.id,
    content: '# 交付报告\n\n- 由 Runner 手写，含**自定义**结构',
  });
  assert.equal(written.res.status, 200);
  assert.equal(written.json.ok, true);
  assert.ok(String(written.json.reportPath).endsWith(path.join('reports', 'report.md')));
  const reportFile = path.join(ctx.goalsDir, ctx.projectId, goal.id, 'reports', 'report.md');
  assert.equal(written.json.reportPath, reportFile);

  const read = await requestJson(ctx.app, `/api/goals/${goal.id}/report`);
  assert.equal(read.res.status, 200);
  assert.equal(read.json.hasAgentReport, true);
  assert.match(String(read.json.markdown), /由 Runner 手写/);

  // Any later ledger sync / criterion record must not replace the Agent report.
  await ctx.service.recordCriterionResultFromRunner(goal.id, { criterionId: 'c1', status: 'passed' });
  await ctx.service.completeGoalFromRunner(goal.id, '完成');
  assert.match(fs.readFileSync(reportFile, 'utf8'), /由 Runner 手写/);
  const afterSync = await requestJson(ctx.app, `/api/goals/${goal.id}/report`);
  assert.equal(afterSync.json.hasAgentReport, true);
  assert.match(String(afterSync.json.markdown), /由 Runner 手写/);
});

test('record-criterion accepts any criterion kind with summary and unblocks goal_complete', async () => {
  const ctx = setup();
  const goal = await ctx.service.createGoal(ctx.projectId, {
    title: '自由验收',
    objective: 'agent 类型验收项可直接登记结论',
    phases: [
      { id: 'p1', title: '阶段一', objective: '', gateType: 'auto' },
      { id: 'p2', title: '阶段二', objective: '', gateType: 'auto' },
    ],
    criteria: [
      { id: 'c_agent', title: '行为符合预期', kind: 'agent', phaseId: 'p1', required: true },
      { id: 'c_manual', title: '人工复核', kind: 'manual', phaseId: 'p2', required: false },
    ],
  });
  const started = await ctx.service.startGoal(goal.id);
  const runnerId = started.runnerSessionId!;

  const recorded = await requestJson(ctx.app, '/api/internal/mcp/goal/record-criterion', 'POST', {
    commanderSessionId: runnerId,
    goalId: goal.id,
    criterionId: 'c_agent',
    status: 'passed',
    summary: '接口返回结构与预期一致，日志无异常',
  });
  assert.equal(recorded.res.status, 200);
  const criterion = recorded.json.criterion as Record<string, unknown>;
  assert.equal(criterion.kind, 'agent');
  assert.equal(criterion.status, 'passed');
  assert.equal(criterion.summary, '接口返回结构与预期一致，日志无异常');
  const autoAdvanced = recorded.json.autoAdvanced as Record<string, unknown>;
  assert.equal(autoAdvanced.completedPhaseId, 'p1');
  assert.equal(autoAdvanced.nextPhaseId, 'p2');

  // The rationale is persisted on the criterion and carried by the ledger event payload.
  const stored = ctx.goalStore
    .getGoalDetail(goal.id)!
    .criteria.find((item) => item.id === 'c_agent');
  assert.equal(stored?.summary, '接口返回结构与预期一致，日志无异常');
  const verifiedEvent = ctx.goalStore
    .listGoalEvents(goal.id)
    .filter((event) => event.kind === 'criterion_verified')
    .at(-1)!;
  assert.equal(
    (verifiedEvent.payload as Record<string, unknown>).summary,
    '接口返回结构与预期一致，日志无异常',
  );

  const completed = await requestJson(ctx.app, '/api/internal/mcp/goal/complete', 'POST', {
    commanderSessionId: runnerId,
    goalId: goal.id,
    summary: '自由验收全部通过',
  });
  assert.equal(completed.res.status, 200);
  assert.equal(completed.json.ok, true);
  assert.equal(ctx.goalStore.getGoal(goal.id)?.status, 'merged');
});
