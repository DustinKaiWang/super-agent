import fs from 'node:fs';
import path from 'node:path';
import type { WorkspaceRepo, WorkspaceType } from '@super-agent/protocol';
import { WORKSPACE_SCAN_SKIP_DIRS, normalizeRepoId } from './workspace-limits.js';

/**
 * 工作区拓扑探测：判定一个项目目录是单仓库、多仓库还是无 git，
 * 并产出统一的 `WorkspaceRepo[]` 清单（repoId = 工作区内的 posix 相对路径）。
 *
 * 安全基线：所有 `.git` 判定都走 `fs.promises.lstat`，不跟随 symlink / Junction，
 * 避免把工作区外的仓库（或被链接进来的目录）误当成子仓。
 */

export interface DetectWorkspaceTopologyOptions {
  /** 子目录扫描深度（相对工作区根，默认 2）。0 表示只看根仓。 */
  maxDepth?: number;
}

export interface WorkspaceTopology {
  workspaceType: WorkspaceType;
  repos: WorkspaceRepo[];
  defaultBranch: string;
}

export interface ResolvedWorkspaceRepoRoot {
  /** 归一化后的 repoId；根仓 / 未指定时为 null。 */
  repoId: string | null;
  repoRoot: string;
  repo?: WorkspaceRepo;
}

const DEFAULT_MAX_DEPTH = 2;
const MAX_SCAN_DEPTH_LIMIT = 8;
const FALLBACK_BRANCH = 'main';

function normalizeMaxDepth(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_MAX_DEPTH;
  return Math.min(Math.max(0, Math.floor(value)), MAX_SCAN_DEPTH_LIMIT);
}

type GitEntryKind = 'git-dir' | 'git-pointer' | null;

/** 判定 `dir/.git` 形态：仅接受真实目录（普通仓库）或常规文件（worktree / submodule 指针）。 */
async function inspectGitEntry(dir: string): Promise<GitEntryKind> {
  try {
    const stat = await fs.promises.lstat(path.join(dir, '.git'));
    if (stat.isSymbolicLink()) return null;
    if (stat.isDirectory()) return 'git-dir';
    if (stat.isFile()) return 'git-pointer';
    return null;
  } catch {
    return null;
  }
}

/** 从 `.git` 实体解析出真正的 git 目录（兼容 `gitdir: <rel-or-abs>` 指针文件）。 */
async function resolveGitDir(dir: string): Promise<string | null> {
  const gitEntryPath = path.join(dir, '.git');
  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(gitEntryPath);
  } catch {
    return null;
  }
  if (stat.isSymbolicLink()) return null;
  if (stat.isDirectory()) return gitEntryPath;
  if (!stat.isFile()) return null;

  try {
    const pointer = await fs.promises.readFile(gitEntryPath, 'utf8');
    const match = /^\s*gitdir:\s*(.+?)\s*$/m.exec(pointer.slice(0, 4096));
    if (!match) return null;
    return path.resolve(dir, match[1]);
  } catch {
    return null;
  }
}

/**
 * 探测仓库当前/默认分支：直接读 `<gitDir>/HEAD`（不依赖 git 可执行文件，也不受
 * 本地配置影响）。空仓的 HEAD 仍是 `ref: refs/heads/<branch>`，因此能拿到真实默认分支；
 * detached HEAD 或任何异常统一兜底 `'main'`。
 */
async function detectDefaultBranch(repoDir: string): Promise<string> {
  const gitDir = await resolveGitDir(repoDir);
  if (!gitDir) return FALLBACK_BRANCH;
  try {
    const head = (await fs.promises.readFile(path.join(gitDir, 'HEAD'), 'utf8')).trim();
    const refMatch = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
    if (refMatch) {
      const branch = refMatch[1].trim();
      if (branch) return branch;
    }
  } catch {
    return FALLBACK_BRANCH;
  }
  return FALLBACK_BRANCH;
}

interface ScannedRepo {
  relPath: string;
  defaultBranch: string;
}

