import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import {
  buildGoalStateToolPayload,
  executeMcpToolCall,
  getToolsForMcpRole,
  summarizeGoalOperators,
  type McpBridgeConfig,
  type McpBridgeRole,
} from '../src/mcp-bridge.js';

const PLAN_MD = '# Goal Plan\n\n- 步骤一：落地轻量状态视图\n- 步骤二：暴露活跃 Operator 列表\n';

interface GoalStateMockOptions {
  goal: Record<string, unknown> | null;
  sessions?: unknown[];
  projectId?: string;
}

async function startGoalStateMock(options: GoalStateMockOptions): Promise<{
  apiUrl: string;
  requests: Array<{ pathname: string }>;
  close: () => Promise<void>;
}> {
  const requests: Array<{ pathname: string }> = [];
  const server = http.createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      requests.push({ pathname: url.pathname });
      response.writeHead(200, { 'Content-Type': 'application/json' });
      if (url.pathname.endsWith('/sessions')) {
        response.end(JSON.stringify({ sessions: options.sessions ?? [] }));
        return;
      }
      response.end(
        JSON.stringify({
          goal: options.goal,
          projectId: options.projectId ?? 'proj-1',
        }),
      );
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const address = server.address() as AddressInfo | null;
  if (!address) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw new Error('Mock control plane failed to bind');
  }

  return {
    apiUrl: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function goalDetail(planMd = PLAN_MD): Record<string, unknown> {
  return {
    id: 'goal-1',
    projectId: 'proj-1',
    title: 'Lightweight goal state',
    status: 'running',
    objective: 'Expose live operators in goal state tools',
    planMd,
    phases: [{ id: 'phase-1', title: 'Implement', status: 'running' }],
    todos: [],
    criteria: [],
    usageSummary: { dispatchCount: 2 },
  };
}

function operatorSession(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    id: 'op-x',
    projectId: 'proj-1',
    goalId: 'goal-1',
    role: 'operator',
    title: 'Operator',
    status: 'done',
    nodeId: 'node-1',
    harnessId: 'harness-1',
    modelId: 'model-1',
    branch: 'op/branch',
    updatedAt: '2024-01-01T00:00:00.000Z',
    summary: 'did something',
    ...overrides,
  };
}

function parsePayload(result: { content: Array<{ text: string }> }): Record<string, unknown> {
  return JSON.parse(result.content[0].text) as Record<string, unknown>;
}

for (const role of ['commander', 'goal_runner'] as McpBridgeRole[]) {
  const toolName = role === 'commander' ? 'goal_get_active' : 'goal_get_state';

  test(`${toolName} omits planMd by default and returns it with includePlan: true (${role})`, async (context) => {
    const mock = await startGoalStateMock({ goal: goalDetail() });
    context.after(() => mock.close());
    const config: McpBridgeConfig = {
      apiUrl: mock.apiUrl,
      projectId: 'proj-1',
      commanderSessionId: 'cmd-session-1',
      role,
    };

    const lightweight = parsePayload(await executeMcpToolCall(config, toolName, {}));
    assert.equal(lightweight.planIncluded, false, 'planMd must be omitted by default');
    assert.equal(lightweight.planChars, PLAN_MD.length, 'planChars must report the planMd size');
    assert.equal(typeof lightweight.planNote, 'string');
    const lightGoal = lightweight.goal as Record<string, unknown>;
    assert.ok(lightGoal, 'goal detail must still be present');
    assert.equal(lightGoal.title, 'Lightweight goal state');
    assert.ok(
      !Object.prototype.hasOwnProperty.call(lightGoal, 'planMd'),
      'lightweight payload must not carry planMd',
    );
    assert.ok(
      !JSON.stringify(lightweight).includes('步骤一'),
      'lightweight payload must not leak the plan body anywhere',
    );
    assert.deepEqual(lightweight.operators, []);
    assert.deepEqual(lightweight.operatorCounts, { total: 0, running: 0, done: 0, failed: 0 });

    const withPlan = parsePayload(await executeMcpToolCall(config, toolName, { includePlan: true }));
    assert.equal(withPlan.planIncluded, true);
    assert.equal(withPlan.planChars, PLAN_MD.length);
    assert.equal((withPlan.goal as Record<string, unknown>).planMd, PLAN_MD);
    assert.equal(
      Object.prototype.hasOwnProperty.call(withPlan, 'planNote'),
      false,
      'planNote is only for the lightweight payload',
    );
  });
}

