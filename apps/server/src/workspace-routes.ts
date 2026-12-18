import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { Hono } from 'hono';
import {
  GLOBAL_PROJECT_ID,
  type Project,
  type WorkspaceRepo,
  type WorkspaceType,
} from '@super-agent/protocol';
import {
  buildGitEnv,
  detectWorkspaceTopology,
  type WorkspaceTopology,
} from '@super-agent/node-runtime';

const execFileAsync = promisify(execFile);

export interface WorkspaceTopologyProbeResult extends WorkspaceTopology {
  truncated?: boolean;
}

export interface WorkspaceSnapshot {
  workspaceType: WorkspaceType;
  defaultBranch: string;
  repos: WorkspaceRepo[];
  truncated: boolean;
}

export type WorkspaceProjectPatch = Partial<
  Pick<Project, 'workspaceType' | 'defaultBranch' | 'repos' | 'shadowGitDir' | 'writeLockHolder'>
>;

export interface WorkspaceRouteDeps {
  getProject: (id: string) => Project | null;
  updateProject: (id: string, patch: WorkspaceProjectPatch) => Project | null;
  probeTopology?: (repoPath: string) => Promise<WorkspaceTopologyProbeResult>;
  initGit?: (repoPath: string) => Promise<void>;
  cleanupShadowGit?: (shadowGitDir: string, workspacePath: string) => Promise<void>;
  hasActiveWriteOperator?: (projectId: string) => boolean | Promise<boolean>;
  onProjectUpdated?: (project: Project) => void;
}

async function defaultInitGit(repoPath: string): Promise<void> {
  await execFileAsync('git', ['init'], {
    cwd: repoPath,
    env: buildGitEnv(),
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  });
}

function comparablePath(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === 'win32' || process.platform === 'darwin'
    ? resolved.toLowerCase()
    : resolved;
}

function isSameOrInside(parentPath: string, childPath: string): boolean {
  const rel = path.relative(comparablePath(parentPath), comparablePath(childPath));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

async function resolveRealPathOrResolved(input: string): Promise<string> {
  try {
    return await fs.promises.realpath(input);
  } catch {
    return path.resolve(input);
  }
}

/**
 * Validate a configured shadow git directory without touching disk. Returns the
 * canonical target to remove, or `null` when it is already absent / unset.
 * Refuses paths that overlap the user workspace, filesystem roots, symlinks, or
 * non-directory entries so cleanup can never damage user data.
 */
async function resolveSafeShadowCleanupTarget(
  shadowGitDir: string,
  workspacePath: string,
): Promise<string | null> {
  const rawShadow = shadowGitDir.trim();
  if (!rawShadow || rawShadow.includes('\0')) return null;

  const lexicalShadow = path.resolve(rawShadow);
  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(lexicalShadow);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error('影子目录路径不是普通目录，已拒绝清理');
  }

  const workspaceReal = await resolveRealPathOrResolved(workspacePath);
  const shadowReal = await resolveRealPathOrResolved(lexicalShadow);
  if (
    isSameOrInside(workspaceReal, shadowReal) ||
    isSameOrInside(shadowReal, workspaceReal)
  ) {
    throw new Error('影子目录与项目工作目录重叠，已拒绝清理');
  }
  if (path.dirname(shadowReal) === shadowReal) {
    throw new Error('影子目录不能是文件系统根目录，已拒绝清理');
  }
  return shadowReal;
}

export async function cleanupShadowGitDirectory(
  shadowGitDir: string,
  workspacePath: string,
): Promise<void> {
  const target = await resolveSafeShadowCleanupTarget(shadowGitDir, workspacePath);
  if (!target) return;
  await fs.promises.rm(target, { recursive: true, force: true });
}

function toWorkspaceSnapshot(topology: WorkspaceTopologyProbeResult): WorkspaceSnapshot {
  return {
    workspaceType: topology.workspaceType,
    defaultBranch: topology.defaultBranch || 'main',
    repos: Array.isArray(topology.repos) ? topology.repos : [],
    truncated: Boolean(topology.truncated),
  };
}

function errorMessage(err: unknown): string {
  if (err && typeof err === 'object') {
    const detail = err as { stderr?: unknown; message?: unknown };
    if (typeof detail.stderr === 'string' && detail.stderr.trim()) return detail.stderr.trim();
    if (typeof detail.message === 'string' && detail.message.trim()) return detail.message.trim();
  }
  return String(err);
}

