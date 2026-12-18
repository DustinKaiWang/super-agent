import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type { Project, WorkspaceRepo, WorkspaceType } from '@super-agent/protocol';
import { syncWorkspaceToRemote } from '../src/remote-node-client.ts';
import {
  NoGitShadowManager,
  assertShadowDirOutsideWorkspace,
  resolveEffectiveWriteAccess,
  resolveOperatorWorkspaceTarget,
  resolveSessionGitRoot,
  resolveShadowGitDir,
} from '../src/workspace-dispatch.ts';

type WorkspaceProject = Pick<Project, 'repoPath' | 'defaultBranch' | 'workspaceType' | 'repos'>;

const tempRoots: string[] = [];

function makeTempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-workspace-dispatch-'));
  tempRoots.push(dir);
  return dir;
}

function makeProject(overrides: Partial<WorkspaceProject> = {}): WorkspaceProject {
  return {
    repoPath: path.join(os.tmpdir(), 'sa-workspace-dispatch-fake-repo'),
    defaultBranch: 'main',
    workspaceType: 'single-git',
    repos: [],
    ...overrides,
  };
}

after(() => {
  for (const dir of tempRoots) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveEffectiveWriteAccess honors explicit writeAccess before permissionLevel', () => {
  assert.equal(
    resolveEffectiveWriteAccess({ writeAccess: 'write', permissionLevel: 'read-only' }),
    'write',
  );
  assert.equal(
    resolveEffectiveWriteAccess({ writeAccess: 'readonly', permissionLevel: 'full-auto' }),
    'readonly',
  );
  assert.equal(resolveEffectiveWriteAccess({ permissionLevel: 'read-only' }), 'readonly');
  assert.equal(resolveEffectiveWriteAccess({ permissionLevel: 'workspace-auto' }), 'write');
  assert.equal(resolveEffectiveWriteAccess({ permissionLevel: 'full-auto' }), 'write');
  assert.equal(resolveEffectiveWriteAccess({}), 'write');
});

test('resolveOperatorWorkspaceTarget preserves single-git backward compatibility', () => {
  const repoPath = path.join(makeTempRoot(), 'single-repo');
  const project = makeProject({ repoPath, defaultBranch: 'develop', workspaceType: 'single-git' });

  assert.deepEqual(resolveOperatorWorkspaceTarget(project), {
    workspaceType: 'single-git',
    writeAccess: 'write',
    useWorktree: true,
    cwd: repoPath,
    gitRootPath: repoPath,
    baseBranch: 'develop',
    targetRepoId: null,
    repoRelPath: null,
    repoKey: undefined,
    needsWriteLock: false,
    needsShadowGit: false,
  });

  assert.deepEqual(resolveOperatorWorkspaceTarget(project, { permissionLevel: 'read-only' }), {
    workspaceType: 'single-git',
    writeAccess: 'readonly',
    useWorktree: true,
    cwd: repoPath,
    gitRootPath: repoPath,
    baseBranch: 'develop',
    targetRepoId: null,
    repoRelPath: null,
    repoKey: undefined,
    needsWriteLock: false,
    needsShadowGit: false,
  });

  const legacyProject: WorkspaceProject = {
    repoPath,
    defaultBranch: '',
    workspaceType: undefined as unknown as WorkspaceType,
    repos: [],
  };
  const legacy = resolveOperatorWorkspaceTarget(legacyProject);
  assert.equal(legacy.workspaceType, 'single-git');
  assert.equal(legacy.baseBranch, 'main');
  assert.equal(legacy.useWorktree, true);
  assert.equal(legacy.gitRootPath, repoPath);
});

