import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';

import { packageLocalProjectForSync } from '../../server/src/remote-node-client.ts';
import { buildSyncGitArgs, WorkspaceSyncManager } from './workspace-sync.ts';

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

async function initRepoWithFile(repoDir, fileName, content) {
  fs.mkdirSync(repoDir, { recursive: true });
  await execFileAsync('git', ['init', '--initial-branch=main', repoDir], { windowsHide: true });
  await git(repoDir, ['config', 'user.name', 'Test']);
  await git(repoDir, ['config', 'user.email', 'test@example.com']);
  await git(repoDir, ['config', 'commit.gpgsign', 'false']);
  await git(repoDir, ['config', 'core.autocrlf', 'false']);
  fs.writeFileSync(path.join(repoDir, fileName), content);
  await git(repoDir, ['add', '.']);
  await git(repoDir, ['commit', '-m', 'init']);
}

test('buildSyncGitArgs injects core.longpaths=true on win32 without mutating args', () => {
  const args = ['clone', 'source.bundle', 'repo'];
  assert.deepEqual(buildSyncGitArgs(args, 'win32'), ['-c', 'core.longpaths=true', 'clone', 'source.bundle', 'repo']);
  assert.deepEqual(args, ['clone', 'source.bundle', 'repo']);
});

test('buildSyncGitArgs passes through non-Windows platforms as a fresh array', () => {
  const args = ['status', '--porcelain'];
  const linuxArgs = buildSyncGitArgs(args, 'linux');
  assert.deepEqual(linuxArgs, args);
  assert.notEqual(linuxArgs, args);
  assert.deepEqual(buildSyncGitArgs(args, 'darwin'), args);
});

test('buildSyncGitArgs does not duplicate core.longpaths when already present', () => {
  const args = ['-c', 'core.longpaths=false', 'status'];
  assert.deepEqual(buildSyncGitArgs(args, 'win32'), args);
});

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

test('syncIn isolates different repoKeys under the same projectId', async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-sync-multi-'));
  const workRoot = path.join(rootDir, 'work');
  const apiRepo = path.join(rootDir, 'api');
  const webRepo = path.join(rootDir, 'web');

  t.after(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  await initRepoWithFile(apiRepo, 'api.txt', 'api v1\n');
  await initRepoWithFile(webRepo, 'web.txt', 'web v1\n');
  const apiBundle = await createBundle(apiRepo, path.join(rootDir, 'api.bundle'));
  const webBundle = await createBundle(webRepo, path.join(rootDir, 'web.bundle'));

  const sync = new WorkspaceSyncManager();
  const apiMeta = await sync.syncIn(workRoot, 'shared-project', {
    sessionId: 'api-session',
    mode: 'git-bundle',
    baseBranch: 'main',
    repoKey: 'apps_api',
    bundleBase64: apiBundle,
  });
  const webMeta = await sync.syncIn(workRoot, 'shared-project', {
    sessionId: 'web-session',
    mode: 'git-bundle',
    baseBranch: 'main',
    repoKey: 'apps_web',
    bundleBase64: webBundle,
  });

  const reposRoot = path.join(workRoot, 'repos');
  assert.equal(apiMeta.repoKey, 'apps_api');
  assert.equal(webMeta.repoKey, 'apps_web');
  assert.notEqual(apiMeta.repoDir, webMeta.repoDir);
  assert.notEqual(apiMeta.worktreePath, webMeta.worktreePath);
  assert.equal(path.dirname(apiMeta.repoDir), reposRoot);
  assert.equal(path.dirname(webMeta.repoDir), reposRoot);
  assert.ok(path.basename(apiMeta.repoDir).startsWith('shared-project__apps_api-'));
  assert.ok(path.basename(webMeta.repoDir).startsWith('shared-project__apps_web-'));
  assert.ok(fs.existsSync(path.join(apiMeta.repoDir, '.git')));
  assert.ok(fs.existsSync(path.join(webMeta.repoDir, '.git')));
  assert.ok(!fs.existsSync(path.join(apiMeta.worktreePath, 'web.txt')));
  assert.ok(!fs.existsSync(path.join(webMeta.worktreePath, 'api.txt')));
  assert.equal(
    fs.readFileSync(path.join(apiMeta.worktreePath, 'api.txt'), 'utf8').replace(/\r\n/g, '\n'),
    'api v1\n',
  );
  assert.equal(
    fs.readFileSync(path.join(webMeta.worktreePath, 'web.txt'), 'utf8').replace(/\r\n/g, '\n'),
    'web v1\n',
  );

  fs.writeFileSync(path.join(apiMeta.worktreePath, 'api.txt'), 'api v2\n');
  fs.writeFileSync(path.join(webMeta.worktreePath, 'web.txt'), 'web v2\n');
  const apiDiff = await sync.computeSessionDiff('api-session');
  const webDiff = await sync.computeSessionDiff('web-session');
  assert.deepEqual(apiDiff.map((d) => d.file), ['api.txt']);
  assert.deepEqual(webDiff.map((d) => d.file), ['web.txt']);
});

test('syncIn keeps the legacy repos/<safeProj> layout when repoKey is omitted or empty', async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-sync-legacy-'));
  const workRoot = path.join(rootDir, 'work');
  const sourceRepo = path.join(rootDir, 'source');

  t.after(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  await initRepoWithFile(sourceRepo, 'file.txt', 'legacy\n');
  const bundle = await createBundle(sourceRepo, path.join(rootDir, 'legacy.bundle'));
  const sync = new WorkspaceSyncManager();

  const omittedMeta = await sync.syncIn(workRoot, 'legacy/one', {
    sessionId: 'legacy-omitted',
    mode: 'git-bundle',
    baseBranch: 'main',
    bundleBase64: bundle,
  });
  assert.equal(omittedMeta.repoKey, undefined);
  assert.equal(omittedMeta.repoDir, path.join(workRoot, 'repos', 'legacy_one'));

  const emptyMeta = await sync.syncIn(workRoot, 'legacy/two', {
    sessionId: 'legacy-empty',
    mode: 'git-bundle',
    baseBranch: 'main',
    repoKey: '   ',
    bundleBase64: bundle,
  });
  assert.equal(emptyMeta.repoKey, undefined);
  assert.equal(emptyMeta.repoDir, path.join(workRoot, 'repos', 'legacy_two'));
});

