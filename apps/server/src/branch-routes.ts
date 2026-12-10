import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Hono } from 'hono';
import { z } from 'zod';
import type { Project } from '@super-agent/protocol';

const execFileAsync = promisify(execFile);

/** Dependencies injected so the routes stay decoupled from the concrete db. */
export interface BranchRouteDeps {
  getProject: (id: string) => Project | null;
  setDefaultBranch: (projectId: string, branch: string) => void;
  /** Push an updated project list to connected clients after a branch mutation. */
  broadcastProjects?: () => void;
}

export interface BranchListResponse {
  isGitRepo: boolean;
  currentBranch: string | null;
  branches: string[];
  hasChanges: boolean;
}

/** Run git with an argument array (never a shell string) to avoid injection. */
async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  });
  return stdout;
}

function errorDetail(err: unknown): string {
  if (err && typeof err === 'object') {
    const e = err as { stderr?: string; stdout?: string; message?: string };
    return [e.stderr, e.stdout, e.message].filter(Boolean).join('\n');
  }
  return String(err);
}

export async function isGitRepository(repoPath: string): Promise<boolean> {
  try {
    const out = await runGit(repoPath, ['rev-parse', '--is-inside-work-tree']);
    return out.trim() === 'true';
  } catch {
    return false;
  }
}

/**
 * Resolve the current branch. `symbolic-ref --short HEAD` also works for a
 * just-initialized repository that has no commits yet, where `rev-parse` can
 * not resolve HEAD. Detached HEAD resolves to null.
 */
