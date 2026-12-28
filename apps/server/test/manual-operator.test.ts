import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { NodeMetrics, NodeSpecs } from '@super-agent/protocol';
import { SuperAgentDb } from '../src/db.ts';
import {
  MANUAL_OPERATOR_DEFAULT_TITLE,
  Orchestrator,
  deriveManualOperatorTitle,
  resolveOperatorPermissionLevel,
  shouldRecordRouteFailure,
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

function addNode(db: SuperAgentDb, id: string, status: 'online' | 'offline' = 'online'): void {
  db.upsertNode({ id, name: id, status, specs: SPECS, metrics: METRICS });
}

function makeOrchestrator(db: SuperAgentDb): Orchestrator {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-manual-'));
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
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sa-manual-repo-'));
}

function stubRunTurn(orchestrator: Orchestrator): void {
  const internal = orchestrator as unknown as { harnessManager: { runTurn: () => string } };
  internal.harnessManager.runTurn = () => 'stub_req';
}

function handleHarnessEvent(orchestrator: Orchestrator) {
  return (
    orchestrator as unknown as {
      handleHarnessEvent: (harnessId: string, event: unknown) => Promise<void>;
    }
  ).handleHarnessEvent.bind(orchestrator);
}

test('title derivation takes the first sentence capped at 24 chars', () => {
  assert.equal(deriveManualOperatorTitle('修复登录 bug，然后重启服务'), '修复登录 bug，然后重启服务');
  const long = deriveManualOperatorTitle('这是一个非常长的标题需要被截断到二十四个字符以内才行继续');
  assert.ok(long.length <= 24);
  assert.equal(deriveManualOperatorTitle('   \n  '), '');
});

test('manual operator with prompt is created and starts immediately', async () => {
  const db = new SuperAgentDb(':memory:');
  addNode(db, 'node-a');
  const harness = db.createHarness({ adapterId: 'claude-code', nodeId: 'node-a', name: 'Claude' });
  db.addCustomModel({ harnessId: harness.id, id: 'claude-sonnet-4-6', enabled: true });
  const orchestrator = makeOrchestrator(db);
  stubRunTurn(orchestrator);
  const project = await orchestrator.createProject({ name: 'demo', repoPath: makeRepo() });

  const op = await orchestrator.createManualOperator({
    projectId: project.id,
    nodeId: 'node-a',
    harnessId: harness.id,
    modelId: 'claude-sonnet-4-6',
    prompt: '修复登录 bug\n第二行说明',
  });

  assert.equal(op.role, 'operator');
  assert.equal(op.parentSessionId, null, 'manual operator must not be owned by a Commander');
  assert.equal(op.title, '修复登录 bug');
  assert.equal(op.status, 'running');
  // Non-git repo falls back to the project directory itself with a virtual branch.
  assert.equal(project.workspaceType, 'no-git');
  assert.equal(op.worktreePath, project.repoPath);
  assert.equal(op.branch, `no-git/${op.id}`);
  assert.equal(op.permissionLevel, 'workspace-auto');

  const events = db.listSessionEvents(op.id);
  assert.ok(events.some((e) => e.type === 'user_msg'), 'first prompt should be persisted as user_msg');
});

test('manual operator without prompt creates an idle blank session and titles on first message', async () => {
  const db = new SuperAgentDb(':memory:');
  addNode(db, 'node-a');
  const harness = db.createHarness({ adapterId: 'claude-code', nodeId: 'node-a', name: 'Claude' });
  db.addCustomModel({ harnessId: harness.id, id: 'claude-sonnet-4-6', enabled: true });
  const orchestrator = makeOrchestrator(db);
  stubRunTurn(orchestrator);
  const project = await orchestrator.createProject({ name: 'demo', repoPath: makeRepo() });

  const op = await orchestrator.createManualOperator({
    projectId: project.id,
    nodeId: 'node-a',
    harnessId: harness.id,
    modelId: 'claude-sonnet-4-6',
  });

  assert.equal(op.status, 'idle');
  assert.equal(op.title, MANUAL_OPERATOR_DEFAULT_TITLE);
  assert.equal(op.parentSessionId, null);
  assert.equal(op.providerSessionId, null);
  assert.equal(db.listSessionEvents(op.id).length, 0, 'idle blank operator has no events yet');

  // First message via POST /api/sessions/:id/messages path auto-retitles the default title.
  const result = await orchestrator.sendUserMessage(op.id, '修复登录超时的问题');
  assert.equal(result.queued, false);
  if (!result.queued) {
    assert.equal(result.session.title, '修复登录超时的问题');
    assert.equal(result.session.status, 'running');
  }
});

test('offline / disabled nodes and disabled or unavailable engines are rejected', async () => {
  const db = new SuperAgentDb(':memory:');
  addNode(db, 'node-ok');
  addNode(db, 'node-offline', 'offline');
  addNode(db, 'node-disabled');
  db.setNodeEnabled('node-disabled', false);
  const okHarness = db.createHarness({ adapterId: 'claude-code', nodeId: 'node-ok', name: 'OK' });
  const disabledHarness = db.createHarness({ adapterId: 'claude-code', nodeId: 'node-ok', name: 'Disabled' });
  db.updateHarness(disabledHarness.id, { enabled: false });
  const offlineBoundHarness = db.createHarness({ adapterId: 'claude-code', nodeId: 'node-offline', name: 'OfflineBound' });
  // Unbound engine whose candidates span an online, an offline and a disabled node.
  const unboundHarness = db.createHarness({ adapterId: 'claude-code', name: 'Unbound' });
  db.recordNodeHarnessProbe({ nodeId: 'node-ok', harnessId: 'claude-code', version: '1', models: [] });
  db.recordNodeHarnessProbe({ nodeId: 'node-offline', harnessId: 'claude-code', version: '1', models: [] });
  db.recordNodeHarnessProbe({ nodeId: 'node-disabled', harnessId: 'claude-code', version: '1', models: [] });
  const orchestrator = makeOrchestrator(db);
  stubRunTurn(orchestrator);
  const project = await orchestrator.createProject({ name: 'demo', repoPath: makeRepo() });

  const base = {
    projectId: project.id,
    modelId: 'claude-sonnet-4-6',
    prompt: 'do something',
  };

  await assert.rejects(
    orchestrator.createManualOperator({ ...base, nodeId: 'node-offline', harnessId: unboundHarness.id }),
    /离线/,
  );
  await assert.rejects(
    orchestrator.createManualOperator({ ...base, nodeId: 'node-disabled', harnessId: unboundHarness.id }),
    /已停用/,
  );
  await assert.rejects(
    orchestrator.createManualOperator({ ...base, nodeId: 'node-ok', harnessId: 'ghost-harness' }),
    /目标引擎不存在/,
  );
  await assert.rejects(
    orchestrator.createManualOperator({ ...base, nodeId: 'node-ok', harnessId: disabledHarness.id }),
    /目标引擎已停用/,
  );
  // Engine bound to an offline node reports engine unavailability (binding auto-adopted).
  await assert.rejects(
    orchestrator.createManualOperator({ ...base, nodeId: 'node-ok', harnessId: offlineBoundHarness.id }),
    /不可用/,
  );
  await assert.rejects(
    orchestrator.createManualOperator({ ...base, nodeId: 'node-ok', harnessId: okHarness.id, projectId: 'proj-ghost' }),
    /项目不存在/,
  );

  assert.equal(db.listProjectSessions(project.id).filter((s) => s.role === 'operator').length, 0);
});

test('manual operator completion never wakes up the Commander', async () => {
  const db = new SuperAgentDb(':memory:');
  addNode(db, 'node-a');
  const harness = db.createHarness({ adapterId: 'claude-code', nodeId: 'node-a', name: 'Claude' });
  db.addCustomModel({ harnessId: harness.id, id: 'claude-sonnet-4-6', enabled: true });
  const orchestrator = makeOrchestrator(db);
  stubRunTurn(orchestrator);
  const project = await orchestrator.createProject({ name: 'demo', repoPath: makeRepo() });
  const commander = db.getCommanderSession(project.id)!;

  const op = await orchestrator.createManualOperator({
    projectId: project.id,
    nodeId: 'node-a',
    harnessId: harness.id,
    modelId: 'claude-sonnet-4-6',
  });

  await handleHarnessEvent(orchestrator)('claude-code', {
    type: 'turn_completed',
    sessionId: op.id,
    text: 'done',
    summary: '任务完成',
    providerSessionId: 'ps_manual_1',
    usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, costUsd: null },
  });

  const finished = db.getSession(op.id)!;
  assert.equal(finished.status, 'done');
  const commanderEvents = db.listSessionEvents(commander.id);
  assert.equal(
    commanderEvents.filter((e) => e.type === 'commander_dispatch').length,
    0,
    'manual operator completion must not dispatch any Commander wakeup',
  );
  assert.equal(db.getSession(commander.id)!.status, 'idle');
  const pendingQueue = (
    orchestrator as unknown as { commanderPendingQueue: Map<string, string[]> }
  ).commanderPendingQueue;
  assert.equal(pendingQueue.size, 0);
});

