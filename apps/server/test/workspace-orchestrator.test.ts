import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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

interface TestEnvironment {
  db: SuperAgentDb;
  orchestrator: Orchestrator;
  makeDir(prefix: string): string;
  cleanup(): void;
}

function createTestEnvironment(): TestEnvironment {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-workspace-orch-'));
  const directories = [root];
  const db = new SuperAgentDb(':memory:');
  const orchestrator = new Orchestrator({
    db,
    harnessesRoot: path.join(root, 'harnesses'),
    uploadsDir: path.join(root, 'uploads'),
    worktreesRoot: path.join(root, 'worktrees'),
    apiBaseUrl: 'http://127.0.0.1:1',
    broadcast: () => {},
  });

  return {
    db,
    orchestrator,
    makeDir(prefix: string): string {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
      directories.push(directory);
      return directory;
    },
    cleanup(): void {
      orchestrator.dispose();
      db.close();
      for (const directory of directories) {
        fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
      }
    },
  };
}

function runGit(directory: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd: directory,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function initGitRepo(
  directory: string,
  files: Record<string, string> = {},
  emptyCommit = false,
): void {
  fs.mkdirSync(directory, { recursive: true });
  runGit(directory, ['init', '-b', 'main']);
  runGit(directory, ['config', 'user.name', 'Workspace Test']);
  runGit(directory, ['config', 'user.email', 'workspace-test@example.com']);
  runGit(directory, ['config', 'commit.gpgsign', 'false']);
  runGit(directory, ['config', 'core.autocrlf', 'false']);
  for (const [relativePath, content] of Object.entries(files)) {
    const target = path.join(directory, relativePath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, 'utf8');
  }
  if (Object.keys(files).length > 0) {
    runGit(directory, ['add', '-A']);
    runGit(directory, ['commit', '--no-gpg-sign', '-m', 'initial']);
  } else if (emptyCommit) {
    runGit(directory, ['commit', '--allow-empty', '--no-gpg-sign', '-m', 'initial']);
  }
}

function addNode(db: SuperAgentDb, id: string): void {
  db.upsertNode({ id, name: id, status: 'online', specs: SPECS, metrics: METRICS });
}

function addHarness(
  db: SuperAgentDb,
  nodeId: string,
): { harnessId: string; modelId: string } {
  const harness = db.createHarness({ adapterId: 'claude-code', nodeId, name: 'Claude' });
  const modelId = 'claude-sonnet-4-6';
  db.addCustomModel({ harnessId: harness.id, id: modelId, enabled: true });
  return { harnessId: harness.id, modelId };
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

async function emitTurnCompleted(
  orchestrator: Orchestrator,
  sessionId: string,
  text = 'done',
): Promise<void> {
  await handleHarnessEvent(orchestrator)('claude-code', {
    type: 'turn_completed',
    sessionId,
    text,
    summary: text,
    usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, costUsd: null },
  });
}

test('createProject auto-detects single-git, multi-git, and no-git topologies', async () => {
  const env = createTestEnvironment();
  try {
    const singleDir = env.makeDir('sa-single-git-');
    initGitRepo(singleDir, { 'README.md': 'single repo\n' });
    const single = await env.orchestrator.createProject({ name: 'single', repoPath: singleDir });
    assert.equal(single.workspaceType, 'single-git');
    assert.equal(single.repos?.length, 1);

    const multiDir = env.makeDir('sa-multi-git-');
    initGitRepo(path.join(multiDir, 'frontend'), { 'app.txt': 'frontend\n' });
    initGitRepo(path.join(multiDir, 'backend'), { 'server.txt': 'backend\n' });
    const multi = await env.orchestrator.createProject({ name: 'multi', repoPath: multiDir });
    assert.equal(multi.workspaceType, 'multi-git');
    assert.equal(multi.repos?.length, 2);
    assert.deepEqual(
      (multi.repos ?? []).map((repo) => repo.repoId).sort(),
      ['backend', 'frontend'],
    );

    const noGitDir = env.makeDir('sa-no-git-');
    fs.writeFileSync(path.join(noGitDir, 'note.txt'), 'plain directory\n', 'utf8');
    const noGit = await env.orchestrator.createProject({ name: 'no-git', repoPath: noGitDir });
    assert.equal(noGit.workspaceType, 'no-git');
    assert.deepEqual(noGit.repos ?? [], []);
  } finally {
    env.cleanup();
  }
});

test('multi-git write dispatch requires repoId and isolates worktree, diff, and merge to that sub-repo', async () => {
  const env = createTestEnvironment();
  try {
    addNode(env.db, 'node-local');
    const { harnessId, modelId } = addHarness(env.db, 'node-local');
    stubRunTurn(env.orchestrator);

    const workspaceDir = env.makeDir('sa-multi-write-');
    const frontendDir = path.join(workspaceDir, 'frontend');
    const backendDir = path.join(workspaceDir, 'backend');
    initGitRepo(frontendDir, { 'app.txt': 'frontend initial\n' });
    initGitRepo(backendDir, { 'server.txt': 'backend initial\n' });

    const project = await env.orchestrator.createProject({ name: 'multi-write', repoPath: workspaceDir });
    assert.equal(project.workspaceType, 'multi-git');
    env.db.updateProject(project.id, { protectMainBranch: false });

    await assert.rejects(
      env.orchestrator.createManualOperator({
        projectId: project.id,
        nodeId: 'node-local',
        harnessId,
        modelId,
        permissionLevel: 'workspace-auto',
        prompt: 'update frontend',
      }),
      /多仓工作区写任务必须指定有效的 repoId/,
    );

    const operator = await env.orchestrator.createManualOperator({
      projectId: project.id,
      nodeId: 'node-local',
      harnessId,
      modelId,
      permissionLevel: 'workspace-auto',
      repoId: 'frontend',
      prompt: 'update frontend',
    });

    assert.equal(operator.repoId, 'frontend');
    assert.equal(path.resolve(operator.repoRoot ?? ''), path.resolve(frontendDir));
    assert.notEqual(path.resolve(operator.worktreePath), path.resolve(frontendDir));
    assert.equal(fs.existsSync(path.join(operator.worktreePath, '.git')), true);

    fs.writeFileSync(path.join(operator.worktreePath, 'app.txt'), 'frontend edited\n', 'utf8');
    const inspected = await env.orchestrator.inspectOperator(operator.id, { includeDiff: true });
    assert.ok(inspected.changedFiles.some((entry) => entry.file === 'app.txt'));
    assert.ok(inspected.diff.some((entry) => entry.file === 'app.txt'));

    const merged = await env.orchestrator.mergeOperatorBranch({
      operatorId: operator.id,
      commitMessage: 'merge frontend change',
    });
    assert.equal(merged.ok, true);
    assert.equal(merged.merge?.repoId, 'frontend');
    assert.equal(fs.readFileSync(path.join(frontendDir, 'app.txt'), 'utf8'), 'frontend edited\n');
    assert.equal(fs.readFileSync(path.join(backendDir, 'server.txt'), 'utf8'), 'backend initial\n');
    assert.equal(runGit(backendDir, ['status', '--porcelain']), '');
  } finally {
    env.cleanup();
  }
});

test('multi-git readonly dispatch uses project root without worktree or diff', async () => {
  const env = createTestEnvironment();
  try {
    addNode(env.db, 'node-local');
    const { harnessId, modelId } = addHarness(env.db, 'node-local');
    stubRunTurn(env.orchestrator);

    const workspaceDir = env.makeDir('sa-multi-readonly-');
    initGitRepo(path.join(workspaceDir, 'frontend'), { 'app.txt': 'frontend\n' });
    initGitRepo(path.join(workspaceDir, 'backend'), { 'server.txt': 'backend\n' });
    const project = await env.orchestrator.createProject({ name: 'multi-readonly', repoPath: workspaceDir });
    assert.equal(project.workspaceType, 'multi-git');

    const readonlyByAccess = await env.orchestrator.createManualOperator({
      projectId: project.id,
      nodeId: 'node-local',
      harnessId,
      modelId,
      writeAccess: 'readonly',
      prompt: 'inspect workspace',
    });
    assert.equal(path.resolve(readonlyByAccess.worktreePath), path.resolve(workspaceDir));
    assert.equal(readonlyByAccess.repoId ?? null, null);
    assert.equal(readonlyByAccess.branch.startsWith('readonly/'), true);
    const accessInspection = await env.orchestrator.inspectOperator(readonlyByAccess.id, { includeDiff: true });
    assert.deepEqual(accessInspection.diff, []);

    const readonlyByPermission = await env.orchestrator.createManualOperator({
      projectId: project.id,
      nodeId: 'node-local',
      harnessId,
      modelId,
      permissionLevel: 'read-only',
    });
    assert.equal(path.resolve(readonlyByPermission.worktreePath), path.resolve(workspaceDir));
    assert.equal(readonlyByPermission.branch.startsWith('readonly/'), true);
    const permissionInspection = await env.orchestrator.inspectOperator(readonlyByPermission.id, { includeDiff: true });
    assert.deepEqual(permissionInspection.diff, []);
  } finally {
    env.cleanup();
  }
});

test('no-git write operator uses shadow baseline, inherits live diff, blocks merge, and rolls back cleanly', async () => {
  const env = createTestEnvironment();
  try {
    addNode(env.db, 'node-local');
    const { harnessId, modelId } = addHarness(env.db, 'node-local');
    stubRunTurn(env.orchestrator);

    const workspaceDir = env.makeDir('sa-no-git-shadow-');
    fs.writeFileSync(path.join(workspaceDir, 'note.txt'), 'original note\n', 'utf8');
    const project = await env.orchestrator.createProject({ name: 'no-git-shadow', repoPath: workspaceDir });
    assert.equal(project.workspaceType, 'no-git');

    const operator = await env.orchestrator.createManualOperator({
      projectId: project.id,
      nodeId: 'node-local',
      harnessId,
      modelId,
      permissionLevel: 'workspace-auto',
      prompt: 'edit plain workspace',
    });
    assert.equal(env.db.getProject(project.id)?.writeLockHolder, operator.id);

    fs.writeFileSync(path.join(workspaceDir, 'note.txt'), 'modified note\n', 'utf8');
    fs.writeFileSync(path.join(workspaceDir, 'draft.txt'), 'new draft\n', 'utf8');
    await emitTurnCompleted(env.orchestrator, operator.id);

    assert.equal(env.db.getProject(project.id)?.writeLockHolder, null);
    const inspected = await env.orchestrator.inspectOperator(operator.id, { includeDiff: true });
    assert.ok(inspected.changedFiles.some((entry) => entry.file === 'note.txt'));
    assert.ok(inspected.changedFiles.some((entry) => entry.file === 'draft.txt'));
    assert.ok(inspected.diff.some((entry) => entry.file === 'note.txt'));
    assert.ok(inspected.diff.some((entry) => entry.file === 'draft.txt'));

    const merge = await env.orchestrator.mergeOperatorBranch({ operatorId: operator.id });
    assert.equal(merge.ok, false);
    assert.match(merge.error ?? '', /无 Git 工作区/);

    const rollback = await env.orchestrator.rollbackNoGitSession(operator.id);
    assert.equal(rollback.ok, true);
    assert.ok(rollback.baselineRef);
    assert.ok(rollback.restoredFiles?.includes('note.txt'));
    assert.ok(rollback.restoredFiles?.includes('draft.txt'));
    assert.equal(fs.readFileSync(path.join(workspaceDir, 'note.txt'), 'utf8'), 'original note\n');
    assert.equal(fs.existsSync(path.join(workspaceDir, 'draft.txt')), false);
    assert.equal(fs.existsSync(path.join(workspaceDir, '.git')), false);
  } finally {
    env.cleanup();
  }
});

test('no-git readonly operator reports no changed files and never initializes a shadow repo', async () => {
  const env = createTestEnvironment();
  try {
    addNode(env.db, 'node-local');
    const { harnessId, modelId } = addHarness(env.db, 'node-local');
    stubRunTurn(env.orchestrator);

    const workspaceDir = env.makeDir('sa-no-git-readonly-');
    fs.writeFileSync(path.join(workspaceDir, 'note.txt'), 'original note\n', 'utf8');
    const project = await env.orchestrator.createProject({ name: 'no-git-readonly', repoPath: workspaceDir });
    assert.equal(project.workspaceType, 'no-git');

    const operator = await env.orchestrator.createManualOperator({
      projectId: project.id,
      nodeId: 'node-local',
      harnessId,
      modelId,
      writeAccess: 'readonly',
      prompt: 'just look around',
    });
    assert.equal(env.db.getProject(project.id)?.writeLockHolder, null, 'readonly must not take the write lock');

    await emitTurnCompleted(env.orchestrator, operator.id);
    const inspected = await env.orchestrator.inspectOperator(operator.id, { includeDiff: true });
    assert.deepEqual(inspected.changedFiles, [], 'readonly must not report workspace files as changes');
    assert.deepEqual(inspected.diff, []);
    assert.equal(env.db.getProject(project.id)?.shadowGitDir ?? null, null, 'no shadow repo for readonly');
  } finally {
    env.cleanup();
  }
});

test('no-git write operator without a prepared baseline snapshots first and reports only incremental changes', async () => {
  const env = createTestEnvironment();
  try {
    addNode(env.db, 'node-local');
    const { harnessId, modelId } = addHarness(env.db, 'node-local');
    stubRunTurn(env.orchestrator);

    const workspaceDir = env.makeDir('sa-no-git-late-baseline-');
    fs.writeFileSync(path.join(workspaceDir, 'note.txt'), 'original note\n', 'utf8');
    const project = await env.orchestrator.createProject({ name: 'no-git-late-baseline', repoPath: workspaceDir });
    assert.equal(project.workspaceType, 'no-git');

    const operator = await env.orchestrator.createManualOperator({
      projectId: project.id,
      nodeId: 'node-local',
      harnessId,
      modelId,
      permissionLevel: 'workspace-auto',
      prompt: 'edit plain workspace',
    });

    // Simulate a lost baseline (e.g. control-plane restart) so the shadow
    // manager has no baseline for this session anymore.
    const shadow = (
      env.orchestrator as unknown as { shadowManager: { baselines: Map<string, string> } }
    ).shadowManager;
    shadow.baselines.delete(operator.id);

    // First read establishes the baseline snapshot: nothing changed yet.
    const first = await env.orchestrator.inspectOperator(operator.id, { includeDiff: true });
    assert.deepEqual(first.changedFiles, [], 'baseline snapshot itself is not a change');
    assert.ok(env.db.getProject(project.id)?.shadowGitDir, 'shadow dir persisted on first use');
    assert.equal(fs.existsSync(path.join(workspaceDir, '.git')), false);

    fs.writeFileSync(path.join(workspaceDir, 'note.txt'), 'modified note\n', 'utf8');
    fs.writeFileSync(path.join(workspaceDir, 'draft.txt'), 'new draft\n', 'utf8');
    const second = await env.orchestrator.inspectOperator(operator.id, { includeDiff: true });
    const files = second.changedFiles.map((entry) => entry.file).sort();
    assert.deepEqual(files, ['draft.txt', 'note.txt'], 'only incremental changes are reported');
  } finally {
    env.cleanup();
  }
});

test('no-git write lock is held by the running operator and released by cancelSession', async () => {
  const env = createTestEnvironment();
  try {
    addNode(env.db, 'node-local');
    const { harnessId, modelId } = addHarness(env.db, 'node-local');
    stubRunTurn(env.orchestrator);

    const workspaceDir = env.makeDir('sa-no-git-lock-');
    const project = await env.orchestrator.createProject({ name: 'no-git-lock', repoPath: workspaceDir });
    assert.equal(project.workspaceType, 'no-git');

    const operator = await env.orchestrator.createManualOperator({
      projectId: project.id,
      nodeId: 'node-local',
      harnessId,
      modelId,
      permissionLevel: 'workspace-auto',
      prompt: 'hold write lock',
    });
    assert.equal(env.db.getProject(project.id)?.writeLockHolder, operator.id);
    assert.equal(env.db.getSession(operator.id)?.status, 'running');

    const cancelled = env.orchestrator.cancelSession(operator.id);
    assert.equal(cancelled?.status, 'idle');
    assert.equal(env.db.getProject(project.id)?.writeLockHolder, null);
  } finally {
    env.cleanup();
  }
});

test('no-git dispatch to a remote node is rejected with an explicit local-only error', async () => {
  const env = createTestEnvironment();
  try {
    env.db.upsertNode({
      id: 'node-remote',
      name: 'Remote Node',
      kind: 'remote',
      endpoint: 'http://127.0.0.1:9',
      authToken: 'test-token',
      status: 'online',
      specs: SPECS,
      metrics: METRICS,
    });
    const { harnessId, modelId } = addHarness(env.db, 'node-remote');
    stubRunTurn(env.orchestrator);

    const workspaceDir = env.makeDir('sa-no-git-remote-');
    fs.writeFileSync(path.join(workspaceDir, 'note.txt'), 'remote guard\n', 'utf8');
    const project = await env.orchestrator.createProject({ name: 'no-git-remote', repoPath: workspaceDir });
    assert.equal(project.workspaceType, 'no-git');

    await assert.rejects(
      env.orchestrator.createManualOperator({
        projectId: project.id,
        nodeId: 'node-remote',
        harnessId,
        modelId,
        permissionLevel: 'workspace-auto',
        prompt: 'edit remotely',
      }),
      /无 Git 工作区写任务暂仅支持在本地节点执行/,
    );
  } finally {
    env.cleanup();
  }
});
