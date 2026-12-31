import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import WebSocket from 'ws';
import { isGitRepo, mergeBranchIntoTarget, mergeBranchIntoWorktree } from '@super-agent/node-runtime';
import type {
  ApprovalDecision,
  DiffFile,
  HarnessEvent,
  ImageAttachment,
  McpServerConfig,
  NodeMetrics,
  NodeSpecs,
  PermissionLevel,
  ProviderConfig,
  ReasoningEffort,
} from '@super-agent/protocol';

const execFileAsync = promisify(execFile);

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.venv', 'venv', '__pycache__', 'data', '.next']);
const MAX_SINGLE_FILE_BYTES = 5 * 1024 * 1024;

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    windowsHide: true,
    maxBuffer: 25 * 1024 * 1024,
  });
  // Only strip the trailing newline. Never trim leading whitespace: for
  // `git status --porcelain` the first line often starts with a space
  // (e.g. " M apps/server/src/a.ts"), and trimming it would shift the
  // fixed-format columns and corrupt downstream path parsing.
  return stdout.replace(/(?:\r?\n)+$/, '');
}

export function parsePorcelainStatus(statusOut: string): Array<{ code: string; relPath: string }> {
  const entries: Array<{ code: string; relPath: string }> = [];
  for (const rawLine of statusOut.split(/\r?\n/)) {
    if (!rawLine || rawLine.length < 4) continue;
    const code = rawLine.slice(0, 2);
    let rel = rawLine.slice(3).trim();
    if (rel.includes(' -> ')) rel = rel.split(' -> ').pop()!.trim();
    rel = rel.replace(/^"|"$/g, '');
    if (!rel || rel.startsWith('.super-agent-worktrees/')) continue;
    entries.push({ code, relPath: rel });
  }
  return entries;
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

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function normalizeEndpoint(raw: string): string {
  let s = raw.trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(s)) {
    s = `http://${s}`;
  }
  return s;
}

/**
 * Remote nodes no longer require an access token. Only attach the Authorization
 * header when a non-empty token is supplied, so old token-protected daemons keep
 * working while tokenless daemons accept plain requests.
 */
export function tokenAuthHeaders(token: string | undefined | null): Record<string, string> {
  const trimmed = token?.trim();
  return trimmed ? { Authorization: `Bearer ${trimmed}` } : {};
}

export interface RemoteNodeInfoResponse {
  nodeId: string;
  name: string;
  workDir?: string | null;
  specs: NodeSpecs;
  metrics: NodeMetrics;
  harnesses: string[];
  activeTasks: number;
}

export async function probeRemoteEndpoint(endpoint: string, token?: string | null): Promise<RemoteNodeInfoResponse> {
  const base = normalizeEndpoint(endpoint);
  const res = await fetch(`${base}/api/info`, {
    headers: tokenAuthHeaders(token),
    signal: AbortSignal.timeout(8000),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`远端节点响应失败 (HTTP ${res.status}): ${text.slice(0, 200)}`);
  }
  return JSON.parse(text) as RemoteNodeInfoResponse;
}

export async function probeRemoteHarness(
  endpoint: string,
  token: string | undefined | null,
  harnessId: string,
  provider?: ProviderConfig,
): Promise<Extract<HarnessEvent, { type: 'probe_result' }>> {
  const base = normalizeEndpoint(endpoint);
  const res = await fetch(`${base}/api/probe`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...tokenAuthHeaders(token),
    },
    body: JSON.stringify({ harnessId, provider }),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`远端 CLI 探测失败 (HTTP ${res.status}): ${text.slice(0, 250)}`);
  }
  return JSON.parse(text) as Extract<HarnessEvent, { type: 'probe_result' }>;
}

function collectSnapshotFiles(
  rootDir: string,
  dir = rootDir,
  out: Array<{ relPath: string; contentBase64: string }> = [],
): Array<{ relPath: string; contentBase64: string }> {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectSnapshotFiles(rootDir, full, out);
    } else if (entry.isFile()) {
      const stat = fs.statSync(full);
      if (stat.size > MAX_SINGLE_FILE_BYTES) continue;
      const rel = path.relative(rootDir, full).replace(/\\/g, '/');
      out.push({ relPath: rel, contentBase64: fs.readFileSync(full).toString('base64') });
    }
  }
  return out;
}

