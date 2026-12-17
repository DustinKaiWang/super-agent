import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';

import { packageLocalProjectForSync } from '../../server/src/remote-node-client.ts';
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

async function initGoalSyncRepo(repoDir, initialBranch) {
  fs.mkdirSync(repoDir, { recursive: true });
  await execFileAsync('git', ['init', repoDir], { windowsHide: true });
  await git(repoDir, ['config', 'user.name', 'Test']);
  await git(repoDir, ['config', 'user.email', 'test@example.com']);
  await git(repoDir, ['config', 'commit.gpgsign', 'false']);
  await git(repoDir, ['config', 'core.autocrlf', 'false']);
  fs.writeFileSync(path.join(repoDir, 'README.md'), 'base\n');
  await git(repoDir, ['add', '.']);
  await git(repoDir, ['commit', '-m', 'base']);
  await git(repoDir, ['branch', '-M', initialBranch]);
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

test('syncIn strictly checks out the sa/goal-* bundle ref and never falls back to HEAD when it is missing', async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-sync-goal-'));
  const sourceRepo = path.join(rootDir, 'source');
  const workRoot = path.join(rootDir, 'work');
  const bundlePath = path.join(rootDir, 'goal.bundle');
  const missingBundlePath = path.join(rootDir, 'missing-goal.bundle');

  t.after(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  await initGoalSyncRepo(sourceRepo, 'dev');
  await git(sourceRepo, ['checkout', '-b', 'sa/goal-test-1']);
  fs.writeFileSync(path.join(sourceRepo, 'goal-only.txt'), 'goal-only\n');
  await git(sourceRepo, ['add', 'goal-only.txt']);
  await git(sourceRepo, ['commit', '-m', 'goal-only change']);
  const goalSha = await gitOutput(sourceRepo, ['rev-parse', 'HEAD']);
  await git(sourceRepo, ['checkout', 'dev']);

  const payload = await packageLocalProjectForSync(sourceRepo, 'sa/goal-test-1', 'goal-op');
  assert.equal(payload.mode, 'git-bundle');
  assert.ok(payload.bundleBase64);
  fs.writeFileSync(bundlePath, Buffer.from(payload.bundleBase64, 'base64'));
  const heads = await gitOutput(sourceRepo, ['bundle', 'list-heads', bundlePath]);
  assert.match(heads, /refs\/heads\/sa\/goal-test-1/);
  assert.match(heads, /^[0-9a-f]+\s+HEAD\r?$/im);
  assert.equal(await gitOutput(sourceRepo, ['rev-parse', '--abbrev-ref', 'HEAD']), 'dev');

  const sync = new WorkspaceSyncManager();
  const meta = await sync.syncIn(workRoot, 'project', {
    sessionId: 'goal-op',
    mode: 'git-bundle',
    baseBranch: 'sa/goal-test-1',
    bundleBase64: payload.bundleBase64,
  });
  assert.equal(meta.baseBranch, 'sa/goal-test-1');
  assert.equal(await gitOutput(meta.worktreePath, ['rev-parse', 'HEAD']), goalSha);
  assert.equal(fs.readFileSync(path.join(meta.worktreePath, 'goal-only.txt'), 'utf8').trim(), 'goal-only');
  assert.equal(await gitOutput(sourceRepo, ['rev-parse', '--abbrev-ref', 'HEAD']), 'dev');

  await git(sourceRepo, ['checkout', 'sa/goal-test-1']);
  fs.writeFileSync(path.join(sourceRepo, 'goal-second.txt'), 'goal-second\n');
  await git(sourceRepo, ['add', 'goal-second.txt']);
  await git(sourceRepo, ['commit', '-m', 'goal second change']);
  const secondGoalSha = await gitOutput(sourceRepo, ['rev-parse', 'HEAD']);
  await git(sourceRepo, ['checkout', 'dev']);
  const secondPayload = await packageLocalProjectForSync(sourceRepo, 'sa/goal-test-1', 'goal-op-2');
  assert.ok(secondPayload.bundleBase64);
  const secondMeta = await sync.syncIn(workRoot, 'project', {
    sessionId: 'goal-op-2',
    mode: 'git-bundle',
    baseBranch: 'sa/goal-test-1',
    bundleBase64: secondPayload.bundleBase64,
  });
  assert.equal(await gitOutput(secondMeta.worktreePath, ['rev-parse', 'HEAD']), secondGoalSha);
  assert.equal(
    fs.readFileSync(path.join(secondMeta.worktreePath, 'goal-second.txt'), 'utf8').trim(),
    'goal-second',
  );

  await git(sourceRepo, ['bundle', 'create', missingBundlePath, 'HEAD']);
  const missingBase64 = fs.readFileSync(missingBundlePath).toString('base64');
  await assert.rejects(
    () =>
      sync.syncIn(workRoot, 'project', {
        sessionId: 'goal-op-missing',
        mode: 'git-bundle',
        baseBranch: 'sa/goal-missing',
        bundleBase64: missingBase64,
      }),
    /sa\/goal-missing|严格同步失败/,
  );

  await assert.rejects(
    () => packageLocalProjectForSync(sourceRepo, 'sa/goal-missing', 'goal-op'),
    /sa\/goal-missing|不存在/,
  );

  const freshSync = new WorkspaceSyncManager();
  await assert.rejects(
    () =>
      freshSync.syncIn(path.join(rootDir, 'fresh-work'), 'project', {
        sessionId: 'goal-fresh-missing',
        mode: 'git-bundle',
        baseBranch: 'sa/goal-missing',
        bundleBase64: missingBase64,
      }),
    /sa\/goal-missing|严格同步失败/,
  );
});
