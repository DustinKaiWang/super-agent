import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { GLOBAL_PROJECT_ID, type Project } from '@super-agent/protocol';
import { SuperAgentDb } from '../src/db.ts';
import { createWorkspaceRoutes, type WorkspaceRouteDeps } from '../src/workspace-routes.ts';

const tempRoots: string[] = [];

function makeTempRoot(prefix = 'sa-workspace-routes-'): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(root);
  return root;
}

after(() => {
  for (const root of tempRoots) {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

/** Create a minimal real-shaped `.git` directory without depending on git config. */
function fakeGitDir(repoDir: string, branch = 'main'): void {
  const gitDir = path.join(repoDir, '.git');
  fs.mkdirSync(gitDir, { recursive: true });
  fs.writeFileSync(path.join(gitDir, 'HEAD'), `ref: refs/heads/${branch}\n`);
}

function makeApp(
  db: SuperAgentDb,
  overrides: Partial<WorkspaceRouteDeps> = {},
): ReturnType<typeof createWorkspaceRoutes> {
  return createWorkspaceRoutes({
    getProject: (id) => db.getProject(id),
    updateProject: (id, patch) => db.updateProject(id, patch),
    ...overrides,
  });
}

test('GET /api/projects/:id/workspace returns 404 when missing and 200 with topology fields', async () => {
  const root = makeTempRoot();
  const workspacePath = path.join(root, 'workspace');
  const shadowGitDir = path.join(root, 'shadow-git');
  fs.mkdirSync(workspacePath, { recursive: true });

  const db = new SuperAgentDb(':memory:');
  const project = db.createProject({
    name: 'demo',
    repoPath: workspacePath,
    workspaceType: 'no-git',
    shadowGitDir,
    writeLockHolder: 'session-1',
  });
  const app = makeApp(db);

  const missing = await app.request('/api/projects/proj_missing/workspace');
  assert.equal(missing.status, 404);

  const res = await app.request(`/api/projects/${project.id}/workspace`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    projectId: project.id,
    name: 'demo',
    repoPath: workspacePath,
    workspaceType: 'no-git',
    defaultBranch: 'main',
    repos: [],
    shadowGitDir,
    writeLockHolder: 'session-1',
  });
  db.close();
});

test('POST rescan persists multi-git topology to disk and invokes onProjectUpdated', async () => {
  const root = makeTempRoot();
  const workspacePath = path.join(root, 'workspace');
  const dbPath = path.join(root, 'state.db');
  fs.mkdirSync(workspacePath, { recursive: true });
  fakeGitDir(path.join(workspacePath, 'packages', 'api'), 'main');
  fakeGitDir(path.join(workspacePath, 'packages', 'web'), 'develop');

  let db = new SuperAgentDb(dbPath);
  const project = db.createProject({
    name: 'multi',
    repoPath: workspacePath,
    workspaceType: 'no-git',
  });
  const updates: Project[] = [];
  const app = makeApp(db, { onProjectUpdated: (updated) => updates.push(updated) });

  const res = await app.request(`/api/projects/${project.id}/workspace/rescan`, {
    method: 'POST',
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    project: Project;
    workspace: {
      workspaceType: string;
      defaultBranch: string;
      repos: Array<{ repoId: string; defaultBranch: string }>;
      truncated: boolean;
    };
  };
  assert.equal(body.workspace.workspaceType, 'multi-git');
  assert.equal(body.workspace.defaultBranch, 'main');
  assert.deepEqual(
    body.workspace.repos.map((repo) => repo.repoId),
    ['packages/api', 'packages/web'],
  );
  assert.equal(body.workspace.truncated, false);
  assert.equal(body.project.workspaceType, 'multi-git');
  assert.equal(body.project.defaultBranch, 'main');
  assert.equal(body.project.repos.length, 2);
  assert.equal(updates.length, 1);
  assert.equal(updates[0]!.id, project.id);
  assert.equal(updates[0]!.workspaceType, 'multi-git');
  db.close();

  db = new SuperAgentDb(dbPath);
  const persisted = db.getProject(project.id)!;
  assert.equal(persisted.workspaceType, 'multi-git');
  assert.equal(persisted.defaultBranch, 'main');
  assert.deepEqual(
    persisted.repos.map((repo) => repo.repoId),
    ['packages/api', 'packages/web'],
  );
  db.close();
});

test('POST rescan persists injected single-git topology and passes truncated through', async () => {
  const root = makeTempRoot();
  const workspacePath = path.join(root, 'workspace');
  fs.mkdirSync(workspacePath, { recursive: true });
  const db = new SuperAgentDb(':memory:');
  const project = db.createProject({
    name: 'single',
    repoPath: workspacePath,
    workspaceType: 'multi-git',
  });
  const updates: Project[] = [];
  const app = makeApp(db, {
    probeTopology: async () => ({
      workspaceType: 'single-git',
      defaultBranch: 'trunk',
      repos: [{ repoId: '.', name: 'workspace', relPath: '', defaultBranch: 'trunk' }],
      truncated: true,
    }),
    onProjectUpdated: (updated) => updates.push(updated),
  });

  const res = await app.request(`/api/projects/${project.id}/workspace/rescan`, {
    method: 'POST',
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    project: Project;
    workspace: { workspaceType: string; defaultBranch: string; truncated: boolean };
  };
  assert.equal(body.workspace.workspaceType, 'single-git');
  assert.equal(body.workspace.defaultBranch, 'trunk');
  assert.equal(body.workspace.truncated, true);
  assert.equal(body.project.workspaceType, 'single-git');
  assert.equal(db.getProject(project.id)!.workspaceType, 'single-git');
  assert.equal(db.getProject(project.id)!.defaultBranch, 'trunk');
  assert.equal(updates.length, 1);
  db.close();
});

test('global project rescan/git-init are rejected and missing projects return 404', async () => {
  const root = makeTempRoot();
  const globalDir = path.join(root, 'global');
  fs.mkdirSync(globalDir, { recursive: true });
  const db = new SuperAgentDb(':memory:');
  const globalProject = db.ensureGlobalProject(globalDir);
  assert.equal(globalProject.id, GLOBAL_PROJECT_ID);
  const app = makeApp(db);

  const rescan = await app.request(`/api/projects/${GLOBAL_PROJECT_ID}/workspace/rescan`, {
    method: 'POST',
  });
  assert.equal(rescan.status, 400);
  const gitInit = await app.request(`/api/projects/${GLOBAL_PROJECT_ID}/workspace/git-init`, {
    method: 'POST',
  });
  assert.equal(gitInit.status, 400);
  const missingRescan = await app.request('/api/projects/proj_missing/workspace/rescan', {
    method: 'POST',
  });
  assert.equal(missingRescan.status, 404);
  const missingInit = await app.request('/api/projects/proj_missing/workspace/git-init', {
    method: 'POST',
  });
  assert.equal(missingInit.status, 404);
  db.close();
});

test('POST git-init upgrades no-git to single-git, cleans external shadow dir and persists', async () => {
  const root = makeTempRoot();
  const workspacePath = path.join(root, 'workspace');
  const shadowGitDir = path.join(root, 'shadow-git');
  fs.mkdirSync(workspacePath, { recursive: true });
  fs.writeFileSync(path.join(workspacePath, 'README.md'), 'keep me\n');
  fs.mkdirSync(path.join(shadowGitDir, 'objects'), { recursive: true });
  fs.writeFileSync(path.join(shadowGitDir, 'HEAD'), 'ref: refs/heads/main\n');
  fs.writeFileSync(path.join(shadowGitDir, 'marker.txt'), 'shadow\n');

  const db = new SuperAgentDb(':memory:');
  const project = db.createProject({
    name: 'no-git',
    repoPath: workspacePath,
    workspaceType: 'no-git',
    shadowGitDir,
  });
  assert.equal(fs.existsSync(path.join(workspacePath, '.git')), false);

  const updates: Project[] = [];
  const app = makeApp(db, { onProjectUpdated: (updated) => updates.push(updated) });
  const res = await app.request(`/api/projects/${project.id}/workspace/git-init`, {
    method: 'POST',
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    ok: boolean;
    project: Project;
    workspace: {
      workspaceType: string;
      defaultBranch: string;
      repos: Array<{ repoId: string }>;
      truncated: boolean;
    };
  };
  assert.equal(body.ok, true);
  assert.equal(body.workspace.workspaceType, 'single-git');
  assert.ok(body.workspace.defaultBranch.length > 0);
  assert.equal(body.workspace.repos[0]?.repoId, '.');
  assert.equal(body.workspace.truncated, false);
  assert.equal(body.project.workspaceType, 'single-git');
  assert.equal(body.project.defaultBranch, body.workspace.defaultBranch);
  assert.equal(body.project.shadowGitDir, null);
  assert.equal(updates.length, 1);
  assert.equal(updates[0]!.workspaceType, 'single-git');
  assert.equal(fs.existsSync(path.join(workspacePath, '.git')), true);
  assert.equal(fs.existsSync(shadowGitDir), false);
  assert.equal(fs.readFileSync(path.join(workspacePath, 'README.md'), 'utf8'), 'keep me\n');
  assert.equal(db.getProject(project.id)!.workspaceType, 'single-git');
  assert.equal(db.getProject(project.id)!.shadowGitDir, null);
  db.close();
});

test('POST git-init returns 400 for workspaces that already have git', async () => {
  const root = makeTempRoot();
  const workspacePath = path.join(root, 'workspace');
  fs.mkdirSync(workspacePath, { recursive: true });
  const db = new SuperAgentDb(':memory:');
  const single = db.createProject({
    name: 'single',
    repoPath: workspacePath,
    workspaceType: 'single-git',
  });
  const multi = db.createProject({
    name: 'multi',
    repoPath: workspacePath,
    workspaceType: 'multi-git',
  });
  let initCalls = 0;
  const app = makeApp(db, {
    initGit: async () => {
      initCalls += 1;
    },
  });

  for (const project of [single, multi]) {
    const res = await app.request(`/api/projects/${project.id}/workspace/git-init`, {
      method: 'POST',
    });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { error: string };
    assert.match(body.error, /仅无 Git 工作区/);
  }
  assert.equal(initCalls, 0);
  db.close();
});

test('POST git-init returns 409 while a write operator is active', async () => {
  const root = makeTempRoot();
  const workspacePath = path.join(root, 'workspace');
  fs.mkdirSync(workspacePath, { recursive: true });
  const db = new SuperAgentDb(':memory:');
  const project = db.createProject({
    name: 'busy',
    repoPath: workspacePath,
    workspaceType: 'no-git',
  });
  let initCalls = 0;
  const app = makeApp(db, {
    hasActiveWriteOperator: async () => true,
    initGit: async () => {
      initCalls += 1;
    },
  });

  const res = await app.request(`/api/projects/${project.id}/workspace/git-init`, {
    method: 'POST',
  });
  assert.equal(res.status, 409);
  const body = (await res.json()) as { error: string };
  assert.match(body.error, /运行中的写任务/);
  assert.equal(initCalls, 0);
  assert.equal(fs.existsSync(path.join(workspacePath, '.git')), false);
  assert.equal(db.getProject(project.id)!.workspaceType, 'no-git');
  db.close();
});

test('POST git-init refuses to clean a shadow dir overlapping the workspace', async () => {
  const root = makeTempRoot();
  const workspacePath = path.join(root, 'workspace');
  const nestedShadow = path.join(workspacePath, 'shadow-git');
  fs.mkdirSync(nestedShadow, { recursive: true });
  fs.writeFileSync(path.join(workspacePath, 'keep.txt'), 'safe\n');
  fs.writeFileSync(path.join(nestedShadow, 'shadow.txt'), 'shadow\n');

  const db = new SuperAgentDb(':memory:');
  const project = db.createProject({
    name: 'unsafe-shadow',
    repoPath: workspacePath,
    workspaceType: 'no-git',
    shadowGitDir: nestedShadow,
  });
  let initCalls = 0;
  const app = makeApp(db, {
    initGit: async () => {
      initCalls += 1;
    },
  });

  const res = await app.request(`/api/projects/${project.id}/workspace/git-init`, {
    method: 'POST',
  });
  assert.equal(res.status, 500);
  assert.equal(initCalls, 0);
  assert.equal(fs.readFileSync(path.join(workspacePath, 'keep.txt'), 'utf8'), 'safe\n');
  assert.equal(fs.existsSync(path.join(nestedShadow, 'shadow.txt')), true);
  assert.equal(db.getProject(project.id)!.workspaceType, 'no-git');
  db.close();
});