export function createWorkspaceRoutes(deps: WorkspaceRouteDeps): Hono {
  const app = new Hono();
  const probeTopology =
    deps.probeTopology ??
    ((repoPath: string) => detectWorkspaceTopology(repoPath) as Promise<WorkspaceTopologyProbeResult>);
  const initGit = deps.initGit ?? defaultInitGit;
  const cleanupShadowGit = deps.cleanupShadowGit ?? cleanupShadowGitDirectory;

  app.get('/api/projects/:id/workspace', (c) => {
    const project = deps.getProject(c.req.param('id'));
    if (!project) return c.json({ error: 'Project not found' }, 404);
    return c.json({
      projectId: project.id,
      name: project.name,
      repoPath: project.repoPath,
      workspaceType: project.workspaceType,
      defaultBranch: project.defaultBranch,
      repos: project.repos ?? [],
      shadowGitDir: project.shadowGitDir ?? null,
      writeLockHolder: project.writeLockHolder ?? null,
    });
  });

  app.post('/api/projects/:id/workspace/rescan', async (c) => {
    const project = deps.getProject(c.req.param('id'));
    if (!project) return c.json({ error: 'Project not found' }, 404);
    if (project.id === GLOBAL_PROJECT_ID) {
      return c.json(
        { error: '全局对话为内置项目，不支持重扫工作区拓扑', code: 'global_project_immutable' },
        400,
      );
    }

    try {
      const workspace = toWorkspaceSnapshot(await probeTopology(project.repoPath));
      const updatedProject = deps.updateProject(project.id, {
        workspaceType: workspace.workspaceType,
        defaultBranch: workspace.defaultBranch,
        repos: workspace.repos,
      });
      if (!updatedProject) return c.json({ error: 'Project not found' }, 404);
      deps.onProjectUpdated?.(updatedProject);
      return c.json({ project: updatedProject, workspace });
    } catch (err) {
      return c.json({ error: `重扫工作区失败：${errorMessage(err)}` }, 500);
    }
  });

  app.post('/api/projects/:id/workspace/git-init', async (c) => {
    const project = deps.getProject(c.req.param('id'));
    if (!project) return c.json({ error: 'Project not found' }, 404);
    if (project.id === GLOBAL_PROJECT_ID) {
      return c.json(
        { error: '全局对话为内置项目，禁止初始化 Git', code: 'global_project_immutable' },
        400,
      );
    }
    if (project.workspaceType !== 'no-git') {
      return c.json(
        { error: '仅无 Git 工作区支持一键初始化 Git', code: 'workspace_has_git' },
        400,
      );
    }

    try {
      if (await deps.hasActiveWriteOperator?.(project.id)) {
        return c.json(
          {
            error: '存在运行中的写任务，请等待完成或停止后再初始化 Git',
            code: 'write_in_progress',
          },
          409,
        );
      }

      const shadowGitDir = typeof project.shadowGitDir === 'string' ? project.shadowGitDir.trim() : '';
      // Validate before mutating anything on disk so an unsafe shadow path cannot
      // leave the workspace half-initialized.
      if (shadowGitDir) {
        await resolveSafeShadowCleanupTarget(shadowGitDir, project.repoPath);
      }

      await initGit(project.repoPath);

      if (shadowGitDir) {
        await cleanupShadowGit(shadowGitDir, project.repoPath);
      }

      const topology = await probeTopology(project.repoPath);
      const workspace: WorkspaceSnapshot = {
        workspaceType: 'single-git',
        defaultBranch: topology.defaultBranch || 'main',
        repos: Array.isArray(topology.repos) ? topology.repos : [],
        truncated: Boolean(topology.truncated),
      };
      const updatedProject = deps.updateProject(project.id, {
        workspaceType: 'single-git',
        defaultBranch: workspace.defaultBranch,
        repos: workspace.repos,
        shadowGitDir: null,
      });
      if (!updatedProject) return c.json({ error: 'Project not found' }, 404);
      deps.onProjectUpdated?.(updatedProject);
      return c.json({ ok: true, project: updatedProject, workspace });
    } catch (err) {
      return c.json({ error: `初始化 Git 失败：${errorMessage(err)}` }, 500);
    }
  });

  return app;
}
