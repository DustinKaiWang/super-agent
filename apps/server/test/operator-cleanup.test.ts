import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  isManagedOperatorBranch,
  validateManagedWorktreePath,
} from '@super-agent/node-runtime';
import {
  DEFAULT_OPERATOR_MAX_AGE_DAYS,
  DEFAULT_OPERATOR_MAX_KEEP,
  executeOperatorCleanup,
  PROTECTED_OPERATOR_STATUSES,
  reclaimOperatorWorkspace,
  selectPrunableOperators,
  type PrunableOperatorCandidate,
  type ReclaimWorkspaceDeps,
} from '../src/operator-cleanup.ts';

/* ==================== helpers ==================== */

function makeCandidate(overrides: Partial<PrunableOperatorCandidate> = {}): PrunableOperatorCandidate {
  return {
    id: 'op-1',
    projectId: 'proj-a',
    role: 'operator',
    status: 'done',
    pinned: false,
    branch: null,
    worktreePath: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeAutoCandidates(
  count: number,
  overrides: Partial<PrunableOperatorCandidate> = {},
): PrunableOperatorCandidate[] {
  const baseMs = Date.parse('2026-06-01T00:00:00.000Z');
  return Array.from({ length: count }, (_, i) =>
    makeCandidate({
      id: `op-${String(i + 1).padStart(3, '0')}`,
      updatedAt: new Date(baseMs - i * 60_000).toISOString(),
      ...overrides,
    }),
  );
}

function fakeDeps(statusStdout = '', allowedWorktreeRoots?: string[]) {
  const calls: { cwd: string; args: string[] }[] = [];
  const deps: ReclaimWorkspaceDeps = {
    exists: () => true,
    runGit: async (cwd, args) => {
      calls.push({ cwd, args });
      return { stdout: statusStdout };
    },
    rmDir: () => {
      throw new Error('rmDir should not be called');
    },
    ...(allowedWorktreeRoots ? { allowedWorktreeRoots } : {}),
  };
  return { calls, deps };
}

function createDirLink(target: string, link: string): boolean {
  try {
    if (process.platform === 'win32') {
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

function toggleAsciiCase(value: string): string {
  return [...value]
    .map((ch) => {
      if (ch >= 'a' && ch <= 'z') return ch.toUpperCase();
      if (ch >= 'A' && ch <= 'Z') return ch.toLowerCase();
      return ch;
    })
    .join('');
}

const NOW_MS = Date.parse('2026-06-01T00:00:00.000Z');
const DAY_MS = 86_400_000;

/* ==================== constants ==================== */

test('default cleanup policy constants', () => {
  assert.equal(DEFAULT_OPERATOR_MAX_KEEP, 50);
  assert.equal(DEFAULT_OPERATOR_MAX_AGE_DAYS, 14);
  assert.deepEqual([...PROTECTED_OPERATOR_STATUSES].sort(), ['queued', 'running', 'waiting_approval']);
});

/* ==================== protection rules ==================== */

const PROTECTED_CASES: Array<{ label: string; overrides: Partial<PrunableOperatorCandidate> }> = [
  { label: 'running', overrides: { status: 'running' } },
  { label: 'queued', overrides: { status: 'queued' } },
  { label: 'waiting_approval', overrides: { status: 'waiting_approval' } },
  { label: 'pinned done', overrides: { status: 'done', pinned: true } },
  { label: 'commander', overrides: { role: 'commander' } },
];

for (const { label, overrides } of PROTECTED_CASES) {
  test(`protection: ${label} is never deleted in auto mode`, () => {
    const selection = selectPrunableOperators([makeCandidate(overrides)], {
      mode: 'auto',
      nowMs: NOW_MS,
    });
    assert.equal(selection.toDelete.length, 0);
  });

  test(`protection: ${label} is never deleted in all_finished mode`, () => {
    const selection = selectPrunableOperators([makeCandidate(overrides)], {
      mode: 'all_finished',
      nowMs: NOW_MS,
    });
    assert.equal(selection.toDelete.length, 0);
  });
}

test('protected statuses counted in protectedCount, commander ignored entirely', () => {
  const fresh = new Date(NOW_MS - 60_000).toISOString();
  const candidates = [
    makeCandidate({ id: 'op-running', status: 'running', updatedAt: fresh }),
    makeCandidate({ id: 'op-pinned', status: 'done', pinned: true, updatedAt: fresh }),
    makeCandidate({ id: 'cmd-1', role: 'commander', updatedAt: fresh }),
    makeCandidate({ id: 'op-done', status: 'done', updatedAt: fresh }),
  ];
  const auto = selectPrunableOperators(candidates, { mode: 'auto', nowMs: NOW_MS });
  assert.deepEqual(auto.toDelete.map((c) => c.id), []);
  assert.equal(auto.protectedCount, 2);
  assert.equal(auto.keptCount, 1);

  const allFinished = selectPrunableOperators(candidates, { mode: 'all_finished' });
  assert.deepEqual(
    allFinished.toDelete.map((c) => c.id),
    ['op-done'],
  );
  assert.equal(allFinished.protectedCount, 2);
  assert.equal(allFinished.keptCount, 0);
});

/* ==================== auto mode: maxKeep + TTL ==================== */

test('auto mode keeps the newest 50 and prunes the oldest 10 of 60', () => {
  const candidates = makeAutoCandidates(60);
  const selection = selectPrunableOperators(candidates, { mode: 'auto', nowMs: NOW_MS });
  assert.equal(selection.keptCount, 50);
  assert.equal(selection.toDelete.length, 10);
  // 最新在前：保留的应是 op-001..op-050，删除的是最旧 op-051..op-060。
  assert.deepEqual(
    selection.toDelete.map((c) => c.id),
    Array.from({ length: 10 }, (_, i) => `op-${String(51 + i).padStart(3, '0')}`),
  );
  assert.deepEqual(
    selection.toDelete,
    [...selection.toDelete].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)),
  );
});

test('auto mode prunes by 14-day TTL even when total count is below maxKeep', () => {
  const fresh = makeCandidate({
    id: 'op-fresh',
    updatedAt: new Date(NOW_MS - 5 * DAY_MS).toISOString(),
  });
  const stale = makeCandidate({
    id: 'op-stale',
    updatedAt: new Date(NOW_MS - 15 * DAY_MS).toISOString(),
  });
  const exactly14 = makeCandidate({
    id: 'op-edge',
    updatedAt: new Date(NOW_MS - 14 * DAY_MS).toISOString(),
  });
  const selection = selectPrunableOperators([fresh, stale, exactly14], {
    mode: 'auto',
    nowMs: NOW_MS,
  });
  assert.deepEqual(
    selection.toDelete.map((c) => c.id),
    ['op-stale'],
  );
  assert.equal(selection.keptCount, 2);
});

test('auto mode maxKeep is per-project when the caller groups candidates by project', () => {
  const projA = makeAutoCandidates(60, { projectId: 'proj-a' });
  const projB = makeAutoCandidates(10, { projectId: 'proj-b' });
  const candidates = [...projA, ...projB].map((c, i) => ({
    ...c,
    id: `${c.projectId}-${i}`,
  }));

  // 纯选择函数对整组候选应用 maxKeep（全局索引）：70 条保留最新 50，删除最旧 20。
  const global = selectPrunableOperators(candidates, { mode: 'auto', nowMs: NOW_MS });
  assert.equal(global.keptCount, 50);
  assert.equal(global.toDelete.length, 20);
  const oldest20 = [...candidates]
    .sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt))
    .slice(0, 20)
    .map((c) => c.id);
  assert.deepEqual(
    global.toDelete.map((c) => c.id).sort(),
    oldest20.sort(),
  );

  // 调用方按项目分组后各自选择，即可实现每项目独立 maxKeep。
  const perProject = [...new Set(candidates.map((c) => c.projectId))].flatMap((projectId) =>
    selectPrunableOperators(
      candidates.filter((c) => c.projectId === projectId),
      { mode: 'auto', nowMs: NOW_MS },
    ).toDelete,
  );
  assert.equal(perProject.length, 10);
  assert.ok(perProject.every((c) => c.projectId === 'proj-a'));
});

/* ==================== all_finished mode ==================== */

test('all_finished mode prunes every non-pinned terminal operator', () => {
  const candidates = [
    makeCandidate({ id: 'op-done', status: 'done' }),
    makeCandidate({ id: 'op-error', status: 'error' }),
    makeCandidate({ id: 'op-stopped', status: 'stopped' }),
    makeCandidate({ id: 'op-aborted', status: 'aborted' }),
    makeCandidate({ id: 'op-pinned', status: 'done', pinned: true }),
    makeCandidate({ id: 'op-running', status: 'running' }),
  ];
  const selection = selectPrunableOperators(candidates, { mode: 'all_finished' });
  // updatedAt 相同，按 id 稳定排序。
  assert.deepEqual(
    [...selection.toDelete.map((c) => c.id)].sort(),
    ['op-aborted', 'op-done', 'op-error', 'op-stopped'],
  );
  assert.equal(selection.protectedCount, 2);
  assert.equal(selection.keptCount, 0);
});

/* ==================== reclaimOperatorWorkspace ==================== */

test('reclaims clean worktree and deletes merged sa/op- branch', async () => {
  const { calls, deps } = fakeDeps('', ['/repo/.worktrees']);
  const repoPath = '/repo';
  const worktreePath = '/repo/.worktrees/op-1';
  const result = await reclaimOperatorWorkspace(
    repoPath,
    makeCandidate({
      id: 'op-1',
      branch: 'sa/op-333-ecj-remote',
      worktreePath,
    }),
    deps,
  );

  assert.equal(result.attempted, true);
  assert.equal(result.worktreeRemoved, true);
  assert.equal(result.branchDeleted, true);
  assert.equal(result.skippedDirty, false);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[0], { cwd: worktreePath, args: ['status', '--porcelain'] });
  assert.deepEqual(calls[1], { cwd: repoPath, args: ['worktree', 'remove', '--', worktreePath] });
  assert.deepEqual(calls[2], { cwd: repoPath, args: ['branch', '-d', '--', 'sa/op-333-ecj-remote'] });
});

