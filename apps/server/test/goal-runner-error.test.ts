import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { WsServerMessage } from '@super-agent/protocol';
import { SuperAgentDb } from '../src/db.js';
import { Orchestrator } from '../src/orchestrator.js';
import { PromptComposer, createMemoryPromptTemplateStorage } from '../src/prompt-composer.js';
import { GoalFileStore } from '../src/goals/goal-files.js';
import { GoalStore } from '../src/goals/goal-store.js';
import { GoalService, type GoalAttentionEvent } from '../src/goals/goal-service.js';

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
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-goal-runner-err-repo-'));
  git(repo, ['init', '-q']);
  git(repo, ['checkout', '-q', '-b', branch]);
  git(repo, ['config', 'user.email', 'test@example.com']);
  git(repo, ['config', 'user.name', 'Goal Test']);
  fs.writeFileSync(path.join(repo, 'README.md'), '# Goal Runner Error Repo\n');
  fs.writeFileSync(
    path.join(repo, 'package.json'),
    JSON.stringify({ name: 'goal-runner-error-repo', scripts: { build: 'node -e "process.exit(0)"' } }, null, 2),
  );
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  return repo;
}

interface CapturedTurn {
  sessionId: string;
  prompt: string;
}

interface RunnerErrorContext {
  db: SuperAgentDb;
  projectId: string;
  goalStore: GoalStore;
  orchestrator: Orchestrator;
  service: GoalService;
  broadcasts: WsServerMessage[];
  attention: GoalAttentionEvent[];
  turns: CapturedTurn[];
  handleEvent: (event: unknown) => Promise<void>;
}

function setup(branch = 'dev'): RunnerErrorContext {
  const db = new SuperAgentDb(':memory:');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-goal-runner-err-'));
  const repoPath = makeGitRepo(branch);
  const worktreesRoot = path.join(root, 'worktrees');
  const goalsDir = path.join(root, 'goals');
  const harness = db.createHarness({ adapterId: 'claude-code', name: 'Claude', mode: 'cli' });
  db.addCustomModel({ harnessId: harness.id, id: 'test-model', name: 'Test Model', enabled: true });
  const project = db.createProject({
    name: 'Goal Runner Error',
    repoPath,
    defaultBranch: branch,
    commanderHarnessId: harness.id,
    commanderModelId: 'test-model',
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
    onGoalAttention: (evt) => {
      attention.push(evt);
    },
  });

  return {
    db,
    projectId: project.id,
    goalStore,
    orchestrator,
    service,
    broadcasts,
    attention,
    turns,
    handleEvent: (event) => internals.handleHarnessEvent('test-harness', event),
  };
}

const GOAL_INPUT = {
  title: 'Runner 异常收口测试',
  objective: '验证 Goal Runner 异常终止不会假活，并转 waiting_human 等待人工处理',
  planMd: '# Runner Error Plan',
  phases: [{ id: 'p1', title: '实现阶段', objective: '推进中', gateType: 'auto' }],
  criteria: [{ id: 'c1', title: 'Build green', kind: 'command', command: 'node -e "process.exit(0)"', required: true }],
};

async function startRunningGoal(ctx: RunnerErrorContext): Promise<{ goalId: string; runnerSessionId: string }> {
  const goal = await ctx.service.createGoal(ctx.projectId, GOAL_INPUT, { autoStart: true });
  const detail = ctx.goalStore.getGoalDetail(goal.id)!;
  assert.equal(detail.status, 'running');
  assert.ok(detail.runnerSessionId, 'autoStart should bind a Goal Runner session');
  return { goalId: goal.id, runnerSessionId: detail.runnerSessionId! };
}

/* ============================================================
   ① 终态 Runner 异常 → waiting_human + escalated
   ============================================================ */

test('terminal Goal Runner error parks the goal in waiting_human and surfaces runnerStatus/runnerError', async () => {
  const ctx = setup();
  const { goalId, runnerSessionId } = await startRunningGoal(ctx);

  await ctx.handleEvent({
    type: 'error',
    sessionId: runnerSessionId,
    code: 'spawn_error',
    message: 'claude CLI exited with code 1',
  });

  const detail = ctx.goalStore.getGoalDetail(goalId)!;
  assert.equal(detail.status, 'waiting_human');
  assert.match(detail.pauseReason ?? '', /spawn_error/);
  assert.match(detail.pauseReason ?? '', /claude CLI exited with code 1/);

  // Runner 快照：session 已 failed，且 detail 暴露最后一次 error 事件摘要。
  assert.equal(detail.runnerStatus, 'failed');
  assert.match(detail.runnerError ?? '', /claude CLI exited with code 1/);

  const escalated = ctx.goalStore.listGoalEvents(goalId).filter((event) => event.kind === 'escalated');
  assert.equal(escalated.length, 1);
  const payload = escalated[0]!.payload as Record<string, unknown>;
  assert.equal(payload.reason, 'runner_error');
  assert.equal(payload.errorCode, 'spawn_error');
  assert.equal(payload.sessionId, runnerSessionId);
  assert.match(String(payload.message), /claude CLI exited with code 1/);

  // 人工侧需要收到提醒（attention + WS 审批提示）。
  assert.ok(ctx.attention.some((evt) => evt.goalId === goalId && evt.kind === 'waiting_human'));
  assert.ok(
    ctx.broadcasts.some(
      (msg) => msg.type === 'goal.approval_required' && msg.goalId === goalId,
    ),
  );
});

