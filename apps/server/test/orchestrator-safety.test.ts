import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { NodeMetrics, NodeSpecs } from '@super-agent/protocol';
import { SuperAgentDb } from '../src/db.ts';
import { Orchestrator } from '../src/orchestrator.ts';

const specs: NodeSpecs = {
  os: 'test-os',
  arch: 'test-arch',
  runtime: 'host',
  cpuCores: 1,
  cpuLabel: 'test-cpu',
  ramTotalGb: 1,
  diskTotalGb: 1,
  cgroupLimited: false,
};

const metrics: NodeMetrics = {
  cpuPct: 0,
  ramUsedGb: 0,
  ramFreeGb: 1,
  diskFreeGb: 1,
  gpu: null,
  activeOperators: 0,
  sampledAt: new Date().toISOString(),
};

function makeOrchestrator(): { db: SuperAgentDb; orchestrator: Orchestrator; root: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-orchestrator-safety-'));
  const db = new SuperAgentDb(':memory:');
  const orchestrator = new Orchestrator({
    db,
    harnessesRoot: path.join(root, 'harnesses'),
    uploadsDir: path.join(root, 'uploads'),
    worktreesRoot: path.join(root, 'worktrees'),
    apiBaseUrl: 'http://127.0.0.1:1',
    broadcast: () => {},
  });
  return { db, orchestrator, root };
}

function makeOperator(
  db: SuperAgentDb,
  projectId: string,
  repoPath: string,
  worktreePath: string,
): string {
  return db.createSession({
    projectId,
    role: 'operator',
    title: 'safety operator',
    nodeId: 'local-test',
    harnessId: 'claude-code',
    modelId: 'claude-x',
    branch: 'main',
    baseBranch: 'main',
    worktreePath,
    permissionLevel: 'workspace-auto',
    status: 'done',
  }).id;
}

test('deleteOperatorSession refuses to delete the main repository path', async () => {
  const { db, orchestrator, root } = makeOrchestrator();
  const harness = db.createHarness({ adapterId: 'claude-code', name: 'Claude Code', mode: 'cli' });
  const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-safety-repo-'));
  const project = await orchestrator.createProject({
    name: 'main-repo-guard',
    repoPath,
    defaultBranch: 'main',
    commanderHarnessId: harness.id,
    commanderModelId: 'claude-x',
  });
  const sentinel = path.join(repoPath, 'important.txt');
  fs.writeFileSync(sentinel, 'keep');
  const sessionId = makeOperator(db, project.id, repoPath, repoPath);

  const result = await orchestrator.deleteOperatorSession(sessionId);

  assert.equal(result.ok, true, 'the session record can still follow its existing cleanup contract');
  assert.equal(db.getSession(sessionId), null);
  assert.equal(fs.existsSync(sentinel), true);
  assert.equal(fs.readdirSync(repoPath).includes('important.txt'), true);
  assert.ok(root);
});

test('Commander cwd self-heals to the local repo when the old path is missing', async () => {
  const { db, orchestrator } = makeOrchestrator();
  const harness = db.createHarness({ adapterId: 'claude-code', name: 'Claude Code', mode: 'cli' });
  const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-safety-repo-'));
  const project = await orchestrator.createProject({
    name: 'local-cwd-heal',
    repoPath,
    defaultBranch: 'main',
    commanderHarnessId: harness.id,
    commanderModelId: 'claude-x',
  });
  const commander = db.getCommanderSession(project.id)!;
  const stalePath = path.join(repoPath, '..', `missing-${Date.now().toString(36)}`);
  db.updateSession(commander.id, { worktreePath: stalePath });

  await assert.rejects(() =>
    (orchestrator as unknown as {
      executeUserTurn: (
        session: typeof commander,
        text: string,
        source: 'user',
      ) => Promise<unknown>;
    }).executeUserTurn(db.getSession(commander.id)!, 'hello', 'user'),
  );

  assert.equal(db.getSession(commander.id)?.worktreePath, repoPath);
});