test('resolveOperatorWorkspaceTarget handles multi-git readonly and write targets', () => {
  const root = makeTempRoot();
  fs.mkdirSync(path.join(root, 'apps', 'api'), { recursive: true });
  fs.mkdirSync(path.join(root, 'apps', 'web'), { recursive: true });

  const repos: WorkspaceRepo[] = [
    { repoId: 'api', name: 'API', relPath: 'apps/api', defaultBranch: 'develop' },
    { repoId: 'web', name: 'Web', relPath: 'apps/web', defaultBranch: '' },
    { repoId: 'escaped', name: 'Escaped', relPath: '../outside', defaultBranch: 'main' },
    { repoId: 'absolute', name: 'Absolute', relPath: path.resolve(root, '..', 'outside'), defaultBranch: 'main' },
  ];
  const project = makeProject({
    repoPath: root,
    defaultBranch: 'trunk',
    workspaceType: 'multi-git',
    repos,
  });

  const readonly = resolveOperatorWorkspaceTarget(project, {
    repoId: 'api',
    writeAccess: 'readonly',
  });
  assert.deepEqual(readonly, {
    workspaceType: 'multi-git',
    writeAccess: 'readonly',
    useWorktree: false,
    cwd: root,
    gitRootPath: null,
    baseBranch: 'trunk',
    targetRepoId: null,
    repoRelPath: null,
    repoKey: undefined,
    needsWriteLock: false,
    needsShadowGit: false,
  });

  const readonlyByPermission = resolveOperatorWorkspaceTarget(project, {
    permissionLevel: 'read-only',
  });
  assert.equal(readonlyByPermission.writeAccess, 'readonly');
  assert.equal(readonlyByPermission.useWorktree, false);

  const apiTarget = resolveOperatorWorkspaceTarget(project, { repoId: 'api' });
  assert.deepEqual(apiTarget, {
    workspaceType: 'multi-git',
    writeAccess: 'write',
    useWorktree: true,
    cwd: path.resolve(root, 'apps', 'api'),
    gitRootPath: path.resolve(root, 'apps', 'api'),
    baseBranch: 'develop',
    targetRepoId: 'api',
    repoRelPath: 'apps/api',
    repoKey: 'api',
    needsWriteLock: false,
    needsShadowGit: false,
  });

  const webTarget = resolveOperatorWorkspaceTarget(project, { repoId: 'web' });
  assert.equal(webTarget.baseBranch, 'trunk');
  assert.equal(webTarget.cwd, path.resolve(root, 'apps', 'web'));
  assert.equal(webTarget.repoKey, 'web');

  for (const badInput of [
    undefined,
    {},
    { repoId: '' },
    { repoId: 'missing' },
    { repoId: '.' },
    { repoId: 'escaped' },
    { repoId: 'absolute' },
  ]) {
    assert.throws(
      () => resolveOperatorWorkspaceTarget(project, badInput),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /多仓工作区写任务必须指定有效的 repoId/);
        assert.match(err.message, /api, web/);
        return true;
      },
    );
  }

  const outside = makeTempRoot();
  const linkPath = path.join(root, 'linked-outside');
  let linked = false;
  try {
    fs.symlinkSync(outside, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    linked = true;
  } catch {
    linked = false;
  }
  if (linked) {
    const linkedProject = makeProject({
      repoPath: root,
      defaultBranch: 'trunk',
      workspaceType: 'multi-git',
      repos: [{ repoId: 'linked', name: 'Linked', relPath: 'linked-outside', defaultBranch: 'main' }],
    });
    assert.throws(
      () => resolveOperatorWorkspaceTarget(linkedProject, { repoId: 'linked' }),
      /多仓工作区写任务必须指定有效的 repoId/,
    );
  }
});

test('resolveOperatorWorkspaceTarget handles no-git readonly and write targets', () => {
  const repoPath = makeTempRoot();
  const project = makeProject({
    repoPath,
    defaultBranch: 'trunk',
    workspaceType: 'no-git',
    repos: [],
  });

  assert.deepEqual(resolveOperatorWorkspaceTarget(project), {
    workspaceType: 'no-git',
    writeAccess: 'write',
    useWorktree: false,
    cwd: repoPath,
    gitRootPath: null,
    baseBranch: 'trunk',
    targetRepoId: null,
    repoRelPath: null,
    repoKey: undefined,
    needsWriteLock: true,
    needsShadowGit: true,
  });

  assert.deepEqual(resolveOperatorWorkspaceTarget(project, { writeAccess: 'readonly' }), {
    workspaceType: 'no-git',
    writeAccess: 'readonly',
    useWorktree: false,
    cwd: repoPath,
    gitRootPath: null,
    baseBranch: 'trunk',
    targetRepoId: null,
    repoRelPath: null,
    repoKey: undefined,
    needsWriteLock: false,
    needsShadowGit: false,
  });

  const readonlyByPermission = resolveOperatorWorkspaceTarget(project, {
    permissionLevel: 'read-only',
  });
  assert.equal(readonlyByPermission.writeAccess, 'readonly');
  assert.equal(readonlyByPermission.needsWriteLock, false);
  assert.equal(readonlyByPermission.needsShadowGit, false);
});