/* ============================================================
   ② 取消 / 迟到报错不得误暂停 running Goal
   ============================================================ */

test('CANCELLED errors and stale Runner sessions never pause a running goal', async () => {
  const ctx = setup();
  const { goalId, runnerSessionId } = await startRunningGoal(ctx);

  // CANCELLED：用户主动取消不属于终态异常。
  await ctx.handleEvent({
    type: 'error',
    sessionId: runnerSessionId,
    code: 'CANCELLED',
    message: 'aborted by user',
  });
  let detail = ctx.goalStore.getGoalDetail(goalId)!;
  assert.equal(detail.status, 'running');
  assert.notEqual(detail.runnerStatus, 'failed');
  assert.equal(detail.runnerError, null);
  assert.equal(
    ctx.goalStore.listGoalEvents(goalId).filter((event) => event.kind === 'escalated').length,
    0,
  );

  // 迟到报错：Goal 已绑定新 Runner 时，旧 Runner 的错误不得影响当前 running 状态。
  const staleRunnerId = runnerSessionId;
  const newRunner = await ctx.orchestrator.createAndRunGoalRunnerSession(goalId);
  assert.notEqual(newRunner.id, staleRunnerId);
  await ctx.handleEvent({
    type: 'error',
    sessionId: staleRunnerId,
    code: 'spawn_error',
    message: 'stale runner blew up',
  });

  detail = ctx.goalStore.getGoalDetail(goalId)!;
  assert.equal(detail.status, 'running');
  assert.equal(detail.runnerSessionId, newRunner.id);
  assert.notEqual(detail.runnerStatus, 'failed');
  assert.equal(
    ctx.goalStore.listGoalEvents(goalId).filter((event) => event.kind === 'escalated').length,
    0,
  );
});

/* ============================================================
   ③ 启动即失败：不得停在假活 running
   ============================================================ */

test('a Goal whose Runner cannot be launched never stays fake-alive in running', async () => {
  const ctx = setup();
  const original = ctx.orchestrator.createAndRunGoalRunnerSession.bind(ctx.orchestrator);
  (ctx.orchestrator as unknown as { createAndRunGoalRunnerSession: unknown }).createAndRunGoalRunnerSession =
    async () => {
      throw new Error('harness binary missing');
    };

  try {
    const goal = await ctx.service.createGoal(ctx.projectId, GOAL_INPUT, { autoStart: true });
    const detail = ctx.goalStore.getGoalDetail(goal.id)!;

    assert.equal(detail.status, 'waiting_human');
    assert.match(detail.pauseReason ?? '', /RUNNER_START_FAILED/);
    assert.match(detail.pauseReason ?? '', /harness binary missing/);

    const escalated = ctx.goalStore.listGoalEvents(goal.id).filter((event) => event.kind === 'escalated');
    assert.equal(escalated.length, 1);
    const payload = escalated[0]!.payload as Record<string, unknown>;
    assert.equal(payload.reason, 'runner_error');
    assert.equal(payload.errorCode, 'RUNNER_START_FAILED');
  } finally {
    (ctx.orchestrator as unknown as { createAndRunGoalRunnerSession: unknown }).createAndRunGoalRunnerSession =
      original;
  }
});

/* ============================================================
   ④ 异常收口后可 resume 恢复
   ============================================================ */

test('a goal parked by a Runner error resumes into running with a fresh Runner', async () => {
  const ctx = setup();
  const { goalId, runnerSessionId } = await startRunningGoal(ctx);

  await ctx.handleEvent({
    type: 'error',
    sessionId: runnerSessionId,
    code: 'provider_error',
    message: 'upstream 503',
  });
  assert.equal(ctx.goalStore.getGoalDetail(goalId)!.status, 'waiting_human');

  const turnsBefore = ctx.turns.length;
  const resumed = await ctx.service.controlGoal(goalId, { action: 'resume' });

  assert.equal(resumed.status, 'running');
  assert.equal(resumed.pauseReason, null);
  assert.ok(resumed.runnerSessionId, 'resume must bind a usable Runner');
  assert.notEqual(resumed.runnerSessionId, runnerSessionId);
  assert.ok(ctx.turns.length > turnsBefore, 'resume must wake the new Runner with a turn');
  assert.ok(
    ctx.goalStore.listGoalEvents(goalId).some((event) => event.kind === 'resumed'),
  );
  // 恢复后 runner 快照不再是 failed（新 Runner 已接管）。
  assert.equal(ctx.goalStore.getGoalDetail(goalId)!.runnerError, null);
});
