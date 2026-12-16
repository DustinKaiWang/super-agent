import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { GLOBAL_PROJECT_ID, type NodeMetrics, type NodeSpecs } from '@super-agent/protocol';
import { SuperAgentDb } from '../src/db.ts';
import {
  Orchestrator,
  PELICAN_CALLBACK_MAX_PUSHES,
  PELICAN_CALLBACK_TTL_MS,
  extractPendingDecisionContent,
  shouldPushIntermediatePelicanCallback,
  type OrchestratorTurnDelta,
  type PelicanCallbackTracking,
} from '../src/orchestrator.ts';
import { COMMANDER_BASE_PROMPT, GLOBAL_CHAT_BASE_PROMPT, OPERATOR_BASE_PROMPT } from '../src/prompts.ts';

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

function handleHarnessEvent(orchestrator: Orchestrator) {
  return (
    orchestrator as unknown as {
      handleHarnessEvent: (harnessId: string, event: unknown) => Promise<void>;
    }
  ).handleHarnessEvent.bind(orchestrator);
}

const USAGE = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: null };

function turnCompleted(sessionId: string, text: string) {
  return {
    type: 'turn_completed' as const,
    sessionId,
    providerSessionId: 'ps_pelican_callback',
    text,
    summary: text,
    usage: USAGE,
  };
}

async function flushAsync(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 20));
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

