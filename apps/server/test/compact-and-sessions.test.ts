import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { engineCompactCapability } from '@super-agent/protocol';
import type { NodeMetrics, NodeSpecs } from '@super-agent/protocol';
import { SuperAgentDb } from '../src/db.ts';
import {
  Orchestrator,
  SessionBusyError,
  deriveConversationTitle,
  sanitizeProjectName,
} from '../src/orchestrator.ts';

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

function addNode(db: SuperAgentDb, id: string): void {
  db.upsertNode({ id, name: id, status: 'online', specs: SPECS, metrics: METRICS });
}

function makeOrchestrator(db: SuperAgentDb): Orchestrator {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-session-'));
  return new Orchestrator({
    db,
    harnessesRoot: path.join(root, 'harnesses'),
    uploadsDir: path.join(root, 'uploads'),
    worktreesRoot: path.join(root, 'worktrees'),
    apiBaseUrl: 'http://127.0.0.1:1',
    broadcast: () => {},
  });
}

function makeRepo(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sa-repo-'));
}

function stubRunTurn(orchestrator: Orchestrator): void {
  const internal = orchestrator as unknown as { harnessManager: { runTurn: () => string } };
  internal.harnessManager.runTurn = () => 'stub_req';
}

test('new commander conversation becomes latest while old history is retained', async () => {
  const db = new SuperAgentDb(':memory:');
  addNode(db, 'node-a');
  const orchestrator = makeOrchestrator(db);
  const project = await orchestrator.createProject({ name: 'demo', repoPath: makeRepo() });

  const first = db.getCommanderSession(project.id)!;
  assert.ok(first);
  await new Promise((r) => setTimeout(r, 5));

  const created = orchestrator.createCommanderSession(project.id);
  assert.equal(created.title, '新对话');
  assert.equal(created.providerSessionId, null);
  assert.equal(created.role, 'commander');

  const latest = db.getCommanderSession(project.id)!;
  assert.equal(latest.id, created.id);

  const history = db.listCommanderSessions(project.id);
  assert.equal(history.length, 2);
  assert.equal(history[0].id, created.id);
  assert.equal(history[1].id, first.id);

  const state = await orchestrator.getProjectState(project.id);
  assert.ok(state);
  assert.equal(state.commander.id, created.id);
  assert.equal(state.commanderSessions.length, 2);
});

test('first user message derives the default conversation title', async () => {
  const db = new SuperAgentDb(':memory:');
  // Register a real engine card so the turn reaches the stubbed harness.
  db.createHarness({ adapterId: 'claude-code', name: 'Claude' });
  const orchestrator = makeOrchestrator(db);
  const project = await orchestrator.createProject({ name: 'demo', repoPath: makeRepo() });
  stubRunTurn(orchestrator);

  const session = orchestrator.createCommanderSession(project.id);
  assert.equal(deriveConversationTitle('  \n  修复登录 bug  \n第二行'), '修复登录 bug');

  await orchestrator.sendUserMessage(session.id, '修复登录 bug\n第二行');
  const after = db.getSession(session.id)!;
  assert.equal(after.title, '修复登录 bug');
  assert.equal(after.status, 'running');
});

test('running session enqueues messages instead of 409; compaction still blocked', async () => {
  const db = new SuperAgentDb(':memory:');
  const orchestrator = makeOrchestrator(db);
  const project = await orchestrator.createProject({ name: 'demo', repoPath: makeRepo() });
  const session = orchestrator.createCommanderSession(project.id);
  db.updateSession(session.id, { status: 'running', providerSessionId: 'ps_1' });

  const queued = await orchestrator.sendUserMessage(session.id, 'hello');
  assert.equal(queued.queued, true);
  if (queued.queued) {
    assert.equal(queued.item.text, 'hello');
    assert.equal(queued.queue.length, 1);
  }
  assert.equal(orchestrator.getSessionQueue(session.id).length, 1);

  const compact = await orchestrator.compactSession(session.id);
  assert.equal(compact.ok, false);
  if (!compact.ok) {
    assert.equal(compact.status, 409);
    assert.match(compact.error, /运行中/);
  }
});

