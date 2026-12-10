import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { NodeMetrics, NodeSpecs } from '@super-agent/protocol';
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-lifecycle-'));
  return new Orchestrator({
    db,
    harnessesRoot: path.join(root, 'harnesses'),
    uploadsDir: path.join(root, 'uploads'),
    worktreesRoot: path.join(root, 'worktrees'),
    apiBaseUrl: 'http://127.0.0.1:1',
    broadcast: () => {},
  });
}

function stubHarness(orchestrator: Orchestrator): void {
  const internal = orchestrator as unknown as {
    harnessManager: { runTurn: () => string; cancelSession: () => void };
  };
  internal.harnessManager.runTurn = () => 'stub_req';
  internal.harnessManager.cancelSession = () => {};
}

function makeRepo(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sa-lifecycle-repo-'));
}

test('project defaults to protectMainBranch=true and blocks merging into main', async () => {
  const db = new SuperAgentDb(':memory:');
  const repo = makeRepo();
  const project = db.createProject({ name: 'p', repoPath: repo });
  assert.equal(project.protectMainBranch, true);
  assert.equal(project.defaultBranch, 'main');

  const op = db.createSession({
    projectId: project.id,
    role: 'operator',
    title: 'op',
    nodeId: 'node-a',
    harnessId: 'h',
    modelId: 'm',
    branch: 'sa/op-01-abc',
    baseBranch: 'main',
    worktreePath: repo,
    permissionLevel: 'workspace-auto',
    status: 'done',
  });

  const orchestrator = makeOrchestrator(db);
  await assert.rejects(
    orchestrator.mergeOperatorBranch({ operatorId: op.id }),
    /当前已开启主分支保护，禁止任何 Agent 向包含 main \/ master 字样的分支（main）合入/,
  );
});

test('main-branch protection hard-blocks any branch name containing main/master', async () => {
  const db = new SuperAgentDb(':memory:');
  const repo = makeRepo();
  const orchestrator = makeOrchestrator(db);

  for (const targetBranch of ['master', 'release/main', 'hotfix-master', 'MAIN', 'Master']) {
    const project = db.createProject({ name: `p-${targetBranch}`, repoPath: repo, defaultBranch: targetBranch });
    const op = db.createSession({
      projectId: project.id,
      role: 'operator',
      title: 'op',
      nodeId: 'node-a',
      harnessId: 'h',
      modelId: 'm',
      branch: 'sa/work',
      baseBranch: targetBranch,
      worktreePath: repo,
      permissionLevel: 'workspace-auto',
      status: 'done',
    });

    await assert.rejects(
      orchestrator.mergeOperatorBranch({ operatorId: op.id }),
      (err: unknown) => {
        const message = (err as Error).message;
        return (
          /当前已开启主分支保护/.test(message) &&
          message.includes(targetBranch)
        );
      },
      `branch "${targetBranch}" must be hard-blocked`,
    );
  }
});

test('main-branch protection allows non main/master targets and can be disabled', async () => {
  const db = new SuperAgentDb(':memory:');
  const repo = makeRepo();
  const orchestrator = makeOrchestrator(db);

  for (const targetBranch of ['dev', 'sa/feat']) {
    const project = db.createProject({ name: `p-${targetBranch}`, repoPath: repo, defaultBranch: targetBranch });
    // Same branch as the target exercises the no-op merge path (no git needed).
    const op = db.createSession({
      projectId: project.id,
      role: 'operator',
      title: 'op',
      nodeId: 'node-a',
      harnessId: 'h',
      modelId: 'm',
      branch: targetBranch,
      baseBranch: targetBranch,
      worktreePath: repo,
      permissionLevel: 'workspace-auto',
      status: 'done',
    });
    const res = await orchestrator.mergeOperatorBranch({ operatorId: op.id });
    assert.equal(res.ok, true, `target "${targetBranch}" must be allowed`);
  }

  // Explicitly disabled protection no longer blocks a main target.
  const project = db.createProject({ name: 'p-unprotected', repoPath: repo, defaultBranch: 'main' });
  db.updateProject(project.id, { protectMainBranch: false });
  const op = db.createSession({
    projectId: project.id,
    role: 'operator',
    title: 'op',
    nodeId: 'node-a',
    harnessId: 'h',
    modelId: 'm',
    branch: 'main',
    baseBranch: 'main',
    worktreePath: repo,
    permissionLevel: 'workspace-auto',
    status: 'done',
  });
  const res = await orchestrator.mergeOperatorBranch({ operatorId: op.id });
  assert.equal(res.ok, true);
});