test('skips dirty worktree (uncommitted changes) without deleting branch', async () => {
  const { calls, deps } = fakeDeps(' M src/index.ts\n', ['/repo/.worktrees']);
  const repoPath = '/repo';
  const result = await reclaimOperatorWorkspace(
    repoPath,
    makeCandidate({ branch: 'sa/op-1', worktreePath: '/repo/.worktrees/op-1' }),
    deps,
  );

  assert.equal(result.skippedDirty, true);
  assert.equal(result.worktreeRemoved, false);
  assert.equal(result.branchDeleted, false);
  // 只允许查询状态，不允许执行任何删除操作。
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ['status', '--porcelain']);
});

test('never deletes branches without the sa/op- prefix', async () => {
  for (const branch of ['main', 'feature/x', 'sa/opx-spoof', 'release/op-1', 'op/sa-1']) {
    const { calls, deps } = fakeDeps('', ['/repo/.worktrees']);
    const result = await reclaimOperatorWorkspace(
      '/repo',
      makeCandidate({ branch, worktreePath: '/repo/.worktrees/op-1' }),
      deps,
    );
    assert.equal(result.worktreeRemoved, true, branch);
    assert.equal(result.branchDeleted, false, branch);
    assert.deepEqual(
      calls.map((c) => c.args),
      [
        ['status', '--porcelain'],
        ['worktree', 'remove', '--', '/repo/.worktrees/op-1'],
      ],
      branch,
    );
  }
});

