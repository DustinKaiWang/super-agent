import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { ensureGoalIntegrationWorktree } from '@super-agent/node-runtime';
import {
  exportAndMergeRemoteChanges,
  packageLocalProjectForSync,
  parsePorcelainStatus,
  resolveSafeRepoChildFile,
} from '../src/remote-node-client.ts';

const execFileAsync = promisify(execFile);

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function runGit(cwd: string, args: string[]): Promise<void> {
  await execFileAsync('git', args, { cwd, windowsHide: true, maxBuffer: 25 * 1024 * 1024 });
}

async function gitOutput(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, windowsHide: true, maxBuffer: 25 * 1024 * 1024 });
  return stdout.trim();
}

async function initGitRepo(repoDir: string, initialBranch: string): Promise<void> {
  fs.mkdirSync(repoDir, { recursive: true });
  await execFileAsync('git', ['init', repoDir], { windowsHide: true });
  await runGit(repoDir, ['config', 'user.name', 'Test']);
  await runGit(repoDir, ['config', 'user.email', 'test@example.com']);
  await runGit(repoDir, ['config', 'commit.gpgsign', 'false']);
  await runGit(repoDir, ['config', 'core.autocrlf', 'false']);
  fs.writeFileSync(path.join(repoDir, 'README.md'), 'base\n');
  await runGit(repoDir, ['add', '.']);
  await runGit(repoDir, ['commit', '-m', 'base']);
  await runGit(repoDir, ['branch', '-M', initialBranch]);
}

function trySymlink(target: string, linkPath: string, type: 'file' | 'dir'): boolean {
  try {
    const linkType = process.platform === 'win32' && type === 'dir' ? 'junction' : type;
    fs.symlinkSync(target, linkPath, linkType);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EPERM' || code === 'EACCES' || code === 'ENOSYS') return false;
    throw err;
  }
}

