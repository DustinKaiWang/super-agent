import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  captureShadowSnapshot,
  computeShadowDiff,
  ensureShadowRepo,
  resolveWorkspaceRepoRoot,
  rollbackShadowToSnapshot,
  type ShadowGitOptions,
} from '@super-agent/node-runtime';
import type {
  DiffFile,
  PermissionLevel,
  Project,
  Session,
  WorkspaceRepo,
  WorkspaceType,
} from '@super-agent/protocol';

export type EffectiveWriteAccess = 'readonly' | 'write';

export interface ResolvedOperatorWorkspaceTarget {
  workspaceType: WorkspaceType;
  writeAccess: EffectiveWriteAccess;
  useWorktree: boolean;
  cwd: string;
  gitRootPath: string | null;
  baseBranch: string;
  targetRepoId: string | null;
  repoRelPath: string | null;
  repoKey: string | undefined;
  needsWriteLock: boolean;
  needsShadowGit: boolean;
}

export type SessionWorkspaceRef = Partial<Pick<Session, 'repoId' | 'permissionLevel'>> & {
  targetRepoId?: string | null;
  writeAccess?: EffectiveWriteAccess;
};

const DEFAULT_BRANCH = 'main';
const SHADOW_DIR_BASE_MAX_LENGTH = 48;
const SHADOW_DIR_HASH_LENGTH = 8;

export function resolveEffectiveWriteAccess(input: {
  writeAccess?: EffectiveWriteAccess;
  permissionLevel?: PermissionLevel;
}): EffectiveWriteAccess {
  if (input.writeAccess) return input.writeAccess;
  return input.permissionLevel === 'read-only' ? 'readonly' : 'write';
}

function normalizeWorkspaceType(workspaceType: WorkspaceType | undefined): WorkspaceType {
  return workspaceType === 'multi-git' || workspaceType === 'no-git' ? workspaceType : 'single-git';
}

function availableRepoIds(repos: WorkspaceRepo[]): string {
  const ids = repos
    .map((repo) => (typeof repo?.repoId === 'string' ? repo.repoId.trim() : ''))
    .filter((id) => id.length > 0);
  return ids.length > 0 ? ids.join(', ') : '(无)';
}

export function resolveOperatorWorkspaceTarget(
  project: Pick<Project, 'repoPath' | 'defaultBranch' | 'workspaceType' | 'repos'>,
  opts?: {
    repoId?: string;
    writeAccess?: EffectiveWriteAccess;
    permissionLevel?: PermissionLevel;
  },
): ResolvedOperatorWorkspaceTarget {
  const workspaceType = normalizeWorkspaceType(project.workspaceType);
  const writeAccess = resolveEffectiveWriteAccess({
    writeAccess: opts?.writeAccess,
    permissionLevel: opts?.permissionLevel,
  });
  const defaultBranch = project.defaultBranch || DEFAULT_BRANCH;
  const repos = Array.isArray(project.repos) ? project.repos : [];

  if (workspaceType === 'multi-git') {
    if (writeAccess === 'readonly') {
      return {
        workspaceType,
        writeAccess,
        useWorktree: false,
        cwd: project.repoPath,
        gitRootPath: null,
        baseBranch: defaultBranch,
        targetRepoId: null,
        repoRelPath: null,
        repoKey: undefined,
        needsWriteLock: false,
        needsShadowGit: false,
      };
    }

    const available = availableRepoIds(repos);
    const requestedRepoId = typeof opts?.repoId === 'string' ? opts.repoId.trim() : '';
    if (!requestedRepoId) {
      throw new Error(`多仓工作区写任务必须指定有效的 repoId（可用：${available}）`);
    }

    let resolved: ReturnType<typeof resolveWorkspaceRepoRoot>;
    try {
      resolved = resolveWorkspaceRepoRoot(project.repoPath, repos, requestedRepoId);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(`多仓工作区写任务必须指定有效的 repoId（可用：${available}）：${reason}`);
    }

    const repo = resolved.repo;
    if (!repo || !resolved.repoId) {
      throw new Error(`多仓工作区写任务必须指定有效的 repoId（可用：${available}）`);
    }

    return {
      workspaceType,
      writeAccess,
      useWorktree: true,
      cwd: resolved.repoRoot,
      gitRootPath: resolved.repoRoot,
      baseBranch: repo.defaultBranch || defaultBranch,
      targetRepoId: repo.repoId,
      repoRelPath: repo.relPath,
      repoKey: repo.repoId,
      needsWriteLock: false,
      needsShadowGit: false,
    };
  }

  if (workspaceType === 'no-git') {
    return {
      workspaceType,
      writeAccess,
      useWorktree: false,
      cwd: project.repoPath,
      gitRootPath: null,
      baseBranch: defaultBranch,
      targetRepoId: null,
      repoRelPath: null,
      repoKey: undefined,
      needsWriteLock: writeAccess === 'write',
      needsShadowGit: writeAccess === 'write',
    };
  }

  return {
    workspaceType,
    writeAccess,
    useWorktree: true,
    cwd: project.repoPath,
    gitRootPath: project.repoPath,
    baseBranch: defaultBranch,
    targetRepoId: null,
    repoRelPath: null,
    repoKey: undefined,
    needsWriteLock: false,
    needsShadowGit: false,
  };
}

