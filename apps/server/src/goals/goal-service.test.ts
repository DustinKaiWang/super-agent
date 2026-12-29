import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Hono } from 'hono';
import type { WorkspaceRepo, WsServerMessage } from '@super-agent/protocol';
import { SuperAgentDb } from '../db.js';
import { Orchestrator } from '../orchestrator.js';
import {
  GOAL_REFERENCE_BLOCK_HEADING,
  PromptComposer,
  buildGoalRunnerPlanBlock,
  createMemoryPromptTemplateStorage,
} from '../prompt-composer.js';
import { createPromptTemplateRoutes } from '../prompt-routes.js';
import { ChannelManager } from '../channels/channel-manager.js';
import type {
  ChannelCardActionHandler,
  ChannelMessageHandler,
  ChannelRuntimeState,
  ChannelSendResult,
  ChannelStateChangeHandler,
  IMCardActionEvent,
  IMCardActionResult,
  IMChannelAdapter,
  IncomingChannelMessage,
  MarkdownCardOptions,
} from '../channels/types.js';
import { formatControlPlaneError } from '../mcp-bridge.js';
import { GoalFileStore } from './goal-files.js';
import { GoalPatrolService } from './goal-patrol.js';
import { GoalStore } from './goal-store.js';
import {
  GoalService,
  GoalServiceError,
  type GoalAttentionEvent,
} from './goal-service.js';
import { createGoalRoutes } from './goal-routes.js';

/* ============================================================
   CROSS-PLATFORM FIXTURES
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
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-goal-repo-'));
  git(repo, ['init', '-q']);
  git(repo, ['checkout', '-q', '-b', branch]);
  git(repo, ['config', 'user.email', 'test@example.com']);
  git(repo, ['config', 'user.name', 'Goal Test']);
  fs.writeFileSync(path.join(repo, 'README.md'), '# Goal Test Repo\n');
  fs.writeFileSync(
    path.join(repo, 'package.json'),
    JSON.stringify(
      {
        name: 'goal-test-repo',
        scripts: {
          build: 'node -e "process.exit(0)"',
          test: 'node -e "process.exit(0)"',
        },
      },
      null,
      2,
    ),
  );
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  return repo;
}

function makeMultiGitWorkspace(
  specs: Array<{ repoId: string; branch: string; scripts: Record<string, string> }>,
): { workspacePath: string; repos: WorkspaceRepo[] } {
  const workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-goal-multi-'));
  const repos = specs.map((spec) => {
    const repoPath = path.join(workspacePath, spec.repoId);
    fs.mkdirSync(repoPath, { recursive: true });
    git(repoPath, ['init', '-q']);
    git(repoPath, ['checkout', '-q', '-b', spec.branch]);
    git(repoPath, ['config', 'user.email', 'test@example.com']);
    git(repoPath, ['config', 'user.name', 'Goal Test']);
    fs.writeFileSync(path.join(repoPath, 'README.md'), `# ${spec.repoId}\n`);
    fs.writeFileSync(
      path.join(repoPath, 'package.json'),
      JSON.stringify({ name: spec.repoId, scripts: spec.scripts }, null, 2),
    );
    git(repoPath, ['add', '-A']);
    git(repoPath, ['commit', '-q', '-m', 'init']);
    return {
      repoId: spec.repoId,
      name: spec.repoId,
      relPath: spec.repoId,
      defaultBranch: spec.branch,
    } satisfies WorkspaceRepo;
  });
  return { workspacePath, repos };
}

interface CapturedTurn {
  sessionId: string;
  prompt: string;
  cwd?: string;
  systemAppend?: string;
  mcpServers?: Record<string, { env?: Record<string, string> }>;
}

interface TestContext {
  db: SuperAgentDb;
  projectId: string;
  repoPath: string;
  root: string;
  goalsDir: string;
  worktreesRoot: string;
  goalStore: GoalStore;
  goalFiles: GoalFileStore;
  composer: PromptComposer;
  orchestrator: Orchestrator;
  service: GoalService;
  broadcasts: WsServerMessage[];
  attention: GoalAttentionEvent[];
  turns: CapturedTurn[];
  handleEvent: (event: unknown) => Promise<void>;
}

interface SetupOptions {
  onAttention?: (evt: GoalAttentionEvent) => Promise<void> | void;
  workspaceType?: 'single-git' | 'multi-git' | 'no-git';
  repoPath?: string;
  defaultBranch?: string;
  repos?: WorkspaceRepo[];
}

function setup(branch = 'dev', opts: SetupOptions = {}): TestContext {
  const db = new SuperAgentDb(':memory:');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-goal-service-'));
  const repoPath = opts.repoPath ?? makeGitRepo(branch);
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
    name: 'Goal Demo',
    repoPath,
    defaultBranch: opts.defaultBranch ?? branch,
    commanderHarnessId: harness.id,
    commanderModelId: 'test-model',
    ...(opts.workspaceType ? { workspaceType: opts.workspaceType } : {}),
    ...(opts.repos ? { repos: opts.repos } : {}),
  });

  const broadcasts: WsServerMessage[] = [];
  const attention: GoalAttentionEvent[] = [];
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
    harnessManager: {
      runTurn: (input: CapturedTurn) => string;
      cancelSession: () => void;
    };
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
    uploadsDir: path.join(root, 'uploads'),
    broadcast: (message) => broadcasts.push(message),
    onGoalAttention: (evt) => {
      attention.push(evt);
      return opts.onAttention?.(evt);
    },
  });

  return {
    db,
    projectId: project.id,
    repoPath,
    root,
    goalsDir,
    worktreesRoot,
    goalStore,
    goalFiles,
    composer,
    orchestrator,
    service,
    broadcasts,
    attention,
    turns,
    handleEvent: (event) => internals.handleHarnessEvent('test-harness', event),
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

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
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

/* ============================================================
   ① CREATE -> START -> LEDGER -> MERGE
   ============================================================ */