/**
 * 扫描工作区下 depth ≤ maxDepth 的子目录，命中 `.git` 后立即停止向该子仓更深递归
 * （子仓内部不会再被当成独立仓库）。symlink / Junction 一律跳过。
 */
async function scanSubRepos(rootDir: string, maxDepth: number): Promise<ScannedRepo[]> {
  const found: ScannedRepo[] = [];

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth >= maxDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const name = entry.name;
      if (!name || name === '.' || name === '..') continue;
      if (WORKSPACE_SCAN_SKIP_DIRS.has(name)) continue;
      const childPath = path.join(dir, name);
      let stat: fs.Stats;
      try {
        stat = await fs.promises.lstat(childPath);
      } catch {
        continue;
      }
      // lstat 判定：symlink / Junction 绝不进入（Dirent 的类型信息不足以排除 Junction）。
      if (stat.isSymbolicLink() || !stat.isDirectory()) continue;

      const gitEntry = await inspectGitEntry(childPath);
      if (gitEntry) {
        const relPath = path.relative(rootDir, childPath).split(path.sep).join('/');
        found.push({ relPath, defaultBranch: await detectDefaultBranch(childPath) });
        continue; // 命中子仓后不再往更深处递归
      }
      await walk(childPath, depth + 1);
    }
  };

  await walk(rootDir, 0);
  return found;
}

function repoDisplayName(dir: string, relPath: string): string {
  const base = path.basename(dir) || path.basename(relPath) || relPath;
  return base || FALLBACK_BRANCH;
}

/**
 * 探测工作区拓扑：
 * - 根有 `.git` → `single-git`（根仓 repoId = `'.'`，depth 内嵌套仓标 `isSubmodule: true`）；
 * - 根无 `.git` 但子目录有 → `multi-git`（即使只有 1 个子仓）；
 * - 都没有 → `no-git`，`repos = []`，`defaultBranch = 'main'`。
 */
export async function detectWorkspaceTopology(
  workspacePath: string,
  opts?: DetectWorkspaceTopologyOptions,
): Promise<WorkspaceTopology> {
  if (typeof workspacePath !== 'string' || !workspacePath.trim() || workspacePath.includes('\0')) {
    throw new Error('无效的工作区路径：必须是非空字符串。');
  }
  const rootDir = path.resolve(workspacePath);
  const maxDepth = normalizeMaxDepth(opts?.maxDepth);

  const rootGitEntry = await inspectGitEntry(rootDir);
  if (rootGitEntry) {
    const defaultBranch = await detectDefaultBranch(rootDir);
    const rootRepo: WorkspaceRepo = {
      repoId: '.',
      name: path.basename(rootDir) || rootDir,
      relPath: '',
      defaultBranch,
    };
    const nested = await scanSubRepos(rootDir, maxDepth);
    const repos: WorkspaceRepo[] = [
      rootRepo,
      ...nested.map<WorkspaceRepo>((repo) => ({
        repoId: repo.relPath,
        name: repoDisplayName(repo.relPath, repo.relPath),
        relPath: repo.relPath,
        defaultBranch: repo.defaultBranch || FALLBACK_BRANCH,
        isSubmodule: true,
      })),
    ];
    repos.sort((a, b) => (a.repoId < b.repoId ? -1 : a.repoId > b.repoId ? 1 : 0));
    return { workspaceType: 'single-git', repos, defaultBranch };
  }

  const nested = await scanSubRepos(rootDir, maxDepth);
  if (nested.length > 0) {
    const repos = nested
      .map<WorkspaceRepo>((repo) => ({
        repoId: repo.relPath,
        name: repoDisplayName(repo.relPath, repo.relPath),
        relPath: repo.relPath,
        defaultBranch: repo.defaultBranch || FALLBACK_BRANCH,
      }))
      .sort((a, b) => (a.repoId < b.repoId ? -1 : a.repoId > b.repoId ? 1 : 0));
    return {
      workspaceType: 'multi-git',
      repos,
      defaultBranch: repos[0]?.defaultBranch || FALLBACK_BRANCH,
    };
  }

  return { workspaceType: 'no-git', repos: [], defaultBranch: FALLBACK_BRANCH };
}

