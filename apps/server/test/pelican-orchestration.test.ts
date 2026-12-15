import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { GLOBAL_PROJECT_ID, type NodeMetrics, type NodeSpecs } from '@super-agent/protocol';
import { SuperAgentDb } from '../src/db.ts';
import { Orchestrator } from '../src/orchestrator.ts';

const SPECS: NodeSpecs = {
  os: 'linux',
  arch: 'x64',
  runtime: 'host',
  cpuCores: 8,
  cpuLabel: 'Test CPU',
  ramTotalGb: 16,
  diskTotalGb: 128,
  cgroupLimited: false,
};

const METRICS: NodeMetrics = {
  cpuPct: 5,
  ramUsedGb: 2,
  ramFreeGb: 14,
  diskFreeGb: 100,
  gpu: null,
  activeOperators: 0,
  sampledAt: new Date('2026-01-01T00:00:00.000Z').toISOString(),
};

function makeOrchestrator(db: SuperAgentDb): Orchestrator {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-pelican-'));
  return new Orchestrator({
    db,
    harnessesRoot: path.join(root, 'harnesses'),
    uploadsDir: path.join(root, 'uploads'),
    worktreesRoot: path.join(root, 'worktrees'),
    apiBaseUrl: 'http://127.0.0.1:1',
    broadcast: () => {},
  });
}

function makeDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function stubHarness(orchestrator: Orchestrator): void {
  const internal = orchestrator as unknown as {
    harnessManager: { runTurn: () => string; cancelSession: () => void };
  };
  internal.harnessManager.runTurn = () => 'stub_req';
  internal.harnessManager.cancelSession = () => {};
}

function setupDispatchableNode(db: SuperAgentDb): void {
  db.upsertNode({ id: 'node-a', name: 'node-a', status: 'online', specs: SPECS, metrics: METRICS });
  const harness = db.createHarness({ adapterId: 'claude-code', nodeId: 'node-a', name: 'Claude' });
  db.recordNodeHarnessProbe({ nodeId: 'node-a', harnessId: 'claude-code', version: '1', models: [] });
  db.addCustomModel({ harnessId: harness.id, id: 'glm-4.7', tier: 'balanced', enabled: true });
}

test('listProjectsMetadata includes commanderStatus and memorySummary', async () => {
  const db = new SuperAgentDb(':memory:');
  const orchestrator = makeOrchestrator(db);
  const repo = makeDir('sa-pelican-meta-');
  const project = await orchestrator.createProject({ name: '演示项目', repoPath: repo });
  const commander = db.getCommanderSession(project.id)!;
  assert.ok(commander);

  // Empty memory snapshot -> empty string.
  const initial = orchestrator.listProjectsMetadata().find((p) => p.id === project.id)!;
  assert.equal(initial.commanderStatus, 'idle');
  assert.equal(initial.memorySummary, '');

  // Long snapshot is trimmed and truncated to 240 chars + ellipsis.
  const longSnapshot = `  ${'甲'.repeat(300)}  `;
  db.updateProject(project.id, { memorySnapshot: longSnapshot });
  db.updateSession(commander.id, { status: 'waiting_approval' });

  const item = orchestrator.listProjectsMetadata().find((p) => p.id === project.id)!;
  assert.equal(item.commanderStatus, 'awaiting_approval');
  assert.equal(item.memorySummary.length, 241);
  assert.ok(item.memorySummary.startsWith('甲'.repeat(240)));
  assert.ok(item.memorySummary.endsWith('…'));
});

