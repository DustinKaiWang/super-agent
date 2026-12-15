import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { exportAndMergeRemoteChanges, resolveSafeRepoChildFile } from '../src/remote-node-client.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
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
