import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { computeWorktreeDiff, ensureWorktree } from '@super-agent/node-runtime';
import type { DiffFile } from '@super-agent/protocol';

const execFileAsync = promisify(execFile);

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.venv', 'venv', '__pycache__', '.next', '.nuxt']);

export function buildSyncGitArgs(
  args: string[],
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (platform !== 'win32' || args.some((arg) => arg.includes('core.longpaths='))) {
    return [...args];
  }
  return ['-c', 'core.longpaths=true', ...args];
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', buildSyncGitArgs(args), {
    cwd,
    windowsHide: true,
    maxBuffer: 25 * 1024 * 1024,
  });
  // Only strip the trailing newline. Never trim leading whitespace: for
  // `git status --porcelain` the first line often starts with a space
  // (e.g. " M apps/web/src/App.tsx"), and trimming it would shift the
  // fixed-format columns and corrupt downstream path parsing.
  return stdout.replace(/(?:\r?\n)+$/, '');
}

export interface SyncInPayload {
  sessionId: string;
  mode: 'git-bundle' | 'snapshot';
  repoKey?: string;
  baseBranch?: string;
  strictBaseBranch?: boolean;
  bundleBase64?: string;
  workingFiles?: Array<{ relPath: string; contentBase64: string }>;
  deletedPaths?: string[];
  files?: Array<{ relPath: string; contentBase64: string }>;
}

export interface SessionWorkspaceMeta {
  projectId: string;
  sessionId: string;
  mode: 'git-bundle' | 'snapshot';
  repoKey?: string;
  repoDir: string;
  worktreePath: string;
  branch: string;
  baseBranch: string;
  baseCommitSha?: string;
  baselineHashes?: Record<string, string>;
  overlayHashes?: Record<string, string>;
}

function safeResolveUnder(rootDir: string, relPath: string): string {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const resolved = path.resolve(rootDir, normalized);
  const rootResolved = path.resolve(rootDir);
  if (!resolved.startsWith(rootResolved + path.sep) && resolved !== rootResolved) {
    throw new Error(`Unsafe relative path: ${relPath}`);
  }
  return resolved;
}

const SAFE_REPO_KEY_HASH_LENGTH = 6;
const SAFE_REPO_KEY_BASE_MAX_LENGTH = 48;

/**
 * 把可选的 repoKey 清洗成单层安全目录段，并追加 6 位 sha1 摘要避免
 * `apps/api` 与 `apps-api` 这类清洗后同名碰撞。绝不保留 `..`、路径分隔符或空字符。
 */
function sanitizeRepoKeySegment(repoKey: string): string {
  const trimmed = repoKey.trim();
  const hash = crypto
    .createHash('sha1')
    .update(trimmed)
    .digest('hex')
    .slice(0, SAFE_REPO_KEY_HASH_LENGTH);
  const base = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+/, '')
    .replace(/[-.]+$/, '')
    .slice(0, SAFE_REPO_KEY_BASE_MAX_LENGTH)
    .replace(/[-.]+$/, '');
  return `${base || 'repo'}-${hash}`;
}

function hashFile(filePath: string): string {
  return crypto.createHash('sha1').update(fs.readFileSync(filePath)).digest('hex');
}

async function fetchBundleHeadForce(repoDir: string, tmpBundle: string): Promise<void> {
  try {
    await git(repoDir, ['fetch', tmpBundle, '+HEAD:refs/remotes/sync/HEAD']);
  } catch {
    await git(repoDir, ['fetch', tmpBundle, 'HEAD']);
    await git(repoDir, ['update-ref', 'refs/remotes/sync/HEAD', 'FETCH_HEAD']);
  }
}

async function fetchStrictBundleBaseBranch(repoDir: string, tmpBundle: string, baseBranch: string): Promise<void> {
  const branchRef = `refs/heads/${baseBranch}`;
  try {
    await git(repoDir, ['fetch', tmpBundle, `+${branchRef}:refs/remotes/sync/${baseBranch}`]);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `严格同步失败：bundle 缺少 ${branchRef} 或 fetch 失败，拒绝回退到 HEAD。${detail}`,
    );
  }
  try {
    await git(repoDir, ['checkout', '-B', baseBranch, `refs/remotes/sync/${baseBranch}`]);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`严格同步失败：无法签出 bundle 中的 ${branchRef}。${detail}`);
  }
}