export async function packageLocalProjectForSync(
  repoPath: string,
  baseBranch?: string,
  sessionId = `sync_${Date.now().toString(36)}`,
): Promise<{
  sessionId: string;
  mode: 'git-bundle' | 'snapshot';
  baseBranch: string;
  bundleBase64?: string;
  workingFiles?: Array<{ relPath: string; contentBase64: string }>;
  deletedPaths?: string[];
  files?: Array<{ relPath: string; contentBase64: string }>;
}> {
  const requestedBaseBranch = baseBranch?.trim() ?? '';
  const payloadBaseBranch = requestedBaseBranch || 'main';
  const isGoalBaseBranch = /^sa\/goal-/.test(requestedBaseBranch);
  const repoIsGit = await isGitRepo(repoPath);
  const branchExists = requestedBaseBranch ? repoIsGit && (await localBranchExists(repoPath, requestedBaseBranch)) : false;
  if (isGoalBaseBranch && !branchExists) {
    throw new Error(
      `本地不存在 Goal 基准分支 refs/heads/${requestedBaseBranch}，拒绝打包缺少该分支的同步 bundle。`,
    );
  }

  if (repoIsGit) {
    const tmpBundle = path.join(os.tmpdir(), `sa_push_${sessionId}_${Date.now()}.bundle`);
    try {
      const bundleRefs = ['HEAD'];
      if (requestedBaseBranch && branchExists) {
        const branchRef = `refs/heads/${requestedBaseBranch}`;
        if (!bundleRefs.includes(branchRef)) bundleRefs.push(branchRef);
      }
      await git(repoPath, ['bundle', 'create', tmpBundle, ...bundleRefs]);
      const bundleBase64 = fs.readFileSync(tmpBundle).toString('base64');

      // Capture uncommitted modified/untracked files (respecting .gitignore)
      const statusOut = await git(repoPath, ['status', '--porcelain', '-uall']);
      const workingFiles: Array<{ relPath: string; contentBase64: string }> = [];
      const deletedPaths: string[] = [];

      for (const { code, relPath } of parsePorcelainStatus(statusOut)) {
        const rel = relPath.replace(/\\/g, '/');
        const abs = path.join(repoPath, relPath);
        if (code.includes('D') || !fs.existsSync(abs)) {
          deletedPaths.push(rel);
        } else {
          const stat = fs.statSync(abs);
          if (stat.isFile() && stat.size <= MAX_SINGLE_FILE_BYTES) {
            workingFiles.push({
              relPath: rel,
              contentBase64: fs.readFileSync(abs).toString('base64'),
            });
          }
        }
      }

      if (deletedPaths.length >= 20) {
        console.warn(
          `[remote-node-client] 打包本地项目时检测到大量删除路径 (${deletedPaths.length} 条)，仓库: ${repoPath}，示例: ${deletedPaths.slice(0, 5).join(', ')}`,
        );
      }

      return {
        sessionId,
        mode: 'git-bundle',
        baseBranch: payloadBaseBranch,
        bundleBase64,
        workingFiles,
        deletedPaths,
      };
    } catch (err) {
      if (isGoalBaseBranch) {
        throw new Error(`打包 Goal 基准分支 refs/heads/${requestedBaseBranch} 失败: ${errorMessage(err)}`);
      }
      // Fall through to snapshot if repo has no commits yet
    } finally {
      fs.rmSync(tmpBundle, { force: true });
    }
  }

  return {
    sessionId,
    mode: 'snapshot',
    baseBranch: payloadBaseBranch,
    files: collectSnapshotFiles(repoPath),
  };
}

export async function syncWorkspaceToRemote(
  endpoint: string,
  token: string | undefined | null,
  projectId: string,
  repoPath: string,
  baseBranch: string,
  sessionId: string,
  repoKey?: string,
): Promise<{ cwd: string; branch: string; mode: 'git-bundle' | 'snapshot' }> {
  const payload = await packageLocalProjectForSync(repoPath, baseBranch, sessionId);
  const base = normalizeEndpoint(endpoint);
  const normalizedRepoKey = repoKey?.trim();
  const body = normalizedRepoKey ? { ...payload, repoKey: normalizedRepoKey } : payload;
  const res = await fetch(`${base}/api/workspaces/${encodeURIComponent(projectId)}/sync-in`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...tokenAuthHeaders(token),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`同步工作目录到远端失败 (HTTP ${res.status}): ${text.slice(0, 300)}`);
  }
  return JSON.parse(text) as { cwd: string; branch: string; mode: 'git-bundle' | 'snapshot' };
}