test('goal state tools embed live operators sorted by activity and scoped to the goal', async (context) => {
  const longSummary = `  ${'Operator progress line. '.repeat(20)}  `;
  const sessions = [
    operatorSession({
      id: 'op-done-new',
      status: 'done',
      updatedAt: '2024-03-04T00:00:00.000Z',
      summary: 'latest finished operator',
    }),
    operatorSession({
      id: 'op-done-old',
      status: 'done',
      updatedAt: '2024-03-01T00:00:00.000Z',
      summary: 'older finished operator',
    }),
    operatorSession({
      id: 'op-failed',
      status: 'failed',
      updatedAt: '2024-03-05T00:00:00.000Z',
    }),
    operatorSession({
      id: 'op-running',
      status: 'running',
      updatedAt: '2024-01-01T00:00:00.000Z',
      title: 'Running operator',
      branch: 'op/running',
      nodeId: 'node-9',
      harnessId: 'harness-9',
      modelId: 'model-9',
      summary: longSummary,
    }),
    operatorSession({
      id: 'op-queued',
      status: 'queued',
      updatedAt: '2024-02-01T00:00:00.000Z',
    }),
    // Must be filtered out: other Goal, and non-operator roles.
    operatorSession({ id: 'op-other-goal', goalId: 'goal-2', status: 'running' }),
    operatorSession({ id: 'runner', role: 'goal_runner', status: 'running' }),
    operatorSession({ id: 'cmd', role: 'commander', goalId: null, status: 'running' }),
  ];

  const mock = await startGoalStateMock({ goal: goalDetail(), sessions });
  context.after(() => mock.close());
  const config: McpBridgeConfig = {
    apiUrl: mock.apiUrl,
    projectId: 'proj-1',
    commanderSessionId: 'cmd-session-1',
    role: 'goal_runner',
  };

  const payload = parsePayload(await executeMcpToolCall(config, 'goal_get_state', {}));
  const operators = payload.operators as Array<Record<string, unknown>>;
  assert.deepEqual(
    operators.map((item) => item.id),
    ['op-running', 'op-queued', 'op-failed', 'op-done-new', 'op-done-old'],
    'running first, then queued/waiting_approval, then newest updatedAt first',
  );
  assert.ok(
    !operators.some((item) => item.id === 'op-other-goal' || item.id === 'runner' || item.id === 'cmd'),
    'operators must be limited to role=operator sessions of this goal',
  );
  assert.ok(
    mock.requests.some((item) => item.pathname === '/api/projects/proj-1/sessions'),
    'goal state tools must look up the project session list',
  );

  const running = operators[0];
  assert.equal(running.title, 'Running operator');
  assert.equal(running.status, 'running');
  assert.equal(running.nodeId, 'node-9');
  assert.equal(running.harnessId, 'harness-9');
  assert.equal(running.modelId, 'model-9');
  assert.equal(running.branch, 'op/running');
  const summary = running.summary as string;
  assert.ok(summary.length <= 160, `summary must be bounded, got ${summary.length} chars`);
  assert.ok(summary.endsWith('…'), 'truncated summary must end with an ellipsis');
  assert.ok(!summary.includes('\n'), 'summary must be collapsed into one line');

  assert.deepEqual(payload.operatorCounts, { total: 5, running: 1, done: 2, failed: 1 });
});

test('summarizeGoalOperators caps the inline list to 20 operators with total counts intact', () => {
  const sessions = Array.from({ length: 25 }, (_, index) =>
    operatorSession({
      id: `op-${index}`,
      status: index === 24 ? 'running' : 'done',
      updatedAt: `2024-01-${String(index + 1).padStart(2, '0')}T00:00:00.000Z`,
    }),
  );

  const { operators, operatorCounts } = summarizeGoalOperators(sessions, 'goal-1');
  assert.equal(operators.length, 20);
  assert.equal(operators[0].id, 'op-24', 'the running operator must surface first');
  assert.equal(operatorCounts.total, 25);
  assert.equal(operatorCounts.running, 1);
  assert.equal(operatorCounts.done, 24);
});