function canonicalizeExistingAware(input: string): string | null {
  const resolved = path.resolve(input);
  try {
    return path.resolve(fs.realpathSync.native(resolved));
  } catch {
    // 目标不存在时，解析最近的已存在祖先再拼回后缀。
  }
  let current = resolved;
  const suffix: string[] = [];
  while (true) {
    const parent = path.dirname(current);
    if (parent === current) return null;
    suffix.unshift(path.basename(current));
    current = parent;
    try {
      return path.resolve(fs.realpathSync.native(current), ...suffix);
    } catch {
      // 继续上溯
    }
  }
}

function comparablePath(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === 'win32' || process.platform === 'darwin' ? resolved.toLowerCase() : resolved;
}

function isStrictlyInside(parentPath: string, childPath: string): boolean {
  const rel = path.relative(comparablePath(parentPath), comparablePath(childPath));
  return rel !== '' && rel !== '.' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * 把 repoId 解析为磁盘上的仓库根目录。
 * - repoId 为空 / `'.'` → 工作区根，`repoId: null`（根仓）；
 * - 子仓 repoId 必须存在于 `repos`，且 `path.resolve(workspacePath, relPath)` 严格位于
 *   工作区内部（防 `../` 穿越与 symlink 越界），否则抛出明确 Error。
 */
export function resolveWorkspaceRepoRoot(
  workspacePath: string,
  repos: WorkspaceRepo[],
  repoId?: string | null,
): ResolvedWorkspaceRepoRoot {
  if (typeof workspacePath !== 'string' || !workspacePath.trim() || workspacePath.includes('\0')) {
    throw new Error('无效的工作区路径：必须是非空字符串。');
  }
  const rootDir = path.resolve(workspacePath);

  const rawId = typeof repoId === 'string' ? repoId.trim() : '';
  if (!rawId) return { repoId: null, repoRoot: rootDir };

  // `normalizeRepoId` 会拒绝绝对路径与 `..` 穿越段，这里把错误转成面向调用方的明确提示。
  let normalized: string;
  try {
    normalized = normalizeRepoId(rawId);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`无效的 repoId "${repoId}": ${reason}`);
  }
  if (normalized === '.') return { repoId: null, repoRoot: rootDir };

  const inventory = Array.isArray(repos) ? repos : [];
  const repo = inventory.find((item) => item && item.repoId === normalized);
  if (!repo) {
    const known = inventory.map((item) => item?.repoId).filter(Boolean).join(', ') || '(无)';
    throw new Error(`repoId "${normalized}" 不在工作区仓库清单中（可用: ${known}）。`);
  }

  const repoRelPath = typeof repo.relPath === 'string' ? repo.relPath.trim() : '';
  if (!repoRelPath) {
    throw new Error(`仓库 "${normalized}" 缺少 relPath，无法定位其仓库根目录。`);
  }
  if (repoRelPath.includes('\0')) {
    throw new Error(`仓库 "${normalized}" 的 relPath 非法（包含空字符）。`);
  }
  if (path.isAbsolute(repoRelPath) || repoRelPath.split(/[\\/]+/).some((seg) => seg === '..')) {
    throw new Error(`仓库 "${normalized}" 的 relPath 必须是工作区内的相对路径: ${repo.relPath}`);
  }

  const repoRoot = path.resolve(rootDir, repoRelPath);
  if (!isStrictlyInside(rootDir, repoRoot)) {
    throw new Error(`仓库 "${normalized}" 的路径越出工作区边界: ${repoRoot}`);
  }

  // 存在时再做 realpath 复核，拦截通过 symlink / Junction 逃出工作区的形态。
  const canonicalRoot = canonicalizeExistingAware(rootDir);
  const canonicalRepoRoot = canonicalizeExistingAware(repoRoot);
  if (canonicalRoot && canonicalRepoRoot && !isStrictlyInside(canonicalRoot, canonicalRepoRoot)) {
    throw new Error(`仓库 "${normalized}" 的真实路径越出工作区边界: ${canonicalRepoRoot}`);
  }

  return { repoId: normalized, repoRoot, repo };
}