test('pinned sessions sort first in project session lists', () => {
  const db = new SuperAgentDb(':memory:');
  const repo = makeRepo();
  const project = db.createProject({ name: 'p', repoPath: repo });
  const older = db.createSession({
    projectId: project.id,
    role: 'operator',
    title: 'older',
    nodeId: 'n',
    harnessId: 'h',
    modelId: 'm',
    branch: 'b1',
    baseBranch: 'main',
    permissionLevel: 'workspace-auto',
  });
  const newer = db.createSession({
    projectId: project.id,
    role: 'operator',
    title: 'newer',
    nodeId: 'n',
    harnessId: 'h',
    modelId: 'm',
    branch: 'b2',
    baseBranch: 'main',
    permissionLevel: 'workspace-auto',
  });

  const pinned = db.updateSessionPinned(older.id, true);
  assert.equal(pinned?.pinned, true);

  const ordered = db.listProjectSessions(project.id).filter((s) => s.role === 'operator');
  assert.equal(ordered[0].id, older.id, 'pinned session must sort first');
  assert.equal(ordered[1].id, newer.id);
});

test('deleteOperatorSession removes operator + cascades events/approvals and keeps the repo', async () => {
  const db = new SuperAgentDb(':memory:');
  const repo = makeRepo();
  const project = db.createProject({ name: 'p', repoPath: repo });
  const op = db.createSession({
    projectId: project.id,
    role: 'operator',
    title: 'to-delete',
    nodeId: 'node-a',
    harnessId: 'h',
    modelId: 'm',
    branch: 'main',
    baseBranch: 'main',
    worktreePath: repo, // same as repo: must NOT be deleted
    permissionLevel: 'workspace-auto',
    status: 'running',
  });
  db.appendSessionEvent({ sessionId: op.id, type: 'user_msg', payload: { text: 'hi' } });
  db.createApproval({
    id: 'ap1',
    sessionId: op.id,
    projectId: project.id,
    nodeId: 'node-a',
    tool: 'bash',
    command: 'ls',
    reason: 'test',
  });

  const orchestrator = makeOrchestrator(db);
  stubHarness(orchestrator);

  const res = await orchestrator.deleteOperatorSession(op.id);
  assert.deepEqual(res, { ok: true });
  assert.equal(db.getSession(op.id), null);
  assert.equal(db.listSessionEvents(op.id).length, 0);
  assert.equal(db.getApproval('ap1'), null);
  assert.ok(fs.existsSync(repo), 'main repo directory must be preserved');
});

test('deleteOperatorSession rejects Commander sessions and missing ids', async () => {
  const db = new SuperAgentDb(':memory:');
  const repo = makeRepo();
  const project = db.createProject({ name: 'p', repoPath: repo });
  const commander = db.createSession({
    projectId: project.id,
    role: 'commander',
    title: 'cmd',
    nodeId: 'n',
    harnessId: 'h',
    modelId: 'm',
    branch: 'main',
    baseBranch: 'main',
    permissionLevel: 'workspace-auto',
  });
  const orchestrator = makeOrchestrator(db);

  const cmdrRes = await orchestrator.deleteOperatorSession(commander.id);
  assert.equal(cmdrRes.ok, false);
  assert.equal(cmdrRes.status, 400);
  assert.match(cmdrRes.error ?? '', /仅允许删除 Operator/);

  const missing = await orchestrator.deleteOperatorSession('does-not-exist');
  assert.equal(missing.ok, false);
  assert.equal(missing.status, 404);
});

test('dispatch auto-selects a route when node/harness/model are omitted', async () => {
  const db = new SuperAgentDb(':memory:');
  db.upsertNode({ id: 'node-a', name: 'node-a', status: 'online', specs: SPECS, metrics: METRICS });
  const harness = db.createHarness({ adapterId: 'claude-code', nodeId: 'node-a', name: 'Claude' });
  db.recordNodeHarnessProbe({ nodeId: 'node-a', harnessId: 'claude-code', version: '1', models: [] });
  db.addCustomModel({ harnessId: harness.id, id: 'glm-4.7', tier: 'balanced', enabled: true });

  const repo = makeRepo();
  const project = db.createProject({ name: 'p', repoPath: repo });
  const orchestrator = makeOrchestrator(db);
  stubHarness(orchestrator);

  const op = await orchestrator.dispatchOperatorFromCommander({
    projectId: project.id,
    commanderSessionId: '',
    title: 'auto route',
    prompt: 'do something',
  });

  assert.equal(op.nodeId, 'node-a');
  assert.equal(op.harnessId, harness.id);
  assert.equal(op.modelId, 'glm-4.7');
});

type CapabilitiesSnapshot = {
  harnesses: Array<{ id: string; models: Array<{ id: string }> }>;
  recommendedRoutes: Array<{ modelId: string }>;
};

