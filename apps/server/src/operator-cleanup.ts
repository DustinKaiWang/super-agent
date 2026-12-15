/**
 * Operator 列表自动 / 一键清理策略引擎。
 *
 * 纯 Node 22 实现，不耦合 SQLite 实例：
 * - `selectPrunableOperators` 是纯选择函数（给定候选 + 策略，返回删除/保留/保护分组）。
 * - `reclaimOperatorWorkspace` / `executeOperatorCleanup` 是安全执行器：
 *   只回收干净、已结束、非置顶 Operator 的 worktree 与 `sa/op-` 前缀临时分支，
 *   脏 worktree 绝不强制删除，避免误丢未合并代码。
 *
 * 全部 git / fs 操作都通过可注入依赖完成，便于跨平台单测。
 */
import { execFile } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_OPERATOR_MAX_KEEP = 50;
export const DEFAULT_OPERATOR_MAX_AGE_DAYS = 14;

/** 进行中 / 等待审批的 Operator 绝不允许被清理。 */
export const PROTECTED_OPERATOR_STATUSES = new Set(['running', 'queued', 'waiting_approval']);

/** 临时 Operator 分支统一前缀，只有该前缀的分支才允许尝试删除（且仅限已合并分支）。 */
export const OPERATOR_BRANCH_PREFIX = 'sa/op-';

export interface PrunableOperatorCandidate {
  id: string;
  projectId: string;
  role: 'commander' | 'operator';
  status: string;
  pinned?: boolean;
  branch?: string | null;
  worktreePath?: string | null;
  /** ISO string */
  updatedAt: string;
  createdAt?: string;
}

export type OperatorCleanupMode = 'auto' | 'all_finished';

export interface SelectPrunableOptions {
  mode: OperatorCleanupMode;
  /** default 50（仅 auto 模式生效） */
  maxKeep?: number;
  /** default 14（仅 auto 模式生效） */
  maxAgeDays?: number;
  /** default Date.now() */
  nowMs?: number;
}

export interface PruneSelection {
  toDelete: PrunableOperatorCandidate[];
  /** active / waiting_approval / pinned 等 Operator 被硬保护跳过的数量 */
  protectedCount: number;
  /** auto 策略下保留下来的已结束 Operator 数量 */
  keptCount: number;
}

export interface ReclaimWorkspaceResult {
  /** 是否实际尝试了回收（worktree 不存在等情况为 false） */
  attempted: boolean;
  worktreeRemoved: boolean;
  branchDeleted: boolean;
  /** worktree 存在未提交改动，出于安全跳过删除 */
  skippedDirty: boolean;
}

/** 可注入的回收依赖（单测注入 fake，避免跨平台真实 fs/git）。 */
export interface ReclaimWorkspaceDeps {
  exists?: (p: string) => boolean;
  /** 在 cwd 下执行 `git <args...>` */
  runGit?: (cwd: string, args: string[]) => Promise<{ stdout: string }>;
  rmDir?: (p: string) => void;
}

const DAY_MS = 86_400_000;

function defaultRunGit(cwd: string, args: string[]): Promise<{ stdout: string }> {
  return execFileAsync('git', ['-C', cwd, ...args], { windowsHide: true }) as Promise<{
    stdout: string;
  }>;
}

export function resolveReclaimDeps(deps?: ReclaimWorkspaceDeps): Required<ReclaimWorkspaceDeps> {
  return {
    exists: deps?.exists ?? ((p: string) => existsSync(p)),
    runGit: deps?.runGit ?? defaultRunGit,
    rmDir: deps?.rmDir ?? ((p: string) => rmSync(p, { recursive: true, force: false })),
  };
}

function isProtected(candidate: PrunableOperatorCandidate): boolean {
  if (candidate.pinned === true) return true;
  return PROTECTED_OPERATOR_STATUSES.has(candidate.status);
}