test('goal lifecycle: real worktree creation, runner ledger ops, evidence and merge cleanup', async () => {
  const ctx = setup();
  // autoMerge off: completion stops at ready_to_merge so the manual merge path is covered.
  ctx.db.updateProject(ctx.projectId, { autoMerge: false });
  const goal = await ctx.service.createGoal(ctx.projectId, {
    title: '实现 Goal 核心编排',
    objective: '交付 Phase 1 后端核心编排引擎',
    nonGoals: ['不改动前端控制台'],
    assumptions: ['Node 22 环境可用'],
    planMd: '# Plan v1',
    phases: [
      { id: 'p1', title: '实现', objective: '完成核心逻辑', gateType: 'auto' },
      { id: 'p2', title: '验收', objective: '确认验收标准', gateType: 'manual' },
    ],
    criteria: [
      { id: 'c1', title: '构建通过', kind: 'command', command: 'node -e "process.exit(0)"', required: true },
      { id: 'c2', title: '人工确认', kind: 'manual', required: true },
    ],
  });
  assert.equal(goal.status, 'draft');
  assert.match(goal.integrationBranch, /^sa\/goal-/);
  const goalDir = path.join(ctx.goalsDir, ctx.projectId, goal.id);
  assert.ok(fs.existsSync(path.join(goalDir, 'plan-history', 'v1.md')));
  assert.ok(fs.existsSync(path.join(goalDir, 'ledger.md')));

  const headBefore = git(ctx.repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const statusBefore = git(ctx.repoPath, ['status', '--porcelain']);

  const started = await ctx.service.startGoal(goal.id);
  assert.equal(started.status, 'running');
  assert.ok(started.integrationWorktreePath);
  assert.ok(fs.existsSync(started.integrationWorktreePath));
  assert.match(started.integrationBranch, /^sa\/goal-/);
  // Main repo checkout/working tree must remain untouched.
  assert.equal(git(ctx.repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']), headBefore);
  assert.equal(git(ctx.repoPath, ['status', '--porcelain']), statusBefore);

  // Baseline evidence is refs-only: startup never runs acceptance shell probes.
  const baselinePath = path.join(goalDir, 'evidence', 'baseline.json');
  assert.ok(fs.existsSync(baselinePath));
  const baselineJson = JSON.parse(fs.readFileSync(baselinePath, 'utf8')) as {
    checks: Array<{ passed: boolean; command: string }>;
    baseBranch: string;
    commitSha: string;
  };
  assert.equal(baselineJson.checks.length, 0);
  assert.equal(baselineJson.baseBranch, 'dev');
  assert.ok(baselineJson.commitSha);
  assert.ok(started.baseline?.commitSha);

  // Goal Runner session created on the local control-plane node in the integration worktree.
  const runnerId = started.runnerSessionId;
  assert.ok(runnerId);
  const runner = ctx.db.getSession(runnerId!)!;
  assert.equal(runner.goalId, goal.id);
  assert.equal(runner.role, 'commander');
  assert.equal(runner.worktreePath, started.integrationWorktreePath);
  assert.match(runner.nodeId, /^local-/);
  const firstTurn = ctx.turns.find((turn) => turn.sessionId === runnerId);
  assert.ok(firstTurn, 'Goal Runner turn should be started');
  assert.match(firstTurn!.prompt, /Goal 动态状态/);
  assert.ok(firstTurn!.systemAppend?.includes('## 长程任务方案（plan.md · 静态前缀）'));
  assert.ok(firstTurn!.systemAppend?.includes('## 目标'));
  assert.ok(!firstTurn!.systemAppend?.includes('## Goal 契约（静态权威原文'));
  assert.equal(firstTurn!.mcpServers?.super_agent?.env?.SUPER_AGENT_MCP_ROLE, 'goal_runner');
  assert.equal(firstTurn!.mcpServers?.super_agent?.env?.SUPER_AGENT_GOAL_ID, goal.id);

  // Runner plan / todo / criteria updates.
  const updatedPlan = await ctx.service.updatePlanFromRunner(goal.id, {
    planMd: '# Plan v2',
    phaseId: 'p1',
    status: 'done',
    summary: '实现完成',
  });
  assert.equal(updatedPlan.planMd, '# Plan v2');
  assert.ok(fs.existsSync(path.join(goalDir, 'plan-history', 'v2.md')));
  assert.equal(updatedPlan.phases.find((phase) => phase.id === 'p1')?.status, 'done');

  const { todo } = await ctx.service.upsertTodoFromRunner(goal.id, {
    phaseId: 'p1',
    title: '实现核心编排',
    status: 'in_progress',
  });
  assert.equal(todo.createdBy, 'runner');
  const { todo: doneTodo } = await ctx.service.upsertTodoFromRunner(goal.id, {
    id: todo.id,
    status: 'done',
    resultSummary: '完成',
  });
  assert.equal(doneTodo.id, todo.id);
  assert.equal(doneTodo.status, 'done');

  const criterionRecord = await ctx.service.recordCriterionResultFromRunner(goal.id, {
    criterionId: 'c1',
    status: 'passed',
    lastOutputExcerpt: 'exit 0',
    evidenceContent: 'build ok',
    evidenceFileName: 'build.log',
  });
  assert.equal(criterionRecord.criterion.status, 'passed');
  assert.equal(criterionRecord.criterion.evidencePath, 'evidence/build.log');
  assert.ok(fs.existsSync(path.join(goalDir, 'evidence', 'build.log')));
  assert.equal(ctx.service.getGoalEvidence(goal.id, 'evidence/build.log')?.content, 'build ok');

  // Hard gate: required criterion c2 is still pending -> completion refused.
  const incomplete = await ctx.service.completeGoalFromRunner(goal.id, 'try to finish');
  assert.equal(incomplete.ok, false);
  if (!incomplete.ok) {
    assert.ok(incomplete.failedCriteria.some((criterion) => criterion.id === 'c2'));
    assert.match(incomplete.error, /必填验收标准/);
  }
  assert.equal(ctx.goalStore.getGoal(goal.id)?.status, 'running');

  // A real change on the integration branch keeps the Goal out of the
  // zero-change auto-archive path, so it must stop at ready_to_merge.
  const worktreePath = started.integrationWorktreePath!;
  fs.writeFileSync(path.join(worktreePath, 'goal-partial.txt'), 'partial\n');
  git(worktreePath, ['add', '-A']);
  git(worktreePath, ['commit', '-q', '-m', 'goal partial change']);

  // Pass remaining required criterion -> completion allowed.
  await ctx.service.recordCriterionResultFromRunner(goal.id, { criterionId: 'c2', status: 'passed' });
  const completed = await ctx.service.completeGoalFromRunner(goal.id, '全部验收通过');
  assert.equal(completed.ok, true);
  assert.equal(ctx.goalStore.getGoal(goal.id)?.status, 'ready_to_merge');
  assert.ok(ctx.attention.some((evt) => evt.kind === 'ready_to_merge'));

  const ledger = ctx.service.getGoalLedger(goal.id)!;
  assert.match(ledger, /实现核心编排/);
  assert.match(ledger, /全部验收通过/);

  // Commit a change on the integration worktree, then merge into base branch.
  fs.writeFileSync(path.join(worktreePath, 'goal-output.txt'), 'done\n');
  git(worktreePath, ['add', '-A']);
  git(worktreePath, ['commit', '-q', '-m', 'goal change']);

  const merged = await ctx.service.mergeGoalToBaseBranch(goal.id);
  assert.equal(merged.goal.status, 'merged');
  assert.equal(merged.merge.targetBranch, 'dev');
  assert.equal(merged.merge.worktreeRemoved, true);
  assert.equal(fs.existsSync(worktreePath), false);
  assert.equal(git(ctx.repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']), 'dev');
  assert.equal(
    fs.readFileSync(path.join(ctx.repoPath, 'goal-output.txt'), 'utf8').replace(/\r\n/g, '\n'),
    'done\n',
  );
  assert.equal(ctx.goalStore.getGoal(goal.id)?.status, 'merged');
  assert.match(ctx.service.getGoalLedger(goal.id)!, /merged/);
});

/* ============================================================
   ② ANTI-CHEAT: completion gate + internal MCP role isolation
   ============================================================ */

test('anti-cheat: completion gate rejects unpassed criteria and MCP roles are isolated', async () => {
  const ctx = setup();
  const goal = await ctx.service.createGoal(
    ctx.projectId,
    {
      title: '防作弊测试',
      objective: '验证硬门禁与路由权限隔离',
      phases: [{ id: 'p1', title: '实现', objective: '', gateType: 'auto' }],
      criteria: [
        { id: 'c_req', title: '必填构建', kind: 'command', command: 'node -e "process.exit(0)"', required: true },
      ],
    },
    { autoStart: true },
  );
  const started = ctx.goalStore.getGoalDetail(goal.id)!;
  const runnerId = started.runnerSessionId!;
  const foregroundId = makeForegroundCommander(ctx);

  const app = new Hono();
  app.route('/', createGoalRoutes({ db: ctx.db, goalStore: ctx.goalStore, goalService: ctx.service }));

  // Foreground Commander must NOT be able to call goal_complete.
  const foregroundComplete = await requestJson(app, '/api/internal/mcp/goal/complete', 'POST', {
    commanderSessionId: foregroundId,
    goalId: goal.id,
    summary: 'done',
  });
  assert.equal(foregroundComplete.res.status, 403);

  // Goal Runner hitting complete before required criterion passed -> 409.
  const earlyComplete = await requestJson(app, '/api/internal/mcp/goal/complete', 'POST', {
    commanderSessionId: runnerId,
    goalId: goal.id,
    summary: 'done',
  });
  assert.equal(earlyComplete.res.status, 409);
  assert.equal(earlyComplete.json.ok, false);
  const failedCriteria = earlyComplete.json.failedCriteria as Array<{ id: string }>;
  assert.equal(failedCriteria.length, 1);
  assert.equal(failedCriteria[0].id, 'c_req');
  // The 409 body must stay readable by the MCP bridge's formatControlPlaneError.
  const formatted409 = formatControlPlaneError(409, JSON.stringify(earlyComplete.json));
  assert.match(formatted409, /Control Plane error \(409\)/);
  assert.match(formatted409, /failedCriteria \(1\):/);
  assert.match(formatted409, /id=c_req/);
  assert.equal(ctx.goalStore.getGoal(goal.id)?.status, 'running');

  // Goal Runner must NOT be able to call goal_control.
  const runnerControl = await requestJson(app, '/api/internal/mcp/goal/control', 'POST', {
    commanderSessionId: runnerId,
    goalId: goal.id,
    action: 'pause',
  });
  assert.equal(runnerControl.res.status, 403);
  assert.equal(ctx.goalStore.getGoal(goal.id)?.status, 'running');

  // Runner criterion recording cannot tamper with immutable criterion definition.
  const tampered = await requestJson(app, '/api/internal/mcp/goal/record-criterion', 'POST', {
    commanderSessionId: runnerId,
    goalId: goal.id,
    criterionId: 'c_req',
    status: 'passed',
    title: 'HACKED',
    command: 'echo hacked',
    required: false,
    evidenceContent: 'ok',
  });
  assert.equal(tampered.res.status, 200);
  const criterion = (
    tampered.json.criterion as { title: string; command: string; required: boolean; status: string }
  );
  assert.equal(criterion.title, '必填构建');
  assert.equal(criterion.command, 'node -e "process.exit(0)"');
  assert.equal(criterion.required, true);
  assert.equal(criterion.status, 'passed');

  // REST merge refused before transitioning to ready_to_merge is handled by criteria gate:
  // create a second project goal with an unpassed required criterion to assert 409.
  ctx.goalStore.updateGoal(goal.id, { status: 'aborted' });
  const gatedGoal = await ctx.service.createGoal(ctx.projectId, {
    title: '门禁合并',
    objective: '未通过必填标准时拒绝合并',
    criteria: [{ id: 'c_gate', title: '必填项', kind: 'manual', required: true }],
  });
  const mergeRejected = await requestJson(app, `/api/goals/${gatedGoal.id}/merge`, 'POST', {});
  assert.equal(mergeRejected.res.status, 409);
  assert.match(String(mergeRejected.json.error), /必填验收标准/);
});

/* ============================================================
   ③ 120K LOSSLESS ROTATION
   ============================================================ */

test('120k rotation writes a <=600-char handover, rehydrates dynamic state, and keeps plan in system prefix', async () => {
  const ctx = setup();
  const goal = await ctx.service.createGoal(
    ctx.projectId,
    {
      title: '上下文轮转测试',
      objective: '验证无损重水合会逐字重建 Objective/Non-Goals/Criteria',
      nonGoals: ['不修改验收标准定义'],
      assumptions: ['SQLite 原文为准'],
      planMd: '# Rotate Plan',
      phases: [{ id: 'p1', title: '实现阶段', objective: '推进中', gateType: 'auto' }],
      criteria: [
        { id: 'c1', title: 'Build green', kind: 'command', command: 'node -e "process.exit(0)"', required: true },
        { id: 'c2', title: 'Manual check', kind: 'manual', required: false },
      ],
    },
    { autoStart: true },
  );
  const started = ctx.goalStore.getGoalDetail(goal.id)!;
  const oldRunnerId = started.runnerSessionId!;
  const oldRunner = ctx.db.getSession(oldRunnerId)!;
  assert.equal(oldRunner.status, 'running');
  await ctx.service.upsertTodoFromRunner(goal.id, { phaseId: 'p1', title: '未完成任务', status: 'in_progress' });

  const longNotes = '很长的战术交接内容'.repeat(120);
  const directRotation = await ctx.service.rotateGoalRunnerContext(goal.id, {
    reason: 'context_102k',
    tacticalNotes: longNotes,
  });
  assert.equal(directRotation.handover.seq, 1);
  assert.ok(fs.existsSync(directRotation.handover.mdPath));
  assert.ok(fs.existsSync(directRotation.handover.jsonPath));
  assert.ok(directRotation.snapshot.tacticalSummary.length <= 600);
  assert.ok(directRotation.snapshot.tacticalSummary.endsWith('…'));
  // Static plan/contract stays in the System Prompt static prefix; rehydration carries dynamic state only.
  assert.ok(!directRotation.rehydrationPrompt.includes(started.objective));
  assert.ok(!directRotation.rehydrationPrompt.includes('不修改验收标准定义'));
  assert.ok(!directRotation.rehydrationPrompt.includes('# Rotate Plan'));
  assert.match(directRotation.rehydrationPrompt, /上下文轮转后的首轮重建/);
  assert.ok(directRotation.rehydrationPrompt.includes('Build green'));
  assert.ok(directRotation.rehydrationPrompt.includes('未完成任务'));

  const rotated = ctx.goalStore.getGoalDetail(goal.id)!;
  assert.notEqual(rotated.runnerSessionId, oldRunnerId);
  assert.equal(rotated.runnerSessionId, directRotation.runnerSessionId);
  assert.equal(rotated.objective, started.objective);
  assert.deepEqual(rotated.nonGoals, started.nonGoals);
  assert.equal(rotated.criteria.find((criterion) => criterion.id === 'c1')?.command, 'node -e "process.exit(0)"');
  const archived = ctx.db.getSession(oldRunnerId)!;
  assert.match(archived.summary, /已轮转/);

  const newRunnerId = rotated.runnerSessionId!;
  const newTurn = ctx.turns.find((turn) => turn.sessionId === newRunnerId);
  assert.ok(newTurn, 'new runner should be woken with rehydration prompt');
  assert.ok(!newTurn!.prompt.includes(started.objective));
  assert.ok(!newTurn!.prompt.includes('# Rotate Plan'));
  assert.ok(newTurn!.prompt.includes('Build green'));
  assert.match(newTurn!.prompt, /上下文轮转后的首轮重建/);
  assert.ok(newTurn!.systemAppend?.includes('## 长程任务方案（plan.md · 静态前缀）'));
  assert.ok(newTurn!.systemAppend?.includes(`# ${started.title} — 计划`));
  assert.ok(newTurn!.systemAppend?.includes(started.objective));
  assert.ok(newTurn!.systemAppend?.includes('# Rotate Plan'));
  assert.ok(!newTurn!.systemAppend?.includes('## Goal 契约（静态权威原文'));
  assert.ok(ctx.goalStore.listGoalEvents(goal.id).some((event) => event.kind === 'handover'));

  // Under the default 256K Commander budget, 102K must NOT trigger forced rotation.
  await ctx.handleEvent({
    type: 'turn_completed' as const,
    sessionId: newRunnerId,
    providerSessionId: 'ps_rotated',
    text: '仍在安全窗口内继续推进。',
    summary: '仍在安全窗口内继续推进。',
    usage: { inputTokens: 102_000, outputTokens: 100, cacheReadTokens: 0, costUsd: null },
    contextTokens: 102_000,
    contextTokensScope: 'last-request' as const,
  });
  assert.equal(ctx.goalStore.getGoal(goal.id)?.runnerSessionId, newRunnerId);

  // Automatic rotation triggers only at the 92% hard fallback watermark (235_520 of 256_000).
  const turnCompleted = {
    type: 'turn_completed' as const,
    sessionId: newRunnerId,
    providerSessionId: 'ps_rotated',
    text: '交接要点：下一步合并。',
    summary: '交接要点：下一步合并。',
    usage: { inputTokens: 236_000, outputTokens: 100, cacheReadTokens: 0, costUsd: null },
    contextTokens: 236_000,
    contextTokensScope: 'last-request' as const,
  };
  await ctx.handleEvent(turnCompleted);
  await waitFor(
    () =>
      ctx.goalStore.getGoal(goal.id)?.runnerSessionId !== newRunnerId &&
      ctx.goalStore.listGoalEvents(goal.id).filter((event) => event.kind === 'handover').length === 2,
  );
  const afterAuto = ctx.goalStore.getGoalDetail(goal.id)!;
  assert.ok(afterAuto.runnerSessionId);
  assert.notEqual(afterAuto.runnerSessionId, newRunnerId);
  const handoverFiles = fs.readdirSync(path.join(ctx.goalsDir, ctx.projectId, goal.id, 'handovers'));
  assert.ok(handoverFiles.includes('handover-2.md'));
});

/* ============================================================
   ④ GUARDRAILS / CIRCUIT BREAKER
   ============================================================ */

test('guardrails enforce concurrency and dispatch caps and trip circuit breaker on budget', async () => {
  const ctx = setup();
  const goal = await ctx.service.createGoal(ctx.projectId, {
    title: '护栏测试',
    objective: '验证并发/派单上限与熔断',
    guardrails: {
      maxConcurrentOperators: 1,
      maxDispatches: 2,
      maxDurationMinutes: 60,
      consecutiveFailureLimit: 2,
      maxCostUsd: null,
    },
  });
  // Draft/non-running goals refuse dispatch.
  const notRunning = ctx.service.checkDispatchGuardrails(goal.id);
  assert.equal(notRunning.ok, false);
  assert.equal(notRunning.code, 'not_running');

  ctx.goalStore.updateGoal(goal.id, { status: 'running' });
  const okCheck = ctx.service.checkDispatchGuardrails(goal.id);
  assert.equal(okCheck.ok, true);

  // Concurrency cap: one active Operator hits maxConcurrentOperators=1.
  const activeOp = ctx.db.createSession({
    projectId: ctx.projectId,
    goalId: goal.id,
    role: 'operator',
    title: 'active op',
    nodeId: 'node-a',
    harnessId: 'h',
    modelId: 'm',
    branch: 'sa/op-01',
    baseBranch: 'main',
    permissionLevel: 'workspace-auto',
    status: 'running',
  });
  const concurrency = ctx.service.checkDispatchGuardrails(goal.id);
  assert.equal(concurrency.ok, false);
  assert.equal(concurrency.code, 'concurrency_limit');

  // Dispatch cap: mark the Operator done, then tighten maxDispatches to 1.
  ctx.db.updateSession(activeOp.id, { status: 'done' });
  ctx.goalStore.updateGoal(goal.id, {
    guardrails: {
      maxConcurrentOperators: 2,
      maxDispatches: 1,
      maxDurationMinutes: 60,
      consecutiveFailureLimit: 2,
      maxCostUsd: null,
    },
  });
  const dispatchCap = ctx.service.checkDispatchGuardrails(goal.id);
  assert.equal(dispatchCap.ok, false);
  assert.equal(dispatchCap.code, 'dispatch_limit');

  // Budget circuit breaker: cost exceeds maxCostUsd -> waiting_human + notification.
  ctx.goalStore.updateGoal(goal.id, {
    guardrails: {
      maxConcurrentOperators: 2,
      maxDispatches: 30,
      maxDurationMinutes: 60,
      consecutiveFailureLimit: 2,
      maxCostUsd: 0.01,
    },
  });
  ctx.db.updateSession(activeOp.id, {
    addUsage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, costUsd: 0.5 },
  });
  const beforeAttention = ctx.attention.length;
  const budget = ctx.service.checkDispatchGuardrails(goal.id);
  assert.equal(budget.ok, false);
  assert.equal(budget.circuitBroken, true);
  assert.equal(budget.code, 'budget_limit');

  const waiting = ctx.goalStore.getGoalDetail(goal.id)!;
  assert.equal(waiting.status, 'waiting_human');
  assert.equal(waiting.pauseReason, 'budget_limit');
  assert.ok(ctx.attention.length > beforeAttention);
  assert.equal(ctx.attention[ctx.attention.length - 1].kind, 'waiting_human');
  assert.ok(
    ctx.broadcasts.some(
      (message) => message.type === 'goal.approval_required' && message.goalId === goal.id,
    ),
  );
  assert.equal(ctx.goalStore.listGoalEvents(goal.id).at(-1)?.kind, 'escalated');
});

/* ============================================================
   ⑤ PROMPT TEMPLATE + GOAL HTTP ROUTES END-TO-END
   ============================================================ */

test('PromptTemplateRoutes and GoalRoutes work end-to-end over HTTP', async () => {
  const ctx = setup();
  // autoMerge off: completion must stop at ready_to_merge so /merge is exercised.
  ctx.db.updateProject(ctx.projectId, { autoMerge: false });
  const foregroundId = makeForegroundCommander(ctx);
  const app = new Hono();
  app.route(
    '/',
    createPromptTemplateRoutes({
      composer: ctx.composer,
      onUpdated: (templates) =>
        ctx.broadcasts.push({ type: 'settings.promptTemplates.updated', templates }),
    }),
  );
  app.route('/', createGoalRoutes({ db: ctx.db, goalStore: ctx.goalStore, goalService: ctx.service }));

  // ---- Prompt template routes ----
  const list = await requestJson(app, '/api/prompts/templates', 'GET');
  assert.equal(list.res.status, 200);
  assert.equal((list.json.templates as unknown[]).length, 5);

  const put = await requestJson(app, '/api/prompts/templates/goal.draft_blueprint', 'PUT', {
    mode: 'append',
    customContent: '补充：优先保证可验证性。',
  });
  assert.equal(put.res.status, 200);
  assert.equal((put.json.template as { customContent: string }).customContent, '补充：优先保证可验证性。');
  assert.ok(
    ctx.broadcasts.some((message) => message.type === 'settings.promptTemplates.updated'),
  );

  const preview = await requestJson(app, '/api/prompts/templates/goal.draft_blueprint/preview', 'POST', {
    mode: 'override',
    customContent: '预览内容',
  });
  assert.equal(preview.res.status, 200);
  assert.equal(preview.json.effectivePrompt, '预览内容');

  const reset = await requestJson(app, '/api/prompts/templates/goal.draft_blueprint/reset', 'POST');
  assert.equal(reset.res.status, 200);
  assert.equal((reset.json.template as { isCustomized: boolean }).isCustomized, false);

  // ---- Goal REST routes ----
  const draft = await requestJson(app, `/api/projects/${ctx.projectId}/goals/draft`, 'POST', {
    prompt: '为项目补充健康检查接口并确保测试通过',
  });
  assert.equal(draft.res.status, 200);
  const draftObj = draft.json.draft as {
    title: string;
    objective: string;
    phases: unknown[];
    criteria: Array<{ kind: string; required: boolean }>;
  };
  assert.ok(draftObj.objective.includes('健康检查'));
  assert.ok(draftObj.phases.length >= 2);
  assert.ok(draftObj.criteria.length >= 1);

  const create = await requestJson(app, `/api/projects/${ctx.projectId}/goals`, 'POST', {
    title: '健康检查接口',
    objective: '新增 /health 接口并通过验收',
    phases: [{ id: 'p1', title: '实现', objective: '写接口', gateType: 'auto' }],
    criteria: [
      { id: 'c1', title: '构建通过', kind: 'command', command: 'node -e "process.exit(0)"', required: true },
      { id: 'c2', title: '人工确认', kind: 'manual', required: true },
    ],
  });
  assert.equal(create.res.status, 201);
  const goal = create.json.goal as { id: string; status: string; integrationBranch: string };
  assert.equal(goal.status, 'draft');

  const listGoals = await requestJson(app, `/api/projects/${ctx.projectId}/goals`, 'GET');
  assert.equal(listGoals.res.status, 200);
  assert.equal((listGoals.json.goals as unknown[]).length, 1);
  assert.equal((listGoals.json.activeGoal as { id: string }).id, goal.id);

  const active = await requestJson(app, `/api/projects/${ctx.projectId}/goals/active`, 'GET');
  assert.equal((active.json.goal as { id: string }).id, goal.id);

  const detail = await requestJson(app, `/api/goals/${goal.id}`, 'GET');
  assert.equal(detail.res.status, 200);
  assert.equal((detail.json.goal as { id: string }).id, goal.id);

  const patch = await requestJson(app, `/api/goals/${goal.id}`, 'PATCH', {
    title: '健康检查接口 v2',
  });
  assert.equal(patch.res.status, 200);
  assert.equal((patch.json.goal as { title: string }).title, '健康检查接口 v2');

  const start = await requestJson(app, `/api/goals/${goal.id}/control`, 'POST', { action: 'start' });
  assert.equal(start.res.status, 200);
  const startedGoal = start.json.goal as {
    status: string;
    runnerSessionId: string;
    integrationWorktreePath: string;
  };
  assert.equal(startedGoal.status, 'running');
  assert.ok(startedGoal.runnerSessionId);
  assert.ok(fs.existsSync(startedGoal.integrationWorktreePath));

  const note = await requestJson(app, `/api/goals/${goal.id}/control`, 'POST', {
    action: 'append_note',
    note: '请注意保持接口向后兼容',
  });
  assert.equal(note.res.status, 200);
  const queued = ctx.orchestrator.getSessionQueue(startedGoal.runnerSessionId);
  assert.ok(
    queued.some((item) => item.text.includes('请注意保持接口向后兼容')),
    'append_note while running should queue a wakeup message with the note',
  );

  const events = await requestJson(app, `/api/goals/${goal.id}/events`, 'GET');
  assert.equal(events.res.status, 200);
  const eventKinds = (events.json.events as Array<{ kind: string }>).map((event) => event.kind);
  assert.ok(eventKinds.includes('created'));
  assert.ok(eventKinds.includes('started'));

  const ledger = await requestJson(app, `/api/goals/${goal.id}/ledger`, 'GET');
  assert.equal(ledger.res.status, 200);
  assert.match(String(ledger.json.ledgerMd), /## Objective/);

  const evidence = await requestJson(app, `/api/goals/${goal.id}/evidence?path=baseline.json`, 'GET');
  assert.equal(evidence.res.status, 200);
  assert.equal(evidence.json.path, 'baseline.json');
  assert.ok(String(evidence.json.content).includes('capturedAt'));
  assert.equal(evidence.json.mimeType, 'application/json');

  const traversal = await requestJson(
    app,
    `/api/goals/${goal.id}/evidence?path=${encodeURIComponent('../ledger.md')}`,
    'GET',
  );
  assert.equal(traversal.res.status, 404);

  // ---- Internal MCP routes for the Goal Runner ----
  const runnerId = startedGoal.runnerSessionId;
  const state = await requestJson(
    app,
    `/api/internal/mcp/goal/state?commanderSessionId=${encodeURIComponent(runnerId)}`,
    'GET',
  );
  assert.equal(state.res.status, 200);
  assert.equal((state.json.goal as { id: string }).id, goal.id);

  // goal_draft persists a new `draft` Goal and coexists with the running Goal
  // (multiple Goals per project are allowed), so it must not 409.
  const internalDraft = await requestJson(app, '/api/internal/mcp/goal/draft', 'POST', {
    commanderSessionId: foregroundId,
    prompt: '从内部 MCP 起草一份 Goal',
  });
  assert.equal(internalDraft.res.status, 200);
  const internalDraftGoal = internalDraft.json.goal as { id: string; status: string };
  assert.equal(internalDraftGoal.status, 'draft');
  assert.notEqual(internalDraftGoal.id, goal.id);

  const planUpdate = await requestJson(app, '/api/internal/mcp/goal/update-plan', 'POST', {
    commanderSessionId: runnerId,
    goalId: goal.id,
    planMd: '# Internal Plan v2',
    phaseId: 'p1',
    status: 'running',
    summary: '进行中',
  });
  assert.equal(planUpdate.res.status, 200);
  assert.equal((planUpdate.json.goal as { planMd: string }).planMd, '# Internal Plan v2');

  const todoRoute = await requestJson(app, '/api/internal/mcp/goal/upsert-todo', 'POST', {
    commanderSessionId: runnerId,
    title: '内部 Todo',
    status: 'in_progress',
  });
  assert.equal(todoRoute.res.status, 200);
  assert.equal((todoRoute.json.todo as { title: string }).title, '内部 Todo');

  const requestHuman = await requestJson(app, '/api/internal/mcp/goal/request-human', 'POST', {
    commanderSessionId: runnerId,
    reason: '需要确认接口契约',
    summary: '请人工确认接口契约',
  });
  assert.equal(requestHuman.res.status, 200);
  assert.equal((requestHuman.json.goal as { status: string }).status, 'waiting_human');

  // approve_gate / resume through REST control keeps things flowing.
  const resume = await requestJson(app, `/api/goals/${goal.id}/control`, 'POST', {
    action: 'resume',
    note: '继续执行',
  });
  assert.equal(resume.res.status, 200);
  assert.equal((resume.json.goal as { status: string }).status, 'running');

  // Pass required criteria via internal record-criterion and complete.
  for (const criterionId of ['c1', 'c2']) {
    const recorded = await requestJson(app, '/api/internal/mcp/goal/record-criterion', 'POST', {
      commanderSessionId: runnerId,
      criterionId,
      status: 'passed',
      evidenceContent: `evidence for ${criterionId}`,
      evidenceFileName: `${criterionId}.txt`,
    });
    assert.equal(recorded.res.status, 200);
  }

  // A committed change keeps this Goal at ready_to_merge (no zero-change auto-archive).
  fs.writeFileSync(path.join(startedGoal.integrationWorktreePath, 'http-change.txt'), 'http\n');
  git(startedGoal.integrationWorktreePath, ['add', '-A']);
  git(startedGoal.integrationWorktreePath, ['commit', '-q', '-m', 'http route change']);

  const completed = await requestJson(app, '/api/internal/mcp/goal/complete', 'POST', {
    commanderSessionId: runnerId,
    summary: '验收全部通过',
  });
  assert.equal(completed.res.status, 200);
  assert.equal((completed.json.goal as { status: string }).status, 'ready_to_merge');

  const merge = await requestJson(app, `/api/goals/${goal.id}/merge`, 'POST', {});
  assert.equal(merge.res.status, 200);
  assert.equal((merge.json.goal as { status: string }).status, 'merged');
  assert.equal((merge.json.merge as { targetBranch: string }).targetBranch, 'dev');
});

/* ============================================================
   ⑥ MCP BRIDGE ↔ GOAL ROUTES CONTRACT ALIGNMENT
   ============================================================ */

test('MCP goal routes accept bridge field names and return a formatControlPlaneError-compatible 409', async () => {
  const ctx = setup();
  const goal = await ctx.service.createGoal(
    ctx.projectId,
    {
      title: '契约对齐测试',
      objective: '验证 MCP Bridge 与内部 Goal 路由字段一致',
      phases: [{ id: 'p1', title: '实现', objective: '', gateType: 'manual' }],
      criteria: [
        { id: 'c_req', title: '必填构建', kind: 'command', command: 'node -e "process.exit(0)"', required: true },
      ],
    },
    { autoStart: true },
  );
  const runnerId = ctx.goalStore.getGoalDetail(goal.id)!.runnerSessionId!;
  const app = new Hono();
  app.route('/', createGoalRoutes({ db: ctx.db, goalStore: ctx.goalStore, goalService: ctx.service }));

  // `goal_update_plan` phases use the MCP schema field `id` (not `phaseId`).
  const gate = await requestJson(app, '/api/internal/mcp/goal/update-plan', 'POST', {
    commanderSessionId: runnerId,
    phases: [{ id: 'p1', status: 'waiting_gate', summary: '等待人工确认' }],
  });
  assert.equal(gate.res.status, 200);
  const gatedGoal = gate.json.goal as { status: string; phases: Array<{ id: string; status: string }> };
  assert.equal(gatedGoal.status, 'waiting_human');
  assert.equal(gatedGoal.phases.find((phase) => phase.id === 'p1')?.status, 'waiting_gate');
  const gateAttention = ctx.attention.at(-1)!;
  assert.equal(gateAttention.kind, 'waiting_human');
  assert.ok(gateAttention.actions.some((action) => action.action === 'approve_gate'));
  assert.ok(
    ctx.broadcasts.some(
      (message) =>
        message.type === 'goal.approval_required' &&
        message.goalId === goal.id &&
        message.actions.includes('approve_gate'),
    ),
  );

  const approved = await requestJson(app, `/api/goals/${goal.id}/control`, 'POST', {
    action: 'approve_gate',
    phaseId: 'p1',
  });
  assert.equal(approved.res.status, 200);
  assert.equal((approved.json.goal as { status: string }).status, 'running');

  // `goal_record_criterion_result` sends `outputExcerpt` while the ledger stores `lastOutputExcerpt`.
  const recorded = await requestJson(app, '/api/internal/mcp/goal/record-criterion', 'POST', {
    commanderSessionId: runnerId,
    criterionId: 'c_req',
    status: 'failed',
    outputExcerpt: 'stderr xyz',
  });
  assert.equal(recorded.res.status, 200);
  const criterion = recorded.json.criterion as { status: string; lastOutputExcerpt?: string };
  assert.equal(criterion.status, 'failed');
  assert.equal(criterion.lastOutputExcerpt, 'stderr xyz');

  const complete = await requestJson(app, '/api/internal/mcp/goal/complete', 'POST', {
    commanderSessionId: runnerId,
    summary: '未满足验收项',
  });
  assert.equal(complete.res.status, 409);
  assert.equal(complete.json.ok, false);
  const failedCriteria = complete.json.failedCriteria as Array<{
    id: string;
    title: string;
    required: boolean;
    status: string;
  }>;
  assert.equal(failedCriteria.length, 1);
  assert.equal(failedCriteria[0].id, 'c_req');
  assert.equal(failedCriteria[0].title, '必填构建');
  assert.equal(failedCriteria[0].required, true);
  assert.equal(failedCriteria[0].status, 'failed');
  const formatted = formatControlPlaneError(409, JSON.stringify(complete.json));
  assert.match(formatted, /Control Plane error \(409\)/);
  assert.match(formatted, /failedCriteria \(1\):/);
  assert.match(formatted, /id=c_req \| title=必填构建 \| required=true \| status=failed/);
});

/* ============================================================
   ⑦ GOAL ATTENTION CALLBACK ↔ CHANNEL MANAGER ACTION LOOP
   ============================================================ */

const OWNER_OPEN_ID = 'ou_goal_owner';
const OWNER_CHAT_ID = 'chat_goal_owner';

class FakeGoalFeishuAdapter implements IMChannelAdapter {
  readonly id = 'feishu';
  private state: ChannelRuntimeState = {
    state: 'disconnected',
    lastError: null,
    connectedAt: null,
  };
  private readonly messageHandlers: ChannelMessageHandler[] = [];
  private readonly stateHandlers: ChannelStateChangeHandler[] = [];
  private readonly cardActionHandlers: ChannelCardActionHandler[] = [];
  readonly cards: Array<{
    chatId: string;
    title: string;
    markdown: string;
    opts?: MarkdownCardOptions;
    messageId: string;
  }> = [];
  private seq = 0;

  async start(): Promise<void> {
    this.state = {
      state: 'connected',
      lastError: null,
      connectedAt: new Date().toISOString(),
    };
    for (const handler of [...this.stateHandlers]) handler({ ...this.state });
  }

  async stop(): Promise<void> {
    this.state = { state: 'disconnected', lastError: null, connectedAt: null };
  }

  getRuntimeState(): ChannelRuntimeState {
    return { ...this.state };
  }

  onMessage(handler: ChannelMessageHandler): void {
    this.messageHandlers.push(handler);
  }

  onStateChange(handler: ChannelStateChangeHandler): void {
    this.stateHandlers.push(handler);
  }

  onCardAction(handler: ChannelCardActionHandler): void {
    this.cardActionHandlers.push(handler);
  }

  async emitMessage(message: IncomingChannelMessage): Promise<void> {
    for (const handler of [...this.messageHandlers]) await handler(message);
  }

  async emitCardAction(event: IMCardActionEvent): Promise<IMCardActionResult | void> {
    return this.cardActionHandlers[0]?.(event);
  }

  async sendMarkdownCard(
    chatId: string,
    title: string,
    markdown: string,
    opts?: MarkdownCardOptions,
  ): Promise<ChannelSendResult> {
    const messageId = `om_goal_card_${++this.seq}`;
    this.cards.push({ chatId, title, markdown, opts, messageId });
    return { messageId };
  }

  async updateMarkdownCard(messageId: string): Promise<ChannelSendResult> {
    return { messageId };
  }

  async sendText(): Promise<ChannelSendResult> {
    return { messageId: `om_goal_text_${++this.seq}` };
  }
}

test('GoalService attention callbacks and ChannelManager action handler close the Feishu loop', async () => {
  const adapter = new FakeGoalFeishuAdapter();
  let manager: ChannelManager | null = null;
  const ctx = setup('dev', {
    onAttention: (evt) => manager?.notifyGoalAttention(evt).then(() => undefined),
  });
  // autoMerge off: keep the ready_to_merge card callback in the loop.
  ctx.db.updateProject(ctx.projectId, { autoMerge: false });
  manager = new ChannelManager({
    db: ctx.db,
    orchestrator: ctx.orchestrator,
    uploadsDir: path.join(ctx.root, 'uploads'),
    broadcast: (message) => ctx.broadcasts.push(message),
    createFeishuAdapter: () => adapter,
    streamThrottleMs: 1,
  });
  try {
    await manager.updateFeishuConfig({ enabled: true, appId: 'cli_test', appSecret: 'sec_test' });
    const code = manager.getFeishuStatus().pairingCode;
    assert.ok(code, 'pairing code should be available');
    await adapter.emitMessage({
      channel: 'feishu',
      messageId: 'om_goal_bind',
      chatId: OWNER_CHAT_ID,
      chatType: 'p2p',
      senderId: OWNER_OPEN_ID,
      text: `/bind ${code}`,
      receivedAt: new Date().toISOString(),
    });

    manager.setGoalActionHandler(async (input) => {
      const goal = ctx.goalStore.getGoal(input.goalId);
      if (!goal || goal.projectId !== input.projectId) {
        return { ok: false, message: '目标与项目不匹配' };
      }
      try {
        if (input.action === 'merge') {
          await ctx.service.mergeGoalToBaseBranch(input.goalId);
          return { ok: true, message: '已确认合入默认分支' };
        }
        await ctx.service.controlGoal(input.goalId, { action: input.action });
        return { ok: true, message: '长程任务操作已执行' };
      } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : String(err) };
      }
    });

    const goal = await ctx.service.createGoal(
      ctx.projectId,
      {
        title: '飞书闭环',
        objective: '验证 waiting_human / ready_to_merge 回调与动作处理器',
        phases: [{ id: 'p1', title: '实现', objective: '', gateType: 'manual' }],
        criteria: [{ id: 'c1', title: '必填验收', kind: 'manual', required: true }],
      },
      { autoStart: true },
    );
    const started = ctx.goalStore.getGoalDetail(goal.id)!;

    const actionEvent = (
      action: 'approve_gate' | 'resume' | 'pause' | 'merge' | 'abort',
      projectId: string,
      messageId: string,
    ): IMCardActionEvent => ({
      channel: 'feishu',
      openId: OWNER_OPEN_ID,
      chatId: OWNER_CHAT_ID,
      messageId,
      value: { kind: 'goal_action', goalId: goal.id, projectId, action },
    });

    // ---- Manual gate: Runner sets phase waiting_gate -> waiting_human callback ----
    const cardsBeforeGate = adapter.cards.length;
    await ctx.service.updatePlanFromRunner(goal.id, {
      phaseId: 'p1',
      status: 'waiting_gate',
      summary: '等待人工门禁确认',
    });
    assert.equal(ctx.goalStore.getGoal(goal.id)?.status, 'waiting_human');
    const gateAttention = ctx.attention.at(-1)!;
    assert.equal(gateAttention.kind, 'waiting_human');
    await waitFor(() => adapter.cards.length > cardsBeforeGate);
    const gateCard = adapter.cards.at(-1)!;
    assert.equal(gateCard.opts?.template, 'orange');
    assert.ok(
      (gateCard.opts?.buttons ?? []).some(
        (button) => button.value.kind === 'goal_action' && button.value.action === 'approve_gate',
      ),
    );

    const gateResult = await adapter.emitCardAction(
      actionEvent('approve_gate', ctx.projectId, 'om_gate_approve'),
    );
    assert.equal(gateResult?.toast?.type, 'success');
    assert.equal(ctx.goalStore.getGoal(goal.id)?.status, 'running');
    assert.equal(
      ctx.goalStore.getGoalDetail(goal.id)?.phases.find((phase) => phase.id === 'p1')?.status,
      'done',
    );

    // ---- requestHumanDecision -> waiting_human callback + card ----
    const cardsBeforeHuman = adapter.cards.length;
    await ctx.service.requestHumanDecision(goal.id, {
      reason: 'need_input',
      summary: '需要人工确认接口契约',
    });
    assert.equal(ctx.goalStore.getGoal(goal.id)?.status, 'waiting_human');
    await waitFor(() => adapter.cards.length > cardsBeforeHuman);
    const humanCard = adapter.cards.at(-1)!;
    assert.equal(humanCard.opts?.template, 'orange');
    assert.ok(humanCard.markdown.includes('需要人工确认接口契约'));

    // Project mismatch is rejected before touching the Goal.
    const mismatch = await adapter.emitCardAction(
      actionEvent('pause', 'other-project', 'om_mismatch'),
    );
    assert.equal(mismatch?.toast?.type, 'error');
    assert.equal(mismatch?.toast?.content, '目标与项目不匹配');
    assert.equal(ctx.goalStore.getGoal(goal.id)?.status, 'waiting_human');

    // Matching pause action goes through controlGoal.
    const paused = await adapter.emitCardAction(actionEvent('pause', ctx.projectId, 'om_pause'));
    assert.equal(paused?.toast?.type, 'success');
    assert.equal(ctx.goalStore.getGoal(goal.id)?.status, 'paused');

    // ---- ready_to_merge callback + merge action ----
    const worktreePath = started.integrationWorktreePath!;
    fs.writeFileSync(path.join(worktreePath, 'goal-partial.txt'), 'card merge\n');
    git(worktreePath, ['add', '-A']);
    git(worktreePath, ['commit', '-q', '-m', 'goal card change']);
    await ctx.service.recordCriterionResultFromRunner(goal.id, { criterionId: 'c1', status: 'passed' });
    const cardsBeforeMerge = adapter.cards.length;
    const completed = await ctx.service.completeGoalFromRunner(goal.id, '验收全部通过');
    assert.equal(completed.ok, true);
    assert.equal(ctx.goalStore.getGoal(goal.id)?.status, 'ready_to_merge');
    const mergeAttention = ctx.attention.at(-1)!;
    assert.equal(mergeAttention.kind, 'ready_to_merge');
    await waitFor(() => adapter.cards.length > cardsBeforeMerge);
    const mergeCard = adapter.cards.at(-1)!;
    assert.equal(mergeCard.opts?.template, 'green');
    assert.ok(
      (mergeCard.opts?.buttons ?? []).some(
        (button) => button.value.kind === 'goal_action' && button.value.action === 'merge',
      ),
    );

    fs.writeFileSync(path.join(worktreePath, 'goal-loop.txt'), 'merged by card action\n');
    git(worktreePath, ['add', '-A']);
    git(worktreePath, ['commit', '-q', '-m', 'goal loop change']);

    const merged = await adapter.emitCardAction(actionEvent('merge', ctx.projectId, 'om_merge'));
    assert.equal(merged?.toast?.type, 'success');
    assert.equal(ctx.goalStore.getGoal(goal.id)?.status, 'merged');
    assert.equal(
      fs.readFileSync(path.join(ctx.repoPath, 'goal-loop.txt'), 'utf8').replace(/\r\n/g, '\n'),
      'merged by card action\n',
    );
  } finally {
    await manager.stop();
  }
});

/* ============================================================
   RUNNER PLAN UPDATE HARD GATES
   ============================================================ */

async function expectGoalError(
  fn: () => Promise<unknown>,
  status: number,
  code: string,
): Promise<GoalServiceError> {
  let captured: unknown;
  await assert.rejects(fn, (err: unknown) => {
    captured = err;
    return true;
  });
  assert.ok(captured instanceof GoalServiceError);
  assert.equal(captured.status, status);
  assert.equal(captured.code, code);
  return captured;
}

test('updatePlanFromRunner rejects phase done until required phase criteria pass', async () => {
  const ctx = setup();
  const goal = await ctx.service.createGoal(ctx.projectId, {
    title: '阶段验收门禁',
    objective: '阶段有未通过必选验收项时不能标 done',
    phases: [{ id: 'p1', title: '实现', objective: '', gateType: 'auto' }],
    criteria: [
      { id: 'c1', title: '构建通过', kind: 'command', command: 'pnpm build', phaseId: 'p1', required: true },
      { id: 'c2', title: '可选说明', kind: 'manual', phaseId: 'p1', required: false },
    ],
  });

  const error = await expectGoalError(
    () => ctx.service.updatePlanFromRunner(goal.id, { phaseId: 'p1', status: 'done' }),
    409,
    'phase_criteria_unmet',
  );
  assert.match(error.message, /构建通过/);
  assert.equal(ctx.goalStore.getGoalDetail(goal.id)!.phases[0].status, 'pending');

  await ctx.service.recordCriterionResultFromRunner(goal.id, { criterionId: 'c1', status: 'passed' });
  const done = await ctx.service.updatePlanFromRunner(goal.id, { phaseId: 'p1', status: 'done' });
  assert.equal(done.phases.find((phase) => phase.id === 'p1')?.status, 'done');
});

test('updatePlanFromRunner enforces manual gate and stays idempotent after approve_gate', async () => {
  const ctx = setup();
  const goal = await ctx.service.createGoal(ctx.projectId, {
    title: '人工门禁',
    objective: 'Runner 不能直接把人工门禁标 done',
    phases: [{ id: 'p1', title: '人工验收', objective: '', gateType: 'manual' }],
    criteria: [],
  });

  await expectGoalError(
    () => ctx.service.updatePlanFromRunner(goal.id, { phaseId: 'p1', status: 'done' }),
    409,
    'manual_gate_required',
  );

  const waiting = await ctx.service.updatePlanFromRunner(goal.id, {
    phaseId: 'p1',
    status: 'waiting_gate',
  });
  assert.equal(waiting.phases.find((phase) => phase.id === 'p1')?.status, 'waiting_gate');

  await ctx.service.controlGoal(goal.id, { action: 'approve_gate', phaseId: 'p1' });
  assert.equal(
    ctx.goalStore.getGoalDetail(goal.id)!.phases.find((phase) => phase.id === 'p1')?.status,
    'done',
  );

  const idempotent = await ctx.service.updatePlanFromRunner(goal.id, {
    phaseId: 'p1',
    status: 'done',
    summary: '人工确认后幂等重复',
  });
  assert.equal(idempotent.phases.find((phase) => phase.id === 'p1')?.status, 'done');
  assert.equal(idempotent.phases.find((phase) => phase.id === 'p1')?.summary, '人工确认后幂等重复');
});

test('updatePlanFromRunner blocks running until predecessors are done or skipped', async () => {
  const ctx = setup();
  const goal = await ctx.service.createGoal(ctx.projectId, {
    title: '前置阶段门禁',
    objective: '前置阶段未完成时不能启动后置阶段',
    phases: [
      { id: 'p1', title: '阶段一', objective: '', gateType: 'auto' },
      { id: 'p2', title: '阶段二', objective: '', gateType: 'auto' },
    ],
    criteria: [
      { id: 'c1', title: '阶段一验收', kind: 'manual', phaseId: 'p1', required: true },
    ],
  });

  const error = await expectGoalError(
    () => ctx.service.updatePlanFromRunner(goal.id, { phaseId: 'p2', status: 'running' }),
    409,
    'phase_predecessor_incomplete',
  );
  assert.match(error.message, /阶段一/);

  await ctx.service.recordCriterionResultFromRunner(goal.id, { criterionId: 'c1', status: 'passed' });
  const batch = await ctx.service.updatePlanFromRunner(goal.id, {
    phases: [
      { phaseId: 'p2', status: 'running' },
      { phaseId: 'p1', status: 'done' },
    ],
  });
  assert.equal(batch.phases.find((phase) => phase.id === 'p1')?.status, 'done');
  assert.equal(batch.phases.find((phase) => phase.id === 'p2')?.status, 'running');
});

test('updatePlanFromRunner validation failure writes neither planMd nor any phase status', async () => {
  const ctx = setup();
  const goal = await ctx.service.createGoal(ctx.projectId, {
    title: '原子校验',
    objective: '失败校验不产生部分写入',
    planMd: '# Original Plan',
    phases: [
      { id: 'p1', title: '阶段一', objective: '', gateType: 'auto' },
      { id: 'p2', title: '人工阶段', objective: '', gateType: 'manual' },
    ],
    criteria: [],
  });

  await expectGoalError(
    () =>
      ctx.service.updatePlanFromRunner(goal.id, {
        planMd: '# Must Not Persist',
        phases: [
          { phaseId: 'p1', status: 'done', summary: '不应写入的摘要' },
          { phaseId: 'p2', status: 'done' },
        ],
      }),
    409,
    'manual_gate_required',
  );

  const after = ctx.goalStore.getGoalDetail(goal.id)!;
  assert.equal(after.planMd, '# Original Plan');
  assert.equal(after.phases.find((phase) => phase.id === 'p1')?.status, 'pending');
  assert.equal(after.phases.find((phase) => phase.id === 'p1')?.summary, undefined);
  assert.equal(after.phases.find((phase) => phase.id === 'p2')?.status, 'pending');
  assert.deepEqual(
    fs.readdirSync(path.join(ctx.goalsDir, ctx.projectId, goal.id, 'plan-history')),
    ['v1.md'],
  );
});

test("controlGoal start launches a draft Goal through the full start path", async () => {
  const ctx = setup();
  const goal = await ctx.service.createGoal(ctx.projectId, {
    title: '草稿启动',
    objective: '通过 goal_control start 启动草稿',
    planMd: '# Draft Plan',
    phases: [{ id: 'p1', title: '实现', objective: '', gateType: 'auto' }],
    criteria: [{ id: 'c1', title: '构建通过', kind: 'command', command: 'node -e "process.exit(0)"', required: true }],
  });
  assert.equal(goal.status, 'draft');

  const started = await ctx.service.controlGoal(goal.id, { action: 'start' });
  assert.equal(started.status, 'running');
  assert.ok(started.integrationWorktreePath);
  assert.ok(fs.existsSync(started.integrationWorktreePath!));
  assert.ok(started.runnerSessionId);
  assert.ok(started.baseline?.commitSha);

  const goalDir = path.join(ctx.goalsDir, ctx.projectId, goal.id);
  assert.ok(fs.existsSync(path.join(goalDir, 'evidence', 'baseline.json')));

  const runner = ctx.db.getSession(started.runnerSessionId!)!;
  assert.equal(runner.goalId, goal.id);
  assert.equal(runner.worktreePath, started.integrationWorktreePath);
  assert.ok(ctx.turns.some((turn) => turn.sessionId === runner.id), 'Goal Runner turn should be started');

  assert.equal(started.phases.find((phase) => phase.id === 'p1')?.status, 'running');
  assert.ok(
    ctx.goalStore.listGoalEvents(goal.id).some((event) => event.kind === 'started'),
    "start via goal_control must emit a 'started' event",
  );
});

test('controlGoal resume on a draft delegates to startGoal instead of flipping status', async () => {
  const ctx = setup();
  const goal = await ctx.service.createGoal(ctx.projectId, {
    title: '草稿恢复走启动',
    objective: 'resume 遇到 draft 必须走完整启动路径',
    planMd: '# Draft Plan',
    phases: [
      { id: 'p1', title: '阶段一', objective: '', gateType: 'auto' },
      { id: 'p2', title: '阶段二', objective: '', gateType: 'auto' },
    ],
    criteria: [],
  });
  assert.equal(goal.status, 'draft');
  assert.ok(!goal.integrationWorktreePath);

  const resumed = await ctx.service.controlGoal(goal.id, { action: 'resume', note: '直接开始' });
  assert.equal(resumed.status, 'running');
  assert.ok(resumed.integrationWorktreePath);
  assert.ok(fs.existsSync(resumed.integrationWorktreePath!));
  assert.ok(resumed.baseline?.commitSha);
  assert.ok(resumed.runnerSessionId);

  const goalDir = path.join(ctx.goalsDir, ctx.projectId, goal.id);
  assert.ok(fs.existsSync(path.join(goalDir, 'evidence', 'baseline.json')));

  assert.equal(resumed.phases.find((phase) => phase.id === 'p1')?.status, 'running');
  assert.equal(resumed.phases.find((phase) => phase.id === 'p2')?.status, 'pending');
  assert.ok(
    ctx.goalStore.listGoalEvents(goal.id).some((event) => event.kind === 'started'),
    "resume on draft must emit a 'started' event via startGoal",
  );
  assert.ok(
    ctx.turns.some((turn) => turn.sessionId === resumed.runnerSessionId),
    'resume on draft must create the Goal Runner session',
  );
});

/* ============================================================
   ⑦ WORKSPACE TOPOLOGY GUARDRAILS (no-git / multi-git)
   ============================================================ */

test('no-git workspace rejects draft/create/start with 409 workspace_no_git', async () => {
  const workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-goal-nogit-'));
  const ctx = setup('main', {
    repoPath: workspacePath,
    defaultBranch: 'main',
    workspaceType: 'no-git',
  });

  const draftError = await expectGoalError(
    () => ctx.service.draftGoalBlueprint(ctx.projectId, { prompt: '实现一个功能' }),
    409,
    'workspace_no_git',
  );
  assert.match(draftError.message, /初始化 Git/);

  await expectGoalError(
    () => ctx.service.upsertDraftGoalFromBlueprint(ctx.projectId, { prompt: '实现一个功能' }),
    409,
    'workspace_no_git',
  );

  await expectGoalError(
    () => ctx.service.createGoal(ctx.projectId, { title: '无 Git Goal', objective: '应被拦截' }),
    409,
    'workspace_no_git',
  );

  const legacy = ctx.goalStore.createGoal(
    ctx.projectId,
    { title: '历史 Goal', objective: '模拟无 Git 工作区中的既有 Goal' },
    { integrationBranch: 'sa/goal-legacy', baseBranch: 'main' },
  );
  await expectGoalError(() => ctx.service.startGoal(legacy.id), 409, 'workspace_no_git');
});

test('multi-git workspace requires a valid baseRepoId for draft/create/start/merge', async () => {
  const { workspacePath, repos } = makeMultiGitWorkspace([
    {
      repoId: 'alpha',
      branch: 'release/alpha',
      scripts: { build: 'node -e "process.exit(0)"' },
    },
    {
      repoId: 'beta',
      branch: 'release/beta',
      scripts: { lint: 'node -e "process.exit(0)"' },
    },
  ]);
  const ctx = setup('main', {
    repoPath: workspacePath,
    defaultBranch: 'main',
    workspaceType: 'multi-git',
    repos,
  });

  const missingDraft = await expectGoalError(
    () => ctx.service.draftGoalBlueprint(ctx.projectId, { prompt: '实现一个功能' }),
    400,
    'invalid_base_repo',
  );
  assert.match(missingDraft.message, /alpha/);
  assert.match(missingDraft.message, /beta/);

  await expectGoalError(
    () =>
      ctx.service.draftGoalBlueprint(ctx.projectId, {
        prompt: '实现一个功能',
        baseRepoId: 'missing',
      }),
    400,
    'invalid_base_repo',
  );
  await expectGoalError(
    () => ctx.service.createGoal(ctx.projectId, { title: '缺仓库', objective: '应被拦截' }),
    400,
    'invalid_base_repo',
  );
  await expectGoalError(
    () =>
      ctx.service.createGoal(ctx.projectId, {
        title: '错仓库',
        objective: '应被拦截',
        baseRepoId: 'missing',
      }),
    400,
    'invalid_base_repo',
  );
  await expectGoalError(
    () => ctx.service.upsertDraftGoalFromBlueprint(ctx.projectId, { prompt: '实现一个功能' }),
    400,
    'invalid_base_repo',
  );

  const legacy = ctx.goalStore.createGoal(
    ctx.projectId,
    { title: '历史多仓 Goal', objective: '缺少 baseRepoId' },
    { integrationBranch: 'sa/goal-legacy-multi', baseBranch: 'release/alpha' },
  );
  await expectGoalError(() => ctx.service.startGoal(legacy.id), 400, 'invalid_base_repo');
  await expectGoalError(() => ctx.service.mergeGoalToBaseBranch(legacy.id), 400, 'invalid_base_repo');
});

test('multi-git workspace persists baseRepoId and lands worktree/baseline/merge in the target sub-repo', async () => {
  const { workspacePath, repos } = makeMultiGitWorkspace([
    {
      repoId: 'alpha',
      branch: 'release/alpha',
      scripts: {
        build: 'node -e "console.log(\'alpha-build\')"',
        test: 'node -e "console.log(\'alpha-test\')"',
      },
    },
    {
      repoId: 'beta',
      branch: 'release/beta',
      scripts: { lint: 'node -e "console.log(\'beta-lint\')"' },
    },
  ]);
  const ctx = setup('main', {
    repoPath: workspacePath,
    defaultBranch: 'main',
    workspaceType: 'multi-git',
    repos,
  });
  const alphaPath = path.join(workspacePath, 'alpha');
  const betaPath = path.join(workspacePath, 'beta');

  const draft = await ctx.service.draftGoalBlueprint(ctx.projectId, {
    prompt: '为 alpha 增加功能',
    baseRepoId: 'alpha',
  });
  assert.ok(draft.assumptions.some((item) => item.includes('release/alpha')));
  assert.ok(draft.criteria.some((criterion) => criterion.command === 'npm run build'));
  assert.ok(draft.criteria.some((criterion) => criterion.command === 'npm test'));
  assert.ok(!draft.criteria.some((criterion) => criterion.command?.includes('lint')));

  const explicitCriteria = [
    {
      title: '构建通过',
      kind: 'command' as const,
      command: 'node -e "process.exit(0)"',
      required: true,
    },
  ];
  const { goal: alphaDraft } = await ctx.service.upsertDraftGoalFromBlueprint(ctx.projectId, {
    prompt: '为 alpha 增加功能',
    baseRepoId: 'alpha',
    criteria: explicitCriteria,
  });
  assert.equal(alphaDraft.baseRepoId, 'alpha');
  assert.equal(alphaDraft.baseBranch, 'release/alpha');
  assert.equal(ctx.goalStore.getGoal(alphaDraft.id)?.baseRepoId, 'alpha');

  const { goal: betaDraft } = await ctx.service.upsertDraftGoalFromBlueprint(ctx.projectId, {
    goalId: alphaDraft.id,
    prompt: '改为 beta',
    baseRepoId: 'beta',
    criteria: explicitCriteria,
  });
  assert.equal(betaDraft.id, alphaDraft.id);
  assert.equal(betaDraft.baseRepoId, 'beta');
  assert.equal(betaDraft.baseBranch, 'release/beta');
  assert.equal(ctx.goalStore.getGoal(betaDraft.id)?.baseRepoId, 'beta');

  const { goal: retargeted } = await ctx.service.upsertDraftGoalFromBlueprint(ctx.projectId, {
    goalId: alphaDraft.id,
    prompt: '回到 alpha',
    baseRepoId: 'alpha',
    criteria: explicitCriteria,
  });
  assert.equal(retargeted.baseRepoId, 'alpha');
  assert.equal(retargeted.baseBranch, 'release/alpha');

  const started = await ctx.service.startGoal(retargeted.id);
  assert.equal(started.status, 'running');
  assert.equal(started.baseRepoId, 'alpha');
  assert.equal(started.baseBranch, 'release/alpha');
  assert.ok(started.integrationWorktreePath);
  assert.ok(fs.existsSync(started.integrationWorktreePath!));
  assert.equal(started.baseline?.checks.length, 0);
  assert.equal(started.baseline?.baseBranch, 'release/alpha');
  assert.ok(started.baseline?.commitSha);
  assert.notEqual(git(alphaPath, ['branch', '--list', started.integrationBranch]), '');
  assert.equal(git(betaPath, ['branch', '--list', started.integrationBranch]), '');
  await ctx.service.recordCriterionResultFromRunner(started.id, {
    criterionId: started.criteria[0].id,
    status: 'passed',
  });

  const worktreePath = started.integrationWorktreePath!;
  fs.writeFileSync(path.join(worktreePath, 'goal-output.txt'), 'alpha done\n');
  git(worktreePath, ['add', '-A']);
  git(worktreePath, ['commit', '-q', '-m', 'goal change in alpha']);

  const merged = await ctx.service.mergeGoalToBaseBranch(started.id);
  assert.equal(merged.goal.status, 'merged');
  assert.equal(merged.merge.targetBranch, 'release/alpha');
  assert.equal(merged.merge.worktreeRemoved, true);
  assert.equal(fs.existsSync(worktreePath), false);
  assert.equal(git(alphaPath, ['rev-parse', '--abbrev-ref', 'HEAD']), 'release/alpha');
  assert.equal(
    fs.readFileSync(path.join(alphaPath, 'goal-output.txt'), 'utf8').replace(/\r\n/g, '\n'),
    'alpha done\n',
  );
  assert.equal(fs.existsSync(path.join(betaPath, 'goal-output.txt')), false);
  assert.equal(git(betaPath, ['rev-parse', '--abbrev-ref', 'HEAD']), 'release/beta');

  const betaGoal = await ctx.service.createGoal(ctx.projectId, {
    title: 'Beta 目标',
    objective: '验证 createGoal 透传 baseRepoId 并使用子仓默认分支',
    baseRepoId: 'beta',
  });
  assert.equal(betaGoal.baseRepoId, 'beta');
  assert.equal(betaGoal.baseBranch, 'release/beta');
  assert.equal(ctx.goalStore.getGoal(betaGoal.id)?.baseRepoId, 'beta');
});

test('single-git workspace keeps legacy root-repo behavior and null baseRepoId', async () => {
  const ctx = setup('dev');

  const draft = await ctx.service.draftGoalBlueprint(ctx.projectId, { prompt: '单仓回归' });
  assert.ok(draft.assumptions.some((item) => item.includes('dev')));
  assert.ok(draft.criteria.some((criterion) => criterion.command === 'npm run build'));

  const goal = await ctx.service.createGoal(ctx.projectId, {
    title: '单仓 Goal',
    objective: '保持既有单仓行为',
    baseBranch: 'dev',
  });
  assert.equal(goal.baseRepoId, null);
  assert.equal(goal.baseBranch, 'dev');
  assert.equal(ctx.goalStore.getGoal(goal.id)?.baseRepoId, null);

  const started = await ctx.service.startGoal(goal.id);
  assert.equal(started.status, 'running');
  assert.ok(started.integrationWorktreePath);
  assert.ok(fs.existsSync(started.integrationWorktreePath!));
  assert.equal(git(ctx.repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']), 'dev');
});

/* ============================================================
   GOAL LONG-RUNNING STATE MACHINE (WAVE 1B)
   ============================================================ */

test('auto gate advances completed phase, wakes runner, and marks final phase ready_to_merge', async () => {
  const ctx = setup();
  // autoMerge off: final phase completion must stop at ready_to_merge here.
  ctx.db.updateProject(ctx.projectId, { autoMerge: false });
  const goal = await ctx.service.createGoal(ctx.projectId, {
    title: '自动阶段推进',
    objective: '自动门禁通过后确定性推进阶段',
    phases: [
      { id: 'p1', title: '阶段一', objective: '', gateType: 'auto' },
      { id: 'p2', title: '阶段二', objective: '', gateType: 'auto' },
    ],
    criteria: [
      {
        id: 'c1',
        title: '阶段一验收',
        kind: 'command',
        command: 'node -e "process.exit(0)"',
        phaseId: 'p1',
        required: true,
      },
      {
        id: 'c2',
        title: '阶段二验收',
        kind: 'command',
        command: 'node -e "process.exit(0)"',
        phaseId: 'p2',
        required: true,
      },
    ],
  });
  const started = await ctx.service.startGoal(goal.id);
  fs.writeFileSync(path.join(started.integrationWorktreePath!, 'auto-gate.txt'), 'gate\n');
  git(started.integrationWorktreePath!, ['add', '-A']);
  git(started.integrationWorktreePath!, ['commit', '-q', '-m', 'auto gate change']);

  const wakeups: Array<{ goalId: string; message?: string }> = [];
  const originalWakeup = ctx.orchestrator.sendGoalRunnerWakeup.bind(ctx.orchestrator);
  ctx.orchestrator.sendGoalRunnerWakeup = async (goalId, message) => {
    wakeups.push({ goalId, message });
    return originalWakeup(goalId, message);
  };

  const first = await ctx.service.recordCriterionResultFromRunner(goal.id, {
    criterionId: 'c1',
    status: 'passed',
  });
  assert.equal(first.autoAdvanced?.completedPhaseId, 'p1');
  assert.equal(first.autoAdvanced?.nextPhaseId, 'p2');
  assert.equal(first.goal.status, 'running');
  assert.equal(first.goal.phases.find((phase) => phase.id === 'p1')?.status, 'done');
  assert.equal(first.goal.phases.find((phase) => phase.id === 'p2')?.status, 'running');
  assert.equal(wakeups.length, 1);
  assert.equal(wakeups[0].goalId, goal.id);
  assert.match(wakeups[0].message ?? '', /阶段二/);
  const systemPhaseEvents = ctx.goalStore
    .listGoalEvents(goal.id)
    .filter((event) => event.kind === 'phase_changed' && event.actor === 'system');
  assert.ok(systemPhaseEvents.some((event) => event.payload?.phaseId === 'p1'));
  assert.ok(systemPhaseEvents.some((event) => event.payload?.phaseId === 'p2'));
  assert.match(ctx.service.getGoalLedger(goal.id)!, /阶段二/);

  const second = await ctx.service.recordCriterionResultFromRunner(goal.id, {
    criterionId: 'c2',
    status: 'passed',
  });
  assert.equal(second.autoAdvanced?.completedPhaseId, 'p2');
  assert.equal(second.autoAdvanced?.nextPhaseId, null);
  assert.equal(second.autoAdvanced?.readyToMerge, true);
  assert.equal(second.goal.status, 'ready_to_merge');
  assert.ok(second.goal.phases.every((phase) => phase.status === 'done'));
  assert.ok(ctx.attention.some((evt) => evt.kind === 'ready_to_merge'));
  assert.ok(
    ctx.broadcasts.some((msg) => msg.type === 'goal.approval_required' && msg.goalId === goal.id),
  );
});

test('manual gate phase never auto-completes even when all required criteria pass', async () => {
  const ctx = setup();
  const goal = await ctx.service.createGoal(ctx.projectId, {
    title: '人工门禁不自动完成',
    objective: '人工门禁必须由用户 approve_gate 确认',
    phases: [{ id: 'p1', title: '人工验收', objective: '', gateType: 'manual' }],
    criteria: [
      { id: 'c1', title: '人工确认', kind: 'manual', phaseId: 'p1', required: true },
    ],
  });
  await ctx.service.startGoal(goal.id);

  const result = await ctx.service.recordCriterionResultFromRunner(goal.id, {
    criterionId: 'c1',
    status: 'passed',
  });
  assert.equal(result.criterion.status, 'passed');
  assert.equal(result.autoAdvanced, undefined);
  assert.equal(result.goal.status, 'running');
  assert.equal(result.goal.phases.find((phase) => phase.id === 'p1')?.status, 'running');
});

test('verifyCriterionByCommand executes real node command, writes evidence, and auto-advances', async () => {
  const ctx = setup();
  const goal = await ctx.service.createGoal(ctx.projectId, {
    title: '命令验收直跑',
    objective: '服务端直接执行命令验收',
    phases: [
      { id: 'p1', title: '阶段一', objective: '', gateType: 'auto' },
      { id: 'p2', title: '阶段二', objective: '', gateType: 'auto' },
    ],
    criteria: [
      {
        id: 'c1',
        title: '打印 ok',
        kind: 'command',
        command: 'node -e "console.log(\'ok\')"',
        phaseId: 'p1',
        required: true,
      },
      { id: 'c2', title: '阶段二待办', kind: 'manual', phaseId: 'p2', required: true },
    ],
  });
  const started = await ctx.service.startGoal(goal.id);
  assert.ok(started.integrationWorktreePath);

  const verified = await ctx.service.verifyCriterionByCommand(goal.id, 'c1');
  assert.equal(verified.exitCode, 0);
  assert.equal(verified.status, 'passed');
  assert.equal(verified.criterion.evidencePath, 'evidence/c1.log');
  assert.match(verified.lastOutputExcerpt ?? '', /ok/);
  assert.match(
    ctx.goalFiles.readEvidenceFile(ctx.projectId, goal.id, 'evidence/c1.log') ?? '',
    /ok/,
  );
  assert.ok(fs.existsSync(path.join(ctx.goalsDir, ctx.projectId, goal.id, 'evidence', 'c1.log')));
  assert.equal(verified.autoAdvanced?.completedPhaseId, 'p1');
  assert.equal(verified.autoAdvanced?.nextPhaseId, 'p2');
  assert.equal(verified.goal.phases.find((phase) => phase.id === 'p1')?.status, 'done');
  assert.equal(verified.goal.phases.find((phase) => phase.id === 'p2')?.status, 'running');
});

test('verifyCriterionByCommand records failed command without advancing and validates bounds', async () => {
  const ctx = setup();
  const goal = await ctx.service.createGoal(ctx.projectId, {
    title: '命令验收失败',
    objective: '失败命令不推进阶段',
    phases: [{ id: 'p1', title: '阶段一', objective: '', gateType: 'auto' }],
    criteria: [
      {
        id: 'c_fail',
        title: '会失败的命令',
        kind: 'command',
        command: 'node -e "console.error(\'boom\'); process.exit(2)"',
        phaseId: 'p1',
        required: true,
      },
      { id: 'c_manual', title: '人工项', kind: 'manual', phaseId: 'p1', required: true },
    ],
  });

  await assert.rejects(
    () => ctx.service.verifyCriterionByCommand(goal.id, 'c_fail'),
    (err: unknown) =>
      err instanceof GoalServiceError && err.status === 409 && err.message.includes('worktree'),
  );
  await assert.rejects(
    () => ctx.service.verifyCriterionByCommand(goal.id, 'c_manual'),
    (err: unknown) => err instanceof GoalServiceError && err.status === 400,
  );

  await ctx.service.startGoal(goal.id);
  const failed = await ctx.service.verifyCriterionByCommand(goal.id, 'c_fail');
  assert.equal(failed.exitCode, 2);
  assert.equal(failed.status, 'failed');
  assert.match(failed.lastOutputExcerpt ?? '', /boom/);
  assert.ok(
    fs.existsSync(path.join(ctx.goalsDir, ctx.projectId, goal.id, 'evidence', 'c_fail.log')),
  );
  assert.equal(failed.autoAdvanced, undefined);
  assert.equal(failed.goal.status, 'running');
  assert.equal(failed.goal.phases.find((phase) => phase.id === 'p1')?.status, 'running');
});

test('controlGoal pause cancels runner and all active operator sessions for the goal', async () => {
  const ctx = setup();
  const goal = await ctx.service.createGoal(ctx.projectId, {
    title: '暂停联停',
    objective: '暂停时停止 Runner 与全部在途 Operator',
    phases: [{ id: 'p1', title: '实施', objective: '', gateType: 'auto' }],
    criteria: [{ id: 'c1', title: '待验收', kind: 'manual', phaseId: 'p1', required: true }],
  });
  const started = await ctx.service.startGoal(goal.id);
  const runnerId = started.runnerSessionId!;
  const makeOp = (
    status: 'running' | 'queued' | 'waiting_approval' | 'idle',
    goalId = goal.id,
  ) =>
    ctx.db.createSession({
      projectId: ctx.projectId,
      goalId,
      role: 'operator',
      title: `op-${status}`,
      nodeId: 'local-test',
      harnessId: 'harness-test',
      modelId: 'test-model',
      branch: 'dev',
      baseBranch: 'dev',
      worktreePath: ctx.repoPath,
      permissionLevel: 'workspace-auto',
      status,
    });
  const opRunning = makeOp('running');
  const opQueued = makeOp('queued');
  const opWaiting = makeOp('waiting_approval');
  const opIdle = makeOp('idle');
  const opOtherGoal = makeOp('running', 'goal_other');

  const cancelled: string[] = [];
  const originalCancel = ctx.orchestrator.cancelSession.bind(ctx.orchestrator);
  ctx.orchestrator.cancelSession = (sessionId: string) => {
    cancelled.push(sessionId);
    return originalCancel(sessionId);
  };

  const paused = await ctx.service.controlGoal(goal.id, {
    action: 'pause',
    note: '等待外部依赖',
  });
  assert.equal(paused.status, 'paused');
  assert.equal(paused.pauseReason, '等待外部依赖');
  assert.ok(cancelled.includes(runnerId));
  assert.ok(cancelled.includes(opRunning.id));
  assert.ok(cancelled.includes(opQueued.id));
  assert.ok(cancelled.includes(opWaiting.id));
  assert.ok(!cancelled.includes(opIdle.id));
  assert.ok(!cancelled.includes(opOtherGoal.id));
  assert.equal(cancelled.length, 4);

  const pausedEvent = ctx.goalStore
    .listGoalEvents(goal.id)
    .filter((event) => event.kind === 'paused')
    .at(-1)!;
  assert.equal(pausedEvent.actor, 'user');
  assert.match(pausedEvent.summary, /等待外部依赖/);
  assert.match(pausedEvent.summary, /已停止 4 个在途任务/);
  assert.equal(pausedEvent.payload?.activePhaseId, 'p1');
  assert.deepEqual(
    [...((pausedEvent.payload?.cancelledSessionIds as string[]) ?? [])].sort(),
    [runnerId, opRunning.id, opQueued.id, opWaiting.id].sort(),
  );
});

test('controlGoal resume recreates runner on wakeup failure or missing runner and recovers from failed', async () => {
  const ctx = setup();
  const goal = await ctx.service.createGoal(ctx.projectId, {
    title: '断点续跑',
    objective: '暂停后从当前阶段断点恢复并兜底重建 Runner',
    phases: [
      { id: 'p1', title: '阶段一', objective: '', gateType: 'auto' },
      { id: 'p2', title: '阶段二', objective: '', gateType: 'auto' },
    ],
    criteria: [
      { id: 'c1', title: '阶段一验收', kind: 'manual', phaseId: 'p1', required: true },
      { id: 'c2', title: '阶段二验收', kind: 'manual', phaseId: 'p2', required: true },
    ],
  });
  await ctx.service.startGoal(goal.id);
  await ctx.service.recordCriterionResultFromRunner(goal.id, {
    criterionId: 'c1',
    status: 'passed',
  });
  const paused = await ctx.service.controlGoal(goal.id, {
    action: 'pause',
    note: '等待外部依赖',
  });
  const oldRunnerId = paused.runnerSessionId!;
  assert.equal(paused.phases.find((phase) => phase.id === 'p1')?.status, 'done');
  assert.equal(paused.phases.find((phase) => phase.id === 'p2')?.status, 'running');

  const createdPrompts: string[] = [];
  const originalCreate = ctx.orchestrator.createAndRunGoalRunnerSession.bind(ctx.orchestrator);
  ctx.orchestrator.createAndRunGoalRunnerSession = async (goalId, prompt) => {
    createdPrompts.push(prompt ?? '');
    return originalCreate(goalId, prompt);
  };
  let wakeupAttempts = 0;
  ctx.orchestrator.sendGoalRunnerWakeup = async () => {
    wakeupAttempts += 1;
    throw new Error('wakeup failed');
  };

  const resumed = await ctx.service.controlGoal(goal.id, {
    action: 'resume',
    note: '继续处理阶段二',
  });
  assert.equal(resumed.status, 'running');
  assert.equal(resumed.pauseReason, null);
  assert.notEqual(resumed.runnerSessionId, oldRunnerId);
  assert.ok(resumed.runnerSessionId);
  assert.equal(wakeupAttempts, 1);
  assert.equal(createdPrompts.length, 1);
  assert.match(createdPrompts[0], /等待外部依赖/);
  assert.match(createdPrompts[0], /阶段二/);
  assert.match(createdPrompts[0], /阶段二验收/);
  assert.match(createdPrompts[0], /继续处理阶段二/);
  assert.equal(resumed.phases.find((phase) => phase.id === 'p1')?.status, 'done');
  assert.equal(resumed.phases.find((phase) => phase.id === 'p2')?.status, 'running');
  const newRunner = ctx.db.getSession(resumed.runnerSessionId!)!;
  assert.equal(newRunner.goalId, goal.id);
  assert.equal(newRunner.worktreePath, resumed.integrationWorktreePath);

  ctx.goalStore.updateGoal(goal.id, {
    status: 'failed',
    pauseReason: 'runner_crashed',
    runnerSessionId: null,
  });
  const resumedFromFailed = await ctx.service.controlGoal(goal.id, {
    action: 'resume',
    note: '故障恢复',
  });
  assert.equal(resumedFromFailed.status, 'running');
  assert.equal(resumedFromFailed.pauseReason, null);
  assert.ok(resumedFromFailed.runnerSessionId);
  assert.notEqual(resumedFromFailed.runnerSessionId, resumed.runnerSessionId);
  assert.equal(wakeupAttempts, 1);
  assert.equal(createdPrompts.length, 2);
  assert.match(createdPrompts[1], /runner_crashed/);
  assert.match(createdPrompts[1], /故障恢复/);
  assert.equal(resumedFromFailed.phases.find((phase) => phase.id === 'p1')?.status, 'done');
  assert.equal(resumedFromFailed.phases.find((phase) => phase.id === 'p2')?.status, 'running');
});

test('reconcileRunningGoalsOnStartup writes the restart pause exactly once', async () => {
  const ctx = setup();
  const goal = await ctx.service.createGoal(ctx.projectId, {
    title: '重启自检',
    objective: '服务重启后自动暂停僵尸 running Goal',
    phases: [{ id: 'p1', title: '阶段一', objective: '', gateType: 'auto' }],
  });
  await ctx.service.startGoal(goal.id);
  assert.equal(ctx.goalStore.getGoal(goal.id)?.status, 'running');

  // Simulate the two boot paths that both used to pause running Goals:
  // the DB-level stale session recovery and the GoalService reconciliation.
  ctx.db.recoverStaleRunningSessions();
  const recovered = ctx.service.reconcileRunningGoalsOnStartup();

  // The store already flipped the Goal: reconciliation adopts it for ledger/WS
  // refresh but must not write a second pause.
  assert.deepEqual(recovered.map((goal) => goal.id), [goal.id]);
  assert.equal(ctx.goalStore.getGoal(goal.id)?.status, 'paused');
  assert.equal(ctx.goalStore.getGoal(goal.id)?.pauseReason, 'control_plane_restart');

  const pausedEvents = ctx.goalStore
    .listGoalEvents(goal.id)
    .filter((event) => event.kind === 'paused');
  assert.equal(pausedEvents.length, 1);
  assert.equal(pausedEvents[0].actor, 'system');
  assert.equal(pausedEvents[0].payload?.reason, 'control_plane_restart');
  assert.deepEqual(ctx.service.reconcileRunningGoalsOnStartup(), []);

  // A pure service-side pass (no DB recovery first) still pauses + syncs the ledger.
  const ctx2 = setup();
  const goal2 = await ctx2.service.createGoal(ctx2.projectId, {
    title: '重启自检 2',
    objective: '单独走 reconcile 也能暂停',
    phases: [{ id: 'p1', title: '阶段一', objective: '', gateType: 'auto' }],
  });
  await ctx2.service.startGoal(goal2.id);
  const recovered2 = ctx2.service.reconcileRunningGoalsOnStartup();
  assert.equal(recovered2.length, 1);
  assert.equal(recovered2[0].id, goal2.id);
  assert.equal(recovered2[0].status, 'paused');
  assert.equal(recovered2[0].pauseReason, 'control_plane_restart');
  assert.equal(
    ctx2.goalStore.listGoalEvents(goal2.id).filter((event) => event.kind === 'paused').length,
    1,
  );
  assert.match(ctx2.service.getGoalLedger(goal2.id)!, /控制面重启/);
  assert.equal(ctx2.goalStore.getGoal(goal2.id)?.status, 'paused');
  assert.deepEqual(ctx2.service.reconcileRunningGoalsOnStartup(), []);
  assert.equal(
    ctx2.goalStore.listGoalEvents(goal2.id).filter((event) => event.kind === 'paused').length,
    1,
  );
});

test('completion archives a zero-change goal straight to merged and cleans up worktree', async () => {
  const ctx = setup();
  // autoMerge off on purpose: zero source changes still auto-archive on completion.
  ctx.db.updateProject(ctx.projectId, { autoMerge: false });
  const goal = await ctx.service.createGoal(ctx.projectId, {
    title: '零改动收口',
    objective: '无源码改动也能顺利合并归档',
    phases: [{ id: 'p1', title: '阶段一', objective: '', gateType: 'auto' }],
    criteria: [],
  });
  const started = await ctx.service.startGoal(goal.id);
  const worktreePath = started.integrationWorktreePath!;
  const completed = await ctx.service.completeGoalFromRunner(goal.id, '无需源码改动');
  assert.equal(completed.ok, true);
  assert.equal(ctx.goalStore.getGoal(goal.id)?.status, 'merged');
  assert.equal(ctx.goalStore.getGoalDetail(goal.id)?.integrationWorktreePath, null);
  assert.equal(fs.existsSync(worktreePath), false);
  assert.equal(git(ctx.repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']), 'dev');
  const mergedEvent = ctx.goalStore
    .listGoalEvents(goal.id)
    .filter((event) => event.kind === 'merged')
    .at(-1)!;
  assert.match(mergedEvent.summary, /无源码改动/);
  assert.equal(mergedEvent.payload?.noSourceChanges, true);
});

/* ============================================================
   PLAN BLUEPRINT + PROGRESSIVE REPORT
   ============================================================ */

test('plan.md on disk and getGoalPlan synthesize the complete structured blueprint', async () => {
  const ctx = setup();
  const goal = await ctx.service.createGoal(ctx.projectId, {
    title: '计划蓝图合成',
    objective: '确保计划包含完整结构化契约',
    nonGoals: ['不触碰 packages/'],
    assumptions: ['Node 22 可用'],
    // Short free-form strategy without any acceptance checklist.
    planMd: '- 简短执行策略',
    phases: [
      { id: 'p1', title: '后端实现', objective: '完成接口', gateType: 'auto' },
      { id: 'p2', title: '收口验收', objective: '人工确认', gateType: 'manual' },
    ],
    criteria: [
      {
        id: 'c1',
        title: '类型检查',
        kind: 'command',
        command: 'pnpm typecheck',
        phaseId: 'p1',
        required: true,
      },
      { id: 'c2', title: '最终确认', kind: 'manual', phaseId: 'p2', required: false },
      { id: 'c3', title: '全局冒烟', kind: 'agent', required: true },
    ],
  });

  const planPath = path.join(ctx.goalsDir, ctx.projectId, goal.id, 'plan.md');
  const disk = fs.readFileSync(planPath, 'utf8');
  for (const expected of [
    '确保计划包含完整结构化契约',
    '不触碰 packages/',
    'Node 22 可用',
    '### P1. 后端实现',
    '### P2. 收口验收',
    'auto',
    'manual',
    '类型检查',
    'pnpm typecheck',
    '最终确认',
    '全局冒烟',
    '## 总体验收标准',
    '简短执行策略',
  ]) {
    assert.ok(disk.includes(expected), `plan.md missing ${expected}`);
  }

  const plan = ctx.service.getGoalPlan(goal.id)!;
  assert.equal(plan.planPath, planPath);
  assert.ok(plan.planMd.includes('确保计划包含完整结构化契约'));
  assert.ok(plan.planMd.includes('类型检查'));
  assert.ok(plan.planMd.includes('全局冒烟'));
  assert.ok(plan.planMd.includes('简短执行策略'));

  // Structured contract edits refresh plan.md even without a planMd change.
  await ctx.service.updateGoal(goal.id, {
    objective: '更新后的目标',
    nonGoals: ['更新后的红线'],
  });
  const refreshed = fs.readFileSync(planPath, 'utf8');
  assert.ok(refreshed.includes('更新后的目标'));
  assert.ok(refreshed.includes('更新后的红线'));
  assert.ok(refreshed.includes('类型检查'));

  // Missing plan.md falls back to full synthesis with planPath null.
  fs.rmSync(planPath, { force: true });
  const fallback = ctx.service.getGoalPlan(goal.id)!;
  assert.equal(fallback.planPath, null);
  assert.ok(fallback.planMd.includes('更新后的目标'));
  assert.ok(fallback.planMd.includes('类型检查'));
  assert.ok(fallback.planMd.includes('简短执行策略'));
});

test('goal report stays a minimal placeholder until Runner writes one via goal_write_report', async () => {
  const ctx = setup();
  const goal = await ctx.service.createGoal(ctx.projectId, {
    title: '渐进报告',
    objective: '未写报告前不伪造验收清单',
    phases: [{ id: 'p1', title: '阶段甲', objective: '', gateType: 'auto' }],
    criteria: [{ id: 'c1', title: '验收项乙', kind: 'manual', phaseId: 'p1', required: true }],
  });

  const placeholder = ctx.service.getGoalReport(goal.id)!;
  assert.equal(placeholder.hasAgentReport, false);
  assert.match(placeholder.markdown, /渐进报告/);
  assert.match(placeholder.markdown, /草稿/);
  assert.match(placeholder.markdown, /暂无阶段进展报告/);
  assert.doesNotMatch(placeholder.markdown, /阶段甲/);
  assert.doesNotMatch(placeholder.markdown, /验收项乙/);
  assert.doesNotMatch(placeholder.markdown, /## 阶段状态/);
  assert.doesNotMatch(placeholder.markdown, /## 验收标准/);

  // Non-agent plan/contract edits keep returning the placeholder, never a fake report.
  await ctx.service.updateGoal(goal.id, { objective: '刚启动尚未完成首阶段' });
  const stillPlaceholder = ctx.service.getGoalReport(goal.id)!;
  assert.equal(stillPlaceholder.hasAgentReport, false);
  assert.doesNotMatch(stillPlaceholder.markdown, /阶段甲/);
  assert.doesNotMatch(stillPlaceholder.markdown, /验收项乙/);

  const agentMarkdown = '# 阶段进展报告\n\n- 阶段甲已完成并通过实测验收';
  await ctx.service.writeGoalReport(goal.id, agentMarkdown);
  const agentReport = ctx.service.getGoalReport(goal.id)!;
  assert.equal(agentReport.hasAgentReport, true);
  assert.equal(agentReport.markdown, agentMarkdown);

  // Later ledger syncs must preserve the Agent-authored report.
  await ctx.service.updateGoal(goal.id, { objective: '阶段推进后继续增量更新' });
  const afterSync = ctx.service.getGoalReport(goal.id)!;
  assert.equal(afterSync.hasAgentReport, true);
  assert.equal(afterSync.markdown, agentMarkdown);
});

/* ============================================================
   GOAL PATROL INTEGRATION — Runner 错误交由巡查官自愈 / 升级
   ============================================================ */

function attachTestPatrol(ctx: TestContext): {
  patrol: GoalPatrolService;
  escalations: Array<{ projectId: string; goalId: string; brief: string }>;
} {
  const escalations: Array<{ projectId: string; goalId: string; brief: string }> = [];
  const patrol = new GoalPatrolService(
    {
      isPatrolEnabled: () => true,
      resolveRefereeProvider: () => null,
      listRunningGoals: () =>
        ctx.goalStore.listGoals(ctx.projectId, { status: 'running' }).flatMap((goal) => {
          const detail = ctx.goalStore.getGoalDetail(goal.id);
          return detail ? [detail] : [];
        }),
      getGoalDetail: (goalId) => ctx.goalStore.getGoalDetail(goalId),
      isGoalRotating: (goalId) => ctx.service.isGoalRotating(goalId),
      isGoalRunnerBusy: () => false,
      getGoalActiveOperatorCount: () => 0,
      getGoalRunnerLastActivityAt: () => null,
      getGoalRecentEvents: (goalId, limit) => ctx.goalStore.listGoalEvents(goalId, limit),
      getGoalRunnerRecentMessages: () => [],
      nudgeGoalRunner: (goalId, prompt) => ctx.service.nudgeGoalRunner(goalId, prompt),
      retryGoalRunner: (goalId, reason) => ctx.service.retryGoalRunner(goalId, reason),
      rotateGoalRunner: async () => true,
      pauseGoalForEscalation: (goalId, reason) =>
        ctx.service.pauseGoalForEscalation(goalId, reason),
      recordPatrolEvent: (goalId, kind, summary, payload) =>
        ctx.service.recordPatrolEvent(goalId, kind, summary, payload),
      escalateToMainCommander: async (projectId, goalId, brief) => {
        escalations.push({ projectId, goalId, brief });
        return true;
      },
    },
    { retryBackoffMs: [10_000, 10_000] },
  );
  ctx.service.attachGoalPatrol(patrol);
  return { patrol, escalations };
}

test('patrol heals a transient Runner error and keeps the Goal running', async () => {
  const ctx = setup();
  const { patrol } = attachTestPatrol(ctx);
  ctx.orchestrator.createAndRunGoalRunnerSession = async () => {
    throw new Error('429 Too Many Requests: rate limit exceeded');
  };
  const goal = await ctx.service.createGoal(ctx.projectId, {
    title: '巡查自愈',
    objective: '瞬态 Runner 错误由巡查官自愈，Goal 保持 running',
    phases: [{ id: 'p1', title: '阶段一', objective: '', gateType: 'auto' }],
  });
  await ctx.service.startGoal(goal.id);
  await waitFor(() =>
    ctx.goalStore.listGoalEvents(goal.id).some((event) => event.kind === 'patrol_healed'),
  );

  const detail = ctx.goalStore.getGoalDetail(goal.id)!;
  assert.equal(detail.status, 'running');
  assert.equal(detail.pauseReason, null);
  const events = ctx.goalStore.listGoalEvents(goal.id);
  assert.equal(events.filter((event) => event.kind === 'escalated').length, 0);
  const healed = events.find((event) => event.kind === 'patrol_healed')!;
  assert.equal(healed.actor, 'patrol');
  assert.equal(healed.payload?.anomalyKind, 'runner_start_failed');
  assert.equal(healed.payload?.errorClass, 'transient');
  assert.equal(healed.payload?.action, 'RETRY_RUNNER');
  patrol.cancelPendingForGoal(goal.id);
});

test('patrol escalates a complex Runner error: freezes the Goal and wakes the main Commander', async () => {
  const ctx = setup();
  const { escalations } = attachTestPatrol(ctx);
  ctx.orchestrator.createAndRunGoalRunnerSession = async () => {
    throw new Error('401 Unauthorized: invalid api key');
  };
  const goal = await ctx.service.createGoal(ctx.projectId, {
    title: '巡查升级',
    objective: '复杂 Runner 错误由巡查官冻结并唤醒主 Commander',
    phases: [{ id: 'p1', title: '阶段一', objective: '', gateType: 'auto' }],
  });
  await ctx.service.startGoal(goal.id);
  await waitFor(() => ctx.goalStore.getGoal(goal.id)?.status === 'waiting_human');

  const detail = ctx.goalStore.getGoalDetail(goal.id)!;
  assert.equal(detail.status, 'waiting_human');
  assert.match(detail.pauseReason ?? '', /complex/);
  const escalated = ctx.goalStore
    .listGoalEvents(goal.id)
    .find((event) => event.kind === 'patrol_escalated')!;
  assert.ok(escalated, 'patrol_escalated event should be recorded');
  assert.equal(escalated.actor, 'patrol');
  assert.equal(escalated.payload?.anomalyKind, 'runner_start_failed');
  assert.equal(escalated.payload?.errorClass, 'complex');
  assert.equal(escalations.length, 1);
  assert.equal(escalations[0].goalId, goal.id);
  assert.equal(escalations[0].projectId, ctx.projectId);
  assert.ok(escalations[0].brief.length > 0);
});

test('controlGoal pause/resume cancel pending patrol retries and reset the heal budget', async () => {
  const ctx = setup();
  const { patrol } = attachTestPatrol(ctx);
  const cancelled: string[] = [];
  const reset: string[] = [];
  const originalCancel = patrol.cancelPendingForGoal.bind(patrol);
  patrol.cancelPendingForGoal = (goalId: string) => {
    cancelled.push(goalId);
    originalCancel(goalId);
  };
  const originalReset = patrol.resetGoalBudget.bind(patrol);
  patrol.resetGoalBudget = (goalId: string) => {
    reset.push(goalId);
    originalReset(goalId);
  };

  const goal = await ctx.service.createGoal(ctx.projectId, {
    title: '手工暂停恢复',
    objective: '暂停取消挂起自愈，恢复重置自愈预算',
    phases: [{ id: 'p1', title: '阶段一', objective: '', gateType: 'auto' }],
  });
  await ctx.service.startGoal(goal.id);
  assert.deepEqual(cancelled, []);
  assert.deepEqual(reset, []);

  const paused = await ctx.service.controlGoal(goal.id, { action: 'pause', note: '等待外部依赖' });
  assert.equal(paused.status, 'paused');
  assert.deepEqual(cancelled, [goal.id]);
  assert.deepEqual(reset, []);

  const resumed = await ctx.service.controlGoal(goal.id, { action: 'resume', note: '继续推进' });
  assert.equal(resumed.status, 'running');
  assert.deepEqual(reset, [goal.id]);
  assert.deepEqual(cancelled, [goal.id]);
});

/* ============================================================
   MULTI-GOAL, AUTO-MERGE, USER MESSAGE, ARTIFACT AND REFERENCE GATES
   ============================================================ */

test('multiple goals coexist in one project and goal_draft adds another draft goal', async () => {
  const ctx = setup();
  const first = await ctx.service.createGoal(ctx.projectId, {
    title: '并行 Goal A',
    objective: '验证多 Goal 并存',
    phases: [{ id: 'pa1', title: '阶段一', objective: '', gateType: 'auto' }],
  });
  const second = await ctx.service.createGoal(ctx.projectId, {
    title: '并行 Goal B',
    objective: '验证多 Goal 并存',
    phases: [{ id: 'pb1', title: '阶段一', objective: '', gateType: 'auto' }],
  });
  assert.notEqual(first.id, second.id);
  await ctx.service.startGoal(first.id);
  await ctx.service.startGoal(second.id);
  assert.equal(ctx.goalStore.getGoal(first.id)?.status, 'running');
  assert.equal(ctx.goalStore.getGoal(second.id)?.status, 'running');

  const drafted = await ctx.service.upsertDraftGoalFromBlueprint(ctx.projectId, {
    prompt: '再起草一份并行 Goal',
  });
  assert.equal(drafted.goal.status, 'draft');
  assert.equal(ctx.goalStore.getGoal(drafted.goal.id)?.status, 'draft');
  assert.notEqual(drafted.goal.id, first.id);
  assert.equal(ctx.goalStore.getGoal(first.id)?.status, 'running');
});

test('completion auto-merges when the project allows it and stops at ready_to_merge otherwise', async () => {
  const ctx = setup();
  ctx.db.updateProject(ctx.projectId, { autoMerge: true });
  const goal = await ctx.service.createGoal(ctx.projectId, {
    title: '自动收口',
    objective: '有改动时按项目 autoMerge 自动合入',
    phases: [{ id: 'p1', title: '阶段一', objective: '', gateType: 'auto' }],
  });
  const started = await ctx.service.startGoal(goal.id);
  const worktreePath = started.integrationWorktreePath!;
  fs.writeFileSync(path.join(worktreePath, 'auto-merge.txt'), 'auto\n');
  git(worktreePath, ['add', '-A']);
  git(worktreePath, ['commit', '-q', '-m', 'auto merge change']);

  const done = await ctx.service.completeGoalFromRunner(goal.id, '自动合入');
  assert.equal(done.ok, true);
  assert.equal(ctx.goalStore.getGoal(goal.id)?.status, 'merged');
  assert.equal(
    fs.readFileSync(path.join(ctx.repoPath, 'auto-merge.txt'), 'utf8').replace(/\r\n/g, '\n'),
    'auto\n',
  );

  const ctx2 = setup();
  ctx2.db.updateProject(ctx2.projectId, { autoMerge: false });
  const manual = await ctx2.service.createGoal(ctx2.projectId, {
    title: '手动收口',
    objective: '关闭 autoMerge 且有改动时停在 ready_to_merge',
    phases: [{ id: 'p1', title: '阶段一', objective: '', gateType: 'auto' }],
  });
  const manualStarted = await ctx2.service.startGoal(manual.id);
  const manualWorktree = manualStarted.integrationWorktreePath!;
  fs.writeFileSync(path.join(manualWorktree, 'manual-merge.txt'), 'manual\n');
  git(manualWorktree, ['add', '-A']);
  git(manualWorktree, ['commit', '-q', '-m', 'manual change']);

  const pending = await ctx2.service.completeGoalFromRunner(manual.id, '等待人工合并');
  assert.equal(pending.ok, true);
  assert.equal(ctx2.goalStore.getGoal(manual.id)?.status, 'ready_to_merge');
  assert.ok(ctx2.attention.some((evt) => evt.kind === 'ready_to_merge'));
});

test('sendGoalMessage wakes a running runner and direct-chats when paused', async () => {
  const ctx = setup();
  const goal = await ctx.service.createGoal(ctx.projectId, {
    title: '用户消息投递',
    objective: '验证 running 唤醒与 paused 直聊（不篡改状态）',
    phases: [{ id: 'p1', title: '阶段一', objective: '', gateType: 'auto' }],
  });
  await ctx.service.startGoal(goal.id);

  const sent = await ctx.service.sendGoalMessage(goal.id, { text: '请补充单元测试' });
  assert.equal(sent.delivered, true);
  assert.equal(sent.noteRecorded, true);
  assert.ok(
    ctx.goalStore.listGoalEvents(goal.id).some((event) => event.payload?.text === '请补充单元测试'),
  );

  await ctx.service.controlGoal(goal.id, { action: 'pause', note: '等待外部依赖' });
  const direct = await ctx.service.sendGoalMessage(goal.id, { text: '暂停期间留言' });
  assert.equal(direct.delivered, true);
  assert.equal(direct.resumed, false);
  assert.equal(direct.goalStatus, 'paused');
  assert.equal(ctx.goalStore.getGoal(goal.id)?.status, 'paused');
  const noteOnly = await ctx.service.sendGoalMessage(goal.id, {
    text: '仅记备注留言',
    noteOnly: true,
  });
  assert.equal(noteOnly.delivered, false);
  assert.equal(noteOnly.noteRecorded, true);
  assert.equal(ctx.goalStore.getGoal(goal.id)?.status, 'paused');
  assert.ok(
    ctx.goalStore.listGoalEvents(goal.id).some((event) => event.payload?.text === '暂停期间留言'),
  );
  assert.ok(
    ctx.goalStore.listGoalEvents(goal.id).some((event) => event.payload?.text === '仅记备注留言'),
  );
});

test('resolveGoalArtifactFile whitelists previewable files and rejects traversal or odd suffixes', async () => {
  const ctx = setup();
  const goal = await ctx.service.createGoal(ctx.projectId, {
    title: '资源预览白名单',
    objective: '验证放行与拒绝边界',
    phases: [{ id: 'p1', title: '阶段一', objective: '', gateType: 'auto' }],
  });
  fs.writeFileSync(path.join(ctx.repoPath, 'shot.png'), 'fake-png');
  fs.writeFileSync(path.join(ctx.repoPath, 'report.html'), '<h1>report</h1>');
  fs.writeFileSync(path.join(ctx.repoPath, 'script.exe'), 'MZ');
  const uploadsDir = path.join(ctx.root, 'uploads');
  fs.mkdirSync(uploadsDir, { recursive: true });
  fs.writeFileSync(path.join(uploadsDir, 'evidence.md'), '# 证据\n');
  fs.writeFileSync(path.join(ctx.root, 'secret.md'), '# secret\n');

  const served = ctx.service.resolveGoalArtifactFile(goal.id, 'shot.png');
  assert.equal(served.contentType, 'image/png');
  assert.equal(served.isSandboxedMarkup, false);

  const markup = ctx.service.resolveGoalArtifactFile(goal.id, 'report.html');
  assert.equal(markup.isSandboxedMarkup, true);

  const uploaded = ctx.service.resolveGoalArtifactFile(goal.id, path.join(uploadsDir, 'evidence.md'));
  assert.equal(uploaded.contentType, 'text/markdown; charset=utf-8');

  await expectGoalError(
    async () => ctx.service.resolveGoalArtifactFile(goal.id, '../../secret.md'),
    403,
    'artifact_forbidden',
  );
  await expectGoalError(
    async () => ctx.service.resolveGoalArtifactFile(goal.id, 'script.exe'),
    403,
    'artifact_forbidden',
  );
});

test('runner plan block always carries the baseline reference block without duplicating it', async () => {
  const ctx = setup();
  const goal = await ctx.service.createGoal(ctx.projectId, {
    title: '参考件注入',
    objective: '验证 Runner 静态前缀包含基准参考件',
    planMd: '# Plan v1',
    phases: [{ id: 'p1', title: '阶段一', objective: '', gateType: 'auto' }],
    references: [{ path: 'docs/design.md', title: '设计稿' }],
  });

  const block = buildGoalRunnerPlanBlock(goal, goal.planMd ?? '');
  assert.ok(block.includes(GOAL_REFERENCE_BLOCK_HEADING));
  assert.ok(block.includes('docs/design.md'));

  const alreadyEmbedded = buildGoalRunnerPlanBlock(goal, `# Plan v1\n\n${block}`);
  assert.equal(alreadyEmbedded.split(GOAL_REFERENCE_BLOCK_HEADING).length - 1, 1);
});

/* ============================================================
   ⑨ TAKEOVER WAKE + RESUME HAND-BACK FAILURE SURFACING
   ============================================================ */

test('controlGoal takeover wakes the foreground Commander with a handover brief', async () => {
  const ctx = setup();
  const goal = await ctx.service.createGoal(ctx.projectId, {
    title: '接手唤醒验证',
    objective: '验证 Commander 接手时真正唤醒前台 Commander',
    phases: [
      { id: 'p1', title: '阶段一', objective: '', gateType: 'auto' },
      { id: 'p2', title: '阶段二', objective: '', gateType: 'auto' },
    ],
    criteria: [
      { id: 'c1', title: '验收一', kind: 'manual', phaseId: 'p1', required: true },
      { id: 'c2', title: '验收二', kind: 'manual', phaseId: 'p2', required: true },
    ],
  });
  await ctx.service.startGoal(goal.id);
  await ctx.service.recordCriterionResultFromRunner(goal.id, {
    criterionId: 'c1',
    status: 'passed',
  });

  const harness = ctx.db.listHarnesses()[0];
  const commander = ctx.db.createSession({
    projectId: ctx.projectId,
    role: 'commander',
    title: 'Commander',
    nodeId: 'local-test',
    harnessId: harness.id,
    modelId: 'test-model',
    branch: 'dev',
    baseBranch: 'dev',
    worktreePath: ctx.repoPath,
    permissionLevel: 'workspace-auto',
    status: 'idle',
  });

  const taken = await ctx.service.controlGoal(goal.id, {
    action: 'takeover',
    note: '先梳理阶段二',
  });
  assert.equal(taken.status, 'paused');
  assert.equal(taken.pauseReason, 'commander_takeover');

  await waitFor(() => ctx.turns.some((turn) => turn.sessionId === commander.id));
  const turn = ctx.turns.find((item) => item.sessionId === commander.id)!;
  assert.match(turn.prompt, /接手唤醒验证/);
  assert.match(turn.prompt, new RegExp(goal.id));
  assert.match(turn.prompt, /原状态：running/);
  assert.match(turn.prompt, /阶段二/);
  assert.match(turn.prompt, /验收情况/);
  assert.match(turn.prompt, new RegExp(taken.integrationBranch!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(turn.prompt, /先梳理阶段二/);
  assert.match(turn.prompt, /确认当前接手态势与下一步计划/);

  const event = ctx.goalStore
    .listGoalEvents(goal.id)
    .find((item) => item.kind === 'commander_takeover');
  assert.ok(event);
  assert.equal(event.payload?.commanderWoken, true);
  assert.equal(event.payload?.commanderWakeError, undefined);
});

test('controlGoal takeover skips waking Commander when wakeup is false', async () => {
  const ctx = setup();
  const goal = await ctx.service.createGoal(ctx.projectId, {
    title: '静默接手',
    objective: 'wakeup=false 时不唤醒 Commander',
    phases: [{ id: 'p1', title: '阶段一', objective: '', gateType: 'auto' }],
  });
  await ctx.service.startGoal(goal.id);
  let wakeCalls = 0;
  ctx.orchestrator.wakeProjectMainCommander = async () => {
    wakeCalls += 1;
    return true;
  };

  const taken = await ctx.service.controlGoal(goal.id, { action: 'takeover', wakeup: false });
  assert.equal(taken.status, 'paused');
  assert.equal(wakeCalls, 0);
  const event = ctx.goalStore
    .listGoalEvents(goal.id)
    .find((item) => item.kind === 'commander_takeover');
  assert.equal(event?.payload?.commanderWoken, false);
  assert.equal(event?.payload?.commanderWakeSkipped, true);
  assert.equal(event?.payload?.commanderWakeError, undefined);
});

test('controlGoal takeover keeps takeover state and records commanderWakeError when wake fails', async () => {
  const ctx = setup();
  const goal = await ctx.service.createGoal(ctx.projectId, {
    title: '唤醒失败仍接手',
    objective: '唤醒失败时记录告警但保持接手落库',
    phases: [{ id: 'p1', title: '阶段一', objective: '', gateType: 'auto' }],
  });
  await ctx.service.startGoal(goal.id);
  ctx.orchestrator.wakeProjectMainCommander = async () => {
    throw new Error('commander session locked');
  };

  const taken = await ctx.service.controlGoal(goal.id, { action: 'takeover' });
  assert.equal(taken.status, 'paused');
  assert.equal(taken.pauseReason, 'commander_takeover');
  const event = ctx.goalStore
    .listGoalEvents(goal.id)
    .find((item) => item.kind === 'commander_takeover');
  assert.equal(event?.payload?.commanderWoken, false);
  assert.match(String(event?.payload?.commanderWakeError), /commander session locked/);
  assert.match(event?.summary ?? '', /警告/);
});

test('controlGoal resume parks Goal and rejects with readable error when wakeup and recreate both fail', async () => {
  const ctx = setup();
  const goal = await ctx.service.createGoal(ctx.projectId, {
    title: '交回失败透传',
    objective: '交回自动执行失败时不得假装成功',
    phases: [{ id: 'p1', title: '阶段一', objective: '', gateType: 'auto' }],
    criteria: [{ id: 'c1', title: '验收一', kind: 'manual', required: true }],
  });
  await ctx.service.startGoal(goal.id);
  await ctx.service.controlGoal(goal.id, { action: 'pause', note: '等待外部依赖' });

  ctx.orchestrator.sendGoalRunnerWakeup = async () => {
    throw new Error('old runner unreachable');
  };
  ctx.orchestrator.createAndRunGoalRunnerSession = async () => {
    throw new Error('harness unavailable');
  };

  await assert.rejects(
    () => ctx.service.controlGoal(goal.id, { action: 'resume', note: '继续' }),
    (err: unknown) => {
      assert.ok(err instanceof GoalServiceError);
      assert.equal(err.status, 500);
      assert.equal(err.code, 'RUNNER_WAKEUP_FAILED');
      assert.match(err.message, /RUNNER_WAKEUP_FAILED/);
      assert.match(err.message, /old runner unreachable/);
      assert.match(err.message, /harness unavailable/);
      return true;
    },
  );

  const after = ctx.goalStore.getGoalDetail(goal.id)!;
  assert.equal(after.status, 'waiting_human');
  assert.match(after.pauseReason ?? '', /RUNNER_WAKEUP_FAILED/);
  const escalated = ctx.goalStore
    .listGoalEvents(goal.id)
    .find((item) => item.payload?.errorCode === 'RUNNER_WAKEUP_FAILED');
  assert.ok(escalated);
  assert.equal(escalated.kind, 'escalated');
  assert.ok(
    ctx.broadcasts.some(
      (message) =>
        message.type === 'goal.approval_required' && message.goalId === goal.id,
    ),
  );

  // The REST route must surface the failure as non-200 instead of a fake success.
  const app = new Hono();
  app.route('/', createGoalRoutes({ db: ctx.db, goalStore: ctx.goalStore, goalService: ctx.service }));
  const res = await requestJson(app, `/api/goals/${goal.id}/control`, 'POST', {
    action: 'resume',
  });
  assert.equal(res.res.status, 500);
  assert.equal(res.json.code, 'RUNNER_WAKEUP_FAILED');
  assert.match(String(res.json.error), /harness unavailable/);
});