test('never deletes hardcoded protected or malformed operator branches', async () => {
  const protectedBranches = ['main', 'master', 'dev', 'HEAD', '-f', 'sa/op-..', 'sa/op-'];
  for (const branch of protectedBranches) {
    assert.equal(isManagedOperatorBranch(branch), false, branch);
    const { calls, deps } = fakeDeps('', ['/repo/.worktrees']);
    const result = await reclaimOperatorWorkspace(
      '/repo',
      makeCandidate({ branch, worktreePath: '/repo/.worktrees/op-1' }),
      deps,
    );
    assert.equal(result.worktreeRemoved, true, branch);
    assert.equal(result.branchDeleted, false, branch);
    assert.equal(calls.some((c) => c.args[0] === 'branch'), false, branch);
  }
});

test('does nothing when worktreePath is missing or absent on disk', async () => {
  let existsCalls = 0;
  const calls: { args: string[] }[] = [];
  const deps: ReclaimWorkspaceDeps = {
    exists: () => {
      existsCalls += 1;
      return false;
    },
    runGit: async (_cwd, args) => {
      calls.push({ args });
      return { stdout: '' };
    },
    rmDir: () => {
      throw new Error('rmDir should not be called');
    },
  };

  const missingPath = await reclaimOperatorWorkspace(
    '/repo',
    makeCandidate({ branch: 'sa/op-1', worktreePath: '/gone' }),
    deps,
  );
  const nullPath = await reclaimOperatorWorkspace(
    '/repo',
    makeCandidate({ branch: 'sa/op-1', worktreePath: null }),
    deps,
  );
  assert.equal(missingPath.attempted, false);
  assert.equal(nullPath.attempted, false);
  assert.equal(existsCalls >= 1, true);
  assert.equal(calls.length, 0);
});