function walkFiles(rootDir: string, dir = rootDir, out: Record<string, string> = {}): Record<string, string> {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(rootDir, full, out);
    } else if (entry.isFile()) {
      const rel = path.relative(rootDir, full).replace(/\\/g, '/');
      out[rel] = hashFile(full);
    }
  }
  return out;
}

export class WorkspaceSyncManager {
  private readonly sessions = new Map<string, SessionWorkspaceMeta>();

  getSessionWorkspace(sessionId: string): SessionWorkspaceMeta | undefined {
    return this.sessions.get(sessionId);
  }

  async syncIn(workRoot: string, projectId: string, payload: SyncInPayload): Promise<SessionWorkspaceMeta> {
    const safeProj = projectId.replace(/[^a-zA-Z0-9._-]/g, '_');
    const safeSid = payload.sessionId.replace(/[^a-zA-Z0-9._-]/g, '_');
    const rawRepoKey = typeof payload.repoKey === 'string' ? payload.repoKey.trim() : '';
    const safeRepoKey = rawRepoKey ? sanitizeRepoKeySegment(rawRepoKey) : '';
    const reposRoot = path.join(workRoot, 'repos');
    // 多仓使用扁平兄弟目录 `<safeProj>__<safeRepoKey>`，避免单仓的
    // `repos/<safeProj>/.git` 变成子仓的父仓库造成嵌套 git 混淆。
    const repoDir = path.join(reposRoot, safeRepoKey ? `${safeProj}__${safeRepoKey}` : safeProj);
    const resolvedReposRoot = path.resolve(reposRoot);
    const resolvedRepoDir = path.resolve(repoDir);
    if (!resolvedRepoDir.startsWith(resolvedReposRoot + path.sep)) {
      throw new Error(`不安全的仓库目录（必须位于 repos 根目录下）: ${repoDir}`);
    }
    fs.mkdirSync(reposRoot, { recursive: true });
    if (safeRepoKey) {
      fs.mkdirSync(path.dirname(repoDir), { recursive: true });
    }

    if (payload.mode === 'git-bundle' && payload.bundleBase64) {
      const baseBranch = payload.baseBranch?.trim() || 'main';
      const strictBaseBranch = /^sa\/goal-/.test(baseBranch) || payload.strictBaseBranch === true;
      if (strictBaseBranch && (baseBranch.startsWith('-') || baseBranch.includes('\0'))) {
        throw new Error(`无效的严格同步基准分支: ${baseBranch}`);
      }
      const bundlePrefix = safeRepoKey ? `sa_in_${safeProj}_${safeRepoKey}` : `sa_in_${safeProj}`;
      const tmpBundle = path.join(os.tmpdir(), `${bundlePrefix}_${safeSid}_${Date.now()}.bundle`);
      fs.writeFileSync(tmpBundle, Buffer.from(payload.bundleBase64, 'base64'));

      try {
        if (!fs.existsSync(path.join(repoDir, '.git'))) {
          fs.rmSync(repoDir, { recursive: true, force: true });
          await execFileAsync('git', buildSyncGitArgs(['clone', tmpBundle, repoDir]), {
            windowsHide: true,
            maxBuffer: 25 * 1024 * 1024,
          });
          await git(repoDir, ['config', 'core.longpaths', 'true']).catch(() => undefined);
          await git(repoDir, ['config', 'user.name', 'Super Agent Node']).catch(() => undefined);
          await git(repoDir, ['config', 'user.email', 'node@super-agent.local']).catch(() => undefined);
          if (strictBaseBranch) {
            await fetchStrictBundleBaseBranch(repoDir, tmpBundle, baseBranch);
          } else {
            await git(repoDir, ['checkout', '-B', baseBranch, 'HEAD']).catch(() => undefined);
          }
        } else if (strictBaseBranch) {
          await fetchStrictBundleBaseBranch(repoDir, tmpBundle, baseBranch);
        } else {
          await git(repoDir, ['fetch', tmpBundle, `+refs/heads/${baseBranch}:refs/remotes/sync/${baseBranch}`]).catch(
            async () => {
              await fetchBundleHeadForce(repoDir, tmpBundle);
              await git(repoDir, ['checkout', '-B', baseBranch, 'refs/remotes/sync/HEAD']);
            },
          );
          await git(repoDir, ['checkout', '-B', baseBranch, `refs/remotes/sync/${baseBranch}`]).catch(() => undefined);
        }
      } finally {
        fs.rmSync(tmpBundle, { force: true });
      }

      const wt = await ensureWorktree({
        repoPath: repoDir,
        sessionId: safeSid,
        slug: 'remote',
        baseBranch,
        strictBaseBranch,
        repoKey: safeRepoKey || undefined,
      });

      // Overlay any uncommitted working files from Machine A into this worktree,
      // and record their hashes so unchanged local drafts aren't falsely treated as Operator edits.
      const overlayHashes: Record<string, string> = {};
      for (const delRel of payload.deletedPaths ?? []) {
        const target = safeResolveUnder(wt.worktreePath, delRel);
        if (fs.existsSync(target)) fs.rmSync(target, { force: true });
      }
      for (const wf of payload.workingFiles ?? []) {
        const target = safeResolveUnder(wt.worktreePath, wf.relPath);
        const buf = Buffer.from(wf.contentBase64, 'base64');
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, buf);
        overlayHashes[wf.relPath.replace(/\\/g, '/')] = crypto.createHash('sha1').update(buf).digest('hex');
      }

      const baseCommitSha = await git(wt.worktreePath, ['rev-parse', 'HEAD']);
      const meta: SessionWorkspaceMeta = {
        projectId,
        sessionId: payload.sessionId,
        mode: 'git-bundle',
        repoKey: rawRepoKey || undefined,
        repoDir,
        worktreePath: wt.worktreePath,
        branch: wt.branch,
        baseBranch,
        baseCommitSha,
        overlayHashes,
      };
      this.sessions.set(payload.sessionId, meta);
      return meta;
    }