async function startExportServer(payload: unknown): Promise<{ endpoint: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    req.resume();
    if (req.method === 'POST' && /\/api\/workspaces\/[^/]+\/export-changes$/.test(req.url ?? '')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('测试服务器未能监听端口');
  }
  return {
    endpoint: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('resolveSafeRepoChildFile rejects malformed, absolute, traversal, and .git paths', () => {
  const root = makeTempDir('sa-remote-safe-');
  try {
    const rejected: unknown[] = [
      '',
      '.',
      '..',
      '../outside.txt',
      'nested/../../outside.txt',
      './file.txt',
      'nested/./file.txt',
      'a//b.txt',
      'file.txt\0.png',
      'nested\\file.txt',
      '\\absolute\\file.txt',
      '/etc/passwd',
      path.resolve(root, 'abs.txt'),
      'C:\\Windows\\win.ini',
      'C:/Windows/win.ini',
      'C:relative.txt',
      '.git',
      '.git/config',
      '.git/HEAD',
      './.git/HEAD',
      'nested/.git/config',
      'nested/../.git/config',
      '.GIT/config',
      null,
      undefined,
      42,
    ];
    for (const relPath of rejected) {
      assert.equal(
        resolveSafeRepoChildFile(root, relPath),
        null,
        `expected ${JSON.stringify(relPath)} to be rejected`,
      );
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('resolveSafeRepoChildFile accepts regular files strictly inside the repo', () => {
  const root = makeTempDir('sa-remote-regular-');
  try {
    fs.writeFileSync(path.join(root, 'root.txt'), 'ok');
    fs.mkdirSync(path.join(root, 'nested'));
    fs.writeFileSync(path.join(root, 'nested', 'child.txt'), 'ok');

    assert.equal(resolveSafeRepoChildFile(root, 'root.txt'), path.resolve(root, 'root.txt'));
    assert.equal(resolveSafeRepoChildFile(root, 'nested/child.txt'), path.resolve(root, 'nested', 'child.txt'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('resolveSafeRepoChildFile rejects directories', () => {
  const root = makeTempDir('sa-remote-dir-');
  try {
    const folder = path.join(root, 'folder');
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'inside.txt'), 'x');
    assert.equal(resolveSafeRepoChildFile(root, 'folder'), null);
    assert.equal(resolveSafeRepoChildFile(root, 'folder/inside.txt'), path.join(folder, 'inside.txt'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('parsePorcelainStatus preserves leading status spaces and parses renames, quotes, and skips', () => {
  const parsed = parsePorcelainStatus(
    ' M apps/server/src/a.ts\n D packages/b.ts\nR  old.ts -> new.ts\n?? c.ts\n\n?? .super-agent-worktrees/ignored.ts\nR  "old name.ts" -> "new name.ts"',
  );
  assert.deepEqual(parsed, [
    { code: ' M', relPath: 'apps/server/src/a.ts' },
    { code: ' D', relPath: 'packages/b.ts' },
    { code: 'R ', relPath: 'new.ts' },
    { code: '??', relPath: 'c.ts' },
    { code: 'R ', relPath: 'new name.ts' },
  ]);
});

test('resolveSafeRepoChildFile rejects file symlinks including dangling links', (t) => {
  const root = makeTempDir('sa-remote-linkfile-');
  const outside = makeTempDir('sa-remote-linkfile-out-');
  try {
    const outsideFile = path.join(outside, 'secret.txt');
    fs.writeFileSync(outsideFile, 'secret');
    const link = path.join(root, 'link.txt');
    if (!trySymlink(outsideFile, link, 'file')) {
      t.skip('file symlinks are not supported on this platform');
      return;
    }
    assert.equal(resolveSafeRepoChildFile(root, 'link.txt'), null);
    assert.equal(fs.existsSync(outsideFile), true);

    const dangling = path.join(root, 'dangling.txt');
    if (trySymlink(path.join(outside, 'missing.txt'), dangling, 'file')) {
      assert.equal(resolveSafeRepoChildFile(root, 'dangling.txt'), null);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('resolveSafeRepoChildFile rejects symlinked parents escaping the repo or targeting .git', (t) => {
  const root = makeTempDir('sa-remote-linkdir-');
  const outside = makeTempDir('sa-remote-linkdir-out-');
  try {
    const outsideFile = path.join(outside, 'secret.txt');
    fs.writeFileSync(outsideFile, 'secret');
    const outsideLink = path.join(root, 'linked-outside');
    if (!trySymlink(outside, outsideLink, 'dir')) {
      t.skip('directory symlinks are not supported on this platform');
      return;
    }
    assert.equal(resolveSafeRepoChildFile(root, 'linked-outside/secret.txt'), null);
    assert.equal(fs.existsSync(outsideFile), true);

    const gitDir = path.join(root, '.git');
    fs.mkdirSync(gitDir);
    fs.writeFileSync(path.join(gitDir, 'config'), '[core]');
    const gitAlias = path.join(root, 'git-alias');
    if (trySymlink(gitDir, gitAlias, 'dir')) {
      assert.equal(resolveSafeRepoChildFile(root, 'git-alias/config'), null);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('exportAndMergeRemoteChanges deletes only validated regular files from deletedPaths', async () => {
  const root = makeTempDir('sa-remote-export-');
  const outside = makeTempDir('sa-remote-export-out-');
  const outsideFile = path.join(outside, 'secret.txt');
  fs.writeFileSync(outsideFile, 'secret');
  fs.writeFileSync(path.join(root, 'keep.txt'), 'remove me');
  fs.mkdirSync(path.join(root, 'nested'));
  fs.writeFileSync(path.join(root, 'nested', 'keep2.txt'), 'remove me');
  fs.mkdirSync(path.join(root, 'folder'));
  fs.writeFileSync(path.join(root, 'folder', 'inside.txt'), 'stay');
  fs.mkdirSync(path.join(root, '.git'));
  fs.writeFileSync(path.join(root, '.git', 'config'), '[core]');
  fs.writeFileSync(path.join(root, 'absolute-protected.txt'), 'stay');

  const fileLink = path.join(root, 'link-outside.txt');
  const hasFileLink = trySymlink(outsideFile, fileLink, 'file');
  const dirLink = path.join(root, 'linked-outside');
  const hasDirLink = trySymlink(outside, dirLink, 'dir');

  const deletedPaths = [
    'keep.txt',
    'nested/keep2.txt',
    'folder',
    '.git',
    '.git/config',
    '.git/HEAD',
    '',
    '.',
    '..',
    `../${path.basename(outside)}/secret.txt`,
    '/etc/passwd',
    path.resolve(root, 'absolute-protected.txt'),
    'C:\\Windows\\win.ini',
    'C:/Windows/win.ini',
    'bad\0path',
    'bad\\path',
    ...(hasFileLink ? ['link-outside.txt'] : []),
    ...(hasDirLink ? ['linked-outside/secret.txt'] : []),
  ];

  const server = await startExportServer({
    mode: 'snapshot',
    branch: 'main',
    changedFiles: [],
    deletedPaths,
  });
  try {
    const res = await exportAndMergeRemoteChanges({
      endpoint: server.endpoint,
      token: null,
      sessionId: 'session-remote-delete',
      localRepoPath: root,
      targetBranch: 'main',
      commitMessage: 'remote snapshot',
    });
    assert.equal(res.merged, true);

    assert.equal(fs.existsSync(path.join(root, 'keep.txt')), false);
    assert.equal(fs.existsSync(path.join(root, 'nested', 'keep2.txt')), false);
    assert.equal(fs.existsSync(path.join(root, 'folder', 'inside.txt')), true);
    assert.equal(fs.existsSync(path.join(root, '.git', 'config')), true);
    assert.equal(fs.existsSync(path.join(root, 'absolute-protected.txt')), true);
    assert.equal(fs.existsSync(outsideFile), true);
    if (hasFileLink) assert.equal(fs.lstatSync(fileLink).isSymbolicLink(), true);
    if (hasDirLink) assert.equal(fs.existsSync(path.join(dirLink, 'secret.txt')), true);
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('packageLocalProjectForSync bundles a Goal base branch alongside HEAD and rejects a missing Goal branch', async () => {
  const root = makeTempDir('sa-remote-goal-package-');
  try {
    const repo = path.join(root, 'repo');
    await initGitRepo(repo, 'dev');
    await runGit(repo, ['checkout', '-b', 'sa/goal-test-1']);
    fs.writeFileSync(path.join(repo, 'goal-only.txt'), 'goal-only\n');
    await runGit(repo, ['add', 'goal-only.txt']);
    await runGit(repo, ['commit', '-m', 'goal-only change']);
    await runGit(repo, ['checkout', 'dev']);

    const payload = await packageLocalProjectForSync(repo, 'sa/goal-test-1', 'goal-package');
    assert.equal(payload.mode, 'git-bundle');
    assert.equal(payload.baseBranch, 'sa/goal-test-1');
    assert.ok(payload.bundleBase64);

    const bundlePath = path.join(root, 'goal.bundle');
    fs.writeFileSync(bundlePath, Buffer.from(payload.bundleBase64, 'base64'));
    const heads = await gitOutput(repo, ['bundle', 'list-heads', bundlePath]);
    assert.match(heads, /refs\/heads\/sa\/goal-test-1/);
    assert.match(heads, /^[0-9a-f]+\s+HEAD\r?$/im);
    assert.equal(await gitOutput(repo, ['rev-parse', '--abbrev-ref', 'HEAD']), 'dev');

    await assert.rejects(
      () => packageLocalProjectForSync(repo, 'sa/goal-missing', 'goal-package'),
      /sa\/goal-missing|不存在/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('packageLocalProjectForSync preserves leading-space porcelain paths and tracks deletions', async () => {
  const root = makeTempDir('sa-remote-porcelain-');
  try {
    const repo = path.join(root, 'repo');
    await initGitRepo(repo, 'main');
    const trackedRel = 'apps/server/src/a.ts';
    const trackedAbs = path.join(repo, trackedRel);
    fs.mkdirSync(path.dirname(trackedAbs), { recursive: true });
    fs.writeFileSync(trackedAbs, 'base content\n');
    await runGit(repo, ['add', trackedRel]);
    await runGit(repo, ['commit', '-m', 'add tracked file']);

    fs.writeFileSync(trackedAbs, 'modified content\n');
    const porcelain = await execFileAsync('git', ['status', '--porcelain', '-uall'], { cwd: repo, windowsHide: true });
    assert.equal(porcelain.stdout, ` M ${trackedRel}\n`);

    const modified = await packageLocalProjectForSync(repo, 'main', 'porcelain-modified');
    assert.equal(modified.mode, 'git-bundle');
    assert.deepEqual(modified.deletedPaths, []);
    assert.deepEqual(
      modified.workingFiles?.map((file) => file.relPath),
      [trackedRel],
    );
    assert.equal(
      Buffer.from(modified.workingFiles![0].contentBase64, 'base64').toString('utf8'),
      'modified content\n',
    );

    fs.rmSync(trackedAbs);
    const deleted = await packageLocalProjectForSync(repo, 'main', 'porcelain-deleted');
    assert.equal(deleted.mode, 'git-bundle');
    assert.deepEqual(deleted.workingFiles, []);
    assert.deepEqual(deleted.deletedPaths, [trackedRel]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('exportAndMergeRemoteChanges merges into targetWorktreePath without switching the main checkout', async () => {
  const root = makeTempDir('sa-remote-goal-merge-');
  try {
    const repo = path.join(root, 'repo');
    const remoteClone = path.join(root, 'remote-clone');
    await initGitRepo(repo, 'dev');
    const goal = await ensureGoalIntegrationWorktree({
      repoPath: repo,
      worktreesDir: path.join(root, 'goal-worktrees'),
      goalId: 'remote',
      slug: 'merge',
      baseBranch: 'dev',
    });
    assert.equal(goal.branch, 'sa/goal-remote-merge');

    await execFileAsync('git', ['clone', repo, remoteClone], { windowsHide: true });
    await runGit(remoteClone, ['config', 'user.name', 'Remote']);
    await runGit(remoteClone, ['config', 'user.email', 'remote@example.com']);
    await runGit(remoteClone, ['config', 'commit.gpgsign', 'false']);
    await runGit(remoteClone, ['checkout', '-b', 'sa/op-remote']);
    fs.writeFileSync(path.join(remoteClone, 'remote-change.txt'), 'remote\n');
    await runGit(remoteClone, ['add', '.']);
    await runGit(remoteClone, ['commit', '-m', 'remote operator change']);

    const remoteBundle = path.join(root, 'remote.bundle');
    await runGit(remoteClone, ['bundle', 'create', remoteBundle, 'refs/heads/sa/op-remote']);
    const server = await startExportServer({
      mode: 'git-bundle',
      branch: 'sa/op-remote',
      baseBranch: 'dev',
      bundleBase64: fs.readFileSync(remoteBundle).toString('base64'),
    });
    try {
      const dirtyPath = path.join(repo, 'main-dirty.txt');
      fs.writeFileSync(dirtyPath, 'main work\n');
      const res = await exportAndMergeRemoteChanges({
        endpoint: server.endpoint,
        token: null,
        sessionId: 'remote-goal',
        localRepoPath: repo,
        targetBranch: goal.branch,
        targetWorktreePath: goal.worktreePath,
        commitMessage: 'merge remote goal operator',
      });
      assert.equal(res.merged, true, res.error);
      assert.equal(
        fs.readFileSync(path.join(goal.worktreePath, 'remote-change.txt'), 'utf8').trim(),
        'remote',
      );
      assert.equal(await gitOutput(repo, ['rev-parse', '--abbrev-ref', 'HEAD']), 'dev');
      assert.equal(fs.readFileSync(dirtyPath, 'utf8').trim(), 'main work');
      assert.equal(await gitOutput(goal.worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']), goal.branch);
    } finally {
      await server.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