test('resolveSessionGitRoot resolves only writable git-backed sessions', () => {
  const root = makeTempRoot();
  fs.mkdirSync(path.join(root, 'apps', 'api'), { recursive: true });
  fs.mkdirSync(path.join(root, 'apps', 'web'), { recursive: true });

  const single = makeProject({ repoPath: root, defaultBranch: 'develop', workspaceType: 'single-git' });
  assert.deepEqual(resolveSessionGitRoot(single, { writeAccess: 'write' }), {
    repoPath: root,
    defaultBranch: 'develop',
  });
  assert.equal(resolveSessionGitRoot(single, { writeAccess: 'readonly' }), null);
  assert.equal(resolveSessionGitRoot(single, { permissionLevel: 'read-only' }), null);
  assert.deepEqual(resolveSessionGitRoot(single, { writeAccess: 'write', permissionLevel: 'read-only' }), {
    repoPath: root,
    defaultBranch: 'develop',
  });
  assert.equal(
    resolveSessionGitRoot(makeProject({ repoPath: root, defaultBranch: '' }), { writeAccess: 'write' })
      ?.defaultBranch,
    'main',
  );

  const legacy = makeProject({
    repoPath: root,
    defaultBranch: 'legacy',
    workspaceType: undefined as unknown as WorkspaceType,
  });
  assert.deepEqual(resolveSessionGitRoot(legacy, { writeAccess: 'write' }), {
    repoPath: root,
    defaultBranch: 'legacy',
  });

  const noGit = makeProject({ repoPath: root, defaultBranch: 'trunk', workspaceType: 'no-git' });
  assert.equal(resolveSessionGitRoot(noGit, { writeAccess: 'write' }), null);

  const multi = makeProject({
    repoPath: root,
    defaultBranch: 'trunk',
    workspaceType: 'multi-git',
    repos: [
      { repoId: 'api', name: 'API', relPath: 'apps/api', defaultBranch: 'develop' },
      { repoId: 'web', name: 'Web', relPath: 'apps/web', defaultBranch: '' },
      { repoId: 'escaped', name: 'Escaped', relPath: '../outside', defaultBranch: 'main' },
    ],
  });

  assert.deepEqual(resolveSessionGitRoot(multi, { targetRepoId: 'api', writeAccess: 'write' }), {
    repoPath: path.resolve(root, 'apps', 'api'),
    defaultBranch: 'develop',
  });
  assert.deepEqual(resolveSessionGitRoot(multi, { targetRepoId: 'web', writeAccess: 'write' }), {
    repoPath: path.resolve(root, 'apps', 'web'),
    defaultBranch: 'trunk',
  });
  assert.equal(resolveSessionGitRoot(multi, { targetRepoId: null, writeAccess: 'write' }), null);
  assert.equal(resolveSessionGitRoot(multi, { writeAccess: 'write' }), null);
  assert.equal(resolveSessionGitRoot(multi, { targetRepoId: 'missing', writeAccess: 'write' }), null);
  assert.equal(resolveSessionGitRoot(multi, { targetRepoId: 'escaped', writeAccess: 'write' }), null);
  assert.equal(resolveSessionGitRoot(multi, { targetRepoId: 'api', writeAccess: 'readonly' }), null);
  assert.deepEqual(resolveSessionGitRoot(multi, { repoId: 'api', permissionLevel: 'full-auto' }), {
    repoPath: path.resolve(root, 'apps', 'api'),
    defaultBranch: 'develop',
  });
  assert.equal(resolveSessionGitRoot(multi, { repoId: 'api', permissionLevel: 'read-only' }), null);
});

test('resolveShadowGitDir sanitizes ids and assertShadowDirOutsideWorkspace enforces containment', () => {
  const root = makeTempRoot();
  const shadowRoot = path.join(root, 'shadow-root');
  const workspacePath = path.join(root, 'workspace');
  fs.mkdirSync(workspacePath, { recursive: true });

  const first = resolveShadowGitDir(shadowRoot, 'proj/../../evil:id?');
  assert.equal(path.dirname(first), path.resolve(shadowRoot));
  assert.equal(path.basename(first), path.basename(first).replace(/[^a-zA-Z0-9._-]/g, ''));
  assert.equal(path.basename(first).includes('..'), false);
  assert.equal(resolveShadowGitDir(shadowRoot, 'proj/../../evil:id?'), first);

  const slashId = resolveShadowGitDir(shadowRoot, 'a/b');
  const dashId = resolveShadowGitDir(shadowRoot, 'a-b');
  assert.notEqual(slashId, dashId);

  const emptyId = resolveShadowGitDir(shadowRoot, '');
  assert.match(path.basename(emptyId), /^project-[0-9a-f]{8}$/);

  const unicodeId = resolveShadowGitDir(shadowRoot, '项目 1/2\\3');
  assert.match(path.basename(unicodeId), /^[a-zA-Z0-9._-]+$/);
  assert.equal(path.basename(unicodeId).includes('..'), false);

  assert.doesNotThrow(() => assertShadowDirOutsideWorkspace(first, workspacePath));
  assert.doesNotThrow(() =>
    assertShadowDirOutsideWorkspace(path.join(root, 'sibling-shadow'), workspacePath),
  );
  assert.throws(
    () => assertShadowDirOutsideWorkspace(path.join(workspacePath, '.shadow'), workspacePath),
    /影子 Git 目录不得位于用户工作区内部/,
  );
  assert.throws(
    () => assertShadowDirOutsideWorkspace(workspacePath, workspacePath),
    /影子 Git 目录不得位于用户工作区内部/,
  );

  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside, { recursive: true });
  const linkPath = path.join(outside, 'link-to-workspace');
  let linked = false;
  try {
    fs.symlinkSync(workspacePath, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    linked = true;
  } catch {
    linked = false;
  }
  if (linked) {
    assert.throws(
      () => assertShadowDirOutsideWorkspace(path.join(linkPath, 'shadow'), workspacePath),
      /影子 Git 目录的真实路径不得位于用户工作区内部/,
    );
  }
});