test('reclaimOperatorWorkspace rejects unsafe paths before any git operation', async () => {
  const cases = [
    { label: 'repo equality', repo: '/repo/project', wt: '/repo/project', roots: ['/repo'] },
    { label: 'repo ancestor', repo: '/repo/project', wt: '/repo', roots: ['/repo'] },
    { label: 'relative path', repo: '/repo/project', wt: 'relative/worktree', roots: ['/repo/.worktrees'] },
    { label: 'outside managed root', repo: '/repo/project', wt: '/repo/.worktrees/op-1', roots: ['/other/.worktrees'] },
    { label: 'managed root itself', repo: '/repo/project', wt: '/repo/.worktrees', roots: ['/repo/.worktrees'] },
  ];

  for (const entry of cases) {
    let gitCalls = 0;
    const deps: ReclaimWorkspaceDeps = {
      exists: () => true,
      runGit: async () => {
        gitCalls += 1;
        return { stdout: '' };
      },
      rmDir: () => {
        throw new Error('rmDir should not be called');
      },
      allowedWorktreeRoots: entry.roots,
    };
    const result = await reclaimOperatorWorkspace(
      entry.repo,
      makeCandidate({ branch: 'sa/op-1', worktreePath: entry.wt }),
      deps,
    );
    assert.equal(result.attempted, false, entry.label);
    assert.equal(result.worktreeRemoved, false, entry.label);
    assert.equal(result.branchDeleted, false, entry.label);
    assert.equal(gitCalls, 0, entry.label);
  }
});