test('__global__ Pelican custom prompt routes to commander and not global Operators', async () => {
  const db = new SuperAgentDb(':memory:');
  setupDispatchableNode(db);
  const workspace = makeDir('sa-pelican-prompt-');
  const globalProject = db.ensureGlobalProject(workspace);
  const orchestrator = makeOrchestrator(db);
  stubHarness(orchestrator);
  const pelican = db.getCommanderSession(GLOBAL_PROJECT_ID)!;
  const buildAppend = (
    orchestrator as unknown as {
      buildSessionSystemAppend: (project: typeof globalProject, session: typeof pelican) => string;
    }
  ).buildSessionSystemAppend.bind(orchestrator);
  const customPrompt = 'PELICAN_CUSTOM_PERSONALITY_TEST';

  db.setSetting('pelican_custom_prompt', customPrompt);
  const commanderAppend = buildAppend(globalProject, pelican);
  assert.ok(commanderAppend.startsWith(GLOBAL_CHAT_BASE_PROMPT));
  assert.ok(commanderAppend.includes('## 鹈鹕助理个性与偏好指令'));
  assert.ok(commanderAppend.includes(customPrompt));

  const operator = await orchestrator.dispatchOperatorFromCommander({
    projectId: GLOBAL_PROJECT_ID,
    commanderSessionId: pelican.id,
    title: '资料整理',
    prompt: '整理资料',
  });
  const operatorAppend = buildAppend(globalProject, operator);
  assert.ok(operatorAppend.startsWith(OPERATOR_BASE_PROMPT));
  assert.ok(operatorAppend.includes(`当前执行分支：${operator.branch}`));
  assert.ok(!operatorAppend.includes(GLOBAL_CHAT_BASE_PROMPT));
  assert.ok(!operatorAppend.includes('## 鹈鹕助理个性与偏好指令'));
  assert.ok(!operatorAppend.includes(customPrompt));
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

  const inspected = await orchestrator.inspectOperator(op.id, { includeDiff: true });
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

test('inspectOperator omits diff by default, caps included diff at 250 lines, and filters one file', async () => {
  const db: SuperAgentDb = new SuperAgentDb(':memory:');
  const project = db.createProject({ name: 'inspect', repoPath: makeDir('sa-inspect-') });
  const op = db.createSession({
    projectId: project.id,
    role: 'operator',
    title: 'diff operator',
    nodeId: 'node-a',
    harnessId: 'claude-code',
    modelId: 'claude-sonnet-4-6',
    branch: 'sa/op-diff',
    baseBranch: project.defaultBranch,
    worktreePath: '',
    permissionLevel: 'workspace-auto',
    status: 'done',
  });
  const lines = (count: number) =>
    Array.from({ length: count }, (_, index) => ({ type: 'ctx' as const, content: `line ${index}` }));
  db.updateSession(op.id, {
    diff: [
      { file: 'src/a.ts', kind: 'M', add: 200, del: 0, lines: lines(200) },
      { file: 'src/b.ts', kind: 'M', add: 100, del: 0, lines: lines(100) },
    ],
  });

  const orchestrator = makeOrchestrator(db);
  const omitted = await orchestrator.inspectOperator(op.id);
  assert.equal(omitted.diffOmitted, true);
  assert.equal('diff' in omitted, false);
  assert.equal(omitted.changedFiles.length, 2);
  assert.match(omitted.diffHint ?? '', /includeDiff: true/);

  const included = await orchestrator.inspectOperator(op.id, { includeDiff: true });
  assert.equal(
    included.diff.reduce((sum, entry) => sum + entry.lines.length, 0),
    250,
    'total returned diff lines must be capped at 250',
  );
  assert.equal(included.diffTruncated, true);
  assert.match(included.diffHint ?? '', /file/);

  const filtered = await orchestrator.inspectOperator(op.id, {
    includeDiff: true,
    file: 'src/b.ts',
  });
  assert.equal(filtered.diff.length, 1);
  assert.equal(filtered.diff[0].file, 'src/b.ts');
  assert.equal(filtered.diff[0].lines.length, 100);
  assert.equal(filtered.diffTruncated, undefined);
});


test('dispatchToProjectCommander pushes a compact Pelican callback after turn_completed with summary capped at 400 chars', async () => {
  const db = new SuperAgentDb(':memory:');
  setupDispatchableNode(db);
  const orchestrator = makeOrchestrator(db);
  stubHarness(orchestrator);
  db.ensureGlobalProject(makeDir('sa-pelican-callback-global-'));
  const pelican = db.getCommanderSession(GLOBAL_PROJECT_ID)!;
  const project = await orchestrator.createProject({
    name: '回执项目',
    repoPath: makeDir('sa-pelican-callback-proj-'),
  });
  const commander = db.getCommanderSession(project.id)!;

  const result = await orchestrator.dispatchToProjectCommander(
    project.id,
    '  请检查\n登录   模块并给出修复方案  ',
    { userConfirmed: true },
  );
  assert.equal(result.queued, false);
  assert.equal(db.getSession(commander.id)!.status, 'running');

  const longReply = `  第一行\n${'甲'.repeat(500)}   结尾  `;
  await handleHarnessEvent(orchestrator)('claude-code', turnCompleted(commander.id, longReply));
  await flushAsync();

  const callbacks = db
    .listSessionEvents(pelican.id)
    .filter((ev) => ev.type === 'user_msg')
    .map((ev) => String(ev.payload.text ?? ''))
    .filter((text) => text.startsWith('[系统事件 · 来自项目「回执项目」Commander 的进展回执]'));
  assert.equal(callbacks.length, 1, 'exactly one Pelican callback must be pushed');
  const callback = callbacks[0];
  assert.ok(callback.includes(`- 项目 ID: ${project.id}`));
  assert.ok(callback.includes('- 委派摘要: 请检查 登录 模块并给出修复方案'));
  assert.ok(callback.includes('- 状态: 本轮回复完成（项目在途 Operator: 0）'));

  const summaryMarker = '- 最新结论摘要:\n';
  const summaryStart = callback.indexOf(summaryMarker);
  assert.ok(summaryStart >= 0, 'callback must include the summary section');
  const summaryEnd = callback.indexOf('\n请结合以上精简回执', summaryStart);
  assert.ok(summaryEnd > summaryStart, 'callback must include the closing instruction');
  const summary = callback.slice(summaryStart + summaryMarker.length, summaryEnd);
  assert.ok(summary.length <= 400, `summary must be capped at 400 chars, got ${summary.length}`);
  assert.ok(summary.endsWith('…'), 'truncated summary must end with an ellipsis');
  assert.ok(summary.startsWith('第一行 甲'), 'summary whitespace must be collapsed');
});

test('direct user turns on a project Commander never push Pelican callbacks', async () => {
  const db = new SuperAgentDb(':memory:');
  setupDispatchableNode(db);
  const orchestrator = makeOrchestrator(db);
  stubHarness(orchestrator);
  db.ensureGlobalProject(makeDir('sa-pelican-direct-global-'));
  const pelican = db.getCommanderSession(GLOBAL_PROJECT_ID)!;
  const project = await orchestrator.createProject({
    name: '直聊项目',
    repoPath: makeDir('sa-pelican-direct-proj-'),
  });
  const commander = db.getCommanderSession(project.id)!;

  const sent = await orchestrator.sendUserMessage(commander.id, '用户自己在项目页直聊');
  assert.equal(sent.queued, false);

  await handleHarnessEvent(orchestrator)('claude-code', turnCompleted(commander.id, '项目 Commander 的直聊回复'));
  await flushAsync();

  assert.equal(db.getSession(pelican.id)!.status, 'idle');
  const pelicanCallbacks = db
    .listSessionEvents(pelican.id)
    .filter((ev) => ev.type === 'user_msg' && String(ev.payload.text ?? '').includes('进展回执'));
  assert.equal(pelicanCallbacks.length, 0, 'direct user turn must not trigger a Pelican callback');
  const activeCallbacks = (
    orchestrator as unknown as { activePelicanCallbackBySession: Map<string, unknown> }
  ).activePelicanCallbackBySession;
  assert.equal(activeCallbacks.size, 0, 'direct user turn must leave no active callback metadata');
});

test('interleaved direct user turn then queued Pelican dispatch pushes exactly one callback', async () => {
  const db = new SuperAgentDb(':memory:');
  setupDispatchableNode(db);
  const orchestrator = makeOrchestrator(db);
  stubHarness(orchestrator);
  db.ensureGlobalProject(makeDir('sa-pelican-alt-global-'));
  const pelican = db.getCommanderSession(GLOBAL_PROJECT_ID)!;
  const project = await orchestrator.createProject({
    name: '交替项目',
    repoPath: makeDir('sa-pelican-alt-proj-'),
  });
  const commander = db.getCommanderSession(project.id)!;

  // Turn 1: direct user chat with no Pelican metadata.
  const direct = await orchestrator.sendUserMessage(commander.id, '先直聊确认需求');
  assert.equal(direct.queued, false);

  // Pelican dispatch arrives while the direct user turn is running -> queued.
  const dispatched = await orchestrator.dispatchToProjectCommander(project.id, '请排查登录页空指针', {
    userConfirmed: true,
  });
  assert.equal(dispatched.queued, true);
  assert.equal(orchestrator.getSessionQueue(commander.id).length, 1);

  // Ending the direct turn must not push, and must auto-consume the queued Pelican dispatch.
  await handleHarnessEvent(orchestrator)('claude-code', turnCompleted(commander.id, '直聊轮次完成'));
  await flushAsync();
  assert.equal(
    db.listSessionEvents(pelican.id).filter((ev) => ev.type === 'user_msg').length,
    0,
    'direct user turn must not push a callback',
  );
  assert.equal(db.getSession(pelican.id)!.status, 'idle');
  assert.equal(db.getSession(commander.id)!.status, 'running', 'queued dispatch must start after the direct turn');
  assert.equal(orchestrator.getSessionQueue(commander.id).length, 0);

  // Ending the queued Pelican-dispatched turn pushes exactly one compact callback.
  await handleHarnessEvent(
    orchestrator,
  )('claude-code', turnCompleted(commander.id, '已定位空指针，等待确认是否修复'));
  await flushAsync();

  const pelicanCallbacks = db
    .listSessionEvents(pelican.id)
    .filter((ev) => ev.type === 'user_msg')
    .map((ev) => String(ev.payload.text ?? ''))
    .filter((text) => text.includes('[系统事件 · 来自项目「交替项目」Commander 的进展回执]'));
  assert.equal(pelicanCallbacks.length, 1, 'queued dispatch must push exactly one callback');
  assert.ok(pelicanCallbacks[0].includes('已定位空指针，等待确认是否修复'));
  assert.ok(pelicanCallbacks[0].includes('- 状态: 本轮回复完成（项目在途 Operator: 0）'));
  const activeCallbacks = (
    orchestrator as unknown as { activePelicanCallbackBySession: Map<string, unknown> }
  ).activePelicanCallbackBySession;
  assert.equal(activeCallbacks.size, 0);
});

test('COMMANDER_BASE_PROMPT requires concise decision and status contracts', () => {
  assert.ok(COMMANDER_BASE_PROMPT.includes('**待决策**'));
  assert.ok(COMMANDER_BASE_PROMPT.includes('`A/B/C`'));
  assert.ok(COMMANDER_BASE_PROMPT.includes('`[推荐]`'));
  assert.ok(COMMANDER_BASE_PROMPT.includes('**已完成**'));
  assert.ok(COMMANDER_BASE_PROMPT.includes('**在途状态**'));
  assert.ok(COMMANDER_BASE_PROMPT.includes('`---`'));
});

test('GLOBAL_CHAT_BASE_PROMPT documents dispatch_to_project_commander parameters', () => {
  const anchors = ['dispatch_to_project_commander', '`projectId`', '`prompt`', '`userConfirmed: true`'];
  for (const anchor of anchors) {
    assert.ok(GLOBAL_CHAT_BASE_PROMPT.includes(anchor), `missing Pelican dispatch contract: ${anchor}`);
  }
});

test('source-routed callback: Feishu-initiated delegation reports back to Feishu, local one never does', async () => {
  const db = new SuperAgentDb(':memory:');
  setupDispatchableNode(db);
  const orchestrator = makeOrchestrator(db);
  stubHarness(orchestrator);
  db.ensureGlobalProject(makeDir('sa-pelican-route-global-'));
  const pelican = db.getCommanderSession(GLOBAL_PROJECT_ID)!;
  const project = await orchestrator.createProject({
    name: '路由项目',
    repoPath: makeDir('sa-pelican-route-proj-'),
  });
  const commander = db.getCommanderSession(project.id)!;
  const internal = orchestrator as unknown as {
    activeReplyChannelBySession: Map<string, { channel: string; chatId?: string }>;
  };

  // Simulate a Pelican turn whose inbound ask came from Feishu chat_feishu_1.
  internal.activeReplyChannelBySession.set(pelican.id, { channel: 'feishu', chatId: 'chat_feishu_1' });

  const finished: Array<{ sessionId: string; replyChannel?: { channel: string; chatId?: string } }> = [];
  orchestrator.onTurnFinished((info) => {
    finished.push({ sessionId: info.session.id, replyChannel: info.replyChannel });
  });

  const dispatched = await orchestrator.dispatchToProjectCommander(project.id, '请排查登录页', {
    userConfirmed: true,
  });
  assert.equal(dispatched.queued, false);
  await handleHarnessEvent(orchestrator)('claude-code', turnCompleted(commander.id, '已修复登录页'));
  await flushAsync();

  // The receipt wake turn starts on the Pelican session, source-routed to Feishu.
  assert.equal(db.getSession(pelican.id)!.status, 'running');
  await handleHarnessEvent(orchestrator)('claude-code', turnCompleted(pelican.id, '已收到进展回执：登录页已修复'));
  await flushAsync();

  const pelicanFinish = finished.find((f) => f.sessionId === pelican.id);
  assert.ok(pelicanFinish, 'Pelican wake turn must emit turnFinished');
  assert.deepEqual(pelicanFinish.replyChannel, { channel: 'feishu', chatId: 'chat_feishu_1' });
});

test('source-routed callback: local-initiated delegation never carries a Feishu reply channel', async () => {
  const db = new SuperAgentDb(':memory:');
  setupDispatchableNode(db);
  const orchestrator = makeOrchestrator(db);
  stubHarness(orchestrator);
  db.ensureGlobalProject(makeDir('sa-pelican-local-global-'));
  const pelican = db.getCommanderSession(GLOBAL_PROJECT_ID)!;
  const project = await orchestrator.createProject({
    name: '本地项目',
    repoPath: makeDir('sa-pelican-local-proj-'),
  });
  const commander = db.getCommanderSession(project.id)!;

  const finished: Array<{ sessionId: string; replyChannel?: { channel: string; chatId?: string } }> = [];
  orchestrator.onTurnFinished((info) => {
    finished.push({ sessionId: info.session.id, replyChannel: info.replyChannel });
  });

  const dispatched = await orchestrator.dispatchToProjectCommander(project.id, '请排查构建', {
    userConfirmed: true,
  });
  assert.equal(dispatched.queued, false);
  await handleHarnessEvent(orchestrator)('claude-code', turnCompleted(commander.id, '构建已修复'));
  await flushAsync();
  assert.equal(db.getSession(pelican.id)!.status, 'running');
  await handleHarnessEvent(orchestrator)('claude-code', turnCompleted(pelican.id, '回执已收到'));
  await flushAsync();

  const pelicanFinish = finished.find((f) => f.sessionId === pelican.id);
  assert.ok(pelicanFinish, 'Pelican wake turn must emit turnFinished');
  assert.equal(pelicanFinish.replyChannel, undefined, 'local callback must stay local');
});

test('queue items bind their own reply channel so interleaved local/Feishu turns never cross', async () => {
  const db = new SuperAgentDb(':memory:');
  setupDispatchableNode(db);
  const orchestrator = makeOrchestrator(db);
  stubHarness(orchestrator);
  db.ensureGlobalProject(makeDir('sa-pelican-queue-global-'));
  const pelican = db.getCommanderSession(GLOBAL_PROJECT_ID)!;

  const finished: Array<{ sessionId: string; replyChannel?: { channel: string; chatId?: string } }> = [];
  orchestrator.onTurnFinished((info) => {
    finished.push({ sessionId: info.session.id, replyChannel: info.replyChannel });
  });

  // Start a turn, then queue one Feishu-origin ask and one local ask.
  const first = await orchestrator.sendUserMessage(pelican.id, '先处理这个');
  assert.equal(first.queued, false);
  const queuedFeishu = await orchestrator.sendUserMessage(pelican.id, '来自飞书的排队问题', undefined, {
    mode: 'queue',
    replyChannel: { channel: 'feishu', chatId: 'chat_interleaved' },
  });
  assert.equal(queuedFeishu.queued, true);
  const queuedLocal = await orchestrator.sendUserMessage(pelican.id, '来自桌面的排队问题', undefined, {
    mode: 'queue',
    replyChannel: { channel: 'local' },
  });
  assert.equal(queuedLocal.queued, true);

  const queue = orchestrator.getSessionQueue(pelican.id);
  assert.deepEqual(queue[0].replyChannel, { channel: 'feishu', chatId: 'chat_interleaved' });
  assert.deepEqual(queue[1].replyChannel, { channel: 'local' });

  // Drain the queue turn by turn: each finished turn keeps its own channel.
  await handleHarnessEvent(orchestrator)('claude-code', turnCompleted(pelican.id, '首轮完成'));
  await flushAsync();
  await handleHarnessEvent(orchestrator)('claude-code', turnCompleted(pelican.id, '飞书轮完成'));
  await flushAsync();
  await handleHarnessEvent(orchestrator)('claude-code', turnCompleted(pelican.id, '本地轮完成'));
  await flushAsync();

  const pelicanFinishes = finished.filter((f) => f.sessionId === pelican.id);
  assert.equal(pelicanFinishes.length, 3);
  assert.deepEqual(pelicanFinishes[0].replyChannel, undefined, 'direct turn had no channel');
  assert.deepEqual(pelicanFinishes[1].replyChannel, { channel: 'feishu', chatId: 'chat_interleaved' });
  assert.deepEqual(pelicanFinishes[2].replyChannel, { channel: 'local' });
  assert.equal(orchestrator.getSessionQueue(pelican.id).length, 0);
});

test('COMMANDER_BASE_PROMPT enforces parallel/serial waves and capacity spreading', () => {
  const anchors = [
    '先做「并串策略分析」再派单',
    '并行波次 → 接缝串行 → 再并行',
    '仅同文件写冲突或强前置依赖留作极小接缝串行',
    '`list_nodes_and_capabilities`',
    '实时健康度与硬件余量',
    '`pinnedOperators`',
    '并发任务主动摊平到空闲远端节点与多引擎/多模型',
  ];

  for (const anchor of anchors) {
    assert.ok(COMMANDER_BASE_PROMPT.includes(anchor), `missing commander contract: ${anchor}`);
  }
});

test('onTurnDelta registers, unsubscribes, and isolates a failing listener', () => {
  const db = new SuperAgentDb(':memory:');
  const orchestrator = makeOrchestrator(db);
  const internal = orchestrator as unknown as {
    emitTurnDelta: (info: OrchestratorTurnDelta) => void;
    turnDeltaListeners: Set<unknown>;
  };
  assert.equal(internal.turnDeltaListeners.size, 0);

  const received: OrchestratorTurnDelta[] = [];
  const unsubscribe = orchestrator.onTurnDelta((info) => {
    received.push(info);
  });
  const throwing = orchestrator.onTurnDelta(() => {
    throw new Error('listener boom');
  });
  assert.equal(internal.turnDeltaListeners.size, 2);

  const sample: OrchestratorTurnDelta = {
    sessionId: 'sess-1',
    projectId: GLOBAL_PROJECT_ID,
    role: 'commander',
    text: '增量文本',
  };
  // The throwing listener must not prevent the healthy one from receiving.
  assert.doesNotThrow(() => internal.emitTurnDelta(sample));
  assert.deepEqual(received, [sample]);

  throwing();
  assert.equal(internal.turnDeltaListeners.size, 1);
  internal.emitTurnDelta({ ...sample, text: '第二段' });
  assert.equal(received.length, 2);
  assert.equal(received[1].text, '第二段');

  unsubscribe();
  assert.equal(internal.turnDeltaListeners.size, 0);
  internal.emitTurnDelta({ ...sample, text: '第三段' });
  assert.equal(received.length, 2);
});

test('base prompts keep execution efficiency and parallel file-splitting clauses', () => {
  assert.ok(OPERATOR_BASE_PROMPT.includes('一次读完整目标区间'));
  assert.ok(OPERATOR_BASE_PROMPT.includes('新建或大改文件优先整块写入而非多次碎片编辑'));
  assert.ok(OPERATOR_BASE_PROMPT.includes('同阶段类型检查与单测合并为一条命令执行'));
  assert.ok(COMMANDER_BASE_PROMPT.includes('大文件改动优先抽独立新文件并行，最后合入收口'));
});

/* ==================== Pelican callback tracking lifecycle ==================== */

function activeCallbacks(orchestrator: Orchestrator): Map<string, PelicanCallbackTracking> {
  return (
    orchestrator as unknown as {
      activePelicanCallbackBySession: Map<string, PelicanCallbackTracking>;
    }
  ).activePelicanCallbackBySession;
}

function createActiveOperator(db: SuperAgentDb, projectId: string, title: string) {
  return db.createSession({
    projectId,
    role: 'operator',
    title,
    nodeId: 'node-a',
    harnessId: 'claude-code',
    modelId: 'glm-4.7',
    branch: `sa/${title}`,
    baseBranch: 'main',
    worktreePath: '',
    permissionLevel: 'workspace-auto',
    status: 'running',
  });
}

function pelicanCallbackTexts(db: SuperAgentDb, pelicanId: string): string[] {
  return db
    .listSessionEvents(pelicanId)
    .filter((ev) => ev.type === 'user_msg')
    .map((ev) => String(ev.payload.text ?? ''))
    .filter(
      (text) => text.startsWith('[系统事件 · 来自项目「') && text.includes('Commander 的进展回执]'),
    );
}

/** Complete in-flight Pelican receipt wake turns so queued receipts land in events. */
async function drainPelican(
  orchestrator: Orchestrator,
  db: SuperAgentDb,
  pelicanId: string,
): Promise<void> {
  for (let i = 0; i < 20; i++) {
    await flushAsync();
    const session = db.getSession(pelicanId);
    if (!session) return;
    if (session.status !== 'running') {
      if (orchestrator.getSessionQueue(pelicanId).length === 0) return;
      await flushAsync();
      continue;
    }
    await handleHarnessEvent(orchestrator)('claude-code', turnCompleted(pelicanId, `回执已收到 ${i}`));
    await flushAsync();
  }
}

interface CallbackFixture {
  db: SuperAgentDb;
  orchestrator: Orchestrator;
  projectId: string;
  commanderId: string;
  pelicanId: string;
}

async function createCallbackFixture(name: string): Promise<CallbackFixture> {
  const db = new SuperAgentDb(':memory:');
  setupDispatchableNode(db);
  const orchestrator = makeOrchestrator(db);
  stubHarness(orchestrator);
  db.ensureGlobalProject(makeDir('sa-pelican-cb-global-'));
  const pelican = db.getCommanderSession(GLOBAL_PROJECT_ID)!;
  const project = await orchestrator.createProject({
    name,
    repoPath: makeDir('sa-pelican-cb-proj-'),
  });
  const commander = db.getCommanderSession(project.id)!;
  return { db, orchestrator, projectId: project.id, commanderId: commander.id, pelicanId: pelican.id };
}

/** Simulate one Commander round: start a turn when idle, then emit turn_completed. */
async function runCommanderRound(
  fixture: CallbackFixture,
  prompt: string,
  replyText: string,
): Promise<void> {
  const { orchestrator, db, commanderId } = fixture;
  const session = db.getSession(commanderId)!;
  if (session.status !== 'running') {
    await orchestrator.sendUserMessage(commanderId, prompt);
  }
  await handleHarnessEvent(orchestrator)('claude-code', turnCompleted(commanderId, replyText));
  await flushAsync();
}

test('single-round delegation pushes exactly one final receipt and closes tracking', async () => {
  const fixture = await createCallbackFixture('单轮项目');
  const { db, orchestrator, projectId, commanderId, pelicanId } = fixture;

  const dispatched = await orchestrator.dispatchToProjectCommander(projectId, '请直接回答', {
    userConfirmed: true,
  });
  assert.equal(dispatched.queued, false);
  assert.equal(activeCallbacks(orchestrator).size, 1);

  await handleHarnessEvent(orchestrator)('claude-code', turnCompleted(commanderId, '单轮已完成'));
  await drainPelican(orchestrator, db, pelicanId);

  const callbacks = pelicanCallbackTexts(db, pelicanId);
  assert.equal(callbacks.length, 1);
  assert.ok(callbacks[0].includes('- 状态: 本轮回复完成（项目在途 Operator: 0）'));
  assert.ok(callbacks[0].includes('单轮已完成'));
  assert.equal(activeCallbacks(orchestrator).size, 0, 'tracking must be closed after final receipt');

  // A later ordinary turn must never trigger another callback.
  await runCommanderRound(fixture, '后续普通对话', '后续回复');
  await drainPelican(orchestrator, db, pelicanId);
  assert.equal(pelicanCallbackTexts(db, pelicanId).length, 1);
});

test('multi-round delegation pushes accept, stays silent on normal progress, then pushes final and closes', async () => {
  const fixture = await createCallbackFixture('多轮项目');
  const { db, orchestrator, projectId, commanderId, pelicanId } = fixture;
  const op1 = createActiveOperator(db, projectId, 'op1');
  const op2 = createActiveOperator(db, projectId, 'op2');

  await orchestrator.dispatchToProjectCommander(projectId, '请并行完成两个子任务', {
    userConfirmed: true,
  });
  await handleHarnessEvent(orchestrator)(
    'claude-code',
    turnCompleted(commanderId, '已拆解并派发两只 Operator'),
  );
  await drainPelican(orchestrator, db, pelicanId);

  let callbacks = pelicanCallbackTexts(db, pelicanId);
  assert.equal(callbacks.length, 1);
  assert.ok(callbacks[0].includes('- 状态: 已接单并派发，执行中（项目在途 Operator: 2）'));
  let ctx = activeCallbacks(orchestrator).get(commanderId)!;
  assert.equal(ctx.initialPushed, true);
  assert.equal(ctx.pushCount, 1);
  assert.ok(ctx.lastActivityAt >= ctx.createdAt);

  // One Operator done, one still running -> normal progress, silent intermediate round.
  db.updateSession(op1.id, { status: 'done' });
  await runCommanderRound(
    fixture,
    '[系统事件 · Operator 完成回执]',
    '阶段进展：任务一已完成，继续等待剩余任务\n**待决策**：暂无',
  );
  await drainPelican(orchestrator, db, pelicanId);
  callbacks = pelicanCallbackTexts(db, pelicanId);
  assert.equal(callbacks.length, 1, 'normal intermediate progress must stay silent');
  ctx = activeCallbacks(orchestrator).get(commanderId)!;
  assert.equal(ctx.pushCount, 1);
  assert.equal(ctx.lastPushedHash !== undefined, true);

  // Last Operator done -> final closure receipt and tracker cleanup.
  db.updateSession(op2.id, { status: 'done' });
  await runCommanderRound(
    fixture,
    '[系统事件 · Operator 完成回执]',
    '全部子任务已完成：结论如下',
  );
  await drainPelican(orchestrator, db, pelicanId);
  callbacks = pelicanCallbackTexts(db, pelicanId);
  assert.equal(callbacks.length, 2);
  assert.ok(callbacks[1].includes('- 状态: 已全部完成（项目在途 Operator: 0）'));
  assert.ok(callbacks[1].includes('全部子任务已完成：结论如下'));
  assert.equal(activeCallbacks(orchestrator).size, 0, 'tracking must close on zero active Operators');

  // Later ordinary turns never push again.
  await runCommanderRound(fixture, '收尾后的普通对话', '收到');
  await drainPelican(orchestrator, db, pelicanId);
  assert.equal(pelicanCallbackTexts(db, pelicanId).length, 2);
});

test('in-flight intermediate pending decision or blocker pushes immediately, dedupes, then final closes', async () => {
  const fixture = await createCallbackFixture('待决策项目');
  const { db, orchestrator, projectId, commanderId, pelicanId } = fixture;
  const op = createActiveOperator(db, projectId, 'decide-op');

  await orchestrator.dispatchToProjectCommander(projectId, '请实施登录模块改造', {
    userConfirmed: true,
  });
  await handleHarnessEvent(orchestrator)('claude-code', turnCompleted(commanderId, '已派发改造任务'));
  await drainPelican(orchestrator, db, pelicanId);
  assert.equal(pelicanCallbackTexts(db, pelicanId).length, 1);

  // Substantive pending decision while Operator still running -> immediate push.
  const decisionReply = '子任务已推进到接口设计\n**待决策**：\nA. 采用 JWT\nB. 采用 Session';
  await runCommanderRound(fixture, '[系统事件] 阶段反馈', decisionReply);
  await drainPelican(orchestrator, db, pelicanId);
  let callbacks = pelicanCallbackTexts(db, pelicanId);
  assert.equal(callbacks.length, 2);
  assert.ok(callbacks[1].includes('- 状态: 阶段回执：待决策/需关注（项目在途 Operator: 1）'));
  assert.ok(callbacks[1].includes('A. 采用 JWT'));
  let ctx = activeCallbacks(orchestrator).get(commanderId)!;
  assert.equal(ctx.pushCount, 2);
  assert.equal(activeCallbacks(orchestrator).size, 1, 'tracker must stay alive while Operators active');

  // Identical follow-up reply is de-duplicated (no spam).
  await runCommanderRound(fixture, '[系统事件] 重复反馈', decisionReply);
  await drainPelican(orchestrator, db, pelicanId);
  assert.equal(pelicanCallbackTexts(db, pelicanId).length, 2, 'identical reply must not duplicate push');
  ctx = activeCallbacks(orchestrator).get(commanderId)!;
  assert.equal(ctx.pushCount, 2);

  // Explicit confirm directive with different text pushes again.
  const confirmReply = '需要用户确认合并 [[confirm:merge-branch]]';
  await runCommanderRound(fixture, '[系统事件] 确认请求', confirmReply);
  await drainPelican(orchestrator, db, pelicanId);
  callbacks = pelicanCallbackTexts(db, pelicanId);
  assert.equal(callbacks.length, 3);
  assert.ok(callbacks[2].includes('[[confirm:merge-branch]]'));
  assert.equal(activeCallbacks(orchestrator).get(commanderId)!.pushCount, 3);

  // Explicit blocker text while still in-flight also pushes.
  const blockedReply = '子任务执行阻塞，无法继续，等待人工介入';
  await runCommanderRound(fixture, '[系统事件] 阻塞反馈', blockedReply);
  await drainPelican(orchestrator, db, pelicanId);
  callbacks = pelicanCallbackTexts(db, pelicanId);
  assert.equal(callbacks.length, 4);
  assert.ok(callbacks[3].includes('执行阻塞，无法继续'));

  // Operator finishes -> final closure receipt.
  db.updateSession(op.id, { status: 'done' });
  await runCommanderRound(fixture, '[系统事件 · Operator 完成回执]', '全部完成并已验证');
  await drainPelican(orchestrator, db, pelicanId);
  callbacks = pelicanCallbackTexts(db, pelicanId);
  assert.equal(callbacks.length, 5);
  assert.ok(callbacks[4].includes('- 状态: 已全部完成（项目在途 Operator: 0）'));
  assert.ok(callbacks[4].includes('全部完成并已验证'));
  assert.equal(activeCallbacks(orchestrator).size, 0);
});

test('replyChannel is preserved across rounds and passed through to the final receipt', async () => {
  const fixture = await createCallbackFixture('通道保留项目');
  const { db, orchestrator, projectId, commanderId, pelicanId } = fixture;
  const op = createActiveOperator(db, projectId, 'route-op');
  const internal = orchestrator as unknown as {
    activeReplyChannelBySession: Map<string, { channel: string; chatId?: string }>;
  };
  const channel = { channel: 'feishu', chatId: 'chat_wave1' };
  internal.activeReplyChannelBySession.set(pelicanId, channel);

  const finished: Array<{ sessionId: string; replyChannel?: { channel: string; chatId?: string } }> = [];
  orchestrator.onTurnFinished((info) => {
    if (info.session.id === pelicanId) {
      finished.push({ sessionId: info.session.id, replyChannel: info.replyChannel });
    }
  });

  await orchestrator.dispatchToProjectCommander(projectId, '请处理跨项目回执', {
    userConfirmed: true,
  });
  await handleHarnessEvent(orchestrator)('claude-code', turnCompleted(commanderId, '已派发飞书委托任务'));
  await drainPelican(orchestrator, db, pelicanId);

  const ctx = activeCallbacks(orchestrator).get(commanderId)!;
  assert.deepEqual(ctx.replyChannel, channel, 'tracking must keep original replyChannel');

  db.updateSession(op.id, { status: 'done' });
  assert.deepEqual(
    activeCallbacks(orchestrator).get(commanderId)!.replyChannel,
    channel,
    'replyChannel must survive until the finalizing round',
  );
  await runCommanderRound(fixture, '[系统事件 · Operator 完成回执]', '飞书委托任务已全部完成');
  await drainPelican(orchestrator, db, pelicanId);

  assert.equal(pelicanCallbackTexts(db, pelicanId).length, 2);
  const pelicanFinishes = finished.filter((f) => f.replyChannel !== undefined || f.sessionId === pelicanId);
  assert.ok(pelicanFinishes.length >= 2, 'both receipt wake turns must finish with the channel');
  for (const finish of pelicanFinishes) {
    assert.deepEqual(finish.replyChannel, channel, 'every receipt turn must route to Feishu');
  }
  assert.equal(activeCallbacks(orchestrator).size, 0);
});

test('idle TTL expiry drops stale tracking without pushing', async () => {
  const fixture = await createCallbackFixture('TTL项目');
  const { db, orchestrator, projectId, commanderId, pelicanId } = fixture;
  const internal = orchestrator as unknown as { nowMs: () => number };
  let fakeNow = 1_000_000;
  internal.nowMs = () => fakeNow;
  createActiveOperator(db, projectId, 'ttl-op');

  await orchestrator.dispatchToProjectCommander(projectId, '请长时间运行', { userConfirmed: true });
  await handleHarnessEvent(orchestrator)('claude-code', turnCompleted(commanderId, '已接单开始执行'));
  await drainPelican(orchestrator, db, pelicanId);
  assert.equal(pelicanCallbackTexts(db, pelicanId).length, 1);
  assert.equal(activeCallbacks(orchestrator).size, 1);

  fakeNow += PELICAN_CALLBACK_TTL_MS + 1;
  await runCommanderRound(fixture, '[系统事件] 超时后的反馈', '**待决策**：A. 继续\nB. 停止');
  await drainPelican(orchestrator, db, pelicanId);

  assert.equal(activeCallbacks(orchestrator).size, 0, 'stale tracker must be cleaned on TTL expiry');
  assert.equal(pelicanCallbackTexts(db, pelicanId).length, 1, 'expired tracker must not push more receipts');
});

test('push cap drops tracking at the limit to prevent loops and leaks', async () => {
  const fixture = await createCallbackFixture('上限项目');
  const { db, orchestrator, projectId, commanderId, pelicanId } = fixture;
  createActiveOperator(db, projectId, 'cap-op');

  await orchestrator.dispatchToProjectCommander(projectId, '请持续汇报', { userConfirmed: true });
  await handleHarnessEvent(orchestrator)('claude-code', turnCompleted(commanderId, '首轮已派发'));
  await drainPelican(orchestrator, db, pelicanId);
  assert.equal(pelicanCallbackTexts(db, pelicanId).length, 1);

  // Fill up to the hard push cap with distinct pending-decision receipts.
  for (let i = 2; i <= PELICAN_CALLBACK_MAX_PUSHES; i++) {
    await runCommanderRound(fixture, `[系统事件] 阶段反馈 ${i}`, `**待决策**：方案 ${i}`);
    await drainPelican(orchestrator, db, pelicanId);
  }
  const ctx = activeCallbacks(orchestrator).get(commanderId)!;
  assert.equal(ctx.pushCount, PELICAN_CALLBACK_MAX_PUSHES);
  const before = pelicanCallbackTexts(db, pelicanId).length;
  assert.equal(before, PELICAN_CALLBACK_MAX_PUSHES);

  // Next turn hits the cap: tracker is cleaned and nothing is pushed.
  await runCommanderRound(fixture, '[系统事件] 超限反馈', '**待决策**：方案超出上限');
  await drainPelican(orchestrator, db, pelicanId);
  assert.equal(activeCallbacks(orchestrator).size, 0, 'tracker must be cleaned at push cap');
  assert.equal(
    pelicanCallbackTexts(db, pelicanId).length,
    PELICAN_CALLBACK_MAX_PUSHES,
    'cap must prevent further pushes',
  );
});

test('helper predicates classify pending decisions, blockers, errors, and dedupe hashes', () => {
  assert.equal(extractPendingDecisionContent('普通进度汇报'), null);
  assert.equal(extractPendingDecisionContent('**待决策**：暂无'), null);
  assert.equal(extractPendingDecisionContent('**待决策**：无'), null);
  assert.equal(extractPendingDecisionContent('**待决策**：None'), null);
  assert.equal(extractPendingDecisionContent('待决策：'), null);
  assert.equal(extractPendingDecisionContent('待决策：空'), null);
  assert.ok(extractPendingDecisionContent('**待决策**：\nA. 方案一\nB. 方案二'));
  assert.ok(extractPendingDecisionContent('待决策：选择接口版本'));
  assert.equal(extractPendingDecisionContent('等待 [[confirm:merge-now]]'), '[[confirm:merge-now]]');

  assert.equal(
    shouldPushIntermediatePelicanCallback({ isError: false, text: '正常推进中' }),
    false,
  );
  assert.equal(
    shouldPushIntermediatePelicanCallback({ isError: false, text: '**待决策**：暂无' }),
    false,
  );
  assert.equal(
    shouldPushIntermediatePelicanCallback({ isError: false, text: '**待决策**：A. 方案一' }),
    true,
  );
  assert.equal(
    shouldPushIntermediatePelicanCallback({ isError: false, text: '执行阻塞，无法继续' }),
    true,
  );
  assert.equal(
    shouldPushIntermediatePelicanCallback({ isError: true, text: '执行异常 (TURN_ERROR): boom' }),
    true,
  );

  // Distinct decision text pushes; non-actionable progress does not.
  assert.equal(
    shouldPushIntermediatePelicanCallback({ isError: false, text: '**待决策**：A. 方案一' }),
    true,
  );
  assert.equal(
    shouldPushIntermediatePelicanCallback({ isError: false, text: '**待决策**：A. 方案一（已更新）' }),
    true,
  );
  assert.equal(
    shouldPushIntermediatePelicanCallback({ isError: false, text: '正常推进中' }),
    false,
  );
});
