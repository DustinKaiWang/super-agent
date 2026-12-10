import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { DiffFile, DiffLine } from '@super-agent/protocol';

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    maxBuffer: 10 * 1024 * 1024,
    windowsHide: true,
  });
  return stdout;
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

export async function ensureWorktree(params: {
  repoPath: string;
  sessionId: string;
  slug: string;
  baseBranch: string;
  worktreesRoot?: string;
}): Promise<{ worktreePath: string; branch: string }> {
  const safeSlug = params.slug
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28) || 'task';

  const branch = `sa/${params.sessionId}-${safeSlug}`;
  const worktreesRoot = params.worktreesRoot
    ? path.resolve(params.worktreesRoot)
    : path.join(params.repoPath, '.super-agent', 'worktrees');
  await fs.promises.mkdir(worktreesRoot, { recursive: true });
  const worktreePath = path.join(worktreesRoot, params.sessionId);

  if (fs.existsSync(worktreePath)) {
    return { worktreePath, branch };
  }

  // Ensure repo has at least one commit before adding worktree
  try {
    await git(params.repoPath, ['rev-parse', '--verify', 'HEAD']);
  } catch {
    throw new Error('目标 Git 仓库尚无任何提交（HEAD 不存在），请先创建初始提交后再启动 Operator。');
  }

  try {
    await git(params.repoPath, ['worktree', 'add', '-b', branch, worktreePath, params.baseBranch]);
  } catch {
    // Fallback to HEAD if baseBranch does not exist locally
    await git(params.repoPath, ['worktree', 'add', '-b', branch, worktreePath, 'HEAD']);
  }

  return { worktreePath, branch };
}

export async function removeWorktree(repoPath: string, worktreePath: string): Promise<void> {
  try {
    await git(repoPath, ['worktree', 'remove', '--force', worktreePath]);
  } catch {
    // Ignore if already removed
  }
}

/**
 * 清理已合入分支对应的 worktree 及其分支：
 * 1. 总是尽力移除 worktreePath（git worktree remove --force 失败时回退 fs.rm 释放磁盘）；
 * 2. 仅当 branchName 已合并入 HEAD（git branch --merged）时才删除该分支，
 *    未合并分支一律保留，防止代码丢失。
 */
export async function removeWorktreeAndOptionalBranch(
  repoPath: string,
  worktreePath: string,
  branchName: string
): Promise<{ worktreeRemoved: boolean; branchRemoved: boolean }> {
  let worktreeRemoved = false;
  try {
    await git(repoPath, ['worktree', 'remove', '--force', worktreePath]);
  } catch {
    // git 层面移除失败（如路径未注册），回退直接删目录以释放磁盘
  }
  if (!fs.existsSync(worktreePath)) {
    worktreeRemoved = true;
  } else {
    try {
      await fs.promises.rm(worktreePath, { recursive: true, force: true });
    } catch {
      // ignore
    }
    worktreeRemoved = !fs.existsSync(worktreePath);
  }

  let branchRemoved = false;
  if (branchName) {
    try {
      const mergedOut = await git(repoPath, ['branch', '--merged', 'HEAD']);
      const mergedBranches = mergedOut
        .split(/\r?\n/)
        .map((s) => s.trim().replace(/^\*\s*/, ''))
        .filter(Boolean);
      if (mergedBranches.includes(branchName)) {
        await git(repoPath, ['branch', '-d', branchName]);
        branchRemoved = true;
      }
    } catch {
      // ignore: keep the branch when detection fails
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
  commitMessage: string;
}): Promise<{ commitSha: string; merged: boolean; error?: string }> {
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
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function revertMergeCommit(repoPath: string, commitSha: string): Promise<string> {
  await git(repoPath, ['revert', '-m', '1', '--no-edit', commitSha]);
  return (await git(repoPath, ['rev-parse', '--short', 'HEAD'])).trim();
}