test('NoGitShadowManager captures baseline, diffs changes, and rolls back without creating .git', async () => {
  const root = makeTempRoot();
  const workspacePath = path.join(root, 'workspace');
  const shadowGitRoot = path.join(root, 'shadow-root');
  fs.mkdirSync(path.join(workspacePath, 'nested'), { recursive: true });
  fs.mkdirSync(shadowGitRoot, { recursive: true });
  fs.writeFileSync(path.join(workspacePath, 'keep.txt'), 'keep\n');
  fs.writeFileSync(path.join(workspacePath, 'modify.txt'), 'line1\nline2\n');
  fs.writeFileSync(path.join(workspacePath, 'delete.txt'), 'delete me\n');
  fs.writeFileSync(path.join(workspacePath, 'nested', 'deep.txt'), 'deep\n');

  const manager = new NoGitShadowManager({ shadowGitRoot });
  const project = { id: 'proj/no-git:1', repoPath: workspacePath, shadowGitDir: null };
  const prepared = await manager.prepareBaseline(project, 'sess-1');

  assert.equal(prepared.shadowGitDir, resolveShadowGitDir(shadowGitRoot, project.id));
  assert.equal(prepared.changedShadowDir, true);
  assert.match(prepared.baselineRef, /^[0-9a-f]{40,64}$/);
  assert.equal(manager.getBaseline('sess-1'), prepared.baselineRef);
  assert.equal(manager.getBaseline('unknown-session'), null);
  assert.equal(fs.existsSync(path.join(workspacePath, '.git')), false);
  assert.equal(fs.existsSync(path.join(workspacePath, '.gitignore')), false);
  assert.equal(fs.existsSync(prepared.shadowGitDir), true);
  assert.doesNotThrow(() => assertShadowDirOutsideWorkspace(prepared.shadowGitDir, workspacePath));

  assert.deepEqual(await manager.computeSessionDiff(project, 'sess-1'), []);
  assert.deepEqual(
    await manager.computeSessionDiff(
      { ...project, shadowGitDir: path.join(root, 'missing-shadow') },
      'sess-1',
    ),
    [],
  );

  fs.writeFileSync(path.join(workspacePath, 'modify.txt'), 'line1\nline2 changed\nline3\n');
  fs.writeFileSync(path.join(workspacePath, 'added.txt'), 'brand new\n');
  fs.rmSync(path.join(workspacePath, 'delete.txt'));
  fs.writeFileSync(path.join(workspacePath, 'nested', 'deep.txt'), 'deep changed\n');

  const projectWithShadow = { ...project, shadowGitDir: prepared.shadowGitDir };
  const diff = await manager.computeSessionDiff(projectWithShadow, 'sess-1');
  const byFile = new Map(diff.map((entry) => [entry.file, entry]));
  assert.equal(byFile.size, 4);

  const modified = byFile.get('modify.txt');
  assert.ok(modified);
  assert.equal(modified.kind, 'M');
  assert.equal(modified.add, 2);
  assert.equal(modified.del, 1);
  assert.ok(modified.lines.some((line) => line.type === 'add' && line.content === '+line2 changed'));
  assert.ok(modified.lines.some((line) => line.type === 'del' && line.content === '-line2'));

  const added = byFile.get('added.txt');
  assert.ok(added);
  assert.equal(added.kind, 'A');
  assert.equal(added.add, 1);
  assert.equal(added.del, 0);

  const deleted = byFile.get('delete.txt');
  assert.ok(deleted);
  assert.equal(deleted.kind, 'D');
  assert.equal(deleted.add, 0);
  assert.equal(deleted.del, 1);

  const deep = byFile.get('nested/deep.txt');
  assert.ok(deep);
  assert.equal(deep.kind, 'M');

  const defaultBaselineDiff = await manager.computeSessionDiff(projectWithShadow, 'unprepared-session');
  assert.equal(defaultBaselineDiff.length, 4);

  const rollback = await manager.rollbackSession(projectWithShadow, 'sess-1');
  assert.deepEqual(rollback, { ok: true, baselineRef: prepared.baselineRef });
  assert.equal(fs.readFileSync(path.join(workspacePath, 'modify.txt'), 'utf8'), 'line1\nline2\n');
  assert.equal(fs.readFileSync(path.join(workspacePath, 'delete.txt'), 'utf8'), 'delete me\n');
  assert.equal(fs.readFileSync(path.join(workspacePath, 'nested', 'deep.txt'), 'utf8'), 'deep\n');
  assert.equal(fs.readFileSync(path.join(workspacePath, 'keep.txt'), 'utf8'), 'keep\n');
  assert.equal(fs.existsSync(path.join(workspacePath, 'added.txt')), false);
  assert.equal(fs.existsSync(path.join(workspacePath, '.git')), false);
  assert.equal(fs.existsSync(path.join(workspacePath, '.gitignore')), false);

  const gitEntries: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const absPath = path.join(dir, entry.name);
      if (entry.name === '.git') gitEntries.push(absPath);
      if (entry.isDirectory()) walk(absPath);
    }
  };
  walk(workspacePath);
  assert.deepEqual(gitEntries, []);

  assert.deepEqual(await manager.computeSessionDiff(projectWithShadow, 'sess-1'), []);
});

