import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { WORKSPACE_SCAN_SKIP_DIRS, normalizeRepoId, repoIdToStorageKey } from './workspace-limits.js';
import { detectWorkspaceTopology, resolveWorkspaceRepoRoot } from './workspace-topology.js';
import { buildGitEnv, ensureWorktree, getCurrentBranch } from './git.js';

/* ==================== 通用辅助 ==================== */

function makeTempRoot(label: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `sa-ws-topology-${label}-`));
}

function cleanupRoot(root: string): void {
  try {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    // Windows 上偶发文件锁：残留只落在系统临时目录，不阻塞断言结果。
  }
}

/** 伪造一个普通 git 仓库：`.git` 为真实目录，HEAD 指向给定分支（不需要 git 可执行文件）。 */
function fakeGitRepo(repoDir: string, branch = 'main'): void {
  const gitDir = path.join(repoDir, '.git');
  fs.mkdirSync(gitDir, { recursive: true });
  fs.writeFileSync(path.join(gitDir, 'HEAD'), `ref: refs/heads/${branch}\n`);
}

/** 伪造 worktree / submodule 形态：`.git` 为指针文件，git 目录放在别处。 */
function fakeGitPointerRepo(repoDir: string, gitDir: string, branch = 'main'): void {
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(gitDir, { recursive: true });
  fs.writeFileSync(path.join(gitDir, 'HEAD'), `ref: refs/heads/${branch}\n`);
  const rel = path.relative(repoDir, gitDir).split(path.sep).join('/');
  fs.writeFileSync(path.join(repoDir, '.git'), `gitdir: ${rel}\n`);
}

/** 仅在支持创建 symlink/junction 的环境里执行（Windows 无权限时跳过软链断言）。 */
function trySymlinkDir(target: string, linkPath: string): boolean {
  try {
    fs.symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    return true;
  } catch {
    return false;
  }
}