test('session being compacted rejects new messages with a 409-mapped busy error', async () => {
  const db = new SuperAgentDb(':memory:');
  addNode(db, 'node-a');
  const harness = db.createHarness({ adapterId: 'claude-code', nodeId: 'node-a', name: 'Claude' });
  const orchestrator = makeOrchestrator(db);
  const project = await orchestrator.createProject({ name: 'demo', repoPath: makeRepo() });
  const session = db.createSession({
    projectId: project.id,
    role: 'commander',
    title: '压缩中',
    nodeId: 'node-a',
    harnessId: harness.id,
    modelId: 'claude-sonnet-4-6',
    branch: 'main',
    baseBranch: 'main',
    permissionLevel: 'workspace-auto',
    status: 'idle',
  });
  db.updateSession(session.id, { providerSessionId: 'ps_1' });

  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const internal = orchestrator as unknown as {
    harnessManager: { compactSession: () => Promise<unknown> };
  };
  internal.harnessManager.compactSession = () => gate.then(() => ({ type: 'compacted', sessionId: session.id, trigger: 'manual' }));

  const compactPromise = orchestrator.compactSession(session.id);
  await assert.rejects(
    () => orchestrator.sendUserMessage(session.id, 'hello'),
    (err: unknown) => err instanceof SessionBusyError && /压缩中/.test((err as Error).message),
  );

  release();
  const compact = await compactPromise;
  assert.equal(compact.ok, true);
});

test('blank conversation cannot be compacted', async () => {
  const db = new SuperAgentDb(':memory:');
  const orchestrator = makeOrchestrator(db);
  const project = await orchestrator.createProject({ name: 'demo', repoPath: makeRepo() });
  const session = orchestrator.createCommanderSession(project.id);

  const res = await orchestrator.compactSession(session.id);
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.status, 400);
    assert.match(res.error, /尚无对话内容/);
  }
});

test('unsupported engine is rejected with an explicit reason and writes no event', async () => {
  const db = new SuperAgentDb(':memory:');
  const orchestrator = makeOrchestrator(db);
  const deepseek = db.createHarness({ adapterId: 'deepseek', name: 'DeepSeek', mode: 'sdk' });
  const project = await orchestrator.createProject({ name: 'demo', repoPath: makeRepo() });

  const session = db.createSession({
    projectId: project.id,
    role: 'commander',
    title: 'DeepSeek 对话',
    nodeId: 'node-a',
    harnessId: deepseek.id,
    modelId: 'deepseek-chat',
    branch: 'main',
    baseBranch: 'main',
    permissionLevel: 'workspace-auto',
    status: 'idle',
  });
  db.updateSession(session.id, { providerSessionId: 'ds_session_1' });

  const res = await orchestrator.compactSession(session.id);
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.status, 400);
    assert.match(res.error, /DeepSeek/);
  }
  assert.equal(db.listSessionEvents(session.id).filter((e) => e.type === 'compacted').length, 0);
});

test('claude compact_boundary event is mapped and persisted', async () => {
  const db = new SuperAgentDb(':memory:');
  const orchestrator = makeOrchestrator(db);
  const project = await orchestrator.createProject({ name: 'demo', repoPath: makeRepo() });
  const session = orchestrator.createCommanderSession(project.id);
  db.updateSession(session.id, { providerSessionId: 'ps_old' });

  const handle = (
    orchestrator as unknown as {
      handleHarnessEvent: (harnessId: string, event: unknown) => Promise<void>;
    }
  ).handleHarnessEvent.bind(orchestrator);

  await handle('claude-code', {
    type: 'compacted',
    sessionId: session.id,
    trigger: 'auto',
    preTokens: 12345,
    postTokens: null,
    providerSessionId: 'ps_new',
  });

  const compacted = db.listSessionEvents(session.id).find((e) => e.type === 'compacted');
  assert.ok(compacted, 'compacted event should be persisted');
  assert.equal(compacted?.payload.trigger, 'auto');
  assert.equal(compacted?.payload.preTokens, 12345);
  assert.equal(compacted?.payload.providerSessionId, 'ps_new');
  assert.equal(db.getSession(session.id)?.providerSessionId, 'ps_new');
});

test('engine compact capability reflects native support per adapter and mode', () => {
  assert.equal(engineCompactCapability('claude-code').supportsCompact, true);
  // Antigravity CLI has no non-interactive /compact; automatic 120K compaction handles context.
  assert.equal(engineCompactCapability('antigravity', 'cli').supportsCompact, false);
  assert.equal(engineCompactCapability('antigravity', 'sdk').supportsCompact, false);
  assert.match(
    engineCompactCapability('antigravity', 'cli').compactUnsupportedReason ?? '',
    /Antigravity CLI/,
  );
  assert.equal(engineCompactCapability('codex').supportsCompact, false);
  assert.equal(engineCompactCapability('deepseek').supportsCompact, false);
});