test('NoGitShadowManager uses configured shadow dir and reports missing state clearly', async () => {
  const root = makeTempRoot();
  const workspacePath = path.join(root, 'workspace');
  const configuredShadowDir = path.join(root, 'configured-shadow');
  fs.mkdirSync(workspacePath, { recursive: true });
  fs.writeFileSync(path.join(workspacePath, 'a.txt'), 'a\n');

  const manager = new NoGitShadowManager({ shadowGitRoot: path.join(root, 'unused-shadow-root') });
  const project = {
    id: 'proj-2',
    repoPath: workspacePath,
    shadowGitDir: configuredShadowDir,
  };
  const prepared = await manager.prepareBaseline(project, 'sess-2');
  assert.equal(prepared.shadowGitDir, path.resolve(configuredShadowDir));
  assert.equal(prepared.changedShadowDir, false);
  assert.equal(fs.existsSync(path.join(workspacePath, '.git')), false);

  await assert.rejects(
    () => manager.rollbackSession({ ...project, shadowGitDir: null }, 'sess-2'),
    /缺少影子 Git 目录/,
  );
  await assert.rejects(
    () => manager.rollbackSession({ ...project, shadowGitDir: path.join(root, 'no-such-shadow') }, 'sess-2'),
    /影子 Git 目录不存在/,
  );
  await assert.rejects(
    () => manager.rollbackSession(project, 'missing-session'),
    /未找到会话 missing-session 的影子 Git 基线/,
  );
  await assert.rejects(
    () =>
      manager.prepareBaseline(
        { ...project, shadowGitDir: path.join(workspacePath, 'inside-shadow') },
        'sess-3',
      ),
    /影子 Git 目录不得位于用户工作区内部/,
  );
});

test('syncWorkspaceToRemote forwards trimmed repoKey only when provided', async () => {
  const workspace = makeTempRoot();
  fs.writeFileSync(path.join(workspace, 'a.txt'), 'a\n');
  const bodies: Array<Record<string, unknown>> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      bodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ cwd: '/remote/cwd', branch: 'sa/test', mode: 'snapshot' }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const endpoint = `http://127.0.0.1:${address.port}`;
  try {
    await syncWorkspaceToRemote(endpoint, null, 'proj-1', workspace, 'main', 'sess-1');
    await syncWorkspaceToRemote(endpoint, null, 'proj-1', workspace, 'main', 'sess-1', '  api  ');
    await syncWorkspaceToRemote(endpoint, null, 'proj-1', workspace, 'main', 'sess-1', '   ');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  assert.equal(bodies.length, 3);
  assert.equal(Object.prototype.hasOwnProperty.call(bodies[0], 'repoKey'), false);
  assert.equal(bodies[1]?.repoKey, 'api');
  assert.equal(Object.prototype.hasOwnProperty.call(bodies[2], 'repoKey'), false);
});
