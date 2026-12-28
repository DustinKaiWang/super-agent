import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  buildGitArgs,
  ensureGoalIntegrationWorktree,
  ensureWorktree,
  formatMergeFailure,
  isManagedOperatorBranch,
  mergeBranchIntoWorktree,
  removeGoalIntegrationWorktree,
  removeWorktree,
  removeWorktreeAndOptionalBranch,
  validateManagedWorktreePath,
} from './git.ts';

const IS_WINDOWS = process.platform === 'win32';
const IS_CASE_INSENSITIVE = IS_WINDOWS || process.platform === 'darwin';

function runGit(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function initRepo(repoDir) {
  fs.mkdirSync(repoDir, { recursive: true });
  runGit(repoDir, ['init']);
  runGit(repoDir, ['config', 'user.email', 'test@example.com']);
  runGit(repoDir, ['config', 'user.name', 'Test User']);
  runGit(repoDir, ['config', 'commit.gpgsign', 'false']);
  fs.writeFileSync(path.join(repoDir, 'README.md'), 'hello\n');
  runGit(repoDir, ['add', '.']);
  runGit(repoDir, ['commit', '-m', 'initial']);
  runGit(repoDir, ['branch', '-M', 'main']);
}

function addWorktree(repoDir, worktreePath, branch) {
  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
  runGit(repoDir, ['worktree', 'add', '-b', branch, worktreePath, 'HEAD']);
}

function branchExists(repoDir, branch) {
  try {
    runGit(repoDir, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

function toggleAsciiCase(value) {
  return [...value]
    .map((ch) => {
      if (ch >= 'a' && ch <= 'z') return ch.toUpperCase();
      if (ch >= 'A' && ch <= 'Z') return ch.toLowerCase();
      return ch;
    })
    .join('');
}

function createDirLink(target, link) {
  try {
    if (IS_WINDOWS) {
      try {
        execFileSync('cmd', ['/c', 'mklink', '/J', link, target], {
          windowsHide: true,
          stdio: 'ignore',
        });
        return true;
      } catch {
        fs.symlinkSync(target, link, 'junction');
        return true;
      }
    }
    fs.symlinkSync(target, link, 'dir');
    return true;
  } catch {
    return false;
  }
}

function shortWindowsPath(target, scratchDir) {
  if (!IS_WINDOWS) return target;
  try {
    const bat = path.join(scratchDir, `short-${Date.now()}-${Math.random().toString(16).slice(2)}.cmd`);
    fs.writeFileSync(bat, `@echo off\r\nfor %%I in ("${target}") do @echo %%~sI\r\n`);
    const out = execFileSync('cmd.exe', ['/c', bat], { encoding: 'utf8', windowsHide: true }).trim();
    return out || target;
  } catch {
    return target;
  }
}

function cleanupRoot(root) {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

/* ==================== command argument & merge diagnostics ==================== */

test('buildGitArgs injects core.longpaths=true only on win32 and without duplicates', () => {
  assert.deepEqual(buildGitArgs(['status', '--porcelain', '-uall'], 'win32'), [
    '-c',
    'core.longpaths=true',
    'status',
    '--porcelain',
    '-uall',
  ]);
  assert.deepEqual(buildGitArgs(['-c', 'core.longpaths=true', 'status'], 'win32'), [
    '-c',
    'core.longpaths=true',
    'status',
  ]);
  assert.deepEqual(buildGitArgs(['-c', 'core.longpaths=false', 'status'], 'win32'), [
    '-c',
    'core.longpaths=false',
    'status',
  ]);
  assert.deepEqual(buildGitArgs(['--config=core.longpaths=true', 'merge', 'dev'], 'win32'), [
    '--config=core.longpaths=true',
    'merge',
    'dev',
  ]);
  assert.deepEqual(buildGitArgs(['config', 'core.longpaths', 'true'], 'win32'), [
    'config',
    'core.longpaths',
    'true',
  ]);

  for (const platform of ['linux', 'darwin']) {
    const args = ['merge', '--no-ff', 'sa/op-test'];
    const built = buildGitArgs(args, platform);
    assert.deepEqual(built, args);
    assert.notEqual(built, args);
  }
});

test('formatMergeFailure keeps complete stderr and adds actionable hints for known blockers', () => {
  const conflict = Object.assign(new Error('Command failed'), {
    stderr: "CONFLICT (content): Merge conflict in apps/server/src/a.ts\nAutomatic merge failed\n",
  });
  const conflictMessage = formatMergeFailure('sa/op-conflict', 'main', conflict);
  assert.match(conflictMessage, /合并分支 sa\/op-conflict 到 main 失败: CONFLICT \(content\)/);
  assert.doesNotMatch(conflictMessage, /提示：/);

  const untrackedNodeModules = Object.assign(new Error('Command failed'), {
    stderr:
      'error: The following untracked working tree files would be overwritten by merge:\n\tnode_modules/pkg/index.js\nAborting\n',
  });
  const untrackedMessage = formatMergeFailure('sa/op-blocked', 'main', untrackedNodeModules);
  assert.match(untrackedMessage, /node_modules\/pkg\/index\.js/);
  assert.match(untrackedMessage, /清理残留的未跟踪目录/);
  assert.match(untrackedMessage, /重试/);

  const longPath = Object.assign(new Error('Command failed'), {
    stderr: 'error: unable to create file apps/server/src/deep/path.ts: Filename too long\n',
  });
  const longPathMessage = formatMergeFailure('sa/op-long', 'main', longPath);
  assert.match(longPathMessage, /Filename too long/);
  assert.match(longPathMessage, /core\.longpaths=true/);
  assert.match(longPathMessage, /LongPathsEnabled/);
});

/* ==================== branch validation ==================== */

test('isManagedOperatorBranch: whitelist sa/op-* and hardcode-protected branches', () => {
  for (const branch of [
    'sa/op-1',
    'sa/op-09-b0j-node-runtime-operator-cleanu',
    'sa/op-333-ecj-remote',
    'sa/op-a_b.c/d',
  ]) {
    assert.equal(isManagedOperatorBranch(branch), true, branch);
  }
  for (const branch of [
    '',
    'HEAD',
    'main',
    'master',
    'dev',
    '-f',
    'sa/op-',
    'sa/opx-spoof',
    'feature/x',
    'sa/op-a b',
    'sa/op-a;rm',
    'sa/op-a..b',
    'sa/op-a//b',
    'sa/op-a/',
    'sa/op-a.lock',
    'sa/op-a@{0}',
  ]) {
    assert.equal(isManagedOperatorBranch(branch), false, branch);
  }
});

/* ==================== validateManagedWorktreePath ==================== */

test('validateManagedWorktreePath: rejects empty, relative, root, equal, ancestor and root itself', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-git-validate-'));
  try {
    const repo = path.join(root, 'repo');
    const managed = path.join(root, 'managed');
    const nestedRepo = path.join(root, 'nested', 'repo');
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(managed, { recursive: true });
    fs.mkdirSync(nestedRepo, { recursive: true });
    const opts = { allowedWorktreeRoots: [managed] };

    assert.equal(validateManagedWorktreePath('', path.join(managed, 'x'), opts), false);
    assert.equal(validateManagedWorktreePath(repo, '', opts), false);
    assert.equal(validateManagedWorktreePath('relative/repo', path.join(managed, 'x'), opts), false);
    assert.equal(validateManagedWorktreePath(repo, 'managed/x', opts), false);
    assert.equal(validateManagedWorktreePath(repo, path.parse(repo).root, opts), false);
    assert.equal(validateManagedWorktreePath(repo, repo, opts), false);
    assert.equal(validateManagedWorktreePath(repo, repo + path.sep, opts), false);
    assert.equal(
      validateManagedWorktreePath(nestedRepo, path.join(root, 'nested'), { allowedWorktreeRoots: [root] }),
      false,
    );
    assert.equal(validateManagedWorktreePath(repo, root, { allowedWorktreeRoots: [root] }), false);
    assert.equal(validateManagedWorktreePath(repo, managed, opts), false);
    assert.equal(validateManagedWorktreePath(repo, managed + path.sep, opts), false);
    assert.equal(validateManagedWorktreePath(repo, path.join(managed, 'future-wt'), opts), true);
    assert.equal(
      validateManagedWorktreePath(repo, `${managed}${path.sep}sub${path.sep}..${path.sep}future-wt`, opts),
      false,
    );
    assert.equal(validateManagedWorktreePath(repo, path.join(root, 'outside', 'wt'), opts), false);
    assert.equal(
      validateManagedWorktreePath(repo, path.join(managed, 'future-wt'), { allowedWorktreeRoots: [] }),
      false,
    );
  } finally {
    cleanupRoot(root);
  }
});

test('validateManagedWorktreePath: accepts real worktree .git file and rejects main-repo .git directory', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-git-dotgit-'));
  try {
    const repo = path.join(root, 'repo');
    initRepo(repo);
    const managed = path.join(root, 'managed');
    fs.mkdirSync(managed, { recursive: true });
    const opts = { allowedWorktreeRoots: [managed] };

    const realWt = path.join(managed, 'op-real');
    addWorktree(repo, realWt, 'sa/op-real');
    assert.equal(fs.lstatSync(path.join(realWt, '.git')).isFile(), true);
    assert.equal(validateManagedWorktreePath(repo, realWt, opts), true);

    const mainLike = path.join(managed, 'main-like');
    fs.mkdirSync(path.join(mainLike, '.git'), { recursive: true });
    fs.writeFileSync(path.join(mainLike, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    assert.equal(validateManagedWorktreePath(repo, mainLike, opts), false);

    const pointerWt = path.join(managed, 'pointer-wt');
    fs.mkdirSync(pointerWt, { recursive: true });
    fs.writeFileSync(
      path.join(pointerWt, '.git'),
      `gitdir: ${path.join(repo, '.git', 'worktrees', 'pointer-wt')}\n`,
    );
    fs.writeFileSync(path.join(pointerWt, 'tracked.txt'), 'content\n');
    assert.equal(validateManagedWorktreePath(repo, pointerWt, opts), true);

    const badPointer = path.join(managed, 'bad-pointer');
    fs.mkdirSync(badPointer, { recursive: true });
    fs.writeFileSync(path.join(badPointer, '.git'), `gitdir: ${path.join(root, 'outside-gitdir')}\n`);
    fs.writeFileSync(path.join(badPointer, 'file.txt'), 'content\n');
    assert.equal(validateManagedWorktreePath(repo, badPointer, opts), false);

    const emptyResidual = path.join(managed, 'empty-residual');
    fs.mkdirSync(emptyResidual, { recursive: true });
    assert.equal(validateManagedWorktreePath(repo, emptyResidual, opts), true);

    const nonEmptyResidual = path.join(managed, 'nonempty-residual');
    fs.mkdirSync(nonEmptyResidual, { recursive: true });
    fs.writeFileSync(path.join(nonEmptyResidual, 'leftover.txt'), 'x');
    assert.equal(validateManagedWorktreePath(repo, nonEmptyResidual, opts), false);
  } finally {
    cleanupRoot(root);
  }
});

test('validateManagedWorktreePath: rejects symlink/Junction target and aliased escape', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-git-link-'));
  try {
    const repo = path.join(root, 'repo');
    initRepo(repo);
    const managed = path.join(root, 'managed');
    const outside = path.join(root, 'outside');
    fs.mkdirSync(managed, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    const opts = { allowedWorktreeRoots: [managed] };

    const realWt = path.join(managed, 'real-wt');
    addWorktree(repo, realWt, 'sa/op-real');
    const outsideWt = path.join(outside, 'outside-wt');
    addWorktree(repo, outsideWt, 'sa/op-outside');

    const linkWt = path.join(managed, 'link-wt');
    assert.equal(createDirLink(realWt, linkWt), true);
    assert.equal(validateManagedWorktreePath(repo, linkWt, opts), false);

    const escapeLink = path.join(managed, 'escape-link');
    assert.equal(createDirLink(outside, escapeLink), true);
    assert.equal(validateManagedWorktreePath(repo, path.join(escapeLink, 'outside-wt'), opts), false);
  } finally {
    cleanupRoot(root);
  }
});

test('validateManagedWorktreePath: case-insensitive comparison on win32/darwin', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-git-case-'));
  try {
    const repo = path.join(root, 'RepoCase');
    initRepo(repo);
    const managed = path.join(root, 'ManagedCase');
    fs.mkdirSync(managed, { recursive: true });
    const wt = path.join(managed, 'WorktreeCase');
    addWorktree(repo, wt, 'sa/op-case');

    const altWt = path.join(root, toggleAsciiCase('ManagedCase'), toggleAsciiCase('WorktreeCase'));
    assert.equal(
      validateManagedWorktreePath(repo, altWt, { allowedWorktreeRoots: [managed] }),
      IS_CASE_INSENSITIVE,
    );

    const altRepo = path.join(root, toggleAsciiCase('RepoCase'));
    assert.equal(
      validateManagedWorktreePath(repo, altRepo, { allowedWorktreeRoots: [root] }),
      !IS_CASE_INSENSITIVE,
    );

    if (IS_WINDOWS) {
      const lowerDrive = altWt.replace(/^[A-Za-z]:/, (drive) => drive.toLowerCase());
      assert.equal(validateManagedWorktreePath(repo, lowerDrive, { allowedWorktreeRoots: [managed] }), true);
    }
  } finally {
    cleanupRoot(root);
  }
});

test('validateManagedWorktreePath: Windows namespace and 8.3 aliases cannot bypass containment', { skip: !IS_WINDOWS }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-git-win-'));
  try {
    const repo = path.join(root, 'repo');
    initRepo(repo);
    const managed = path.join(root, 'managed');
    fs.mkdirSync(managed, { recursive: true });
    const opts = { allowedWorktreeRoots: [managed] };
    const realWt = path.join(managed, 'policy-workspace-long-name');
    addWorktree(repo, realWt, 'sa/op-real');
    const outsideWt = path.join(root, 'outside-workspace-long-name');
    addWorktree(repo, outsideWt, 'sa/op-outside');

    assert.equal(validateManagedWorktreePath(repo, `\\\\?\\${realWt}`, opts), true);
    assert.equal(validateManagedWorktreePath(repo, `\\\\?\\${outsideWt}`, opts), false);

    const shortManaged = shortWindowsPath(managed, root);
    const shortWt = shortWindowsPath(realWt, root);
    const shortOutside = shortWindowsPath(outsideWt, root);
    assert.equal(validateManagedWorktreePath(repo, shortWt, { allowedWorktreeRoots: [shortManaged] }), true);
    assert.equal(validateManagedWorktreePath(repo, shortOutside, { allowedWorktreeRoots: [shortManaged] }), false);
  } finally {
    cleanupRoot(root);
  }
});

/* ==================== removeWorktree / removeWorktreeAndOptionalBranch ==================== */

test('removeWorktree: removes clean worktree but skips dirty and unsafe paths', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-git-remove-'));
  try {
    const repo = path.join(root, 'repo');
    initRepo(repo);
    const managed = path.join(root, 'managed');
    fs.mkdirSync(managed, { recursive: true });
    const opts = { allowedWorktreeRoots: [managed] };

    const cleanWt = path.join(managed, 'clean');
    addWorktree(repo, cleanWt, 'sa/op-clean');
    await removeWorktree(repo, cleanWt, opts);
    assert.equal(fs.existsSync(cleanWt), false);
    assert.equal(branchExists(repo, 'sa/op-clean'), true);

    const dirtyWt = path.join(managed, 'dirty');
    addWorktree(repo, dirtyWt, 'sa/op-dirty');
    fs.writeFileSync(path.join(dirtyWt, 'dirty.txt'), 'uncommitted\n');
    await removeWorktree(repo, dirtyWt, opts);
    assert.equal(fs.existsSync(path.join(dirtyWt, 'dirty.txt')), true);

    const outsideWt = path.join(root, 'outside-wt');
    addWorktree(repo, outsideWt, 'sa/op-outside');
    await removeWorktree(repo, outsideWt, opts);
    assert.equal(fs.existsSync(outsideWt), true);

    await removeWorktree(repo, repo, { allowedWorktreeRoots: [root] });
    assert.equal(fs.existsSync(path.join(repo, 'README.md')), true);
  } finally {
    cleanupRoot(root);
  }
});

test('removeWorktree: never recursively deletes a non-empty worktree when git remove fails', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-git-fallback-'));
  try {
    const repo = path.join(root, 'repo');
    initRepo(repo);
    const managed = path.join(root, 'managed');
    fs.mkdirSync(managed, { recursive: true });
    const opts = { allowedWorktreeRoots: [managed] };

    const lockedWt = path.join(managed, 'locked');
    addWorktree(repo, lockedWt, 'sa/op-locked');
    runGit(repo, ['worktree', 'lock', lockedWt]);

    await removeWorktree(repo, lockedWt, opts);
    assert.equal(fs.existsSync(lockedWt), true);
    assert.equal(fs.existsSync(path.join(lockedWt, 'README.md')), true);
    runGit(repo, ['worktree', 'unlock', lockedWt]);
  } finally {
    cleanupRoot(root);
  }
});

test('removeWorktreeAndOptionalBranch: removes merged sa/op branch, preserves dirty/protected branches and rejects unsafe paths', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-git-branch-'));
  try {
    const repo = path.join(root, 'repo');
    initRepo(repo);
    const managed = path.join(root, 'managed');
    fs.mkdirSync(managed, { recursive: true });
    const opts = { allowedWorktreeRoots: [managed] };

    const mergedWt = path.join(managed, 'merged');
    addWorktree(repo, mergedWt, 'sa/op-merged');
    const mergedResult = await removeWorktreeAndOptionalBranch(repo, mergedWt, 'sa/op-merged', opts);
    assert.deepEqual(mergedResult, { worktreeRemoved: true, branchRemoved: true });
    assert.equal(fs.existsSync(mergedWt), false);
    assert.equal(branchExists(repo, 'sa/op-merged'), false);

    const dirtyWt = path.join(managed, 'dirty');
    addWorktree(repo, dirtyWt, 'sa/op-dirty');
    fs.writeFileSync(path.join(dirtyWt, 'wip.txt'), 'wip\n');
    const dirtyResult = await removeWorktreeAndOptionalBranch(repo, dirtyWt, 'sa/op-dirty', opts);
    assert.deepEqual(dirtyResult, { worktreeRemoved: false, branchRemoved: false });
    assert.equal(fs.existsSync(dirtyWt), true);
    assert.equal(branchExists(repo, 'sa/op-dirty'), true);

    runGit(repo, ['branch', 'master', 'HEAD']);
    runGit(repo, ['branch', 'dev', 'HEAD']);
    const protectedWt = path.join(managed, 'protected');
    addWorktree(repo, protectedWt, 'sa/op-protected');
    for (const protectedBranch of ['main', 'master', 'dev', 'HEAD']) {
      const result = await removeWorktreeAndOptionalBranch(repo, protectedWt, protectedBranch, opts);
      assert.equal(result.branchRemoved, false, protectedBranch);
    }
    assert.equal(fs.existsSync(protectedWt), false);
    assert.equal(branchExists(repo, 'main'), true);
    assert.equal(branchExists(repo, 'master'), true);
    assert.equal(branchExists(repo, 'dev'), true);
    assert.equal(branchExists(repo, 'sa/op-protected'), true);

    runGit(repo, ['branch', 'sa/op-stale', 'HEAD']);
    const invalidResult = await removeWorktreeAndOptionalBranch(repo, repo, 'sa/op-stale', {
      allowedWorktreeRoots: [root],
    });
    assert.deepEqual(invalidResult, { worktreeRemoved: false, branchRemoved: false });
    assert.equal(branchExists(repo, 'sa/op-stale'), true);
  } finally {
    cleanupRoot(root);
  }
});