test('remote Commander cwd is never rewritten from local fs checks', async () => {
  const { db, orchestrator } = makeOrchestrator();
  db.upsertNode({
    id: 'remote-test',
    name: 'Remote',
    kind: 'remote',
    status: 'offline',
    specs,
    metrics,
  });
  const harness = db.createHarness({
    adapterId: 'claude-code',
    name: 'Remote Claude',
    mode: 'cli',
    nodeId: 'remote-test',
  });
  const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-safety-repo-'));
  const project = db.createProject({
    name: 'remote-cwd-guard',
    repoPath,
    defaultBranch: 'main',
    commanderHarnessId: harness.id,
    commanderModelId: 'claude-x',
  });
  const stalePath = path.join(repoPath, 'remote-worktree');
  const commander = db.createSession({
    projectId: project.id,
    role: 'commander',
    title: 'Commander',
    nodeId: 'remote-test',
    harnessId: harness.id,
    modelId: 'claude-x',
    branch: 'main',
    baseBranch: 'main',
    worktreePath: stalePath,
    permissionLevel: 'workspace-auto',
  });

  const session = await (orchestrator as unknown as {
    executeUserTurn: (
      session: typeof commander,
      text: string,
      source: 'user',
    ) => Promise<typeof commander>;
  }).executeUserTurn(db.getSession(commander.id)!, 'hello', 'user');

  assert.equal(session.worktreePath, stalePath);
  assert.equal(session.status, 'failed');
  assert.equal(fs.existsSync(stalePath), false);
});

test('deleteOperatorSession never removes a remote path on the local host', async () => {
  const { db, orchestrator } = makeOrchestrator();
  db.upsertNode({
    id: 'remote-delete',
    name: 'Remote Delete',
    kind: 'remote',
    status: 'offline',
    specs,
    metrics,
  });
  const harness = db.createHarness({ adapterId: 'claude-code', name: 'Remote Engine', mode: 'cli' });
  const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-safety-repo-'));
  const project = db.createProject({
    name: 'remote-delete-guard',
    repoPath,
    defaultBranch: 'main',
    commanderHarnessId: harness.id,
    commanderModelId: 'claude-x',
  });
  const remoteWorktreePath = path.join(repoPath, 'remote-worktree');
  fs.mkdirSync(remoteWorktreePath, { recursive: true });
  const sentinel = path.join(remoteWorktreePath, 'remote-data.txt');
  fs.writeFileSync(sentinel, 'do-not-delete');
  const sessionId = db.createSession({
    projectId: project.id,
    role: 'operator',
    title: 'remote operator',
    nodeId: 'remote-delete',
    harnessId: harness.id,
    modelId: 'claude-x',
    branch: 'main',
    baseBranch: 'main',
    worktreePath: remoteWorktreePath,
    permissionLevel: 'workspace-auto',
    status: 'done',
  }).id;

  const result = await orchestrator.deleteOperatorSession(sessionId);

  assert.equal(result.ok, true);
  assert.equal(db.getSession(sessionId), null);
  assert.equal(fs.existsSync(sentinel), true);
});

test('cleanupProjectOperators rechecks the session before reclaiming it', async () => {
  const { db, orchestrator } = makeOrchestrator();
  const harness = db.createHarness({ adapterId: 'claude-code', name: 'Claude Code', mode: 'cli' });
  const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-safety-repo-'));
  const project = db.createProject({
    name: 'race-guard',
    repoPath,
    defaultBranch: 'main',
    commanderHarnessId: harness.id,
    commanderModelId: 'claude-x',
  });
  db.createSession({
    projectId: project.id,
    role: 'commander',
    title: 'Commander',
    nodeId: 'local-test',
    harnessId: harness.id,
    modelId: 'claude-x',
    branch: 'main',
    baseBranch: 'main',
    permissionLevel: 'workspace-auto',
  });
  const sessionId = makeOperator(db, project.id, repoPath, repoPath);
  const checkedIds: string[] = [];
  const originalGetSession = db.getSession.bind(db);
  let raceInjected = false;
  (db as unknown as { getSession: (id: string) => unknown }).getSession = (id: string) => {
    if (!raceInjected && id === sessionId) {
      raceInjected = true;
      checkedIds.push(id);
      db.updateSession(id, { status: 'running' });
    }
    return originalGetSession(id);
  };

  const stats = await orchestrator.cleanupProjectOperators(project.id, 'all_finished');
  assert.equal(stats.deletedCount, 0);
  assert.equal(stats.reclaimedWorktrees, 0);
  assert.ok(checkedIds.includes(sessionId), 'the reclaim hook must be evaluated before deletion');
  assert.equal(db.getSession(sessionId)?.status, 'running');
  assert.ok(db.getSession(sessionId), 'a protected reactivated session must be skipped');
});