test('buildGoalStateToolPayload handles a project without an active goal', () => {
  const payload = buildGoalStateToolPayload(
    { goal: null, projectId: 'proj-1' },
    { includePlan: false, sessions: [operatorSession({ status: 'running' })] },
  );

  assert.equal(payload.goal, null);
  assert.equal(payload.planIncluded, false);
  assert.equal(Object.prototype.hasOwnProperty.call(payload, 'planChars'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(payload, 'planNote'), false);
  assert.deepEqual(payload.operators, []);
  assert.deepEqual(payload.operatorCounts, { total: 0, running: 0, done: 0, failed: 0 });
});

test('goal tool descriptions steer away from shell commands and stale report paths', () => {
  const descriptions = new Map<string, string>();
  for (const role of ['commander', 'goal_runner'] as McpBridgeRole[]) {
    for (const tool of getToolsForMcpRole(role)) {
      descriptions.set(`${role}:${tool.name}`, tool.description ?? '');
    }
  }

  for (const [key, description] of descriptions) {
    assert.ok(
      !description.includes('Always refresh state'),
      `${key} must not ask the runner to always refresh state`,
    );
    assert.ok(
      !description.includes('reports/report.md'),
      `${key} must not point at a fixed report file path`,
    );
  }

  const stateDescription = descriptions.get('goal_runner:goal_get_state') ?? '';
  assert.ok(stateDescription.includes('operators'), 'goal_get_state must advertise the operators field');
  assert.ok(stateDescription.includes('includePlan'), 'goal_get_state must document includePlan');

  const activeDescription = descriptions.get('commander:goal_get_active') ?? '';
  assert.ok(activeDescription.includes('operators'), 'goal_get_active must advertise the operators field');
  assert.ok(activeDescription.includes('includePlan'), 'goal_get_active must document includePlan');
  assert.ok(
    activeDescription.includes('never run shell commands'),
    'goal_get_active must forbid shell-based progress inspection',
  );

  const reportDescription = descriptions.get('goal_runner:goal_write_report') ?? '';
  assert.ok(
    reportDescription.includes('MCP tool'),
    'goal_write_report must state the report is persisted through the tool',
  );
});

/* ============================================================
   WAVE 3 — END-TO-END HTTP SEAM (REST control + Commander takeover)
   ============================================================ */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-goal-takeover-repo-'));
  git(repo, ['init', '-q']);
  git(repo, ['checkout', '-q', '-b', branch]);
  git(repo, ['config', 'user.email', 'test@example.com']);
  git(repo, ['config', 'user.name', 'Goal Takeover Test']);
  fs.writeFileSync(path.join(repo, 'README.md'), '# Goal Takeover Test\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  return repo;
}

interface RouteTestContext {
  db: SuperAgentDb;
  projectId: string;
  repoPath: string;
  harnessId: string;
  goalStore: GoalStore;
  service: GoalService;
  app: Hono;
}

function setupRoutes(): RouteTestContext {
  const db = new SuperAgentDb(':memory:');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-goal-takeover-'));
  const repoPath = makeGitRepo('dev');
  const harness = db.createHarness({ adapterId: 'claude-code', name: 'Claude', mode: 'cli' });
  db.addCustomModel({ harnessId: harness.id, id: 'test-model', name: 'Test Model', enabled: true });
  const project = db.createProject({
    name: 'Goal Takeover Demo',
    repoPath,
    defaultBranch: 'dev',
    commanderHarnessId: harness.id,
    commanderModelId: 'test-model',
  });

  const composer = new PromptComposer(createMemoryPromptTemplateStorage());
  const goalStore = new GoalStore(db.getRawDb());
  const goalFiles = new GoalFileStore(path.join(root, 'goals'));
  const orchestrator = new Orchestrator({
    db,
    harnessesRoot: path.join(root, 'harnesses'),
    uploadsDir: path.join(root, 'uploads'),
    worktreesRoot: path.join(root, 'worktrees'),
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
    worktreesRoot: path.join(root, 'worktrees'),
    broadcast: () => undefined,
  });
  const app = new Hono();
  app.route('/', createGoalRoutes({ db, goalStore, goalService: service }));

  return { db, projectId: project.id, repoPath, harnessId: harness.id, goalStore, service, app };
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

function makeCommanderSession(ctx: RouteTestContext, projectId = ctx.projectId): string {
  return ctx.db.createSession({
    projectId,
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

let takeoverGoalSeq = 0;

async function makeCommandGoal(ctx: RouteTestContext, projectId = ctx.projectId) {
  const n = ++takeoverGoalSeq;
  return ctx.service.createGoal(projectId, {
    title: `接手闭环 ${n}`,
    objective: 'Commander 随时延长、接手、修改并解锁合并',
    phases: [{ id: `tp${n}`, title: '阶段一', objective: '', gateType: 'auto' }],
    criteria: [
      {
        id: `tc${n}`,
        title: '输出 ok',
        kind: 'command',
        command: "node -e \"console.log('ok')\"",
        phaseId: `tp${n}`,
        required: true,
      },
    ],
  });
}

test('POST /api/goals/:goalId/control extends the duration guardrail and takes the Goal over', async () => {
  const ctx = setupRoutes();
  const goal = await makeCommandGoal(ctx);
  await ctx.service.startGoal(goal.id);

  const extended = await requestJson(ctx.app, `/api/goals/${goal.id}/control`, 'POST', {
    action: 'extend_duration',
    extraMinutes: 120,
    note: '还需要时间',
  });
  assert.equal(extended.res.status, 200, JSON.stringify(extended.json));
  const extendedGoal = extended.json.goal as {
    status: string;
    guardrails: { maxDurationMinutes: number };
  };
  assert.equal(extendedGoal.status, 'running');
  assert.equal(extendedGoal.guardrails.maxDurationMinutes, 720 + 120);

  // `wakeup: false` only extends; the protocol floor rejects a sub-720 ceiling.
  const quiet = await requestJson(ctx.app, `/api/goals/${goal.id}/control`, 'POST', {
    action: 'extend_duration',
    maxDurationMinutes: 1440,
    wakeup: false,
  });
  assert.equal(quiet.res.status, 200);
  assert.equal(
    (quiet.json.goal as { guardrails: { maxDurationMinutes: number } }).guardrails.maxDurationMinutes,
    1440,
  );

  const tooLow = await requestJson(ctx.app, `/api/goals/${goal.id}/control`, 'POST', {
    action: 'extend_duration',
    maxDurationMinutes: 240,
  });
  assert.equal(tooLow.res.status, 400);

  const unknown = await requestJson(ctx.app, `/api/goals/${goal.id}/control`, 'POST', {
    action: 'not_an_action',
  });
  assert.equal(unknown.res.status, 400);

  const taken = await requestJson(ctx.app, `/api/goals/${goal.id}/control`, 'POST', {
    action: 'takeover',
    note: '我来改',
  });
  assert.equal(taken.res.status, 200, JSON.stringify(taken.json));
  const takenGoal = taken.json.goal as {
    status: string;
    pauseReason: string | null;
    activeStartedAt: string | null;
    integrationBranch: string;
    integrationWorktreePath: string | null;
  };
  assert.equal(takenGoal.status, 'paused');
  assert.equal(takenGoal.pauseReason, 'commander_takeover');
  assert.equal(takenGoal.activeStartedAt, null);
  assert.ok(takenGoal.integrationBranch);
  assert.ok(takenGoal.integrationWorktreePath);

  // The project Goal list carries the active-clock fields the console renders.
  const list = await requestJson(ctx.app, `/api/projects/${ctx.projectId}/goals`);
  assert.equal(list.res.status, 200);
  const row = (list.json.goals as Array<Record<string, unknown>>).find((item) => item.id === goal.id);
  assert.ok(row, 'the Goal must appear in the project list');
  assert.equal(typeof row.activeElapsedMs, 'number');
  assert.equal(row.activeStartedAt, null);
  assert.equal((row.guardrails as { maxDurationMinutes: number }).maxDurationMinutes, 1440);
});

test('Commander can optimise a taken-over Goal and unlock merge; cross-project goalId is refused', async () => {
  const ctx = setupRoutes();
  const commanderSessionId = makeCommanderSession(ctx);
  const goal = await makeCommandGoal(ctx);
  await ctx.service.startGoal(goal.id);
  await ctx.service.controlGoal(goal.id, { action: 'takeover' });

  // Before the criterion passes, merge is still gated.
  const blocked = await requestJson(ctx.app, `/api/goals/${goal.id}/merge`, 'POST', {});
  assert.equal(blocked.res.status, 409);

  // Commander writes the ledger directly (previously runner-only).
  const plan = await requestJson(ctx.app, '/api/internal/mcp/goal/update-plan', 'POST', {
    commanderSessionId,
    goalId: goal.id,
    planMd: '# Commander 优化后的方案\n\n- 直接在集成分支收敛',
  });
  assert.equal(plan.res.status, 200, JSON.stringify(plan.json));
  assert.equal(
    (plan.json.goal as { planMd: string }).planMd,
    '# Commander 优化后的方案\n\n- 直接在集成分支收敛',
  );

  const todo = await requestJson(ctx.app, '/api/internal/mcp/goal/upsert-todo', 'POST', {
    commanderSessionId,
    goalId: goal.id,
    title: 'Commander 追加的待办',
  });
  assert.equal(todo.res.status, 200, JSON.stringify(todo.json));

  const report = await requestJson(ctx.app, '/api/internal/mcp/goal/write-report', 'POST', {
    commanderSessionId,
    goalId: goal.id,
    content: '# 接手报告\n\n- 已优化',
  });
  assert.equal(report.res.status, 200, JSON.stringify(report.json));

  const verify = await requestJson(ctx.app, '/api/internal/mcp/goal/verify-criterion', 'POST', {
    commanderSessionId,
    goalId: goal.id,
    criterionId: goal.criteria[0].id,
  });
  assert.equal(verify.res.status, 200, JSON.stringify(verify.json));
  assert.equal(verify.json.status, 'passed');

  const merged = await requestJson(ctx.app, `/api/goals/${goal.id}/merge`, 'POST', {});
  assert.equal(merged.res.status, 200, JSON.stringify(merged.json));
  assert.equal((merged.json.goal as { status: string }).status, 'merged');

  // Omitting goalId falls back to the project's active Goal for the Commander.
  const fallbackGoal = await makeCommandGoal(ctx);
  const fallback = await requestJson(ctx.app, '/api/internal/mcp/goal/update-plan', 'POST', {
    commanderSessionId,
    planMd: '# 省略 goalId',
  });
  assert.equal(fallback.res.status, 200, JSON.stringify(fallback.json));
  assert.equal((fallback.json.goal as { id: string }).id, fallbackGoal.id);

  // Cross-project access stays refused.
  const otherProject = ctx.db.createProject({
    name: 'Other Project',
    repoPath: ctx.repoPath,
    defaultBranch: 'dev',
    commanderHarnessId: ctx.harnessId,
    commanderModelId: 'test-model',
  });
  const foreignGoal = await makeCommandGoal(ctx, otherProject.id);
  for (const [route, body] of [
    ['/api/internal/mcp/goal/update-plan', { planMd: '# 越权' }],
    ['/api/internal/mcp/goal/upsert-todo', { title: '越权' }],
    ['/api/internal/mcp/goal/record-criterion', { criterionId: foreignGoal.criteria[0].id, status: 'passed' }],
    ['/api/internal/mcp/goal/verify-criterion', { criterionId: foreignGoal.criteria[0].id }],
    ['/api/internal/mcp/goal/write-report', { content: '# 越权' }],
    ['/api/internal/mcp/goal/control', { action: 'extend_duration' }],
  ] as Array<[string, Record<string, unknown>]>) {
    const denied = await requestJson(ctx.app, route, 'POST', {
      commanderSessionId,
      goalId: foreignGoal.id,
      ...body,
    });
    assert.equal(denied.res.status, 403, `${route} must refuse a cross-project goalId`);
    assert.match(String(denied.json.error), /不属于当前项目/);
  }
});