export function resolveSessionGitRoot(
  project: Pick<Project, 'repoPath' | 'defaultBranch' | 'workspaceType' | 'repos'>,
  session: SessionWorkspaceRef,
): { repoPath: string; defaultBranch: string } | null {
  const writeAccess = resolveEffectiveWriteAccess({
    writeAccess: session.writeAccess,
    permissionLevel: session.permissionLevel,
  });
  if (writeAccess === 'readonly') return null;

  const workspaceType = normalizeWorkspaceType(project.workspaceType);
  if (workspaceType === 'no-git') return null;

  const defaultBranch = project.defaultBranch || DEFAULT_BRANCH;
  if (workspaceType === 'multi-git') {
    const targetRepoId = session.targetRepoId !== undefined ? session.targetRepoId : session.repoId;
    if (typeof targetRepoId !== 'string' || !targetRepoId.trim()) return null;
    try {
      const resolved = resolveWorkspaceRepoRoot(
        project.repoPath,
        Array.isArray(project.repos) ? project.repos : [],
        targetRepoId,
      );
      if (!resolved.repo) return null;
      return {
        repoPath: resolved.repoRoot,
        defaultBranch: resolved.repo.defaultBranch || defaultBranch,
      };
    } catch {
      return null;
    }
  }

  return { repoPath: project.repoPath, defaultBranch };
}

function canonicalizeExistingAware(input: string): string | null {
  const resolved = path.resolve(input);
  try {
    return path.resolve(fs.realpathSync.native(resolved));
  } catch {
    // Walk up to the nearest existing ancestor when the target does not exist yet.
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
      // Keep walking up.
    }
  }
}

function comparablePath(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === 'win32' || process.platform === 'darwin'
    ? resolved.toLowerCase()
    : resolved;
}

function isSameOrInside(parentPath: string, childPath: string): boolean {
  const rel = path.relative(comparablePath(parentPath), comparablePath(childPath));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

export function assertShadowDirOutsideWorkspace(shadowGitDir: string, workspacePath: string): void {
  const rawShadow = typeof shadowGitDir === 'string' ? shadowGitDir.trim() : '';
  const rawWorkspace = typeof workspacePath === 'string' ? workspacePath.trim() : '';
  if (!rawShadow || rawShadow.includes('\0')) {
    throw new Error('影子 Git 目录路径无效：必须是非空字符串。');
  }
  if (!rawWorkspace || rawWorkspace.includes('\0')) {
    throw new Error('用户工作区路径无效：必须是非空字符串。');
  }

  const resolvedShadow = path.resolve(rawShadow);
  const resolvedWorkspace = path.resolve(rawWorkspace);
  if (isSameOrInside(resolvedWorkspace, resolvedShadow)) {
    throw new Error(`影子 Git 目录不得位于用户工作区内部：${resolvedShadow}`);
  }

  const canonicalShadow = canonicalizeExistingAware(resolvedShadow);
  const canonicalWorkspace = canonicalizeExistingAware(resolvedWorkspace);
  if (canonicalShadow && canonicalWorkspace && isSameOrInside(canonicalWorkspace, canonicalShadow)) {
    throw new Error(`影子 Git 目录的真实路径不得位于用户工作区内部：${canonicalShadow}`);
  }
}

export function resolveShadowGitDir(shadowGitRoot: string, projectId: string): string {
  const rawRoot = typeof shadowGitRoot === 'string' ? shadowGitRoot.trim() : '';
  if (!rawRoot || rawRoot.includes('\0')) {
    throw new Error('影子 Git 根目录无效：必须是非空字符串。');
  }

  const rawId = typeof projectId === 'string' ? projectId : '';
  const hash = createHash('sha1').update(rawId).digest('hex').slice(0, SHADOW_DIR_HASH_LENGTH);
  const base = rawId
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+/, '')
    .replace(/[-.]+$/, '')
    .slice(0, SHADOW_DIR_BASE_MAX_LENGTH)
    .replace(/[-.]+$/, '');
  const safeId = `${base || 'project'}-${hash}`;
  return path.resolve(rawRoot, safeId);
}