test('inspectProjectCommander returns status, compact recent messages, active Operators, and rejects __global__', async () => {
  const db = new SuperAgentDb(':memory:');
  const orchestrator = makeOrchestrator(db);
  const repo = makeDir('sa-pelican-inspect-');
  const project = await orchestrator.createProject({ name: '协作项目', repoPath: repo });
  const commander = db.getCommanderSession(project.id)!;
  db.updateSession(commander.id, { status: 'running' });

  db.appendSessionEvent({ sessionId: commander.id, type: 'user_msg', payload: { text: '请检查构建' } });
  db.appendSessionEvent({
    sessionId: commander.id,
    type: 'tool_result',
    payload: { callId: 'c1', output: 'VERY_LONG_TOOL_STDOUT'.repeat(100), isError: false },
  });
  db.appendSessionEvent({
    sessionId: commander.id,
    type: 'assistant_msg',
    payload: { text: `  ${'长'.repeat(500)}  ` },
  });

  const activeOp = db.createSession({
    projectId: project.id,
    role: 'operator',
    title: '在途任务',
    nodeId: 'node-a',
    harnessId: 'h',
    modelId: 'm',
    branch: 'sa/op',
    baseBranch: project.defaultBranch,
    worktreePath: repo,
    permissionLevel: 'workspace-auto',
    status: 'running',
  });

  const snapshot = await orchestrator.inspectProjectCommander(project.id, { recentMessages: 5 });
  assert.equal(snapshot.projectId, project.id);
  assert.equal(snapshot.projectName, project.name);
  assert.equal(snapshot.commanderSessionId, commander.id);
  assert.equal(snapshot.commanderStatus, 'running');
  assert.equal(snapshot.activeOperatorsSummary.length, 1);
  assert.equal(snapshot.activeOperatorsSummary[0].id, activeOp.id);
  assert.equal(snapshot.activeOperatorsSummary[0].warning, null);

  assert.equal(snapshot.recentMessages.length, 2);
  assert.equal(snapshot.recentMessages[0].role, 'user');
  assert.equal(snapshot.recentMessages[0].text, '请检查构建');
  assert.equal(snapshot.recentMessages[1].role, 'assistant');
  assert.ok(snapshot.recentMessages[1].text.length <= 400);
  for (const msg of snapshot.recentMessages) {
    assert.ok(!msg.text.includes('VERY_LONG_TOOL_STDOUT'), 'tool stdout must never leak');
  }

  // Default limit is 5, max is 10, and 0 returns empty.
  for (let i = 0; i < 12; i++) {
    db.appendSessionEvent({ sessionId: commander.id, type: 'assistant_msg', payload: { text: `m${i}` } });
  }
  const limited = await orchestrator.inspectProjectCommander(project.id);
  assert.equal(limited.recentMessages.length, 5);
  const capped = await orchestrator.inspectProjectCommander(project.id, { recentMessages: 99 });
  assert.equal(capped.recentMessages.length, 10);
  const empty = await orchestrator.inspectProjectCommander(project.id, { recentMessages: 0 });
  assert.deepEqual(empty.recentMessages, []);

  db.ensureGlobalProject(makeDir('sa-pelican-global-ws-'));
  await assert.rejects(
    () => orchestrator.inspectProjectCommander(GLOBAL_PROJECT_ID),
    /全局对话/,
  );
  await assert.rejects(
    () => orchestrator.inspectProjectCommander('does-not-exist'),
    /项目不存在/,
  );
});

test('dispatchToProjectCommander rejects without userConfirmed and delivers when confirmed', async () => {
  const db = new SuperAgentDb(':memory:');
  const orchestrator = makeOrchestrator(db);
  const repo = makeDir('sa-pelican-dispatch-');
  const project = await orchestrator.createProject({ name: '目标项目', repoPath: repo });
  const commander = db.getCommanderSession(project.id)!;
  db.updateSession(commander.id, { status: 'running' });

  await assert.rejects(
    () => orchestrator.dispatchToProjectCommander(project.id, '请修复登录'),
    /用户明确确认/,
  );
  await assert.rejects(
    () => orchestrator.dispatchToProjectCommander(project.id, '请修复登录', { userConfirmed: false }),
    /用户明确确认/,
  );

  const result = await orchestrator.dispatchToProjectCommander(project.id, '请修复登录', {
    userConfirmed: true,
  });
  assert.equal(result.projectId, project.id);
  assert.equal(result.commanderSessionId, commander.id);
  assert.equal(result.queued, true);
  const queue = orchestrator.getSessionQueue(commander.id);
  assert.equal(queue.length, 1);
  assert.equal(queue[0].text, '请修复登录');
});