test('Commander-dispatched operator still wakes its Commander (contrast)', async () => {
  const db = new SuperAgentDb(':memory:');
  addNode(db, 'node-a');
  const harness = db.createHarness({ adapterId: 'claude-code', nodeId: 'node-a', name: 'Claude' });
  db.addCustomModel({ harnessId: harness.id, id: 'claude-sonnet-4-6', enabled: true });
  const orchestrator = makeOrchestrator(db);
  stubRunTurn(orchestrator);
  const project = await orchestrator.createProject({ name: 'demo', repoPath: makeRepo() });
  const commander = db.getCommanderSession(project.id)!;

  const owned = db.createSession({
    projectId: project.id,
    role: 'operator',
    parentSessionId: commander.id,
    title: '派单任务',
    nodeId: 'node-a',
    harnessId: harness.id,
    modelId: 'claude-sonnet-4-6',
    branch: project.defaultBranch,
    baseBranch: project.defaultBranch,
    worktreePath: project.repoPath,
    permissionLevel: 'workspace-auto',
    status: 'running',
  });

  await handleHarnessEvent(orchestrator)('claude-code', {
    type: 'turn_completed',
    sessionId: owned.id,
    text: 'done',
    summary: '派单完成',
    providerSessionId: 'ps_owned_1',
    usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, costUsd: null },
  });

  await new Promise((r) => setTimeout(r, 30));
  const commanderEvents = db.listSessionEvents(commander.id);
  assert.ok(
    commanderEvents.some((e) => e.type === 'commander_dispatch'),
    'owned operator completion must still wake the Commander',
  );
  assert.equal(db.getSession(commander.id)!.status, 'running');
});