test('engine catalog model stays out of the Operator pool until explicitly enabled', async () => {
  const db = new SuperAgentDb(':memory:');
  db.upsertNode({ id: 'node-a', name: 'node-a', status: 'online', specs: SPECS, metrics: METRICS });
  const harness = db.createHarness({ adapterId: 'claude-code', nodeId: 'node-a', name: 'Claude' });
  db.recordNodeHarnessProbe({ nodeId: 'node-a', harnessId: 'claude-code', version: '1', models: [] });
  // New catalog model: defaults to enabled=false (NOT in the Operator pool).
  db.addCustomModel({ harnessId: harness.id, id: 'glm-4.7', tier: 'balanced' });

  const harnessCfg = db.listHarnesses().find((h) => h.id === harness.id)!;
  const model = harnessCfg.models.find((m) => m.id === 'glm-4.7');
  assert.ok(model, 'model exists in the engine catalog');
  assert.equal(model.enabled, false, 'new custom model must default to enabled=false');

  const repo = makeRepo();
  const project = db.createProject({ name: 'p', repoPath: repo });
  const orchestrator = makeOrchestrator(db);
  stubHarness(orchestrator);

  // ① unpooled model: hidden from capabilities, never auto-selected, dispatch refused
  const snapshotBefore = orchestrator.getCapabilitiesSnapshot(project.id) as unknown as CapabilitiesSnapshot;
  const beforeHarness = snapshotBefore.harnesses.find((h) => h.id === harness.id)!;
  assert.ok(
    !beforeHarness.models.some((m) => m.id === 'glm-4.7'),
    'unpooled model must not appear in list_nodes_and_capabilities',
  );
  assert.ok(
    !snapshotBefore.recommendedRoutes.some((r) => r.modelId === 'glm-4.7'),
    'unpooled model must not appear in recommendedRoutes',
  );

  await assert.rejects(
    orchestrator.dispatchOperatorFromCommander({
      projectId: project.id,
      commanderSessionId: '',
      title: 'auto',
      harnessId: harness.id,
      prompt: 'do something',
    }),
    /尚未加入 Operator 可派发模型池/,
  );
  await assert.rejects(
    orchestrator.dispatchOperatorFromCommander({
      projectId: project.id,
      commanderSessionId: '',
      title: 'explicit',
      harnessId: harness.id,
      modelId: 'glm-4.7',
      prompt: 'do something',
    }),
    /模型 glm-4\.7 尚未加入 Operator 可派发模型池，请先在「设置 → Operator 配置」中添加。/,
  );
  await assert.rejects(
    orchestrator.createManualOperator({
      projectId: project.id,
      nodeId: 'node-a',
      harnessId: harness.id,
      modelId: 'glm-4.7',
      prompt: 'do something',
    }),
    /尚未加入 Operator 可派发模型池/,
  );
  assert.equal(db.listProjectSessions(project.id).filter((s) => s.role === 'operator').length, 0);

  // ② joining the pool (enabled=true) unlocks capabilities, routing and dispatch
  db.updateModel(harness.id, 'glm-4.7', { enabled: true });
  assert.equal(
    db.listHarnesses().find((h) => h.id === harness.id)!.models.find((m) => m.id === 'glm-4.7')?.enabled,
    true,
  );

  const snapshotAfter = orchestrator.getCapabilitiesSnapshot(project.id) as unknown as CapabilitiesSnapshot;
  assert.ok(
    snapshotAfter.harnesses.find((h) => h.id === harness.id)!.models.some((m) => m.id === 'glm-4.7'),
    'pooled model must appear in capabilities',
  );
  assert.ok(
    snapshotAfter.recommendedRoutes.some((r) => r.modelId === 'glm-4.7'),
    'pooled model must be auto-selectable',
  );

  const dispatched = await orchestrator.dispatchOperatorFromCommander({
    projectId: project.id,
    commanderSessionId: '',
    title: 'pooled',
    harnessId: harness.id,
    modelId: 'glm-4.7',
    prompt: 'do something',
  });
  assert.equal(dispatched.modelId, 'glm-4.7');
  assert.equal(dispatched.role, 'operator');

  // ③ Commander may still use a catalog model that is not in the Operator pool
  db.updateModel(harness.id, 'glm-4.7', { enabled: false });
  db.updateProject(project.id, { commanderModelId: 'glm-4.7' });
  const commander = orchestrator.createCommanderSession(project.id);
  assert.equal(commander.role, 'commander');
  assert.equal(commander.modelId, 'glm-4.7', 'Commander can use enabled=false catalog models');
});