test('__global__ dispatch creates isolated tasks/<opId> dir with virtual branch and blocks merge', async () => {
  const db = new SuperAgentDb(':memory:');
  setupDispatchableNode(db);
  const workspace = makeDir('sa-pelican-global-');
  const globalProject = db.ensureGlobalProject(workspace);
  const orchestrator = makeOrchestrator(db);
  stubHarness(orchestrator);
  const commander = db.getCommanderSession(GLOBAL_PROJECT_ID)!;

  const op1 = await orchestrator.dispatchOperatorFromCommander({
    projectId: GLOBAL_PROJECT_ID,
    commanderSessionId: commander.id,
    title: '资料整理一',
    prompt: '整理资料 A',
  });
  const op2 = await orchestrator.dispatchOperatorFromCommander({
    projectId: GLOBAL_PROJECT_ID,
    commanderSessionId: commander.id,
    title: '资料整理二',
    prompt: '整理资料 B',
  });

  const expectedDir1 = path.join(globalProject.repoPath, 'tasks', op1.id);
  const expectedDir2 = path.join(globalProject.repoPath, 'tasks', op2.id);
  assert.equal(op1.worktreePath, expectedDir1);
  assert.equal(op2.worktreePath, expectedDir2);
  assert.notEqual(op1.worktreePath, op2.worktreePath, 'parallel Operators must not share a task dir');
  assert.ok(fs.existsSync(expectedDir1), 'task dir must exist');
  assert.ok(fs.existsSync(expectedDir2), 'task dir must exist');
  assert.equal(op1.branch, `global/${op1.id}`);
  assert.equal(op1.baseBranch, 'global');
  assert.equal(op2.branch, `global/${op2.id}`);
  assert.equal(op2.baseBranch, 'global');

  await assert.rejects(
    () => orchestrator.mergeOperatorBranch({ operatorId: op1.id }),
    /鹈鹕助理通用任务不使用 Git 分支，不支持分支合并/,
  );
});

test('__global__ non-Git task output files are surfaced by inspectOperator', async () => {
  const db: SuperAgentDb = new SuperAgentDb(':memory:');
  setupDispatchableNode(db);
  const workspace = makeDir('sa-pelican-output-');
  db.ensureGlobalProject(workspace);
  const orchestrator = makeOrchestrator(db);
  stubHarness(orchestrator);
  const commander = db.getCommanderSession(GLOBAL_PROJECT_ID)!;

  const op = await orchestrator.dispatchOperatorFromCommander({
    projectId: GLOBAL_PROJECT_ID,
    commanderSessionId: commander.id,
    title: '撰写调研报告',
    prompt: '写一份报告',
  });
  const taskDir = op.worktreePath!;
  assert.ok(fs.existsSync(taskDir));

  fs.mkdirSync(path.join(taskDir, 'reports'), { recursive: true });
  fs.writeFileSync(path.join(taskDir, 'reports', 'summary.md'), '# 调研结论\n核心结论：可行。\n', 'utf8');
  fs.writeFileSync(path.join(taskDir, 'blob.bin'), Buffer.from([1, 0, 2, 3]));
  // Ignored directories must never be scanned.
  fs.mkdirSync(path.join(taskDir, 'node_modules', 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(taskDir, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;', 'utf8');
  fs.mkdirSync(path.join(taskDir, '.git'), { recursive: true });
  fs.writeFileSync(path.join(taskDir, '.git', 'config'), '[core]', 'utf8');

  const inspected = await orchestrator.inspectOperator(op.id);
  const files = inspected.changedFiles.map((f) => f.file);
  assert.ok(files.includes('reports/summary.md'), 'text output must be listed');
  assert.ok(files.includes('blob.bin'), 'binary output must be listed without throwing');
  assert.ok(!files.some((f) => f.startsWith('node_modules/')), 'node_modules must be ignored');
  assert.ok(!files.some((f) => f.startsWith('.git/')), '.git must be ignored');

  const summaryDiff = inspected.diff.find((d) => d.file === 'reports/summary.md');
  assert.ok(summaryDiff, 'diff entry must exist for output file');
  assert.equal(summaryDiff!.kind, 'A');
  assert.ok(summaryDiff!.lines.some((l) => l.content.includes('核心结论：可行。')));
});
