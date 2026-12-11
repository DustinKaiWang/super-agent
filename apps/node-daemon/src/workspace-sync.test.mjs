import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';

import { WorkspaceSyncManager } from './workspace-sync.ts';

const execFileAsync = promisify(execFile);

async function git(cwd, args) {
  await execFileAsync('git', args, { cwd, windowsHide: true });
}

async function gitOutput(cwd, args) {
  const { stdout } = await execFileAsync('git', args, { cwd, windowsHide: true });
  return stdout.replace(/(?:\r?\n)+$/, '');
}

async function createBundle(worktreePath, bundlePath) {
  await git(worktreePath, ['bundle', 'create', bundlePath, 'HEAD', 'refs/heads/main']);
  const bundle = fs.readFileSync(bundlePath);
  fs.rmSync(bundlePath, { force: true });
  return bundle.toString('base64');
}

test('syncIn force-updates a rewritten base branch', async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-sync-'));
  const sourceDir = path.join(rootDir, 'source');
  const workRoot = path.join(rootDir, 'work');
  const firstBundle = path.join(rootDir, 'first.bundle');
  const secondBundle = path.join(rootDir, 'second.bundle');

  t.after(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  await execFileAsync('git', ['init', '--initial-branch=main', sourceDir], { windowsHide: true });
  await git(sourceDir, ['config', 'user.name', 'Test']);
  await git(sourceDir, ['config', 'user.email', 'test@example.com']);

  fs.writeFileSync(path.join(sourceDir, 'file.txt'), 'A');
  await git(sourceDir, ['add', 'file.txt']);
  await git(sourceDir, ['commit', '-m', 'base']);

  fs.writeFileSync(path.join(sourceDir, 'file.txt'), 'B');
  await git(sourceDir, ['add', 'file.txt']);
  await git(sourceDir, ['commit', '-m', 'divergent B']);
  const firstBundleData = await createBundle(sourceDir, firstBundle);

  await git(sourceDir, ['reset', '--hard', 'HEAD~1']);
  fs.writeFileSync(path.join(sourceDir, 'file.txt'), 'C');
  await git(sourceDir, ['add', 'file.txt']);
  await git(sourceDir, ['commit', '-m', 'divergent C']);
  const secondBundleData = await createBundle(sourceDir, secondBundle);

  const sync = new WorkspaceSyncManager();
  await sync.syncIn(workRoot, 'project', {
    sessionId: 'first',
    mode: 'git-bundle',
    baseBranch: 'main',
    bundleBase64: firstBundleData,
  });

  const secondMeta = await sync.syncIn(workRoot, 'project', {
    sessionId: 'second',
    mode: 'git-bundle',
    baseBranch: 'main',
    bundleBase64: secondBundleData,
  });

  assert.equal(await gitOutput(secondMeta.worktreePath, ['rev-parse', 'HEAD']), await gitOutput(sourceDir, ['rev-parse', 'HEAD']));
  assert.equal(fs.readFileSync(path.join(secondMeta.worktreePath, 'file.txt'), 'utf8'), 'C');
});