test('reclaimOperatorWorkspace fallback only rmdir removes empty dirs and preserves non-empty dirs', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-cleanup-rmdir-'));
  try {
    const repo = path.join(root, 'repo');
    const managed = path.join(root, 'managed');
    const repoGitWorktrees = path.join(repo, '.git', 'worktrees');
    const nonEmpty = path.join(managed, 'non-empty');
    const empty = path.join(managed, 'empty');
    fs.mkdirSync(path.join(repoGitWorktrees, 'non-empty'), { recursive: true });
    fs.mkdirSync(nonEmpty, { recursive: true });
    fs.writeFileSync(path.join(nonEmpty, '.git'), `gitdir: ${path.join(repoGitWorktrees, 'non-empty')}\n`);
    fs.writeFileSync(path.join(nonEmpty, 'keep.txt'), 'do not lose me\n');
    fs.mkdirSync(empty, { recursive: true });

    const runGit = async (_cwd: string, args: string[]) => {
      if (args[0] === 'status') return { stdout: '' };
      throw new Error(`simulated worktree remove failure: ${args.join(' ')}`);
    };
    const deps: ReclaimWorkspaceDeps = {
      runGit,
      allowedWorktreeRoots: [managed],
    };

    const nonEmptyResult = await reclaimOperatorWorkspace(
      repo,
      makeCandidate({ branch: null, worktreePath: nonEmpty }),
      deps,
    );
    assert.equal(nonEmptyResult.attempted, true);
    assert.equal(nonEmptyResult.skippedDirty, false);
    assert.equal(nonEmptyResult.worktreeRemoved, false);
    assert.equal(fs.existsSync(path.join(nonEmpty, 'keep.txt')), true);

    const emptyResult = await reclaimOperatorWorkspace(
      repo,
      makeCandidate({ branch: null, worktreePath: empty }),
      deps,
    );
    assert.equal(emptyResult.attempted, true);
    assert.equal(emptyResult.worktreeRemoved, true);
    assert.equal(fs.existsSync(empty), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('shared validateManagedWorktreePath enforces .git, containment, symlink and case rules', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-cleanup-gate-'));
  try {
    const repo = path.join(root, 'RepoCase');
    const managed = path.join(root, 'ManagedCase');
    const validWt = path.join(managed, 'WorktreeCase');
    const repoWorktreeMeta = path.join(repo, '.git', 'worktrees', 'op-1');
    fs.mkdirSync(repoWorktreeMeta, { recursive: true });
    fs.mkdirSync(validWt, { recursive: true });
    fs.writeFileSync(path.join(validWt, '.git'), `gitdir: ${repoWorktreeMeta}\n`);
    fs.writeFileSync(path.join(validWt, 'file.txt'), 'content\n');

    const options = { allowedWorktreeRoots: [managed] };
    assert.equal(validateManagedWorktreePath(repo, validWt, options), true);
    assert.equal(validateManagedWorktreePath(repo, repo, { allowedWorktreeRoots: [root] }), false);
    assert.equal(validateManagedWorktreePath(repo, managed, options), false);

    const mainLike = path.join(managed, 'MainLike');
    fs.mkdirSync(path.join(mainLike, '.git'), { recursive: true });
    fs.writeFileSync(path.join(mainLike, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    assert.equal(validateManagedWorktreePath(repo, mainLike, options), false);

    const linkWt = path.join(managed, 'linked-worktree');
    assert.equal(createDirLink(validWt, linkWt), true);
    assert.equal(validateManagedWorktreePath(repo, linkWt, options), false);

    const caseInsensitive = process.platform === 'win32' || process.platform === 'darwin';
    const altWt = path.join(root, toggleAsciiCase('ManagedCase'), toggleAsciiCase('WorktreeCase'));
    assert.equal(validateManagedWorktreePath(repo, altWt, options), caseInsensitive);

    const altRepo = path.join(root, toggleAsciiCase('RepoCase'));
    assert.equal(
      validateManagedWorktreePath(repo, altRepo, { allowedWorktreeRoots: [root] }),
      !caseInsensitive,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('shared isManagedOperatorBranch export enforces sa/op- prefix and protected names', () => {
  assert.equal(isManagedOperatorBranch('sa/op-09-b0j-node-runtime-operator-cleanu'), true);
  assert.equal(isManagedOperatorBranch('sa/op-333-ecj-remote'), true);
  for (const branch of ['', 'HEAD', 'main', 'master', 'dev', '-f', 'sa/opx-spoof', 'sa/op-']) {
    assert.equal(isManagedOperatorBranch(branch), false, branch);
  }
});

/* ==================== executeOperatorCleanup ==================== */

test('executeOperatorCleanup: per-project maxKeep, worktree reclaim and stats', async () => {
  const deletedSessions: string[] = [];
  const projA = makeAutoCandidates(60, { projectId: 'proj-a' });
  const projB = makeAutoCandidates(10, { projectId: 'proj-b' });
  const candidates = [...projA, ...projB].map((c, i) => ({
    ...c,
    id: `${c.projectId}-${i}`,
    branch: `sa/op-${i}`,
    worktreePath: `/repo/${c.projectId}/.super-agent/worktrees/wt-${i}`,
  }));
  // 让部分候选脏掉：proj-a 最后 1 条（最旧）worktree 脏。
  const dirtyId = 'proj-a-59';

  const { deps } = fakeDeps('');
  const baseDeps = deps as ReclaimWorkspaceDeps;
  const reclaimDeps: ReclaimWorkspaceDeps = {
    exists: () => true,
    runGit: async (cwd, args) => {
      if (args[0] === 'status' && cwd.includes('proj-a') && cwd.includes('wt-59')) {
        return { stdout: ' M file.txt\n' };
      }
      return baseDeps.runGit!(cwd, args);
    },
    rmDir: baseDeps.rmDir,
  };

  const stats = await executeOperatorCleanup({
    candidates,
    mode: 'auto',
    nowMs: NOW_MS,
    repoPathByProject: {
      'proj-a': '/repo/proj-a',
      'proj-b': '/repo/proj-b',
    },
    deleteSession: (id) => {
      deletedSessions.push(id);
    },
    reclaimDeps,
  });

  // 每项目独立 maxKeep：proj-a 删 10，proj-b 全保留。
  assert.equal(stats.deletedCount, 10);
  assert.deepEqual(stats.deletedIds, deletedSessions);
  assert.ok(deletedIdsAll(stats, 'proj-a-5'));
  // dirty worktree 是最旧那条（proj-a-59）。
  assert.equal(stats.skippedDirtyWorktrees, 1);
  // 其余 9 条干净回收：worktree remove + branch -d。
  assert.equal(stats.reclaimedWorktrees, 9);
  assert.equal(stats.deletedBranches, 9);
  assert.equal(stats.protectedCount, 0);
  assert.equal(stats.keptCount, 60);
  // 会话删除：脏 worktree 依然删除会话记录。
  assert.ok(deletedSessions.includes(dirtyId));
});

function deletedIdsAll(stats: { deletedIds: string[] }, prefix: string): boolean {
  return stats.deletedIds.every((id) => id.startsWith(prefix));
}

test('executeOperatorCleanup: all_finished removes all terminal ops and protects pinned/active', async () => {
  const deleted: string[] = [];
  const candidates = [
    makeCandidate({ id: 'op-done-1', status: 'done', worktreePath: null }),
    makeCandidate({ id: 'op-error-1', status: 'error', worktreePath: null }),
    makeCandidate({ id: 'op-pinned', status: 'done', pinned: true, worktreePath: null }),
    makeCandidate({ id: 'op-wait', status: 'waiting_approval', worktreePath: null }),
    makeCandidate({ id: 'cmd-1', role: 'commander', worktreePath: null }),
  ];
  const stats = await executeOperatorCleanup({
    candidates,
    mode: 'all_finished',
    deleteSession: (id) => {
      deleted.push(id);
    },
  });
  assert.deepEqual(stats.deletedIds, ['op-done-1', 'op-error-1']);
  assert.equal(stats.deletedCount, 2);
  assert.equal(stats.protectedCount, 2);
  assert.equal(stats.keptCount, 0);
  assert.ok(deleted.includes('op-done-1') && deleted.includes('op-error-1'));
  assert.ok(!deleted.includes('op-pinned') && !deleted.includes('cmd-1'));
});

test('executeOperatorCleanup: single reclaim failure does not block overall cleanup', async () => {
  const deleted: string[] = [];
  let gitCalls = 0;
  const reclaimDeps: ReclaimWorkspaceDeps = {
    exists: () => true,
    runGit: async () => {
      gitCalls += 1;
      throw new Error('git exploded');
    },
    rmDir: () => {},
  };
  const candidates = [
    makeCandidate({ id: 'op-1', worktreePath: '/repo/.super-agent/worktrees/wt-1' }),
    makeCandidate({ id: 'op-2', worktreePath: '/repo/.super-agent/worktrees/wt-2' }),
  ];
  const stats = await executeOperatorCleanup({
    candidates,
    mode: 'all_finished',
    repoPathByProject: { 'proj-a': '/repo' },
    deleteSession: (id) => {
      deleted.push(id);
    },
    reclaimDeps,
  });
  assert.equal(gitCalls > 0, true);
  assert.deepEqual(stats.deletedIds, ['op-1', 'op-2']);
  assert.equal(stats.reclaimedWorktrees, 0);
  assert.ok(deleted.includes('op-1') && deleted.includes('op-2'));
});

test('executeOperatorCleanup: canReclaimSession=false skips reclaim and session deletion', async () => {
  const deleted: string[] = [];
  const gitCalls: string[] = [];
  const reclaimDeps: ReclaimWorkspaceDeps = {
    exists: () => true,
    runGit: async (cwd, args) => {
      gitCalls.push(`${cwd}:${args[0]}:${args[1] ?? ''}`);
      return { stdout: '' };
    },
    rmDir: () => {
      throw new Error('rmDir should not be called');
    },
  };
  const candidates = [
    makeCandidate({ id: 'op-skip', worktreePath: '/repo/.super-agent/worktrees/op-skip' }),
    makeCandidate({ id: 'op-keep', worktreePath: '/repo/.super-agent/worktrees/op-keep' }),
  ];
  const stats = await executeOperatorCleanup({
    candidates,
    mode: 'all_finished',
    repoPathByProject: { 'proj-a': '/repo' },
    deleteSession: (id) => {
      deleted.push(id);
    },
    reclaimDeps,
    canReclaimSession: (id) => id !== 'op-skip',
  });

  assert.deepEqual(stats.deletedIds, ['op-keep']);
  assert.deepEqual(deleted, ['op-keep']);
  assert.equal(gitCalls.some((entry) => entry.includes('op-skip')), false);
  assert.equal(gitCalls.some((entry) => entry.includes('op-keep')), true);

  const failedClosed = await executeOperatorCleanup({
    candidates: [makeCandidate({ id: 'op-throw', worktreePath: '/repo/.super-agent/worktrees/op-throw' })],
    mode: 'all_finished',
    repoPathByProject: { 'proj-a': '/repo' },
    deleteSession: (id) => {
      deleted.push(id);
    },
    reclaimDeps,
    canReclaimSession: () => {
      throw new Error('realtime lookup failed');
    },
  });
  assert.equal(failedClosed.deletedCount, 0);
  assert.equal(failedClosed.reclaimedWorktrees, 0);
  assert.equal(deleted.includes('op-throw'), false);
});