export class NoGitShadowManager {
  private readonly shadowGitRoot: string;
  private readonly baselines = new Map<string, string>();

  constructor(options: { shadowGitRoot: string }) {
    const rawRoot = typeof options?.shadowGitRoot === 'string' ? options.shadowGitRoot.trim() : '';
    if (!rawRoot || rawRoot.includes('\0')) {
      throw new Error('影子 Git 根目录无效：必须是非空字符串。');
    }
    this.shadowGitRoot = path.resolve(rawRoot);
  }

  async prepareBaseline(
    project: Pick<Project, 'id' | 'repoPath' | 'shadowGitDir'>,
    sessionId: string,
  ): Promise<{ shadowGitDir: string; baselineRef: string; changedShadowDir: boolean }> {
    if (typeof sessionId !== 'string' || !sessionId.trim()) {
      throw new Error('准备影子 Git 基线需要有效的 sessionId。');
    }

    const configured = typeof project.shadowGitDir === 'string' ? project.shadowGitDir.trim() : '';
    const shadowGitDir = configured
      ? path.resolve(configured)
      : resolveShadowGitDir(this.shadowGitRoot, project.id);
    const changedShadowDir = !configured;
    assertShadowDirOutsideWorkspace(shadowGitDir, project.repoPath);

    const opts: ShadowGitOptions = {
      shadowGitDir,
      workspacePath: project.repoPath,
    };
    await ensureShadowRepo(opts);
    const snapshot = await captureShadowSnapshot({
      ...opts,
      message: `baseline ${sessionId}`,
    });
    this.baselines.set(sessionId, snapshot.commitSha);

    return {
      shadowGitDir,
      baselineRef: snapshot.commitSha,
      changedShadowDir,
    };
  }

  getBaseline(sessionId: string): string | null {
    return this.baselines.get(sessionId) ?? null;
  }

  async computeSessionDiff(
    project: Pick<Project, 'id' | 'repoPath' | 'shadowGitDir'>,
    sessionId: string,
  ): Promise<DiffFile[]> {
    const configured = typeof project.shadowGitDir === 'string' ? project.shadowGitDir.trim() : '';
    if (!configured) return [];

    const shadowGitDir = path.resolve(configured);
    try {
      if (!fs.statSync(shadowGitDir).isDirectory()) return [];
    } catch {
      return [];
    }

    const baseline = this.baselines.get(sessionId);
    const diff = await computeShadowDiff({
      shadowGitDir,
      workspacePath: project.repoPath,
      ...(baseline ? { baseSha: baseline } : {}),
    });
    return diff.files.map((file) => ({
      file: file.file,
      kind: file.kind,
      add: file.add,
      del: file.del,
      lines: file.lines.map((line) => ({ type: line.type, content: line.content })),
    }));
  }

  async rollbackSession(
    project: Pick<Project, 'id' | 'repoPath' | 'shadowGitDir'>,
    sessionId: string,
  ): Promise<{ ok: true; baselineRef: string }> {
    const configured = typeof project.shadowGitDir === 'string' ? project.shadowGitDir.trim() : '';
    if (!configured) {
      throw new Error(`无 Git 工作区缺少影子 Git 目录，无法回滚会话 ${sessionId}。`);
    }

    const shadowGitDir = path.resolve(configured);
    let isDirectory = false;
    try {
      isDirectory = fs.statSync(shadowGitDir).isDirectory();
    } catch {
      isDirectory = false;
    }
    if (!isDirectory) {
      throw new Error(`影子 Git 目录不存在或不是目录，无法回滚会话 ${sessionId}：${shadowGitDir}`);
    }

    const baselineRef = this.baselines.get(sessionId);
    if (!baselineRef) {
      throw new Error(`未找到会话 ${sessionId} 的影子 Git 基线，无法回滚。`);
    }

    assertShadowDirOutsideWorkspace(shadowGitDir, project.repoPath);
    await rollbackShadowToSnapshot({
      shadowGitDir,
      workspacePath: project.repoPath,
      targetSha: baselineRef,
    });

    const gitEntry = path.join(project.repoPath, '.git');
    let gitEntryExists = false;
    try {
      fs.lstatSync(gitEntry);
      gitEntryExists = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    if (gitEntryExists) {
      throw new Error(`回滚后用户工作区出现 .git 目录，已中止：${gitEntry}`);
    }

    return { ok: true, baselineRef };
  }
}