function candidateTimestampMs(candidate: PrunableOperatorCandidate): number {
  const raw = candidate.updatedAt || candidate.createdAt || '';
  const ms = Date.parse(raw);
  // 无效时间视为最旧，排序垫底，优先被 auto 策略清理。
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * 纯选择函数：从候选列表中挑选可清理的 Operator。
 * - 忽略 Commander；
 * - pinned / 进行中状态绝对不删（计入 protectedCount）；
 * - 其余已结束候选按 updatedAt 降序（最新在前）；
 * - `all_finished`：全部删除；`auto`：超过 maxKeep 或超过 maxAgeDays TTL 的删除。
 */
export function selectPrunableOperators(
  candidates: readonly PrunableOperatorCandidate[],
  options: SelectPrunableOptions,
): PruneSelection {
  const mode = options.mode;
  const maxKeep = Math.max(0, options.maxKeep ?? DEFAULT_OPERATOR_MAX_KEEP);
  const maxAgeDays = Math.max(0, options.maxAgeDays ?? DEFAULT_OPERATOR_MAX_AGE_DAYS);
  const nowMs = options.nowMs ?? Date.now();

  const operatorCandidates = candidates.filter((c) => c.role === 'operator');
  const protectedCandidates = operatorCandidates.filter(isProtected);
  const pruneCandidates = operatorCandidates
    .filter((c) => !isProtected(c))
    .sort((a, b) => {
      const diff = candidateTimestampMs(b) - candidateTimestampMs(a);
      return diff !== 0 ? diff : a.id.localeCompare(b.id);
    });

  const protectedCount = protectedCandidates.length;

  if (mode === 'all_finished') {
    return { toDelete: [...pruneCandidates], protectedCount, keptCount: 0 };
  }

  const maxAgeMs = maxAgeDays * DAY_MS;
  const toDelete: PrunableOperatorCandidate[] = [];
  const kept: PrunableOperatorCandidate[] = [];
  pruneCandidates.forEach((candidate, index) => {
    const ageMs = nowMs - candidateTimestampMs(candidate);
    if (index >= maxKeep || ageMs > maxAgeMs) {
      toDelete.push(candidate);
    } else {
      kept.push(candidate);
    }
  });

  return { toDelete, protectedCount, keptCount: kept.length };
}

/**
 * 安全回收单个 Operator 的 worktree / 临时分支：
 * - 仅当 worktreePath 在文件系统真实存在时才尝试；
 * - `git status --porcelain` 非空（有未提交脏改动）→ 绝不删除，记录 skippedDirty；
 * - 干净 → `worktree remove`（失败时 fallback 清理残留空目录）；
 * - 分支以 `sa/op-` 开头 → 尝试 `branch -d`（小写 -d，只删已合并分支，未合并安全跳过）。
 */
export async function reclaimOperatorWorkspace(
  repoPath: string,
  candidate: PrunableOperatorCandidate,
  deps?: ReclaimWorkspaceDeps,
): Promise<ReclaimWorkspaceResult> {
  const { exists, runGit, rmDir } = resolveReclaimDeps(deps);
  const worktreePath = candidate.worktreePath || null;
  if (!worktreePath || !exists(worktreePath)) {
    return { attempted: false, worktreeRemoved: false, branchDeleted: false, skippedDirty: false };
  }

  // 脏 worktree 保护：有未提交改动绝不强制删除。
  let statusStdout = '';
  try {
    const res = await runGit(worktreePath, ['status', '--porcelain']);
    statusStdout = res?.stdout ?? '';
  } catch {
    // 无法确认状态时按“脏”处理，宁可不删。
    return {
      attempted: true,
      worktreeRemoved: false,
      branchDeleted: false,
      skippedDirty: true,
    };
  }
  if (statusStdout.trim() !== '') {
    return { attempted: true, worktreeRemoved: false, branchDeleted: false, skippedDirty: true };
  }

  let worktreeRemoved = false;
  try {
    await runGit(repoPath, ['worktree', 'remove', worktreePath]);
    worktreeRemoved = true;
  } catch {
    // worktree remove 失败时兜底清理残留目录（此时已确认干净）。
    try {
      if (exists(worktreePath)) {
        rmDir(worktreePath);
        worktreeRemoved = true;
      }
    } catch {
      worktreeRemoved = false;
    }
  }

  const branch = candidate.branch || '';
  let branchDeleted = false;
  if (branch.startsWith(OPERATOR_BRANCH_PREFIX)) {
    try {
      await runGit(repoPath, ['branch', '-d', branch]);
      branchDeleted = true;
    } catch {
      // 未合并分支 git 会拒绝删除，安全跳过即可。
      branchDeleted = false;
    }
  }

  return { attempted: true, worktreeRemoved, branchDeleted, skippedDirty: false };
}

export interface ExecuteOperatorCleanupParams {
  candidates: readonly PrunableOperatorCandidate[];
  mode: OperatorCleanupMode;
  /** projectId -> 仓库根路径，用于 worktree remove / branch -d */
  repoPathByProject?: Record<string, string> | Map<string, string>;
  deleteSession?: (id: string) => Promise<void> | void;
  maxKeep?: number;
  maxAgeDays?: number;
  nowMs?: number;
  reclaimDeps?: ReclaimWorkspaceDeps;
}

export interface OperatorCleanupStats {
  deletedIds: string[];
  deletedCount: number;
  reclaimedWorktrees: number;
  deletedBranches: number;
  skippedDirtyWorktrees: number;
  protectedCount: number;
  keptCount: number;
}

function resolveRepoPath(
  repoPathByProject: ExecuteOperatorCleanupParams['repoPathByProject'],
  projectId: string,
): string | null {
  if (!repoPathByProject) return null;
  if (repoPathByProject instanceof Map) return repoPathByProject.get(projectId) ?? null;
  return repoPathByProject[projectId] ?? null;
}

/**
 * 批量执行清理：
 * - 按项目分组分别应用 `maxKeep` / `maxAgeDays`（各项目独立计数，不跨项目互挤）；
 * - 依次安全回收 worktree（单条失败不阻断整体）；
 * - 调用 `deleteSession(candidate.id)` 删除会话记录；
 * - 返回详细统计。
 */
export async function executeOperatorCleanup(
  params: ExecuteOperatorCleanupParams,
): Promise<OperatorCleanupStats> {
  const {
    candidates,
    mode,
    repoPathByProject,
    deleteSession,
    maxKeep,
    maxAgeDays,
    nowMs,
    reclaimDeps,
  } = params;

  const stats: OperatorCleanupStats = {
    deletedIds: [],
    deletedCount: 0,
    reclaimedWorktrees: 0,
    deletedBranches: 0,
    skippedDirtyWorktrees: 0,
    protectedCount: 0,
    keptCount: 0,
  };

  // 按项目分组，逐项目独立应用清理策略。
  const byProject = new Map<string, PrunableOperatorCandidate[]>();
  for (const candidate of candidates) {
    const list = byProject.get(candidate.projectId);
    if (list) list.push(candidate);
    else byProject.set(candidate.projectId, [candidate]);
  }

  const toDelete: PrunableOperatorCandidate[] = [];
  for (const [projectId, projectCandidates] of byProject) {
    const selection = selectPrunableOperators(projectCandidates, {
      mode,
      maxKeep,
      maxAgeDays,
      nowMs,
    });
    toDelete.push(...selection.toDelete);
    stats.protectedCount += selection.protectedCount;
    stats.keptCount += selection.keptCount;
  }

  for (const candidate of toDelete) {
    // 1) 先安全回收 worktree / 临时分支（失败不阻断整体清理）。
    const repoPath = resolveRepoPath(repoPathByProject, candidate.projectId);
    if (repoPath && candidate.worktreePath) {
      try {
        const reclaimed = await reclaimOperatorWorkspace(repoPath, candidate, reclaimDeps);
        if (reclaimed.skippedDirty) stats.skippedDirtyWorktrees += 1;
        if (reclaimed.worktreeRemoved) stats.reclaimedWorktrees += 1;
        if (reclaimed.branchDeleted) stats.deletedBranches += 1;
      } catch {
        // 单条回收失败不阻断整体清理。
      }
    } else if (candidate.worktreePath) {
      // 无 repoPath 无法安全回收时，跳过该条 worktree 清理，不影响会话删除。
    }

    // 2) 删除会话记录（失败不阻断整体清理，也不计入 deletedIds）。
    try {
      await deleteSession?.(candidate.id);
      stats.deletedIds.push(candidate.id);
      stats.deletedCount += 1;
    } catch {
      // 删除失败不阻断整体清理。
    }
  }

  return stats;
}