export async function fetchRemoteSessionDiff(
  endpoint: string,
  token: string | undefined | null,
  sessionId: string,
): Promise<{ branch: string; diff: DiffFile[] }> {
  const base = normalizeEndpoint(endpoint);
  const res = await fetch(`${base}/api/workspaces/${encodeURIComponent(sessionId)}/diff`, {
    headers: tokenAuthHeaders(token),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) return { branch: 'main', diff: [] };
  return (await res.json()) as { branch: string; diff: DiffFile[] };
}

function isStrictChildPath(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function isGitSegment(segment: string): boolean {
  const normalized = process.platform === 'win32' ? segment.replace(/[. ]+$/g, '') : segment;
  return normalized.toLowerCase() === '.git';
}

/**
 * Resolve a remote-supplied relative path to a child path inside `repoRoot`.
 *
 * Returns null for malformed, absolute, escaping, `.git`-targeting, symlink,
 * directory, or non-regular-file targets. Existing targets are additionally
 * verified with `realpathSync.native` so symlinked parent directories can never
 * redirect a deletion outside the repository.
 */
export function resolveSafeRepoChildFile(repoRoot: string, relPath: unknown): string | null {
  if (typeof relPath !== 'string' || relPath.length === 0) return null;
  if (relPath === '.' || relPath === '..') return null;
  if (relPath.includes('\0') || relPath.includes('\\')) return null;
  if (relPath.startsWith('/') || /^[A-Za-z]:/.test(relPath) || path.isAbsolute(relPath)) return null;

  const rawSegments = relPath.split('/');
  if (rawSegments.some((segment) => segment === '' || segment === '.' || segment === '..')) return null;
  if (rawSegments.some((segment) => isGitSegment(segment))) return null;

  const resolvedRoot = path.resolve(repoRoot);
  const abs = path.resolve(resolvedRoot, relPath);
  if (!isStrictChildPath(resolvedRoot, abs)) return null;

  const normalizedSegments = path.relative(resolvedRoot, abs).split(path.sep).filter(Boolean);
  if (normalizedSegments.length === 0 || normalizedSegments.some((segment) => isGitSegment(segment))) return null;

  let stats: fs.Stats;
  try {
    stats = fs.lstatSync(abs);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return abs;
    return null;
  }

  if (stats.isSymbolicLink() || stats.isDirectory() || !stats.isFile()) return null;

  let realRoot: string;
  let realTarget: string;
  try {
    realRoot = fs.realpathSync.native(resolvedRoot);
    realTarget = fs.realpathSync.native(abs);
  } catch {
    return null;
  }

  if (!isStrictChildPath(realRoot, realTarget)) return null;
  const realSegments = path.relative(realRoot, realTarget).split(path.sep).filter(Boolean);
  if (realSegments.length === 0 || realSegments.some((segment) => isGitSegment(segment))) return null;

  return abs;
}

export async function exportAndMergeRemoteChanges(params: {
  endpoint: string;
  token: string | undefined | null;
  sessionId: string;
  localRepoPath: string;
  targetBranch: string;
  commitMessage: string;
  targetWorktreePath?: string;
}): Promise<{ merged: boolean; commitSha: string; error?: string }> {
  const base = normalizeEndpoint(params.endpoint);
  const res = await fetch(`${base}/api/workspaces/${encodeURIComponent(params.sessionId)}/export-changes`, {
    method: 'POST',
    headers: tokenAuthHeaders(params.token),
    signal: AbortSignal.timeout(60_000),
  });
  const text = await res.text();
  if (!res.ok) {
    return { merged: false, commitSha: '', error: `拉取远端改动失败 (HTTP ${res.status}): ${text.slice(0, 300)}` };
  }

  const data = JSON.parse(text) as {
    mode: 'git-bundle' | 'snapshot';
    branch: string;
    bundleBase64?: string;
    changedFiles?: Array<{ relPath: string; contentBase64: string }>;
    deletedPaths?: string[];
  };

  if (data.mode === 'git-bundle' && (await isGitRepo(params.localRepoPath))) {
    if (!data.bundleBase64) {
      return { merged: true, commitSha: 'no-changes' };
    }
    const tmpBundle = path.join(os.tmpdir(), `sa_pull_${params.sessionId}_${Date.now()}.bundle`);
    fs.writeFileSync(tmpBundle, Buffer.from(data.bundleBase64, 'base64'));
    try {
      await git(params.localRepoPath, ['fetch', tmpBundle, `refs/heads/${data.branch}:refs/heads/${data.branch}`]);
      if (params.targetWorktreePath) {
        return await mergeBranchIntoWorktree({
          repoPath: params.localRepoPath,
          targetWorktreePath: params.targetWorktreePath,
          targetBranch: params.targetBranch,
          sourceBranch: data.branch,
          commitMessage: params.commitMessage,
        });
      }
      return await mergeBranchIntoTarget({
        repoPath: params.localRepoPath,
        sourceBranch: data.branch,
        targetBranch: params.targetBranch,
        commitMessage: params.commitMessage,
      });
    } catch (err) {
      return { merged: false, commitSha: '', error: err instanceof Error ? err.message : String(err) };
    } finally {
      fs.rmSync(tmpBundle, { force: true });
    }
  }

  // Non-Git snapshot apply directly back into localRepoPath
  for (const delRel of data.deletedPaths ?? []) {
    const abs = resolveSafeRepoChildFile(params.localRepoPath, delRel);
    if (!abs) continue;
    try {
      const stats = fs.lstatSync(abs);
      if (stats.isSymbolicLink() || stats.isDirectory() || !stats.isFile()) continue;
      fs.rmSync(abs, { force: true });
    } catch {
      // Target vanished or is no longer inspectable; skip deletion.
    }
  }
  for (const f of data.changedFiles ?? []) {
    const abs = path.resolve(params.localRepoPath, f.relPath);
    if (!abs.startsWith(path.resolve(params.localRepoPath) + path.sep)) continue;
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, Buffer.from(f.contentBase64, 'base64'));
  }
  return { merged: true, commitSha: `sync-${Date.now().toString(36)}` };
}

interface ManagedConnection {
  nodeId: string;
  endpoint: string;
  token: string;
  ws: WebSocket | null;
  retryTimer: NodeJS.Timeout | null;
  disposed: boolean;
}

export class RemoteNodePool extends EventEmitter {
  private readonly conns = new Map<string, ManagedConnection>();

  connect(nodeId: string, endpoint: string, token?: string | null): void {
    this.disconnect(nodeId);
    const entry: ManagedConnection = {
      nodeId,
      endpoint: normalizeEndpoint(endpoint),
      token: token?.trim() ?? '',
      ws: null,
      retryTimer: null,
      disposed: false,
    };
    this.conns.set(nodeId, entry);
    this.dial(entry);
  }

  disconnect(nodeId: string): void {
    const entry = this.conns.get(nodeId);
    if (!entry) return;
    entry.disposed = true;
    if (entry.retryTimer) clearTimeout(entry.retryTimer);
    if (entry.ws) {
      try {
        entry.ws.close();
      } catch {
        // ignore
      }
    }
    this.conns.delete(nodeId);
  }

  disposeAll(): void {
    for (const id of Array.from(this.conns.keys())) {
      this.disconnect(id);
    }
  }

  isConnected(nodeId: string): boolean {
    const c = this.conns.get(nodeId);
    return Boolean(c?.ws && c.ws.readyState === WebSocket.OPEN);
  }

  private dial(entry: ManagedConnection): void {
    if (entry.disposed) return;
    const tokenQuery = entry.token ? `?token=${encodeURIComponent(entry.token)}` : '';
    const wsUrl = entry.endpoint.replace(/^http/i, 'ws') + `/ws/control${tokenQuery}`;
    const ws = new WebSocket(wsUrl);
    entry.ws = ws;

    ws.on('open', () => {
      this.emit('status', { nodeId: entry.nodeId, status: 'online' });
    });

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (msg.type === 'heartbeat') {
          const workDir = msg.workDir === null ? null : typeof msg.workDir === 'string' ? msg.workDir : undefined;
          this.emit('heartbeat', {
            nodeId: entry.nodeId,
            name: String(msg.name || entry.nodeId),
            specs: msg.specs as NodeSpecs,
            metrics: msg.metrics as NodeMetrics,
            harnesses: Array.isArray(msg.harnesses) ? (msg.harnesses as string[]) : [],
            workDir,
          });
        } else if (msg.type === 'harness.event') {
          this.emit('harness.event', {
            nodeId: entry.nodeId,
            harnessId: String(msg.harnessId || ''),
            event: msg.event as HarnessEvent,
          });
        } else if (msg.type === 'session.diff') {
          this.emit('session.diff', {
            nodeId: entry.nodeId,
            sessionId: String(msg.sessionId || ''),
            branch: String(msg.branch || 'main'),
            diff: (msg.diff as DiffFile[]) ?? [],
          });
        }
      } catch {
        // ignore malformed frames
      }
    });

    const scheduleReconnect = () => {
      if (entry.disposed) return;
      this.emit('status', { nodeId: entry.nodeId, status: 'offline' });
      if (entry.retryTimer) clearTimeout(entry.retryTimer);
      entry.retryTimer = setTimeout(() => this.dial(entry), 3500);
    };

    ws.on('close', scheduleReconnect);
    ws.on('error', () => {
      try {
        ws.close();
      } catch {
        // ignore
      }
    });
  }

  sendRunTurn(
    nodeId: string,
    payload: {
      harnessId: string;
      sessionId: string;
      providerSessionId?: string | null;
      model: string;
      cwd: string;
      permissionLevel: PermissionLevel;
      reasoningEffort?: ReasoningEffort;
      provider?: ProviderConfig;
      systemAppend?: string;
      mcpServers?: Record<string, McpServerConfig>;
      controlUrl?: string;
      prompt: string;
      attachments?: ImageAttachment[];
    },
  ): void {
    const entry = this.conns.get(nodeId);
    if (!entry?.ws || entry.ws.readyState !== WebSocket.OPEN) {
      throw new Error(`远端节点 ${nodeId} 当前离线，无法派发任务`);
    }

    const encodedAttachments = (payload.attachments ?? [])
      .filter((a) => Boolean(a.filePath && fs.existsSync(a.filePath)))
      .map((a) => ({
        ...a,
        dataBase64: fs.readFileSync(a.filePath!).toString('base64'),
      }));

    entry.ws.send(
      JSON.stringify({
        type: 'run_turn',
        ...payload,
        attachments: encodedAttachments.length > 0 ? encodedAttachments : undefined,
      }),
    );
  }

  sendCompactSession(
    nodeId: string,
    payload: {
      reqId: string;
      harnessId: string;
      sessionId: string;
      providerSessionId: string;
      model: string;
      cwd: string;
      permissionLevel: PermissionLevel;
      provider?: ProviderConfig;
      customInstructions?: string;
    },
  ): void {
    const entry = this.conns.get(nodeId);
    if (!entry?.ws || entry.ws.readyState !== WebSocket.OPEN) {
      throw new Error(`远端节点 ${nodeId} 当前离线，无法压缩`);
    }
    entry.ws.send(JSON.stringify({ type: 'compact_session', ...payload }));
  }

  sendCancel(nodeId: string, harnessId: string, sessionId: string): void {
    const entry = this.conns.get(nodeId);
    if (entry?.ws && entry.ws.readyState === WebSocket.OPEN) {
      entry.ws.send(JSON.stringify({ type: 'cancel', harnessId, sessionId }));
    }
  }

  sendApprovalResponse(
    nodeId: string,
    harnessId: string,
    sessionId: string,
    approvalId: string,
    decision: ApprovalDecision,
  ): void {
    const entry = this.conns.get(nodeId);
    if (entry?.ws && entry.ws.readyState === WebSocket.OPEN) {
      entry.ws.send(JSON.stringify({ type: 'approval_response', harnessId, sessionId, approvalId, decision }));
    }
  }
}
