import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  GLOBAL_PROJECT_ID,
  GoalSchema,
  MergeRecordSchema,
  ProjectSchema,
  SessionSchema,
  WorkspaceRepoSchema,
  WorkspaceTypeSchema,
} from '@super-agent/protocol';
import { SuperAgentDb } from '../src/db.ts';

function makeRepo(prefix = 'sa-workspace-db-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeDbPath(prefix = 'sa-workspace-db-'): string {
  return path.join(makeRepo(prefix), 'state.db');
}

const LEGACY_PROJECT_ROW = {
  id: 'proj_legacy',
  name: 'legacy',
  repoPath: '/tmp/legacy',
  defaultBranch: 'main',
  commanderHarnessId: 'claude-code',
  commanderModelId: 'claude-opus-4-6',
  autoMerge: true,
  memorySnapshot: '',
  createdAt: '2026-01-01T00:00:00.000Z',
};

/* ============================================================
   1. Protocol backward compatibility
   ============================================================ */

test('protocol defaults keep legacy-shaped project/session/merge payloads valid', () => {
  const legacyProject = ProjectSchema.parse(LEGACY_PROJECT_ROW);
  assert.equal(legacyProject.workspaceType, 'single-git');
  assert.deepEqual(legacyProject.repos, []);
  assert.equal(legacyProject.writeLockHolder, undefined);
  assert.equal(legacyProject.shadowGitDir, undefined);

  const multiGitProject = ProjectSchema.parse({
    ...LEGACY_PROJECT_ROW,
    workspaceType: 'multi-git',
    repos: [{ repoId: 'r1', name: 'api', relPath: 'services/api' }],
  });
  assert.equal(multiGitProject.workspaceType, 'multi-git');
  assert.equal(multiGitProject.repos.length, 1);
  assert.equal(multiGitProject.repos[0]!.defaultBranch, 'main');
  assert.equal(multiGitProject.repos[0]!.relPath, 'services/api');

  const legacySession = SessionSchema.parse({
    id: 's1',
    projectId: 'proj_legacy',
    role: 'operator',
    parentSessionId: null,
    title: 'op',
    status: 'idle',
    nodeId: 'node-a',
    harnessId: 'claude-code',
    modelId: 'claude-sonnet-4',
    providerSessionId: null,
    branch: 'main',
    baseBranch: 'main',
    worktreePath: null,
    permissionLevel: 'workspace-auto',
    summary: '',
    diff: [],
    usage: {},
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });
  assert.equal(legacySession.repoId, undefined);
  assert.equal(legacySession.repoRoot, undefined);

  const boundSession = SessionSchema.parse({
    ...legacySession,
    repoId: 'r1',
    repoRoot: '/tmp/multi/services/api',
  });
  assert.equal(boundSession.repoId, 'r1');
  assert.equal(boundSession.repoRoot, '/tmp/multi/services/api');

  const legacyMerge = MergeRecordSchema.parse({
    id: 'm1',
    projectId: 'proj_legacy',
    operatorSessionId: 's1',
    sourceBranch: 'feat',
    targetBranch: 'main',
    commitSha: 'abc123',
    status: 'merged',
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  assert.equal(legacyMerge.repoId, undefined);
  assert.equal(legacyMerge.mergeTarget, undefined);

  const shadowMerge = MergeRecordSchema.parse({
    ...legacyMerge,
    repoId: 'r1',
    mergeTarget: 'shadow-snapshot',
  });
  assert.equal(shadowMerge.mergeTarget, 'shadow-snapshot');

  // Unrecognized topologies are rejected instead of silently flowing into storage.
  assert.equal(WorkspaceTypeSchema.safeParse('perforce').success, false);
  assert.equal(WorkspaceRepoSchema.safeParse({ repoId: '', name: 'x', relPath: '' }).success, false);

  const goal = GoalSchema.parse({
    id: 'g1',
    projectId: 'proj_legacy',
    title: 'goal',
    status: 'draft',
    objective: 'ship it',
    baseBranch: 'main',
    integrationBranch: 'goal/g1',
    mergePolicy: 'verify_then_human_merge',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });
  assert.equal(goal.baseRepoId, undefined);
  assert.equal(goal.baseBranch, 'main');
});

/* ============================================================
   2. Legacy database migration (safeAlter)
   ============================================================ */

test('legacy database gains workspace columns via safeAlter and reads defaults', () => {
  const dbPath = makeDbPath('sa-workspace-legacy-');
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`CREATE TABLE projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    repo_path TEXT NOT NULL,
    default_branch TEXT NOT NULL DEFAULT 'main',
    commander_harness_id TEXT NOT NULL DEFAULT 'claude-code',
    commander_model_id TEXT NOT NULL DEFAULT 'claude-opus-4-6',
    auto_merge INTEGER NOT NULL DEFAULT 1,
    memory_snapshot TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  )`);
  legacy.exec(`CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    role TEXT NOT NULL,
    parent_session_id TEXT,
    title TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'idle',
    node_id TEXT NOT NULL,
    harness_id TEXT NOT NULL,
    model_id TEXT NOT NULL,
    provider_session_id TEXT,
    branch TEXT NOT NULL DEFAULT 'main',
    base_branch TEXT NOT NULL DEFAULT 'main',
    worktree_path TEXT,
    permission_level TEXT NOT NULL DEFAULT 'workspace-auto',
    reasoning_effort TEXT NOT NULL DEFAULT 'auto',
    summary TEXT NOT NULL DEFAULT '',
    diff_snapshot_json TEXT NOT NULL DEFAULT '[]',
    usage_json TEXT NOT NULL DEFAULT '{"inputTokens":0,"outputTokens":0,"cacheReadTokens":0,"costUsd":null}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`);
  legacy.exec(`CREATE TABLE merges (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    operator_session_id TEXT NOT NULL,
    source_branch TEXT NOT NULL,
    target_branch TEXT NOT NULL,
    commit_sha TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'merged',
    created_at TEXT NOT NULL
  )`);
  legacy
    .prepare(
      `INSERT INTO projects (id, name, repo_path, default_branch, commander_harness_id, commander_model_id, auto_merge, memory_snapshot, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, '', ?)`,
    )
    .run(
      LEGACY_PROJECT_ROW.id,
      LEGACY_PROJECT_ROW.name,
      LEGACY_PROJECT_ROW.repoPath,
      LEGACY_PROJECT_ROW.defaultBranch,
      LEGACY_PROJECT_ROW.commanderHarnessId,
      LEGACY_PROJECT_ROW.commanderModelId,
      '2026-01-01T00:00:00.000Z',
    );
  legacy
    .prepare(
      `INSERT INTO sessions (id, project_id, role, parent_session_id, title, status, node_id, harness_id, model_id, branch, base_branch, permission_level, created_at, updated_at)
       VALUES ('s_legacy', ?, 'operator', NULL, 'legacy op', 'idle', 'node-a', 'claude-code', 'claude-sonnet-4', 'main', 'main', 'workspace-auto', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    )
    .run(LEGACY_PROJECT_ROW.id);
  legacy
    .prepare(
      `INSERT INTO merges (id, project_id, operator_session_id, source_branch, target_branch, commit_sha, status, created_at)
       VALUES ('mrg_legacy', ?, 's_legacy', 'feat', 'main', 'abc123', 'merged', '2026-01-01T00:00:00.000Z')`,
    )
    .run(LEGACY_PROJECT_ROW.id);
  legacy.close();

  const db = new SuperAgentDb(dbPath);
  const project = db.getProject('proj_legacy')!;
  assert.equal(project.workspaceType, 'single-git');
  assert.deepEqual(project.repos, []);
  assert.equal(project.writeLockHolder, null);
  assert.equal(project.shadowGitDir, null);

  const session = db.getSession('s_legacy')!;
  assert.equal(session.repoId, null);
  assert.equal(session.repoRoot, null);
  assert.equal(session.goalId, null);

  const merge = db.getMerge('mrg_legacy')!;
  assert.equal(merge.repoId, null);
  assert.equal(merge.mergeTarget, undefined);

  // Columns must really exist after safeAlter (reopening is idempotent).
  const raw = new DatabaseSync(dbPath);
  const projectCols = (
    raw.prepare('PRAGMA table_info(projects)').all() as Array<{ name: string }>
  ).map((c) => c.name);
  for (const col of ['workspace_type', 'repos_json', 'write_lock_holder', 'shadow_git_dir']) {
    assert.ok(projectCols.includes(col), `projects.${col} must exist after migration`);
  }
  const sessionCols = (
    raw.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>
  ).map((c) => c.name);
  for (const col of ['repo_id', 'repo_root']) {
    assert.ok(sessionCols.includes(col), `sessions.${col} must exist after migration`);
  }
  const mergeCols = (
    raw.prepare('PRAGMA table_info(merges)').all() as Array<{ name: string }>
  ).map((c) => c.name);
  for (const col of ['repo_id', 'merge_target']) {
    assert.ok(mergeCols.includes(col), `merges.${col} must exist after migration`);
  }
  raw.close();
  db.close();

  // Re-opening an already-migrated database must not throw or lose data.
  const reopened = new SuperAgentDb(dbPath);
  assert.equal(reopened.getProject('proj_legacy')!.workspaceType, 'single-git');
  reopened.close();
});

/* ============================================================
   3. Three workspace topologies + global project
   ============================================================ */

test('single-git / multi-git / no-git topologies round-trip through the database', () => {
  const db = new SuperAgentDb(':memory:');

  // --- single-git (default when workspaceType is omitted) ---
  const single = db.createProject({ name: 'single', repoPath: makeRepo('sa-single-') });
  assert.equal(single.workspaceType, 'single-git');
  assert.deepEqual(single.repos, []);
  assert.equal(single.writeLockHolder, null);
  assert.equal(single.shadowGitDir, null);

  // --- multi-git ---
  const multi = db.createProject({
    name: 'multi',
    repoPath: makeRepo('sa-multi-'),
    workspaceType: 'multi-git',
    repos: [
      { repoId: 'r-api', name: 'api', relPath: 'services/api', defaultBranch: 'develop' },
      { repoId: 'r-web', name: 'web', relPath: 'apps/web', defaultBranch: 'main', isSubmodule: true },
    ],
  });
  assert.equal(multi.workspaceType, 'multi-git');
  assert.deepEqual(
    multi.repos.map((r) => r.repoId),
    ['r-api', 'r-web'],
  );
  assert.equal(multi.repos[0]!.defaultBranch, 'develop');
  assert.equal(multi.repos[1]!.isSubmodule, true);
  assert.equal(db.getProject(multi.id)!.repos.length, 2, 'repos must persist on re-read');
  assert.equal(db.getProject(multi.id)!.workspaceType, 'multi-git');

  // Malformed repo entries are dropped; valid ones are normalized.
  const filtered = db.updateProject(multi.id, {
    repos: [
      {},
      { repoId: '', name: 'broken', relPath: 'x', defaultBranch: 'main' },
      { repoId: 'r-cli', name: 'cli', relPath: 'tools/cli', defaultBranch: 'main' },
    ] as unknown as typeof multi.repos,
  })!;
  assert.deepEqual(
    filtered.repos.map((r) => r.repoId),
    ['r-cli'],
  );

  // --- no-git ---
  const shadowDir = path.join(makeRepo('sa-nogit-'), '.shadow-git');
  const noGit = db.createProject({
    name: 'no-git',
    repoPath: makeRepo('sa-nogit-ws-'),
    workspaceType: 'no-git',
    shadowGitDir: shadowDir,
  });
  assert.equal(noGit.workspaceType, 'no-git');
  assert.equal(noGit.shadowGitDir, shadowDir);
  assert.equal(noGit.writeLockHolder, null);

  const claimed = db.setProjectWriteLockHolder(noGit.id, 'session_a')!;
  assert.equal(claimed.writeLockHolder, 'session_a');
  assert.equal(db.getProject(noGit.id)!.writeLockHolder, 'session_a');

  const released = db.setProjectWriteLockHolder(noGit.id, null)!;
  assert.equal(released.writeLockHolder, null);
  assert.equal(db.setProjectWriteLockHolder('proj_missing', 'x'), null);

  // updateProject can flip topology and clear optional fields via null.
  const switched = db.updateProject(noGit.id, {
    workspaceType: 'single-git',
    shadowGitDir: null,
    writeLockHolder: null,
  })!;
  assert.equal(switched.workspaceType, 'single-git');
  assert.equal(switched.shadowGitDir, null);

  // Unknown topology strings degrade to single-git instead of throwing.
  db.getRawDb().prepare(`UPDATE projects SET workspace_type = 'bogus' WHERE id = ?`).run(single.id);
  assert.equal(db.getProject(single.id)!.workspaceType, 'single-git');

  db.close();
});

test('global project defaults to no-git and stays undeletable', () => {
  const db = new SuperAgentDb(':memory:');
  const globalProject = db.ensureGlobalProject(makeRepo('sa-global-ws-'));
  assert.equal(globalProject.id, GLOBAL_PROJECT_ID);
  assert.equal(globalProject.workspaceType, 'no-git');
  assert.deepEqual(globalProject.repos, []);
  assert.equal(globalProject.writeLockHolder, null);
  assert.equal(globalProject.shadowGitDir, null);

  // A persisted (legacy) global row is coerced back to no-git on read.
  db.getRawDb()
    .prepare(`UPDATE projects SET workspace_type = 'single-git' WHERE id = ?`)
    .run(GLOBAL_PROJECT_ID);
  assert.equal(db.getProject(GLOBAL_PROJECT_ID)!.workspaceType, 'no-git');
  assert.equal(db.getGlobalProject()!.workspaceType, 'no-git');

  // Global project never shows up in listProjects and cannot be deleted.
  assert.equal(db.listProjects().some((p) => p.id === GLOBAL_PROJECT_ID), false);
  db.deleteProject(GLOBAL_PROJECT_ID);
  assert.ok(db.getGlobalProject());
  db.close();
});

/* ============================================================
   4. Session / MergeRecord new-field round-trips
   ============================================================ */

test('sessions persist repo binding and merges persist repo/merge target', () => {
  const db = new SuperAgentDb(':memory:');
  const project = db.createProject({
    name: 'multi',
    repoPath: makeRepo('sa-multi-sess-'),
    workspaceType: 'multi-git',
    repos: [{ repoId: 'r-api', name: 'api', relPath: 'services/api', defaultBranch: 'main' }],
  });

  const bound = db.createSession({
    projectId: project.id,
    role: 'operator',
    title: 'api operator',
    nodeId: 'node-a',
    harnessId: 'claude-code',
    modelId: 'claude-sonnet-4',
    branch: 'op/api',
    baseBranch: 'main',
    worktreePath: '/tmp/wt/api',
    permissionLevel: 'workspace-auto',
    repoId: 'r-api',
    repoRoot: '/tmp/multi/services/api',
  });
  const readBound = db.getSession(bound.id)!;
  assert.equal(readBound.repoId, 'r-api');
  assert.equal(readBound.repoRoot, '/tmp/multi/services/api');
  assert.equal(db.listProjectSessions(project.id).some((s) => s.repoId === 'r-api'), true);

  const unbound = db.createSession({
    projectId: project.id,
    role: 'commander',
    title: 'root commander',
    nodeId: 'node-a',
    harnessId: 'claude-code',
    modelId: 'claude-opus-4-6',
    branch: 'main',
    baseBranch: 'main',
    permissionLevel: 'workspace-auto',
  });
  assert.equal(db.getSession(unbound.id)!.repoId, null);
  assert.equal(db.getSession(unbound.id)!.repoRoot, null);

  // Updating unrelated session fields must not clobber the repo binding.
  db.updateSession(bound.id, { status: 'running' });
  assert.equal(db.getSession(bound.id)!.repoId, 'r-api');
  assert.equal(db.getSession(bound.id)!.repoRoot, '/tmp/multi/services/api');

  const gitMerge = db.createMerge({
    projectId: project.id,
    operatorSessionId: bound.id,
    sourceBranch: 'op/api',
    targetBranch: 'main',
    commitSha: 'deadbeef',
    repoId: 'r-api',
    mergeTarget: 'git-merge',
  });
  const readMerge = db.getMerge(gitMerge.id)!;
  assert.equal(readMerge.repoId, 'r-api');
  assert.equal(readMerge.mergeTarget, 'git-merge');
  assert.equal(readMerge.status, 'merged');

  const plainMerge = db.createMerge({
    projectId: project.id,
    operatorSessionId: unbound.id,
    sourceBranch: 'op/root',
    targetBranch: 'main',
    commitSha: 'cafebabe',
  });
  const readPlain = db.getMerge(plainMerge.id)!;
  assert.equal(readPlain.repoId, null);
  assert.equal(readPlain.mergeTarget, undefined);
  assert.equal(db.listMerges(project.id).length, 2);

  db.close();
});