test('compactRemoteSession sends required cwd and cancels the node on timeout', async () => {
  const db = new SuperAgentDb(':memory:');
  const remoteNodeId = 'node-remote';
  db.upsertNode({
    id: remoteNodeId,
    name: remoteNodeId,
    kind: 'remote',
    endpoint: 'ws://127.0.0.1:1',
    status: 'online',
    specs: SPECS,
    metrics: METRICS,
  });
  const repo = makeRepo();
  const worktree = makeRepo();
  const project = db.createProject({ name: 'p', repoPath: repo });
  const session = db.createSession({
    projectId: project.id,
    role: 'commander',
    title: 'remote compact',
    nodeId: remoteNodeId,
    harnessId: 'claude-code',
    modelId: 'claude-sonnet-4-6',
    branch: project.defaultBranch,
    baseBranch: project.defaultBranch,
    worktreePath: worktree,
    permissionLevel: 'workspace-auto',
    status: 'idle',
  });
  const orchestrator = makeOrchestrator(db);
  const calls: Array<{ nodeId: string; payload: Record<string, unknown> }> = [];
  const cancels: Array<{ nodeId: string; harnessId: string; sessionId: string }> = [];
  const internal = orchestrator as unknown as {
    remoteNodes: {
      sendCompactSession: (nodeId: string, payload: Record<string, unknown>) => void;
      sendCancel: (nodeId: string, harnessId: string, sessionId: string) => void;
    };
    compactRemoteSession: (
      nodeId: string,
      harnessId: string,
      payload: {
        sessionId: string;
        providerSessionId: string;
        model: string;
        cwd: string;
        permissionLevel: 'workspace-auto';
        provider: { mode: 'sdk'; cliPath: string; baseUrl: string; apiKey: string; customHeaders: string };
      },
      timeoutMs?: number,
    ) => Promise<unknown>;
  };
  internal.remoteNodes.sendCompactSession = (nodeId, payload) => {
    calls.push({ nodeId, payload });
  };
  internal.remoteNodes.sendCancel = (nodeId, harnessId, sessionId) => {
    cancels.push({ nodeId, harnessId, sessionId });
  };

  const pending = internal.compactRemoteSession(
    remoteNodeId,
    'claude-code',
    {
      sessionId: session.id,
      providerSessionId: 'ps_1',
      model: 'claude-sonnet-4-6',
      cwd: worktree,
      permissionLevel: 'workspace-auto',
      provider: { mode: 'sdk', cliPath: '', baseUrl: 'http://x', apiKey: 'k', customHeaders: '' },
    },
    20,
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].nodeId, remoteNodeId);
  assert.equal(calls[0].payload.cwd, worktree);
  await assert.rejects(pending, /压缩超时/);
  assert.deepEqual(cancels, [
    { nodeId: remoteNodeId, harnessId: 'claude-code', sessionId: session.id },
  ]);
  orchestrator.dispose();
});

test('project names strip trailing Windows and POSIX separators', async () => {
  const db = new SuperAgentDb(':memory:');
  const orchestrator = makeOrchestrator(db);

  assert.equal(sanitizeProjectName('super-agent\\', 'fallback'), 'super-agent');
  assert.equal(sanitizeProjectName('super-agent/', 'fallback'), 'super-agent');
  assert.equal(sanitizeProjectName('   ', 'fallback'), 'fallback');

  const win = await orchestrator.createProject({ name: 'super-agent\\', repoPath: makeRepo() });
  assert.equal(win.name, 'super-agent');

  const posix = await orchestrator.createProject({ name: 'my-app/', repoPath: makeRepo() });
  assert.equal(posix.name, 'my-app');
});

test('reset-context returns 409 while any operator/commander task is in flight', async () => {
  const db = new SuperAgentDb(':memory:');
  const orchestrator = makeOrchestrator(db);
  const project = await orchestrator.createProject({ name: 'demo', repoPath: makeRepo() });
  const commander = db.getCommanderSession(project.id)!;
  db.updateSession(commander.id, { providerSessionId: 'ps_1' });

  const op = db.createSession({
    projectId: project.id,
    role: 'operator',
    title: '在途任务',
    nodeId: 'node-a',
    harnessId: 'h',
    modelId: 'm',
    branch: 'sa/work',
    baseBranch: 'main',
    permissionLevel: 'workspace-auto',
    status: 'queued',
  });

  // queued operator -> 409
  let res = orchestrator.resetCommanderContext(commander.id);
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.status, 409);
    assert.equal(res.activeCount, 1);
    assert.match(res.error, /当前项目仍有 1 个执行中的任务/);
  }

  // waiting_approval operator -> still 409
  db.updateSession(op.id, { status: 'waiting_approval' });
  res = orchestrator.resetCommanderContext(commander.id);
  assert.equal(res.ok, false);
  if (!res.ok) assert.equal(res.status, 409);

  // running commander itself -> still 409
  db.updateSession(op.id, { status: 'done' });
  db.updateSession(commander.id, { status: 'running' });
  res = orchestrator.resetCommanderContext(commander.id);
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.status, 409);
    assert.equal(res.activeCount, 1);
    assert.match(res.error, /1 个执行中的任务/);
  }
});