/* ==================== Goal integration worktrees ==================== */

test('ensureGoalIntegrationWorktree + mergeBranchIntoWorktree keeps the main checkout untouched and cleans up', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-git-goal-merge-'));
  try {
    const repo = path.join(root, 'repo');
    initRepo(repo);
    runGit(repo, ['checkout', '-b', 'dev']);
    const localDraftPath = path.join(repo, 'local-draft.txt');
    fs.writeFileSync(localDraftPath, 'local user draft\n');

    const op = await ensureWorktree({
      repoPath: repo,
      sessionId: 'op-goal-1',
      slug: 'operator change',
      baseBranch: 'dev',
      worktreesRoot: path.join(root, 'op-worktrees'),
    });
    fs.writeFileSync(path.join(op.worktreePath, 'operator-change.txt'), 'from operator\n');

    const goal = await ensureGoalIntegrationWorktree({
      repoPath: repo,
      worktreesDir: path.join(root, 'goal-worktrees'),
      goalId: 'Test_1',
      slug: 'release plan',
      baseBranch: 'dev',
    });
    assert.equal(goal.branch, 'sa/goal-test-1-release-plan');
    assert.equal(goal.worktreePath, path.join(root, 'goal-worktrees', 'goal-test-1'));
    assert.equal(runGit(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim(), 'dev');
    assert.equal(branchExists(repo, goal.branch), true);

    const reused = await ensureGoalIntegrationWorktree({
      repoPath: repo,
      worktreesDir: path.join(root, 'goal-worktrees'),
      goalId: 'Test_1',
      slug: 'release plan',
      baseBranch: 'dev',
    });
    assert.deepEqual(reused, goal);

    const merge = await mergeBranchIntoWorktree({
      repoPath: repo,
      targetWorktreePath: goal.worktreePath,
      targetBranch: goal.branch,
      sourceBranch: op.branch,
      sourceWorktreePath: op.worktreePath,
      commitMessage: 'merge operator into goal',
    });
    assert.equal(merge.merged, true, merge.error);
    assert.ok(merge.commitSha);
    assert.equal(
      fs.readFileSync(path.join(goal.worktreePath, 'operator-change.txt'), 'utf8').trim(),
      'from operator',
    );
    assert.equal(runGit(goal.worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']).trim(), goal.branch);

    const parents = runGit(goal.worktreePath, ['rev-list', '--parents', '-n', '1', 'HEAD']).trim().split(/\s+/);
    assert.equal(parents.length, 3);

    assert.equal(runGit(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim(), 'dev');
    assert.equal(fs.readFileSync(localDraftPath, 'utf8').trim(), 'local user draft');
    assert.equal(runGit(repo, ['status', '--porcelain', '-uall']).includes('local-draft.txt'), true);

    const conflictingOp = await ensureWorktree({
      repoPath: repo,
      sessionId: 'op-goal-conflict',
      slug: 'conflict',
      baseBranch: 'dev',
      worktreesRoot: path.join(root, 'op-worktrees'),
    });
    fs.writeFileSync(path.join(conflictingOp.worktreePath, 'operator-change.txt'), 'conflicting change\n');
    const conflicted = await mergeBranchIntoWorktree({
      repoPath: repo,
      targetWorktreePath: goal.worktreePath,
      targetBranch: goal.branch,
      sourceBranch: conflictingOp.branch,
      sourceWorktreePath: conflictingOp.worktreePath,
      commitMessage: 'merge conflicting operator into goal',
    });
    assert.equal(conflicted.merged, false);
    assert.match(conflicted.error ?? '', /合并分支|CONFLICT|冲突/i);
    assert.equal(runGit(goal.worktreePath, ['status', '--porcelain']).trim(), '');
    assert.throws(() => runGit(goal.worktreePath, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD']));

    const cleanup = await removeGoalIntegrationWorktree({
      repoPath: repo,
      worktreePath: goal.worktreePath,
      integrationBranch: goal.branch,
      deleteBranch: true,
    });
    assert.deepEqual(cleanup, { worktreeRemoved: true, branchRemoved: true });
    assert.equal(fs.existsSync(goal.worktreePath), false);
    assert.equal(branchExists(repo, goal.branch), false);
    assert.equal(branchExists(repo, 'dev'), true);
    assert.equal(runGit(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim(), 'dev');
  } finally {
    cleanupRoot(root);
  }
});

test('removeGoalIntegrationWorktree preserves non-goal branches; ensureWorktree strict mode rejects missing base', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-git-goal-strict-'));
  try {
    const repo = path.join(root, 'repo');
    initRepo(repo);
    runGit(repo, ['branch', 'dev']);

    const goal = await ensureGoalIntegrationWorktree({
      repoPath: repo,
      worktreesDir: path.join(root, 'goal-worktrees'),
      goalId: 'safe',
      slug: 'guard',
      baseBranch: 'dev',
    });
    assert.equal(branchExists(repo, goal.branch), true);

    const guarded = await removeGoalIntegrationWorktree({
      repoPath: repo,
      worktreePath: goal.worktreePath,
      integrationBranch: 'dev',
      deleteBranch: true,
    });
    assert.deepEqual(guarded, { worktreeRemoved: true, branchRemoved: false });
    assert.equal(fs.existsSync(goal.worktreePath), false);
    assert.equal(branchExists(repo, goal.branch), true);
    assert.equal(branchExists(repo, 'dev'), true);

    const unsafe = await removeGoalIntegrationWorktree({
      repoPath: repo,
      worktreePath: repo,
      integrationBranch: goal.branch,
      deleteBranch: true,
    });
    assert.deepEqual(unsafe, { worktreeRemoved: false, branchRemoved: false });
    assert.equal(branchExists(repo, goal.branch), true);
    assert.equal(fs.existsSync(path.join(repo, 'README.md')), true);

    await assert.rejects(
      () =>
        ensureWorktree({
          repoPath: repo,
          sessionId: 'op-strict',
          slug: 'missing-base',
          baseBranch: 'does-not-exist',
          worktreesRoot: path.join(root, 'strict-worktrees'),
          strictBaseBranch: true,
        }),
      /does-not-exist|基准分支/,
    );
    assert.equal(branchExists(repo, 'sa/op-strict-missing-base'), false);
  } finally {
    cleanupRoot(root);
  }
});