test('syncIn sanitizes malicious repoKey and keeps repoDir under reposRoot', async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-sync-evil-'));
  const workRoot = path.join(rootDir, 'work');
  const sourceRepo = path.join(rootDir, 'source');

  t.after(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  await initRepoWithFile(sourceRepo, 'file.txt', 'safe\n');
  const bundle = await createBundle(sourceRepo, path.join(rootDir, 'evil.bundle'));
  const sync = new WorkspaceSyncManager();

  const meta = await sync.syncIn(workRoot, 'project', {
    sessionId: 'evil-session',
    mode: 'git-bundle',
    baseBranch: 'main',
    repoKey: '../../etc/passwd',
    bundleBase64: bundle,
  });

  const reposRoot = path.resolve(workRoot, 'repos');
  const resolvedRepoDir = path.resolve(meta.repoDir);
  assert.ok(resolvedRepoDir.startsWith(reposRoot + path.sep), `${resolvedRepoDir} must be under ${reposRoot}`);
  assert.equal(path.dirname(resolvedRepoDir), reposRoot);
  const safeSegment = path.basename(resolvedRepoDir);
  assert.ok(safeSegment.startsWith('project__'));
  assert.ok(!safeSegment.includes('..'));
  assert.ok(!safeSegment.includes('/'));
  assert.ok(!safeSegment.includes('\\'));
  assert.ok(!safeSegment.includes('\0'));
  assert.ok(fs.existsSync(path.join(meta.repoDir, '.git')));
});

test('syncIn with repoKey uses a flat sibling instead of nesting inside an existing single-git repo', async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-sync-flat-'));
  const workRoot = path.join(rootDir, 'work');
  const singleRepo = path.join(rootDir, 'single');
  const subRepo = path.join(rootDir, 'sub');

  t.after(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  await initRepoWithFile(singleRepo, 'root.txt', 'root\n');
  await initRepoWithFile(subRepo, 'sub.txt', 'sub\n');
  const singleBundle = await createBundle(singleRepo, path.join(rootDir, 'single.bundle'));
  const subBundle = await createBundle(subRepo, path.join(rootDir, 'sub.bundle'));
  const sync = new WorkspaceSyncManager();

  const singleMeta = await sync.syncIn(workRoot, 'shared', {
    sessionId: 'single-session',
    mode: 'git-bundle',
    baseBranch: 'main',
    bundleBase64: singleBundle,
  });
  assert.equal(singleMeta.repoDir, path.join(workRoot, 'repos', 'shared'));
  assert.ok(fs.existsSync(path.join(singleMeta.repoDir, '.git')));

  const multiMeta = await sync.syncIn(workRoot, 'shared', {
    sessionId: 'multi-session',
    mode: 'git-bundle',
    baseBranch: 'main',
    repoKey: 'apps/web',
    bundleBase64: subBundle,
  });
  assert.equal(path.dirname(multiMeta.repoDir), path.dirname(singleMeta.repoDir));
  assert.ok(!path.resolve(multiMeta.repoDir).startsWith(path.resolve(singleMeta.repoDir) + path.sep));
  assert.ok(fs.existsSync(path.join(multiMeta.repoDir, '.git')));
  assert.ok(!fs.existsSync(path.join(singleMeta.repoDir, path.basename(multiMeta.repoDir))));
});

test('syncIn isolates snapshot workspaces by repoKey and records repoKey', async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-sync-snap-'));
  const workRoot = path.join(rootDir, 'work');

  t.after(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  const sync = new WorkspaceSyncManager();
  const file = Buffer.from('snapshot\n').toString('base64');
  const apiMeta = await sync.syncIn(workRoot, 'project', {
    sessionId: 'snap-api',
    mode: 'snapshot',
    repoKey: 'apps/api',
    files: [{ relPath: 'api.txt', contentBase64: file }],
  });
  const webMeta = await sync.syncIn(workRoot, 'project', {
    sessionId: 'snap-web',
    mode: 'snapshot',
    repoKey: 'apps/web',
    files: [{ relPath: 'web.txt', contentBase64: file }],
  });

  assert.equal(apiMeta.repoKey, 'apps/api');
  assert.equal(webMeta.repoKey, 'apps/web');
  assert.notEqual(apiMeta.repoDir, webMeta.repoDir);
  const snapshotsRoot = path.resolve(workRoot, 'snapshots');
  assert.ok(path.resolve(apiMeta.repoDir).startsWith(snapshotsRoot + path.sep));
  assert.ok(path.resolve(webMeta.repoDir).startsWith(snapshotsRoot + path.sep));
  assert.ok(path.basename(path.dirname(apiMeta.repoDir)).startsWith('project__apps-api-'));
  assert.ok(path.basename(path.dirname(webMeta.repoDir)).startsWith('project__apps-web-'));
  assert.equal(fs.readFileSync(path.join(apiMeta.worktreePath, 'api.txt'), 'utf8'), 'snapshot\n');
  assert.equal(fs.readFileSync(path.join(webMeta.worktreePath, 'web.txt'), 'utf8'), 'snapshot\n');
});