test('reset-context keeps history, clears native memory and persists a new_conversation divider', async () => {
  const db = new SuperAgentDb(':memory:');
  const orchestrator = makeOrchestrator(db);
  const project = await orchestrator.createProject({ name: 'demo', repoPath: makeRepo() });
  const commander = db.getCommanderSession(project.id)!;
  db.updateSession(commander.id, { providerSessionId: 'ps_old' });
  db.appendSessionEvent({ sessionId: commander.id, type: 'user_msg', payload: { text: '旧对话消息' } });

  const res = orchestrator.resetCommanderContext(commander.id);
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.session.providerSessionId, null, 'native session memory must be cleared');
    assert.equal(res.session.id, commander.id, 'same session id is kept');
    assert.equal(res.event.type, 'divider');
    assert.equal(res.event.dividerKind, 'new_conversation');
    assert.equal(res.event.dividerText, '新对话 · 上下文已重置，重新开始');
  }

  const events = db.listSessionEvents(commander.id);
  const divider = events.find((e) => e.type === 'divider');
  assert.ok(divider, 'divider event must be persisted');
  assert.equal(divider?.dividerKind, 'new_conversation');
  assert.equal(divider?.dividerText, '新对话 · 上下文已重置，重新开始');
  assert.equal(divider?.payload.dividerKind, 'new_conversation');
  assert.ok(
    events.some((e) => e.type === 'user_msg'),
    'previous history must be fully retained',
  );
  assert.ok(events.indexOf(divider!) > events.findIndex((e) => e.type === 'user_msg'));
});

test('reset-context rejects non-commander and missing sessions', async () => {
  const db = new SuperAgentDb(':memory:');
  const orchestrator = makeOrchestrator(db);
  const project = await orchestrator.createProject({ name: 'demo', repoPath: makeRepo() });

  const op = db.createSession({
    projectId: project.id,
    role: 'operator',
    title: 'op',
    nodeId: 'node-a',
    harnessId: 'h',
    modelId: 'm',
    branch: 'sa/work',
    baseBranch: 'main',
    permissionLevel: 'workspace-auto',
  });
  const opRes = orchestrator.resetCommanderContext(op.id);
  assert.equal(opRes.ok, false);
  if (!opRes.ok) assert.equal(opRes.status, 400);

  const missing = orchestrator.resetCommanderContext('does-not-exist');
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.status, 404);
});

test('switching commander engine clears memory and persists an engine_switched divider', async () => {
  const db = new SuperAgentDb(':memory:');
  addNode(db, 'node-a');
  // Seed a default engine first so the Commander starts on it, then switch to B.
  const harnessA = db.createHarness({ adapterId: 'claude-code', nodeId: 'node-a', name: 'Claude A' });
  const harnessB = db.createHarness({ adapterId: 'antigravity', nodeId: 'node-a', name: 'Antigravity B' });
  const orchestrator = makeOrchestrator(db);
  const project = await orchestrator.createProject({ name: 'demo', repoPath: makeRepo() });

  const commander = db.getCommanderSession(project.id)!;
  const oldHarnessId = commander.harnessId;
  assert.notEqual(oldHarnessId, harnessB.id, 'commander must start on a different engine than the target');
  db.updateSession(commander.id, { providerSessionId: 'ps_old' });

  // Same engine id -> no reset, no divider
  orchestrator.switchCommanderEngineReset(project.id, oldHarnessId, oldHarnessId);
  assert.equal(db.getCommanderSession(project.id)!.providerSessionId, 'ps_old');
  assert.equal(db.listSessionEvents(commander.id).filter((e) => e.type === 'divider').length, 0);

  // Real engine switch -> memory reset + divider.
  // Scope the switch to THIS project (global defaults never fan out anymore).
  db.setProjectCommanderEngine(project.id, harnessB.id, db.getProject(project.id)!.commanderModelId);
  orchestrator.switchCommanderEngineReset(project.id, oldHarnessId, harnessB.id);

  const after = db.getCommanderSession(project.id)!;
  assert.equal(after.harnessId, harnessB.id);
  assert.equal(after.providerSessionId, null, 'native session memory must be cleared on engine switch');

  const divider = db.listSessionEvents(after.id).find((e) => e.type === 'divider');
  assert.ok(divider, 'engine_switched divider must be persisted');
  assert.equal(divider?.dividerKind, 'engine_switched');
  assert.match(
    divider?.dividerText ?? '',
    new RegExp(`已切换 Commander 引擎（${harnessA.name} → Antigravity B）· 对话记忆重新开始`),
  );
  assert.equal(divider?.payload.dividerKind, 'engine_switched');
  assert.equal(db.listSessionEvents(after.id).filter((e) => e.type === 'divider').length, 1);
});