export async function getCurrentBranchName(repoPath: string): Promise<string | null> {
  try {
    const out = await runGit(repoPath, ['symbolic-ref', '--short', 'HEAD']);
    const name = out.trim();
    if (name) return name;
  } catch {
    // Fall through to rev-parse (detached HEAD or unexpected state).
  }
  try {
    const out = await runGit(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const name = out.trim();
    return name && name !== 'HEAD' ? name : null;
  } catch {
    return null;
  }
}

export async function listLocalBranches(repoPath: string): Promise<string[]> {
  try {
    const out = await runGit(repoPath, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']);
    return out
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

async function branchStatus(repoPath: string): Promise<BranchListResponse> {
  if (!(await isGitRepository(repoPath))) {
    return { isGitRepo: false, currentBranch: null, branches: [], hasChanges: false };
  }

  const currentBranch = await getCurrentBranchName(repoPath);
  const branches = await listLocalBranches(repoPath);
  // A freshly initialized repo has no refs/heads entry yet; still expose the
  // symbolic current branch so the caller can render/select it.
  if (currentBranch && !branches.includes(currentBranch)) {
    branches.unshift(currentBranch);
  }
  // Hide ephemeral Operator branches (`sa/op-*` and legacy `wt/op-*`) from the
  // work-target branch picker so users only see durable branches.
  const isEphemeralOperatorBranch = (name: string) => /^(?:sa|wt)\/op-/.test(name);
  const unique = Array.from(new Set(branches))
    .filter((name) => !isEphemeralOperatorBranch(name))
    .sort((a, b) => a.localeCompare(b));

  let hasChanges = false;
  try {
    const out = await runGit(repoPath, ['status', '--porcelain']);
    hasChanges = out.trim().length > 0;
  } catch {
    hasChanges = false;
  }

  return { isGitRepo: true, currentBranch, branches: unique, hasChanges };
}

const CheckoutBodySchema = z.object({ branch: z.string() });
const CreateBranchBodySchema = z.object({ name: z.string() });

const CONFLICT_PATTERN =
  /would be overwritten by checkout|local changes|please commit your changes|stash them before/i;

/**
 * Validate a git branch name conservatively (defense-in-depth on top of the
 * array-based execFile): only letters/digits/`-_.\/`, must not start with `-`
 * or `.`, and must not contain path traversal / empty segments / `.lock`.
 */
function isValidBranchName(name: string): boolean {
  if (!name || name.startsWith('-') || name.startsWith('.')) return false;
  if (!/^[A-Za-z0-9._\/-]+$/.test(name)) return false;
  if (name.includes('..') || name.includes('//') || name.endsWith('/') || name.endsWith('.')) return false;
  if (name.endsWith('.lock')) return false;
  return true;
}

export function createBranchRoutes(deps: BranchRouteDeps): Hono {
  const app = new Hono();

  app.get('/api/projects/:id/branches', async (c) => {
    const project = deps.getProject(c.req.param('id'));
    if (!project) return c.json({ error: 'Project not found' }, 404);
    return c.json(await branchStatus(project.repoPath));
  });

  // Create a durable `sa/` work-target branch and check it out.
  app.post('/api/projects/:id/branches', async (c) => {
    const projectId = c.req.param('id');
    const project = deps.getProject(projectId);
    if (!project) return c.json({ error: 'Project not found' }, 404);

    let body: z.infer<typeof CreateBranchBodySchema>;
    try {
      body = CreateBranchBodySchema.parse(await c.req.json());
    } catch {
      return c.json({ error: '分支名无效' }, 400);
    }

    const rawName = body.name.trim();
    if (!rawName) return c.json({ error: '分支名不能为空' }, 400);
    // Reject option-like / relative names before prefixing, so `-bad` never
    // becomes the valid-looking `sa/-bad`.
    if (rawName.startsWith('-') || rawName.startsWith('.')) {
      return c.json({ error: '分支名无效：不能以 - 或 . 开头' }, 400);
    }
    const branch = rawName.startsWith('sa/') ? rawName : `sa/${rawName}`;
    if (!isValidBranchName(branch)) {
      return c.json({ error: '分支名无效：仅允许字母、数字、-、_、/ 和 .，且不能以 - 或 . 开头' }, 400);
    }

    const status = await branchStatus(project.repoPath);
    if (!status.isGitRepo) {
      return c.json({ error: '项目目录不是 Git 仓库' }, 400);
    }
    if (status.branches.includes(branch)) {
      return c.json({ error: `分支已存在：${branch}` }, 409);
    }

    try {
      await runGit(project.repoPath, ['checkout', '-b', branch]);
    } catch (err) {
      const detail = errorDetail(err);
      if (CONFLICT_PATTERN.test(detail)) {
        return c.json({ error: '创建分支失败：当前工作区存在冲突修改，请先提交或暂存' }, 409);
      }
      if (/already exists/i.test(detail)) {
        return c.json({ error: `分支已存在：${branch}` }, 409);
      }
      const message = detail.trim().split('\n').filter(Boolean)[0] ?? '未知错误';
      return c.json({ error: `创建分支失败：${message}` }, 400);
    }

    deps.setDefaultBranch(projectId, branch);
    deps.broadcastProjects?.();
    return c.json({ ok: true, branch, currentBranch: branch }, 201);
  });

  app.post('/api/projects/:id/checkout', async (c) => {
    const projectId = c.req.param('id');
    const project = deps.getProject(projectId);
    if (!project) return c.json({ error: 'Project not found' }, 404);

    let body: z.infer<typeof CheckoutBodySchema>;
    try {
      body = CheckoutBodySchema.parse(await c.req.json());
    } catch {
      return c.json({ error: '分支名无效' }, 400);
    }

    const branch = body.branch.trim();
    // Reject empty names and leading dashes so a value can never be parsed as
    // a git option (defense-in-depth on top of the array-based execFile).
    if (!branch || branch.startsWith('-')) {
      return c.json({ error: '分支名无效' }, 400);
    }

    const status = await branchStatus(project.repoPath);
    if (!status.isGitRepo) {
      return c.json({ error: '项目目录不是 Git 仓库' }, 400);
    }
    if (!status.branches.includes(branch)) {
      return c.json({ error: '分支不存在' }, 400);
    }

    try {
      await runGit(project.repoPath, ['checkout', branch]);
    } catch (err) {
      const detail = errorDetail(err);
      if (CONFLICT_PATTERN.test(detail)) {
        return c.json({ error: '切换分支失败：当前工作区存在冲突修改，请先提交或暂存' }, 409);
      }
      const message = detail.trim().split('\n').filter(Boolean)[0] ?? '未知错误';
      return c.json({ error: `切换分支失败：${message}` }, 400);
    }

    deps.setDefaultBranch(projectId, branch);
    deps.broadcastProjects?.();
    return c.json({ ok: true, currentBranch: branch });
  });

  return app;
}
