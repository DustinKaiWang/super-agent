import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { DiffFile, DiffLine } from '@super-agent/protocol';

const execFileAsync = promisify(execFile);

/**
 * 会劫持 git 目标仓库判定的继承变量：当 Node 进程本身由 git hook / 其他 git 包装器启动时，
 * 这些变量会被子进程继承，导致 `git -C <worktree>` 仍然操作错误的仓库甚至报错。
 * 统一在子进程环境里剔除，除非调用方通过 `extraEnv` 显式指定。
 */
const INHERITED_GIT_ENV_VARS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR'] as const;

export function buildGitEnv(extraEnv?: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of INHERITED_GIT_ENV_VARS) delete env[key];
  if (extraEnv) {
    for (const [key, value] of Object.entries(extraEnv)) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
  }
  return env;
}

function hasExplicitCoreLongpaths(args: string[]): boolean {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index].toLowerCase();
    if (/^(?:--config=)?core\.longpaths(?:=|$)/.test(arg)) return true;
    if (arg === '-c' || arg === '--config') {
      const value = args[index + 1]?.toLowerCase();
      if (value && value.split('=')[0] === 'core.longpaths') return true;
    }
  }
  return false;
}

export function buildGitArgs(args: string[], platform: NodeJS.Platform = process.platform): string[] {
  if (platform !== 'win32' || hasExplicitCoreLongpaths(args)) return [...args];
  return ['-c', 'core.longpaths=true', ...args];
}

/**
 * 运行 git 子命令。`extraEnv` 用于按需覆盖环境变量（值为 `undefined` 表示从子进程环境中移除，
 * 例如重新显式指定或清空 GIT_DIR）。
 */
async function git(
  cwd: string,
  args: string[],
  extraEnv?: Record<string, string | undefined>,
): Promise<string> {
  const { stdout } = await execFileAsync('git', buildGitArgs(args), {
    cwd,
    maxBuffer: 10 * 1024 * 1024,
    windowsHide: true,
    env: buildGitEnv(extraEnv),
  });
  return stdout;
}

function formatGitError(err: unknown): string {
  if (err && typeof err === 'object') {
    const stderr = (err as { stderr?: unknown }).stderr;
    const stderrText = typeof stderr === 'string' ? stderr : Buffer.isBuffer(stderr) ? stderr.toString('utf8') : '';
    if (stderrText.trim()) return stderrText.trim();
    const stdout = (err as { stdout?: unknown }).stdout;
    const stdoutText = typeof stdout === 'string' ? stdout : Buffer.isBuffer(stdout) ? stdout.toString('utf8') : '';
    if (stdoutText.trim()) return stdoutText.trim();
  }
  return err instanceof Error ? err.message : String(err);
}

export function formatMergeFailure(sourceBranch: string, targetBranch: string, err: unknown): string {
  const detail = formatGitError(err);
  const lower = detail.toLowerCase();
  const hints: string[] = [];
  if (
    lower.includes('untracked working tree files would be overwritten') ||
    lower.includes('node_modules') ||
    lower.includes('invalid path') ||
    lower.includes('unable to unlink')
  ) {
    hints.push('提示：请清理残留的未跟踪目录（如 node_modules 或损坏符号链接）后重试。');
  }
  if (lower.includes('filename too long') || lower.includes('unable to create file')) {
    hints.push('提示：请检查 Windows 长路径支持（core.longpaths=true / 系统 LongPathsEnabled）。');
  }
  const message = `合并分支 ${sourceBranch} 到 ${targetBranch} 失败: ${detail}`;
  return hints.length > 0 ? `${message}\n${hints.join('\n')}` : message;
}

/**
 * Windows 上为仓库开启 `core.longpaths=true`，避免深层 worktree 路径触发 MAX_PATH 限制。
 * 仅改本地仓库配置，失败不阻塞主流程（例如只读仓库 / 裸仓库）。
 */
async function ensureLongPathsEnabled(repoPath: string): Promise<void> {
  if (process.platform !== 'win32') return;
  try {
    await git(repoPath, ['config', 'core.longpaths', 'true']);
  } catch {
    // 非致命的兼容性辅助，忽略失败。
  }
}