test('resolveOperatorPermissionLevel：显式 permissionLevel 优先于 writeAccess readonly', () => {
  assert.equal(
    resolveOperatorPermissionLevel({ permissionLevel: 'workspace-auto', writeAccess: 'readonly' }),
    'workspace-auto',
  );
  assert.equal(
    resolveOperatorPermissionLevel({ permissionLevel: 'full-auto', writeAccess: 'readonly' }),
    'full-auto',
  );
});

test('resolveOperatorPermissionLevel：仅 writeAccess readonly 推导 read-only', () => {
  assert.equal(resolveOperatorPermissionLevel({ writeAccess: 'readonly' }), 'read-only');
  assert.equal(
    resolveOperatorPermissionLevel({ writeAccess: 'readonly', fallback: 'full-auto' }),
    'read-only',
  );
});

test('resolveOperatorPermissionLevel：其余情况沿用回退顺序', () => {
  assert.equal(resolveOperatorPermissionLevel({}), 'workspace-auto');
  assert.equal(
    resolveOperatorPermissionLevel({ writeAccess: 'write', fallback: 'full-auto' }),
    'full-auto',
  );
  assert.equal(resolveOperatorPermissionLevel({ permissionLevel: 'full-auto' }), 'full-auto');
});

test('shouldRecordRouteFailure：静态拒启与取消不计入路由失败', () => {
  assert.equal(shouldRecordRouteFailure('CODEX_SANDBOX_UNSUPPORTED'), false);
  assert.equal(shouldRecordRouteFailure('CANCELLED'), false);
});

test('shouldRecordRouteFailure：普通错误码与缺省错误码计入路由失败', () => {
  assert.equal(shouldRecordRouteFailure('API_ERROR'), true);
  assert.equal(shouldRecordRouteFailure('SDK_ERROR'), true);
  assert.equal(shouldRecordRouteFailure(undefined), true);
  assert.equal(shouldRecordRouteFailure(null), true);
  assert.equal(shouldRecordRouteFailure(''), true);
});