function runGit(cwd: string, args: string[]): void {
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function initRealRepo(repoDir: string): void {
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

/* ==================== 1. workspace-limits ==================== */

test('normalizeRepoId 归一化相对路径、反斜杠与根仓', () => {
  assert.equal(normalizeRepoId(''), '.');
  assert.equal(normalizeRepoId('   '), '.');
  assert.equal(normalizeRepoId('.'), '.');
  assert.equal(normalizeRepoId('./'), '.');
  assert.equal(normalizeRepoId('apps/server'), 'apps/server');
  assert.equal(normalizeRepoId('./apps/server/'), 'apps/server');
  // 反斜杠（Windows 输入）与重复分隔符统一为单斜杠 posix 形式
  assert.equal(normalizeRepoId('apps\\server'), 'apps/server');
  assert.equal(normalizeRepoId('apps\\server\\web'), 'apps/server/web');
  assert.equal(normalizeRepoId('apps//server/./web'), 'apps/server/web');
  assert.ok(!normalizeRepoId('apps\\server').includes('\\'));
});

test('normalizeRepoId 拒绝绝对路径与 ".." 穿越', () => {
  assert.throws(() => normalizeRepoId('/abs/path'), /绝对路径/);
  assert.throws(() => normalizeRepoId('C:\\abs\\path'), /绝对路径/);
  assert.throws(() => normalizeRepoId('C:/abs/path'), /绝对路径/);
  assert.throws(() => normalizeRepoId('..'), /穿越/);
  assert.throws(() => normalizeRepoId('apps/../../etc'), /穿越/);
  assert.throws(() => normalizeRepoId('apps\\..\\..\\etc'), /穿越/);
  assert.throws(() => normalizeRepoId(`apps/${String.fromCharCode(0)}x`), /空字符/);
  assert.throws(() => normalizeRepoId(undefined as unknown as string), /必须是字符串/);
});

test('repoIdToStorageKey 生成扁平、可预测且互不碰撞的单层目录键', () => {
  assert.equal(repoIdToStorageKey('.'), 'root');
  assert.equal(repoIdToStorageKey(''), 'root');

  const nested = repoIdToStorageKey('apps/api');
  assert.equal(nested, repoIdToStorageKey('./apps/api/'));
  assert.match(nested, /^apps-api-[0-9a-f]{8}$/);

  // `a/b` 与 `a-b` 扁平化后前缀相同，必须靠 hash 区分，否则 multi-git 子仓会互相覆盖 worktree
  assert.notEqual(repoIdToStorageKey('apps/api'), repoIdToStorageKey('apps-api'));
  assert.notEqual(repoIdToStorageKey('apps/api'), repoIdToStorageKey('apps/web'));

  // 非 ASCII / 空格（或反斜杠）输入同样只会落到单层安全目录名
  const messy = repoIdToStorageKey('apps\\web ui/子包');
  assert.ok(!messy.includes('/') && !messy.includes('\\'));
  assert.match(messy, /^[A-Za-z0-9][A-Za-z0-9._-]*$/);
  assert.ok(!messy.includes('..'));
});

test('WORKSPACE_SCAN_SKIP_DIRS 覆盖依赖与 VCS 元数据目录', () => {
  for (const name of ['node_modules', '.git', '.venv', 'dist', '.super-agent']) {
    assert.ok(WORKSPACE_SCAN_SKIP_DIRS.has(name), `应跳过 ${name}`);
  }
});

/* ==================== 2. detectWorkspaceTopology ==================== */

test('detectWorkspaceTopology 识别 single-git 并把嵌套仓标为 isSubmodule', async () => {
  const root = makeTempRoot('single');
  try {
    const ws = path.join(root, 'ws');
    fakeGitRepo(ws, 'trunk');
    // 指针文件形态（真实 submodule / worktree 的 `.git` 形态）
    fakeGitPointerRepo(path.join(ws, 'libs', 'shared'), path.join(ws, '.git-meta', 'shared'), 'release/1.x');
    // 普通目录形态的嵌套仓
    fakeGitRepo(path.join(ws, 'vendor', 'tool'), 'main');

    const topo = await detectWorkspaceTopology(ws);
    assert.equal(topo.workspaceType, 'single-git');
    assert.equal(topo.defaultBranch, 'trunk');
    assert.deepEqual(
      topo.repos.map((r) => r.repoId),
      ['.', 'libs/shared', 'vendor/tool'],
    );
    const rootRepo = topo.repos[0];
    assert.equal(rootRepo.relPath, '');
    assert.equal(rootRepo.defaultBranch, 'trunk');
    assert.equal(rootRepo.isSubmodule, undefined);

    const sub = topo.repos.find((r) => r.repoId === 'libs/shared');
    assert.ok(sub);
    assert.equal(sub.isSubmodule, true);
    assert.equal(sub.relPath, 'libs/shared');
    assert.equal(sub.defaultBranch, 'release/1.x');
  } finally {
    cleanupRoot(root);
  }
});

test('detectWorkspaceTopology 识别 multi-git 并遵守 maxDepth', async () => {
  const root = makeTempRoot('multi');
  try {
    const ws = path.join(root, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    fakeGitRepo(path.join(ws, 'svc-a'), 'main'); // depth 1
    fakeGitRepo(path.join(ws, 'packages', 'svc-b'), 'dev'); // depth 2
    fakeGitRepo(path.join(ws, 'packages', 'deep', 'svc-c'), 'main'); // depth 3 → 默认不发现

    const topo = await detectWorkspaceTopology(ws);
    assert.equal(topo.workspaceType, 'multi-git');
    assert.deepEqual(
      topo.repos.map((r) => r.repoId),
      ['packages/svc-b', 'svc-a'],
    );
    // multi-git 的子仓都是独立仓库，不带 isSubmodule 标记
    for (const repo of topo.repos) {
      assert.equal(repo.isSubmodule, undefined);
      assert.equal(repo.relPath, repo.repoId);
    }
    // 默认分支取排序后第一个子仓（packages/svc-b 的 dev）
    assert.equal(topo.defaultBranch, 'dev');

    const shallow = await detectWorkspaceTopology(ws, { maxDepth: 1 });
    assert.equal(shallow.workspaceType, 'multi-git');
    assert.deepEqual(
      shallow.repos.map((r) => r.repoId),
      ['svc-a'],
    );

    const deep = await detectWorkspaceTopology(ws, { maxDepth: 3 });
    assert.deepEqual(
      deep.repos.map((r) => r.repoId),
      ['packages/deep/svc-c', 'packages/svc-b', 'svc-a'],
    );
  } finally {
    cleanupRoot(root);
  }
});

test('detectWorkspaceTopology 跳过 node_modules / .venv / 软链', async () => {
  const root = makeTempRoot('skip');
  try {
    const ws = path.join(root, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    fakeGitRepo(path.join(ws, 'svc-a'), 'main');
    // 应被跳过的目录：即便里面带 `.git` 也不能算子仓
    fakeGitRepo(path.join(ws, 'node_modules', 'left-pad'));
    fakeGitRepo(path.join(ws, '.venv', 'lib', 'python3'));
    fakeGitRepo(path.join(ws, 'dist', 'bundle'));

    // 工作区外的真实仓库，通过软链挂进来 → lstat 判定不是目录，必须跳过
    const outside = path.join(root, 'outside-repo');
    fakeGitRepo(outside, 'main');
    const linked = trySymlinkDir(outside, path.join(ws, 'linked-repo'));

    const topo = await detectWorkspaceTopology(ws);
    assert.equal(topo.workspaceType, 'multi-git');
    assert.deepEqual(
      topo.repos.map((r) => r.repoId),
      ['svc-a'],
    );
    if (linked) {
      assert.ok(!topo.repos.some((r) => r.repoId.startsWith('linked-repo')));
    }
  } finally {
    cleanupRoot(root);
  }
});

test('detectWorkspaceTopology 对无 git 目录返回 no-git', async () => {
  const root = makeTempRoot('nogit');
  try {
    const ws = path.join(root, 'ws');
    fs.mkdirSync(path.join(ws, 'src', 'nested'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'src', 'nested', 'index.ts'), 'export {};\n');

    const topo = await detectWorkspaceTopology(ws);
    assert.equal(topo.workspaceType, 'no-git');
    assert.deepEqual(topo.repos, []);
    assert.equal(topo.defaultBranch, 'main');

    await assert.rejects(() => detectWorkspaceTopology('   '), /无效的工作区路径/);
  } finally {
    cleanupRoot(root);
  }
});

/* ==================== 3. resolveWorkspaceRepoRoot ==================== */

test('resolveWorkspaceRepoRoot 定位根仓与子仓，并拒绝越界 repoId', async () => {
  const root = makeTempRoot('resolve');
  try {
    const ws = path.join(root, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    fakeGitRepo(path.join(ws, 'svc-a'), 'main');
    const topo = await detectWorkspaceTopology(ws);

    const rootResolved = resolveWorkspaceRepoRoot(ws, topo.repos, null);
    assert.equal(rootResolved.repoId, null);
    assert.equal(rootResolved.repoRoot, path.resolve(ws));

    const subResolved = resolveWorkspaceRepoRoot(ws, topo.repos, 'svc-a');
    assert.equal(subResolved.repoId, 'svc-a');
    assert.equal(subResolved.repoRoot, path.resolve(ws, 'svc-a'));
    assert.equal(subResolved.repo?.repoId, 'svc-a');

    // 绝对路径 / ".." 穿越 / 不在清单里的 repoId 都必须报错，绝不静默回落到根仓
    assert.throws(() => resolveWorkspaceRepoRoot(ws, topo.repos, '../other'), /无效的 repoId/);
    assert.throws(() => resolveWorkspaceRepoRoot(ws, topo.repos, '/etc/passwd'), /无效的 repoId/);
    assert.throws(() => resolveWorkspaceRepoRoot(ws, topo.repos, 'svc-missing'), /不在工作区仓库清单中/);
    assert.throws(
      () => resolveWorkspaceRepoRoot(ws, [{ repoId: 'evil', name: 'evil', relPath: '../evil', defaultBranch: 'main' }], 'evil'),
      /relPath 必须是工作区内的相对路径/,
    );
  } finally {
    cleanupRoot(root);
  }
});

/* ==================== 4. git.ts：repoKey 隔离 / 非法 key / env 透传 ==================== */

test('ensureWorktree 按 repoKey 隔离多个子仓的 worktree 目录', async () => {
  const root = makeTempRoot('repokey');
  try {
    const repoA = path.join(root, 'repo-a');
    const repoB = path.join(root, 'repo-b');
    initRealRepo(repoA);
    initRealRepo(repoB);
    const worktreesRoot = path.join(root, 'worktrees');

    const keyA = repoIdToStorageKey('.');
    const keyB = repoIdToStorageKey('packages/svc-b');
    assert.notEqual(keyA, keyB);

    const wtA = await ensureWorktree({
      repoPath: repoA,
      sessionId: 'op-shared',
      slug: 'task',
      baseBranch: 'main',
      worktreesRoot,
      repoKey: keyA,
    });
    const wtB = await ensureWorktree({
      repoPath: repoB,
      sessionId: 'op-shared',
      slug: 'task',
      baseBranch: 'main',
      worktreesRoot,
      repoKey: keyB,
    });

    // 同一个 sessionId，两个子仓必须落在各自的 repoKey 子目录下，互不覆盖
    assert.equal(wtA.worktreePath, path.join(worktreesRoot, keyA, 'op-shared'));
    assert.equal(wtB.worktreePath, path.join(worktreesRoot, keyB, 'op-shared'));
    assert.notEqual(wtA.worktreePath, wtB.worktreePath);
    assert.ok(fs.existsSync(path.join(wtA.worktreePath, 'README.md')));
    assert.ok(fs.existsSync(path.join(wtB.worktreePath, 'README.md')));
    assert.equal(wtA.branch, wtB.branch);

    // 不传 repoKey 时保持历史布局（worktreesRoot/<sessionId>）
    const legacy = await ensureWorktree({
      repoPath: repoA,
      sessionId: 'op-legacy',
      slug: 'task',
      baseBranch: 'main',
      worktreesRoot,
    });
    assert.equal(legacy.worktreePath, path.join(worktreesRoot, 'op-legacy'));
    assert.ok(fs.existsSync(legacy.worktreePath));
  } finally {
    cleanupRoot(root);
  }
});

test('ensureWorktree 拒绝非法 repoKey 且不创建任何目录', async () => {
  const root = makeTempRoot('badkey');
  try {
    const repo = path.join(root, 'repo');
    initRealRepo(repo);
    const worktreesRoot = path.join(root, 'worktrees');

    const badKeys = ['..', '.', 'a/b', 'a\\b', '/abs', '../escape', 'a..b', 'has space', '  ', 'sub/'];
    for (const repoKey of badKeys) {
      await assert.rejects(
        () =>
          ensureWorktree({
            repoPath: repo,
            sessionId: 'op-bad',
            slug: 'task',
            baseBranch: 'main',
            worktreesRoot,
            repoKey,
          }),
        /无效的 repoKey/,
        `repoKey=${JSON.stringify(repoKey)} 应被拒绝`,
      );
    }
    // 非法 key 一律在 mkdir 之前就报错，不能留下受污染目录
    assert.equal(fs.existsSync(worktreesRoot), false);
  } finally {
    cleanupRoot(root);
  }
});

test('buildGitEnv 剔除继承的 GIT_* 变量并支持显式覆盖', () => {
  const original = { ...process.env };
  const probe = 'sa-git-env-probe';
  try {
    process.env.GIT_DIR = '/bogus/git-dir';
    process.env.GIT_WORK_TREE = '/bogus/work-tree';
    process.env[probe] = 'keep-me';

    const sanitized = buildGitEnv();
    assert.equal(sanitized.GIT_DIR, undefined);
    assert.equal(sanitized.GIT_WORK_TREE, undefined);
    assert.equal(sanitized[probe], 'keep-me');
    // 不污染真实 process.env
    assert.equal(process.env.GIT_DIR, '/bogus/git-dir');

    // 显式透传可覆盖，值为 undefined 表示移除
    const overridden = buildGitEnv({ GIT_DIR: '/explicit/git-dir', [probe]: undefined });
    assert.equal(overridden.GIT_DIR, '/explicit/git-dir');
    assert.equal(overridden[probe], undefined);
  } finally {
    for (const key of Object.keys(process.env)) {
      if (!(key in original)) delete process.env[key];
    }
    Object.assign(process.env, original);
  }
});

test('getCurrentBranch 不受父进程继承的 GIT_DIR 影响', async () => {
  const root = makeTempRoot('envinherit');
  const original = { ...process.env };
  try {
    const repoA = path.join(root, 'repo-a');
    const repoB = path.join(root, 'repo-b');
    initRealRepo(repoA);
    initRealRepo(repoB);
    runGit(repoB, ['checkout', '-b', 'feature-b']);

    // 模拟被 git 包装器 / hook 启动：GIT_DIR 指向另一个仓库
    process.env.GIT_DIR = path.join(repoB, '.git');
    assert.equal(await getCurrentBranch(repoA), 'main');
    assert.equal(await getCurrentBranch(repoB), 'feature-b');
  } finally {
    for (const key of Object.keys(process.env)) {
      if (!(key in original)) delete process.env[key];
    }
    Object.assign(process.env, original);
    cleanupRoot(root);
  }
});