async function localBranchExists(repoPath: string, branch: string): Promise<boolean> {
  if (!branch || branch.startsWith('-') || branch.includes('\0')) return false;
  try {
    await git(repoPath, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

async function assertLocalBranchExists(repoPath: string, branch: string, context: string): Promise<void> {
  if (!(await localBranchExists(repoPath, branch))) {
    throw new Error(`${context}：基准分支 "${branch}" 不存在（refs/heads/${branch} 缺失），拒绝回退到 HEAD。`);
  }
}

async function getCheckedOutBranchExact(worktreePath: string): Promise<string> {
  const branch = (await git(worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
  if (!branch || branch === 'HEAD') {
    throw new Error(`工作区处于 detached HEAD 状态: ${worktreePath}`);
  }
  return branch;
}

async function hasMergeInProgress(worktreePath: string): Promise<boolean> {
  try {
    await git(worktreePath, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD']);
    return true;
  } catch {
    return false;
  }
}

export async function isGitRepo(repoPath: string): Promise<boolean> {
  try {
    const out = await git(repoPath, ['rev-parse', '--is-inside-work-tree']);
    return out.trim() === 'true';
  } catch {
    return false;
  }
}

export async function getCurrentBranch(repoPath: string): Promise<string> {
  try {
    const out = await git(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const name = out.trim();
    return name && name !== 'HEAD' ? name : 'main';
  } catch {
    return 'main';
  }
}

/** 允许的 repoKey 形态：单层目录名，不含路径分隔符、盘符、前导点与 `..`。 */
const SAFE_REPO_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * 校验可选 repoKey（`repoIdToStorageKey(repoId)` 的产物）必须是单层安全目录名。
 * `undefined` / `''` 表示"不做子仓隔离"，保持历史布局；其余不安全形态（空白、路径分隔符、
 * `..`、绝对路径…）直接报错，绝不静默降级到共享目录（否则 multi-git 子仓会互相覆盖 worktree）。
 */
export function sanitizeRepoKey(repoKey: string | undefined): string {
  if (repoKey === undefined || repoKey === '') return '';
  if (typeof repoKey !== 'string') {
    throw new Error(`无效的 repoKey（必须是字符串）: ${String(repoKey)}`);
  }
  const trimmed = repoKey.trim();
  if (!trimmed) {
    throw new Error(`无效的 repoKey（不能只有空白字符）: ${JSON.stringify(repoKey)}`);
  }
  if (!SAFE_REPO_KEY_RE.test(trimmed) || trimmed === '.' || trimmed === '..' || trimmed.includes('..')) {
    throw new Error(`无效的 repoKey（必须是单层安全目录名）: ${repoKey}`);
  }
  return trimmed;
}

export async function ensureWorktree(params: {
  repoPath: string;
  sessionId: string;
  slug: string;
  baseBranch: string;
  worktreesRoot?: string;
  strictBaseBranch?: boolean;
  /**
   * 可选子仓隔离键（`repoIdToStorageKey(repoId)`）：传入时把 worktree 放到
   * `<worktreesRoot>/<repoKey>/<sessionId>`，让 multi-git 工作区的多个子仓互不覆盖；
   * 不传时布局与历史行为完全一致（`<worktreesRoot>/<sessionId>`）。
   */
  repoKey?: string;
}): Promise<{ worktreePath: string; branch: string }> {
  if (params.strictBaseBranch) {
    await assertLocalBranchExists(params.repoPath, params.baseBranch, '无法创建严格模式的 Operator worktree');
  }

  const safeSlug = params.slug
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28) || 'task';

  const branch = `sa/${params.sessionId}-${safeSlug}`;
  const baseWorktreesRoot = params.worktreesRoot
    ? path.resolve(params.worktreesRoot)
    : path.join(params.repoPath, '.super-agent', 'worktrees');
  const repoKey = sanitizeRepoKey(params.repoKey);
  const worktreesRoot = repoKey ? path.join(baseWorktreesRoot, repoKey) : baseWorktreesRoot;
  await fs.promises.mkdir(worktreesRoot, { recursive: true });
  const worktreePath = path.join(worktreesRoot, params.sessionId);

  if (fs.existsSync(worktreePath)) {
    if (params.strictBaseBranch) {
      let checkedOut = '';
      try {
        checkedOut = await getCheckedOutBranchExact(worktreePath);
      } catch {
        checkedOut = '';
      }
      if (checkedOut !== branch) {
        throw new Error(
          `Worktree 目录 ${worktreePath} 已存在，但当前分支为 ${checkedOut || '(detached HEAD)'}，与期望分支 ${branch} 不一致。`,
        );
      }
    }
    return { worktreePath, branch };
  }

  // Ensure repo has at least one commit before adding worktree
  try {
    await git(params.repoPath, ['rev-parse', '--verify', 'HEAD']);
  } catch {
    throw new Error('目标 Git 仓库尚无任何提交（HEAD 不存在），请先创建初始提交后再启动 Operator。');
  }

  await ensureLongPathsEnabled(params.repoPath);

  try {
    await git(params.repoPath, ['worktree', 'add', '-b', branch, worktreePath, params.baseBranch]);
  } catch (err) {
    if (params.strictBaseBranch) {
      throw new Error(
        `无法基于基准分支 "${params.baseBranch}" 创建 worktree（分支 ${branch}）: ${formatGitError(err)}`,
      );
    }
    // Fallback to HEAD if baseBranch does not exist locally
    await git(params.repoPath, ['worktree', 'add', '-b', branch, worktreePath, 'HEAD']);
  }

  return { worktreePath, branch };
}

export interface ManagedWorktreeValidationOptions {
  /** 显式指定托管 worktree 根目录集合；缺省时按平台与仓库推导默认托管根。 */
  allowedWorktreeRoots?: string[];
}

const MAX_GIT_POINTER_BYTES = 64 * 1024;
const PROTECTED_BRANCH_NAMES = new Set(['HEAD', 'main', 'master', 'dev']);
const MANAGED_OPERATOR_BRANCH_RE = /^sa\/op-[A-Za-z0-9._/-]+$/;

function isMissingPathError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function isCaseInsensitivePlatform(): boolean {
  return process.platform === 'win32' || process.platform === 'darwin';
}

function isUnsupportedWindowsNamespace(value: string): boolean {
  if (process.platform !== 'win32') return false;
  if (!value.startsWith('\\\\?\\')) return false;
  return !/^\\\\\?\\[A-Za-z]:[\\/]/.test(value) && !/^\\\\\?\\UNC\\/i.test(value);
}

function stripWindowsNamespace(value: string): string {
  if (process.platform !== 'win32') return value;
  if (/^\\\\\?\\UNC\\/i.test(value)) return `\\\\${value.slice(8)}`;
  if (/^\\\\\?\\[A-Za-z]:[\\/]/.test(value)) return value.slice(4);
  return value;
}

function normalizeCanonicalPath(value: string): string {
  return path.resolve(stripWindowsNamespace(value));
}

/**
 * 优先用 realpathSync.native 解析真实路径（覆盖 8.3 短路径、符号链接、Junction、
 * 盘符大小写与 `\\?\` 别名）；目标不存在时只解析最近的已存在祖先再拼回后缀。
 */
function canonicalizeExistingAware(input: string): string | null {
  const resolved = path.resolve(input);
  try {
    return normalizeCanonicalPath(fs.realpathSync.native(resolved));
  } catch (err) {
    if (!isMissingPathError(err)) return null;
  }

  let current = resolved;
  const suffix: string[] = [];
  while (true) {
    const parent = path.dirname(current);
    if (parent === current) return null;
    suffix.unshift(path.basename(current));
    current = parent;
    try {
      const realAncestor = normalizeCanonicalPath(fs.realpathSync.native(current));
      return normalizeCanonicalPath(path.join(realAncestor, ...suffix));
    } catch (err) {
      if (!isMissingPathError(err)) return null;
    }
  }
}

function isFilesystemRoot(value: string): boolean {
  const resolved = path.resolve(value);
  return path.dirname(resolved) === resolved || path.parse(resolved).root === resolved;
}

function normalizeForComparison(canonicalPath: string): string {
  const resolved = path.resolve(canonicalPath);
  return isCaseInsensitivePlatform() ? resolved.toLowerCase() : resolved;
}

function isRelativeOutside(rel: string): boolean {
  return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

function isStrictlyInside(parentCanonical: string, childCanonical: string): boolean {
  const rel = path.relative(normalizeForComparison(parentCanonical), normalizeForComparison(childCanonical));
  return rel !== '' && rel !== '.' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function hasParentTraversalSegment(value: string): boolean {
  // realpath 前若保留 `..`，符号链接祖先 + `..` 的 OS 解析结果会与 lexical path.resolve 不一致。
  return value.split(/[\\/]+/).some((segment) => segment === '..');
}

function defaultManagedWorktreeRoots(repoPath: string): string[] {
  const roots: string[] = [];
  const add = (candidate: string | undefined | null) => {
    if (typeof candidate !== 'string') return;
    if (!candidate.trim() || candidate.includes('\0')) return;
    if (!path.isAbsolute(candidate)) return;
    roots.push(candidate);
  };
  const addResolved = (candidate: string | undefined | null) => {
    if (typeof candidate !== 'string' || !candidate.trim()) return;
    add(path.resolve(candidate));
  };

  add(path.join(repoPath, '.super-agent', 'worktrees'));
  add(path.join(repoPath, '.super-agent-worktrees'));

  let home = '';
  try {
    home = os.homedir();
  } catch {
    home = '';
  }
  if (home) add(path.join(home, '.super-agent', 'worktrees'));

  addResolved(process.env.SUPER_AGENT_WORKTREES);
  addResolved(process.env.SUPER_AGENT_DATA_DIR ? path.join(process.env.SUPER_AGENT_DATA_DIR, 'worktrees') : null);

  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || (home ? path.join(home, 'AppData', 'Local') : '');
    if (localAppData) {
      add(path.join(localAppData, 'SuperAgent', 'worktrees'));
      add(path.join(localAppData, 'SuperAgent-dev', 'worktrees'));
    }
  } else if (process.platform === 'darwin') {
    if (home) {
      add(path.join(home, 'Library', 'Application Support', 'SuperAgent', 'worktrees'));
      add(path.join(home, 'Library', 'Application Support', 'SuperAgent-dev', 'worktrees'));
    }
  } else {
    const xdgDataHome = process.env.XDG_DATA_HOME || (home ? path.join(home, '.local', 'share') : '');
    if (xdgDataHome) {
      add(path.join(xdgDataHome, 'super-agent', 'worktrees'));
      add(path.join(xdgDataHome, 'super-agent-dev', 'worktrees'));
    }
  }

  return [...new Set(roots)];
}

function readGitDirPointer(dotGitFile: string, baseDir: string): string | null {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(dotGitFile);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size > MAX_GIT_POINTER_BYTES) return null;

  let raw: string;
  try {
    raw = fs.readFileSync(dotGitFile, 'utf8');
  } catch {
    return null;
  }
  const match = raw.match(/^\s*gitdir:\s*(.+?)\s*$/m);
  if (!match) return null;
  const rawGitDir = match[1].trim();
  if (!rawGitDir || rawGitDir.includes('\0')) return null;
  const resolved = path.isAbsolute(rawGitDir) ? rawGitDir : path.resolve(baseDir, rawGitDir);
  return canonicalizeExistingAware(resolved);
}

function resolveRepoGitDir(canonicalRepo: string): string | null {
  const dotGit = path.join(canonicalRepo, '.git');
  try {
    const stat = fs.lstatSync(dotGit);
    if (stat.isDirectory()) return canonicalizeExistingAware(dotGit);
    if (stat.isFile()) {
      return readGitDirPointer(dotGit, canonicalRepo) ?? canonicalizeExistingAware(dotGit);
    }
    if (stat.isSymbolicLink()) return canonicalizeExistingAware(dotGit);
  } catch (err) {
    if (!isMissingPathError(err)) return null;
  }
  return canonicalizeExistingAware(dotGit);
}

function validateWorktreeDotGit(canonicalRepo: string, canonicalWorktree: string): boolean {
  const dotGit = path.join(canonicalWorktree, '.git');
  let dotGitStat: fs.Stats | null = null;
  try {
    dotGitStat = fs.lstatSync(dotGit);
  } catch (err) {
    if (!isMissingPathError(err)) return false;
  }

  if (!dotGitStat) {
    // 已不在 git 树内的残留目录：仅允许空目录，非空残留可能含未提交文件，必须拒绝。
    try {
      return fs.readdirSync(canonicalWorktree).length === 0;
    } catch {
      return false;
    }
  }

  // 主仓库的 .git 是目录（或符号链接/Junction），无条件拒绝。
  if (dotGitStat.isSymbolicLink() || dotGitStat.isDirectory() || !dotGitStat.isFile()) return false;
  if (dotGitStat.size > MAX_GIT_POINTER_BYTES) return false;

  const worktreeGitDir = readGitDirPointer(dotGit, canonicalWorktree);
  if (!worktreeGitDir) return false;
  const repoGitDir = resolveRepoGitDir(canonicalRepo);
  if (!repoGitDir) return false;
  const worktreesMetaRoot = canonicalizeExistingAware(path.join(repoGitDir, 'worktrees'));
  if (!worktreesMetaRoot) return false;
  return isStrictlyInside(worktreesMetaRoot, worktreeGitDir);
}

/**
 * 校验 worktreePath 是否为受当前仓托管的合法 Operator worktree 路径。
 * 校验覆盖：空/相对/根路径、repo 相等与祖先关系、符号链接/Junction、.git
 * 目录 vs 指向主仓 `.git/worktrees/` 的常规文件、以及托管 worktrees 根 containment。
 */
export function validateManagedWorktreePath(
  repoPath: string,
  worktreePath: string,
  options?: ManagedWorktreeValidationOptions,
): boolean {
  try {
    if (typeof repoPath !== 'string' || typeof worktreePath !== 'string') return false;
    if (!repoPath.trim() || !worktreePath.trim()) return false;
    if (repoPath.includes('\0') || worktreePath.includes('\0')) return false;
    if (hasParentTraversalSegment(repoPath) || hasParentTraversalSegment(worktreePath)) return false;
    if (!path.isAbsolute(repoPath) || !path.isAbsolute(worktreePath)) return false;
    if (isUnsupportedWindowsNamespace(repoPath) || isUnsupportedWindowsNamespace(worktreePath)) return false;

    const lexicalRepo = path.resolve(repoPath);
    const lexicalWorktree = path.resolve(worktreePath);
    if (isFilesystemRoot(lexicalRepo) || isFilesystemRoot(lexicalWorktree)) return false;

    // 目标本身为符号链接/Junction 时必须在 realpath 解析前拒绝，避免被解析成合法目标而漏判。
    try {
      const lexicalStat = fs.lstatSync(lexicalWorktree);
      if (lexicalStat.isSymbolicLink() || !lexicalStat.isDirectory()) return false;
    } catch (err) {
      if (!isMissingPathError(err)) return false;
    }

    const canonicalRepo = canonicalizeExistingAware(lexicalRepo);
    const canonicalWorktree = canonicalizeExistingAware(lexicalWorktree);
    if (!canonicalRepo || !canonicalWorktree) return false;
    if (isFilesystemRoot(canonicalRepo) || isFilesystemRoot(canonicalWorktree)) return false;

    const comparableRepo = normalizeForComparison(canonicalRepo);
    const comparableWorktree = normalizeForComparison(canonicalWorktree);
    const relRepoToWorktree = path.relative(comparableRepo, comparableWorktree);
    const relWorktreeToRepo = path.relative(comparableWorktree, comparableRepo);
    if (relRepoToWorktree === '' || relWorktreeToRepo === '') return false;
    // 双向校验：worktree 不能是 repo 的父/祖先目录或包含 repo；repo 内含 worktree 合法。
    if (!isRelativeOutside(relWorktreeToRepo)) return false;

    let canonicalTargetStat: fs.Stats | null = null;
    try {
      canonicalTargetStat = fs.lstatSync(canonicalWorktree);
    } catch (err) {
      if (!isMissingPathError(err)) return false;
    }
    if (canonicalTargetStat) {
      if (canonicalTargetStat.isSymbolicLink() || !canonicalTargetStat.isDirectory()) return false;
      if (!validateWorktreeDotGit(canonicalRepo, canonicalWorktree)) return false;
    }

    const candidateRoots =
      options?.allowedWorktreeRoots !== undefined
        ? options.allowedWorktreeRoots
        : defaultManagedWorktreeRoots(canonicalRepo);
    const comparableRoots: string[] = [];
    for (const root of candidateRoots) {
      if (typeof root !== 'string' || !root.trim() || root.includes('\0')) continue;
      if (!path.isAbsolute(root)) continue;
      if (isUnsupportedWindowsNamespace(root)) continue;
      const lexicalRoot = path.resolve(root);
      if (isFilesystemRoot(lexicalRoot)) continue;
      const canonicalRoot = canonicalizeExistingAware(lexicalRoot);
      if (!canonicalRoot || isFilesystemRoot(canonicalRoot)) continue;
      comparableRoots.push(normalizeForComparison(canonicalRoot));
    }
    if (comparableRoots.length === 0) return false;

    return comparableRoots.some((root) => {
      const rel = path.relative(root, comparableWorktree);
      return rel !== '' && rel !== '.' && !rel.startsWith('..') && !path.isAbsolute(rel);
    });
  } catch {
    return false;
  }
}

/** 仅允许受管 Operator 临时分支（sa/op-*）；拒绝受保护分支与 option 注入形态。 */
export function isManagedOperatorBranch(branch: string): boolean {
  if (typeof branch !== 'string') return false;
  if (!branch) return false;
  if (PROTECTED_BRANCH_NAMES.has(branch)) return false;
  if (branch.startsWith('-')) return false;
  if (!MANAGED_OPERATOR_BRANCH_RE.test(branch)) return false;
  if (branch.includes('..') || branch.includes('//') || branch.endsWith('/') || branch.endsWith('.') || branch.endsWith('.lock')) {
    return false;
  }
  if (branch.includes('@{')) return false;
  return true;
}

async function isWorktreeClean(worktreePath: string): Promise<boolean> {
  try {
    const status = await git(worktreePath, ['status', '--porcelain']);
    return status.trim() === '';
  } catch {
    return false;
  }
}

async function removeCleanManagedWorktree(repoPath: string, worktreePath: string): Promise<boolean> {
  try {
    await git(repoPath, ['worktree', 'remove', '--', worktreePath]);
    if (!fs.existsSync(worktreePath)) return true;
  } catch {
    // git worktree remove 失败时，只允许清理空残留目录（绝不递归删除）。
  }
  try {
    if (!fs.existsSync(worktreePath)) return true;
    if (fs.readdirSync(worktreePath).length !== 0) return false;
    fs.rmdirSync(worktreePath);
    return !fs.existsSync(worktreePath);
  } catch {
    return !fs.existsSync(worktreePath);
  }
}

export async function removeWorktree(
  repoPath: string,
  worktreePath: string,
  options?: ManagedWorktreeValidationOptions,
): Promise<void> {
  if (!validateManagedWorktreePath(repoPath, worktreePath, options)) return;
  if (!fs.existsSync(worktreePath)) return;
  if (!(await isWorktreeClean(worktreePath))) return;
  await removeCleanManagedWorktree(repoPath, worktreePath);
}

/**
 * 清理已合入分支对应的 worktree 及其分支：
 * 1. 先过统一托管 worktree 安全闸门，再检查 git status --porcelain，脏或异常绝不删除；
 * 2. 仅执行不带 --force 的 git worktree remove --，失败时只允许 rmdir 空残留目录；
 * 3. 仅当 branchName 已合并入 HEAD（git branch --merged）时才删除该分支，
 *    且仅限 sa/op-* 白名单分支；未合并或受保护分支一律保留，防止代码丢失。
 */
export async function removeWorktreeAndOptionalBranch(
  repoPath: string,
  worktreePath: string,
  branchName: string,
  options?: ManagedWorktreeValidationOptions,
): Promise<{ worktreeRemoved: boolean; branchRemoved: boolean }> {
  if (!validateManagedWorktreePath(repoPath, worktreePath, options)) {
    return { worktreeRemoved: false, branchRemoved: false };
  }

  let worktreeRemoved = false;
  if (!fs.existsSync(worktreePath)) {
    worktreeRemoved = true;
  } else {
    if (!(await isWorktreeClean(worktreePath))) {
      return { worktreeRemoved: false, branchRemoved: false };
    }
    worktreeRemoved = await removeCleanManagedWorktree(repoPath, worktreePath);
  }

  let branchRemoved = false;
  if (isManagedOperatorBranch(branchName)) {
    try {
      const mergedOut = await git(repoPath, ['branch', '--merged', 'HEAD']);
      const mergedBranches = mergedOut
        .split(/\r?\n/)
        .map((s) => s.trim().replace(/^\*\s*/, ''))
        .filter(Boolean);
      if (mergedBranches.includes(branchName)) {
        await git(repoPath, ['branch', '-d', '--', branchName]);
        branchRemoved = true;
      }
    } catch {
      // ignore: keep the branch when detection fails
    }
  }

  return { worktreeRemoved, branchRemoved };
}

function sanitizeGoalSegment(value: string | undefined, fallback: string, maxLength: number): string {
  const cleaned = (value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/^-+|-+$/g, '');
  return cleaned || fallback;
}

function sanitizeGoalIntegrationBranch(value: string): string {
  const normalized = value
    .trim()
    .replace(/\\/g, '/')
    .replace(/\.{2,}/g, '-')
    .replace(/[^A-Za-z0-9._/-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/\/+/g, '/');
  const segments = normalized
    .split('/')
    .map((segment) =>
      segment
        .replace(/^[.-]+|[.-]+$/g, '')
        .replace(/\.lock$/i, '')
        .replace(/[.-]+$/g, ''),
    )
    .filter((segment) => Boolean(segment) && segment !== '.' && segment !== '..');
  const branch = segments.join('/').replace(/^[-./]+|[-./]+$/g, '');
  if (!branch || branch === '@' || branch.endsWith('.lock')) {
    throw new Error(`无效的 Goal 集成分支名: ${value}`);
  }
  return branch;
}

export async function ensureGoalIntegrationWorktree(options: {
  repoPath: string;
  worktreesDir: string;
  goalId: string;
  slug?: string;
  baseBranch: string;
  integrationBranch?: string;
}): Promise<{ branch: string; worktreePath: string; baseBranch: string }> {
  const baseBranch = options.baseBranch.trim();
  await assertLocalBranchExists(options.repoPath, baseBranch, '无法创建 Goal 集成 worktree');

  const safeGoalId = sanitizeGoalSegment(options.goalId, 'goal', 48);
  const safeSlug = sanitizeGoalSegment(options.slug, 'integration', 28);
  const branch = options.integrationBranch?.trim()
    ? sanitizeGoalIntegrationBranch(options.integrationBranch)
    : `sa/goal-${safeGoalId}-${safeSlug}`;
  const worktreesDir = path.resolve(options.worktreesDir);
  await fs.promises.mkdir(worktreesDir, { recursive: true });
  const worktreePath = path.join(worktreesDir, `goal-${safeGoalId}`);

  if (fs.existsSync(worktreePath)) {
    if (!validateManagedWorktreePath(options.repoPath, worktreePath, { allowedWorktreeRoots: [worktreesDir] })) {
      throw new Error(`Goal 集成 worktree 路径不安全或不属于当前仓库: ${worktreePath}`);
    }
    let checkedOut = '';
    try {
      checkedOut = await getCheckedOutBranchExact(worktreePath);
    } catch (err) {
      throw new Error(`无法确认 Goal 集成 worktree 当前分支: ${formatGitError(err)}`);
    }
    if (checkedOut !== branch) {
      throw new Error(
        `Goal 集成 worktree ${worktreePath} 当前签出分支为 ${checkedOut}，与目标分支 ${branch} 不一致。`,
      );
    }
    return { branch, worktreePath, baseBranch };
  }

  const branchAlreadyExists = await localBranchExists(options.repoPath, branch);
  try {
    if (branchAlreadyExists) {
      await git(options.repoPath, ['worktree', 'add', worktreePath, branch]);
    } else {
      await git(options.repoPath, ['worktree', 'add', '-b', branch, worktreePath, `refs/heads/${baseBranch}`]);
    }
  } catch (err) {
    throw new Error(`无法创建 Goal 集成 worktree（${branch}）: ${formatGitError(err)}`);
  }

  return { branch, worktreePath, baseBranch };
}

export async function mergeBranchIntoWorktree(params: {
  repoPath: string;
  targetWorktreePath: string;
  targetBranch: string;
  sourceBranch: string;
  sourceWorktreePath?: string | null;
  commitMessage?: string;
}): Promise<{ commitSha: string; merged: boolean; error?: string }> {
  let mergeAttempted = false;
  const targetWorktreePath = path.resolve(params.targetWorktreePath);
  try {
    if (!params.sourceBranch || params.sourceBranch.startsWith('-')) {
      throw new Error(`无效的源分支名: ${params.sourceBranch}`);
    }
    if (!params.targetBranch || params.targetBranch.startsWith('-')) {
      throw new Error(`无效的目标分支名: ${params.targetBranch}`);
    }
    if (
      !validateManagedWorktreePath(params.repoPath, params.targetWorktreePath, {
        allowedWorktreeRoots: [path.dirname(targetWorktreePath)],
      })
    ) {
      throw new Error(`目标 worktree 路径不安全或不属于当前仓库: ${params.targetWorktreePath}`);
    }
    if (!fs.existsSync(targetWorktreePath)) {
      throw new Error(`目标 worktree 不存在: ${params.targetWorktreePath}`);
    }

    const currentBranch = await getCheckedOutBranchExact(targetWorktreePath);
    if (currentBranch !== params.targetBranch) {
      throw new Error(
        `目标 worktree 当前签出分支为 ${currentBranch}，与目标分支 ${params.targetBranch} 不一致，已拒绝合并。`,
      );
    }

    if (await hasMergeInProgress(targetWorktreePath)) {
      throw new Error('目标 worktree 已存在未完成的 merge，已拒绝操作。');
    }

    if (params.sourceWorktreePath) {
      await commitWorktreeChangesIfNeeded(
        params.sourceWorktreePath,
        params.commitMessage?.trim() || `chore: commit pending changes on ${params.sourceBranch}`,
      );
    }

    const mergeMessage = params.commitMessage?.trim() || `merge branch '${params.sourceBranch}' into '${params.targetBranch}'`;
    mergeAttempted = true;
    await git(targetWorktreePath, ['merge', '--no-ff', '-m', mergeMessage, params.sourceBranch]);
    const sha = (await git(targetWorktreePath, ['rev-parse', '--short', 'HEAD'])).trim();
    return { commitSha: sha, merged: true };
  } catch (err) {
    if (mergeAttempted) {
      try {
        await git(targetWorktreePath, ['merge', '--abort']);
      } catch {
        // ignore
      }
    }
    return {
      commitSha: '',
      merged: false,
      error: formatMergeFailure(params.sourceBranch, params.targetBranch, err),
    };
  }
}

export async function removeGoalIntegrationWorktree(options: {
  repoPath: string;
  worktreePath: string;
  integrationBranch?: string;
  deleteBranch?: boolean;
}): Promise<{ worktreeRemoved: boolean; branchRemoved: boolean }> {
  const resolvedWorktreePath = path.resolve(options.worktreePath);
  if (
    !validateManagedWorktreePath(options.repoPath, options.worktreePath, {
      allowedWorktreeRoots: [path.dirname(resolvedWorktreePath)],
    })
  ) {
    return { worktreeRemoved: false, branchRemoved: false };
  }

  let checkedOutBranch: string | null = null;
  let worktreeRemoved = false;
  if (!fs.existsSync(resolvedWorktreePath)) {
    worktreeRemoved = true;
  } else {
    try {
      checkedOutBranch = await getCheckedOutBranchExact(resolvedWorktreePath);
    } catch {
      checkedOutBranch = null;
    }
    if (!(await isWorktreeClean(resolvedWorktreePath))) {
      return { worktreeRemoved: false, branchRemoved: false };
    }
    worktreeRemoved = await removeCleanManagedWorktree(options.repoPath, resolvedWorktreePath);
  }

  let branchRemoved = false;
  if (worktreeRemoved && options.deleteBranch === true) {
    const requestedBranch = options.integrationBranch?.trim() ?? '';
    const candidateBranch = requestedBranch || checkedOutBranch || '';
    const matchesCheckedOut = !checkedOutBranch || !requestedBranch || checkedOutBranch === requestedBranch;
    if (matchesCheckedOut && /^sa\/goal-/.test(candidateBranch)) {
      try {
        await git(options.repoPath, ['branch', '-D', '--', candidateBranch]);
        branchRemoved = true;
      } catch {
        // ignore: keep the branch when deletion is refused
      }
    }
  }

  return { worktreeRemoved, branchRemoved };
}

function parseUnifiedDiff(rawDiff: string): DiffFile[] {
  const files: DiffFile[] = [];
  const chunks = rawDiff.split(/^diff --git /m).slice(1);

  for (const chunk of chunks) {
    const linesRaw = chunk.split(/\r?\n/);
    const header = linesRaw[0] ?? '';
    const match = header.match(/^a\/(.+?)\s+b\/(.+)$/);
    const fileName = match ? match[2] : header.trim();

    let kind: 'M' | 'A' | 'D' | 'R' = 'M';
    if (chunk.includes('\nnew file mode ')) kind = 'A';
    else if (chunk.includes('\ndeleted file mode ')) kind = 'D';
    else if (chunk.includes('\nrename from ')) kind = 'R';

    let add = 0;
    let del = 0;
    const lines: DiffLine[] = [];
    let inHunk = false;

    for (const line of linesRaw.slice(1)) {
      if (line.startsWith('@@')) {
        inHunk = true;
        lines.push({ type: 'ctx', content: line });
        continue;
      }
      if (!inHunk) continue;
      if (line.startsWith('+') && !line.startsWith('+++')) {
        add++;
        lines.push({ type: 'add', content: line });
      } else if (line.startsWith('-') && !line.startsWith('---')) {
        del++;
        lines.push({ type: 'del', content: line });
      } else if (line.startsWith(' ')) {
        lines.push({ type: 'ctx', content: line });
      }
    }

    files.push({
      file: fileName,
      kind,
      add,
      del,
      lines: lines.slice(0, 180),
    });
  }

  return files;
}

/**
 * 解析 diff 基准点：优先取 baseBranch 与 HEAD 的分叉点（merge-base），
 * 避免 baseBranch（如 main）被其他分支合入新提交后，把主分支的新改动
 * 反向算成当前 worktree 的删除/修改。merge-base 失败时回退 baseBranch。
 */
async function resolveDiffBase(worktreePath: string, baseBranch?: string): Promise<string> {
  if (!baseBranch) return 'HEAD';
  try {
    const mergeBase = (await git(worktreePath, ['merge-base', baseBranch, 'HEAD'])).trim();
    if (mergeBase) return mergeBase;
  } catch {
    // fall back to baseBranch
  }
  return baseBranch;
}

async function collectUntrackedFileEntries(worktreePath: string, existing: DiffFile[]): Promise<DiffFile[]> {
  const collected: DiffFile[] = [];
  try {
    const untrackedRaw = await git(worktreePath, ['ls-files', '--others', '--exclude-standard']);
    const untrackedPaths = untrackedRaw
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 20);

    for (const relPath of untrackedPaths) {
      if (existing.some((f) => f.file === relPath) || collected.some((f) => f.file === relPath)) continue;
      const absPath = path.join(worktreePath, relPath);
      try {
        const stat = await fs.promises.stat(absPath);
        if (stat.size > 128 * 1024) {
          collected.push({
            file: relPath,
            kind: 'A',
            add: 0,
            del: 0,
            lines: [{ type: 'ctx', content: '(binary or large untracked file omitted)' }],
          });
          continue;
        }
        const content = await fs.promises.readFile(absPath, 'utf8');
        const contentLines = content.split(/\r?\n/);
        collected.push({
          file: relPath,
          kind: 'A',
          add: contentLines.length,
          del: 0,
          lines: contentLines.slice(0, 120).map((l) => ({ type: 'add' as const, content: `+ ${l}` })),
        });
      } catch {
        // skip unreadable
      }
    }
  } catch {
    // ignore
  }
  return collected;
}

export async function computeWorktreeDiff(worktreePath: string, baseBranch?: string): Promise<DiffFile[]> {
  if (!fs.existsSync(worktreePath) || !(await isGitRepo(worktreePath))) {
    return [];
  }

  const files: DiffFile[] = [];

  try {
    // Diff working tree + committed changes relative to the merge-base with
    // baseBranch (or HEAD when no baseBranch), so that new commits merged into
    // baseBranch are not misreported as deletions/modifications of this worktree.
    const diffTarget = await resolveDiffBase(worktreePath, baseBranch);
    let rawDiff = '';
    try {
      rawDiff = await git(worktreePath, ['diff', diffTarget, '--unified=3', '--no-color']);
    } catch {
      rawDiff = await git(worktreePath, ['diff', 'HEAD', '--unified=3', '--no-color']);
    }
    files.push(...parseUnifiedDiff(rawDiff));
  } catch {
    // Ignore diff errors on empty repos
  }

  // Also capture untracked new files
  files.push(...(await collectUntrackedFileEntries(worktreePath, files)));

  return files;
}

/**
 * 查询主仓库（repoDir）当前工作区的真实未提交改动：
 * 已暂存 + 未暂存（相对 HEAD）的变更，以及未跟踪的非忽略文件。
 * - 非 Git 仓库 / 工作区干净 / 未跟踪文件为空 → 返回 []；
 * - 仓库尚无任何提交（unborn HEAD）时，改为对空树列出暂存 + 未跟踪文件；
 * - 只要 repoDir 执行 git commit 后，本函数立即返回 []。
 */
export async function collectWorkspaceUncommittedDiff(repoDir: string): Promise<DiffFile[]> {
  if (!fs.existsSync(repoDir) || !(await isGitRepo(repoDir))) {
    return [];
  }

  const files: DiffFile[] = [];

  let hasHead = true;
  try {
    await git(repoDir, ['rev-parse', '--verify', 'HEAD']);
  } catch {
    hasHead = false;
  }

  try {
    // `git diff HEAD` 同时覆盖已暂存与未暂存的改动
    const rawDiff = await git(repoDir, ['diff', hasHead ? 'HEAD' : '--cached', '--unified=3', '--no-color']);
    files.push(...parseUnifiedDiff(rawDiff));
  } catch {
    // unborn HEAD 且暂存区为空时可能失败，忽略
  }

  // 未跟踪的非忽略文件
  files.push(...(await collectUntrackedFileEntries(repoDir, files)));

  return files;
}

export async function commitWorktreeChangesIfNeeded(worktreePath: string, message: string): Promise<boolean> {
  const status = (await git(worktreePath, ['status', '--porcelain'])).trim();
  if (!status) return false;
  await git(worktreePath, ['add', '-A']);
  await git(worktreePath, ['commit', '-m', message]);
  return true;
}

export async function mergeBranchIntoTarget(params: {
  repoPath: string;
  sourceBranch: string;
  targetBranch: string;
  worktreePath?: string | null;
  targetWorktreePath?: string | null;
  commitMessage: string;
}): Promise<{ commitSha: string; merged: boolean; error?: string }> {
  if (params.targetWorktreePath) {
    return mergeBranchIntoWorktree({
      repoPath: params.repoPath,
      targetWorktreePath: params.targetWorktreePath,
      targetBranch: params.targetBranch,
      sourceBranch: params.sourceBranch,
      sourceWorktreePath: params.worktreePath,
      commitMessage: params.commitMessage,
    });
  }

  try {
    if (params.worktreePath && fs.existsSync(params.worktreePath)) {
      await commitWorktreeChangesIfNeeded(params.worktreePath, params.commitMessage);
    }

    const current = await getCurrentBranch(params.repoPath);
    if (current !== params.targetBranch) {
      await git(params.repoPath, ['checkout', params.targetBranch]);
    }

    await git(params.repoPath, ['merge', '--no-ff', params.sourceBranch, '-m', params.commitMessage]);
    const sha = (await git(params.repoPath, ['rev-parse', '--short', 'HEAD'])).trim();
    return { commitSha: sha, merged: true };
  } catch (err) {
    try {
      await git(params.repoPath, ['merge', '--abort']);
    } catch {
      // ignore
    }
    return {
      commitSha: '',
      merged: false,
      error: formatMergeFailure(params.sourceBranch, params.targetBranch, err),
    };
  }
}

export async function revertMergeCommit(repoPath: string, commitSha: string): Promise<string> {
  await git(repoPath, ['revert', '-m', '1', '--no-edit', commitSha]);
  return (await git(repoPath, ['rev-parse', '--short', 'HEAD'])).trim();
}