    // Fallback: non-Git directory snapshot
    const snapshotsRoot = path.join(workRoot, 'snapshots');
    const snapshotDir = path.join(
      snapshotsRoot,
      safeRepoKey ? `${safeProj}__${safeRepoKey}` : safeProj,
      safeSid,
    );
    const resolvedSnapshotsRoot = path.resolve(snapshotsRoot);
    const resolvedSnapshotDir = path.resolve(snapshotDir);
    if (!resolvedSnapshotDir.startsWith(resolvedSnapshotsRoot + path.sep)) {
      throw new Error(`不安全的快照目录（必须位于 snapshots 根目录下）: ${snapshotDir}`);
    }
    fs.rmSync(snapshotDir, { recursive: true, force: true });
    fs.mkdirSync(snapshotDir, { recursive: true });

    for (const f of payload.files ?? []) {
      const target = safeResolveUnder(snapshotDir, f.relPath);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, Buffer.from(f.contentBase64, 'base64'));
    }

    const baselineHashes = walkFiles(snapshotDir);
    const meta: SessionWorkspaceMeta = {
      projectId,
      sessionId: payload.sessionId,
      mode: 'snapshot',
      repoKey: rawRepoKey || undefined,
      repoDir: snapshotDir,
      worktreePath: snapshotDir,
      branch: `snapshot/${safeSid}`,
      baseBranch: 'snapshot',
      baselineHashes,
    };
    this.sessions.set(payload.sessionId, meta);
    return meta;
  }

  async computeSessionDiff(sessionId: string): Promise<DiffFile[]> {
    const meta = this.sessions.get(sessionId);
    if (!meta || !fs.existsSync(meta.worktreePath)) return [];
    if (meta.mode === 'git-bundle') {
      const allDiffs = await computeWorktreeDiff(meta.worktreePath, meta.baseBranch);
      const overlays = meta.overlayHashes ?? {};
      return allDiffs.filter((d) => {
        const norm = d.file.replace(/\\/g, '/');
        const expectedHash = overlays[norm];
        if (!expectedHash) return true;
        const abs = safeResolveUnder(meta.worktreePath, norm);
        if (!fs.existsSync(abs)) return true;
        return hashFile(abs) !== expectedHash;
      });
    }
    const nowHashes = walkFiles(meta.worktreePath);
    const base = meta.baselineHashes ?? {};
    const diffs: DiffFile[] = [];
    for (const [rel, h] of Object.entries(nowHashes)) {
      if (!(rel in base)) {
        diffs.push({ file: rel, kind: 'A', add: 1, del: 0, lines: [{ type: 'add', content: '+ (new file)' }] });
      } else if (base[rel] !== h) {
        diffs.push({ file: rel, kind: 'M', add: 1, del: 1, lines: [{ type: 'ctx', content: '(modified file)' }] });
      }
    }
    for (const rel of Object.keys(base)) {
      if (!(rel in nowHashes)) {
        diffs.push({ file: rel, kind: 'D', add: 0, del: 1, lines: [{ type: 'del', content: '- (deleted file)' }] });
      }
    }
    return diffs;
  }

  async exportChanges(sessionId: string): Promise<{
    mode: 'git-bundle' | 'snapshot';
    branch: string;
    baseBranch: string;
    bundleBase64?: string;
    changedFiles?: Array<{ relPath: string; contentBase64: string }>;
    deletedPaths?: string[];
    diff: DiffFile[];
  }> {
    const meta = this.sessions.get(sessionId);
    if (!meta) throw new Error(`Remote workspace not found for session ${sessionId}`);

    const diff = await this.computeSessionDiff(sessionId);

    if (meta.mode === 'git-bundle') {
      // Only stage files that were actually changed/created by the remote Operator
      // (skip untouched overlaid uncommitted drafts from Machine A to prevent merge conflicts).
      const overlays = meta.overlayHashes ?? {};
      const statusOut = await git(meta.worktreePath, ['status', '--porcelain', '-uall']);
      const filesToStage: string[] = [];
      for (const rawLine of statusOut.split(/\r?\n/)) {
        // Porcelain format: XY<space><path> (2 status chars + 1 space prefix).
        // Do NOT trimStart the line — the leading column may be a space for
        // worktree-only changes and shifting it corrupts the path.
        if (!rawLine || rawLine.length < 4) continue;
        let rel = rawLine.slice(3).trim();
        if (rel.includes(' -> ')) rel = rel.split(' -> ').pop()!.trim();
        rel = rel.replace(/^"|"$/g, '').replace(/\\/g, '/');
        if (!rel) continue;
        const expectedHash = overlays[rel];
        if (expectedHash) {
          const abs = safeResolveUnder(meta.worktreePath, rel);
          if (fs.existsSync(abs) && hashFile(abs) === expectedHash) {
            continue;
          }
        }
        filesToStage.push(rel);
      }

      if (filesToStage.length > 0) {
        await git(meta.worktreePath, ['add', '--', ...filesToStage]);
        await git(meta.worktreePath, [
          '-c',
          'user.name=Super Agent Node',
          '-c',
          'user.email=node@super-agent.local',
          'commit',
          '-m',
          `wip(${sessionId}): remote operator changes`,
        ]).catch(() => undefined);
      }

      const headSha = await git(meta.worktreePath, ['rev-parse', 'HEAD']);
      if (meta.baseCommitSha && headSha === meta.baseCommitSha) {
        return { mode: 'git-bundle', branch: meta.branch, baseBranch: meta.baseBranch, diff };
      }

      const tmpBundle = path.join(os.tmpdir(), `sa_out_${sessionId}_${Date.now()}.bundle`);
      try {
        const range = meta.baseCommitSha ? `${meta.baseCommitSha}..HEAD` : 'HEAD';
        await git(meta.worktreePath, ['bundle', 'create', tmpBundle, range, `refs/heads/${meta.branch}`]).catch(
          async () => {
            await git(meta.worktreePath, ['bundle', 'create', tmpBundle, `refs/heads/${meta.branch}`]);
          },
        );
        const bundleBase64 = fs.readFileSync(tmpBundle).toString('base64');
        return {
          mode: 'git-bundle',
          branch: meta.branch,
          baseBranch: meta.baseBranch,
          bundleBase64,
          diff,
        };
      } finally {
        fs.rmSync(tmpBundle, { force: true });
      }
    }

    // Non-Git snapshot changed files export
    const nowHashes = walkFiles(meta.worktreePath);
    const base = meta.baselineHashes ?? {};
    const changedFiles: Array<{ relPath: string; contentBase64: string }> = [];
    const deletedPaths: string[] = [];

    for (const [rel, h] of Object.entries(nowHashes)) {
      if (base[rel] !== h) {
        const abs = safeResolveUnder(meta.worktreePath, rel);
        changedFiles.push({ relPath: rel, contentBase64: fs.readFileSync(abs).toString('base64') });
      }
    }
    for (const rel of Object.keys(base)) {
      if (!(rel in nowHashes)) deletedPaths.push(rel);
    }

    return {
      mode: 'snapshot',
      branch: meta.branch,
      baseBranch: meta.baseBranch,
      changedFiles,
      deletedPaths,
      diff,
    };
  }
}
