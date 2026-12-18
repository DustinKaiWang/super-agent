import { useEffect, useRef, useState } from 'react';
import {
  GLOBAL_PROJECT_ID,
  type Project,
  type WorkspaceRepo,
  type WorkspaceType,
} from '@super-agent/protocol';
import { api } from '../api.ts';
import './workspace-topology-badge.css';

export interface WorkspaceTopologyBadgeProps {
  project: Project;
  onProjectUpdated?: (project: Project) => void;
  onNotice?: (message: string, tone?: 'info' | 'error') => void;
}

export interface WorkspaceBadgeProjectLike {
  id?: string;
  workspaceType?: WorkspaceType | null;
  repos?: WorkspaceRepo[] | null;
  writeLockHolder?: string | null;
}

export type WorkspaceBadgeKind = 'multi-git' | 'no-git';

export interface WorkspaceBadgeDescription {
  kind: WorkspaceBadgeKind;
  /** Capsule label: `多仓库 (N)` or `无 Git`. */
  label: string;
  repoCount: number;
  /** True when a no-git workspace currently has an active write lock. */
  locked: boolean;
  writeLockHolder: string | null;
  /** Hover title explaining the topology (and lock holder when locked). */
  title: string;
  /** Compact one-line summary, truncated with `…` when too long. */
  summary: string;
  /** True when the summary omitted repos or was truncated. */
  truncated: boolean;
}

type FeedbackTone = 'info' | 'error';
type BusyAction = 'rescan' | 'init' | null;

interface FeedbackState {
  message: string;
  tone: FeedbackTone;
}

export const WORKSPACE_REPO_SUMMARY_MAX = 72;

function truncateText(value: string, maxLength: number): string {
  const text = value.trim();
  const limit = Number.isFinite(maxLength) ? Math.floor(maxLength) : WORKSPACE_REPO_SUMMARY_MAX;
  if (limit <= 0) return '';
  if (text.length <= limit) return text;
  if (limit === 1) return '…';
  return `${text.slice(0, limit - 1).trimEnd()}…`;
}

function normalizeRepos(project: WorkspaceBadgeProjectLike): WorkspaceRepo[] {
  return Array.isArray(project.repos) ? project.repos : [];
}

function normalizeLockHolder(project: WorkspaceBadgeProjectLike): string | null {
  const holder = (project.writeLockHolder ?? '').trim();
  return holder || null;
}

/**
 * Pure badge model for the current workspace topology. `single-git` (and legacy
 * projects without a topology) return `null` so the topbar stays untouched.
 */
export function describeWorkspaceBadge(
  project: WorkspaceBadgeProjectLike,
): WorkspaceBadgeDescription | null {
  const workspaceType = project.workspaceType ?? 'single-git';
  if (workspaceType === 'single-git') return null;

  if (workspaceType === 'multi-git') {
    const repos = normalizeRepos(project);
    const repoCount = repos.length;
    const previewLimit = 2;
    const preview = repos
      .slice(0, previewLimit)
      .map((repo) => formatWorkspaceRepoSummary(repo, 32));
    const hiddenCount = Math.max(0, repoCount - preview.length);
    const rawSummary =
      repoCount === 0
        ? '尚未发现子仓库'
        : `${preview.join(' · ')}${hiddenCount > 0 ? ` · +${hiddenCount}` : ''}`;
    const summary = truncateText(rawSummary, WORKSPACE_REPO_SUMMARY_MAX);

    return {
      kind: 'multi-git',
      label: `多仓库 (${repoCount})`,
      repoCount,
      locked: false,
      writeLockHolder: null,
      title: `多仓库工作区 · ${repoCount} 个子仓库`,
      summary,
      truncated: hiddenCount > 0 || rawSummary !== summary || rawSummary.includes('…'),
    };
  }

  if (workspaceType === 'no-git') {
    const writeLockHolder = normalizeLockHolder(project);
    const locked = writeLockHolder !== null;
    return {
      kind: 'no-git',
      label: '无 Git',
      repoCount: 0,
      locked,
      writeLockHolder,
      title: locked
        ? `无 Git 工作区 · 写锁持有者：${writeLockHolder}`
        : '无 Git 工作区 · 普通文件夹，写入由外置影子快照保护',
      summary: locked ? `写入中 · ${writeLockHolder}` : '普通文件夹工作区',
      truncated: false,
    };
  }

  return null;
}

/** Compact one-line description of a sub-repo, truncated with `…` when long. */
export function formatWorkspaceRepoSummary(
  repo: Pick<WorkspaceRepo, 'repoId' | 'relPath' | 'defaultBranch'>,
  maxLength = WORKSPACE_REPO_SUMMARY_MAX,
): string {
  const repoId = (repo.repoId ?? '').trim() || '未命名仓库';
  const relPath = (repo.relPath ?? '').trim() || '.';
  const branch = (repo.defaultBranch ?? '').trim() || 'main';
  return truncateText(`${repoId} · ${relPath} · ${branch}`, maxLength);
}

/** Reason why one-click git init is unavailable, or `null` when allowed. */
export function workspaceGitInitBlockReason(
  project: WorkspaceBadgeProjectLike,
): string | null {
  if ((project.workspaceType ?? 'single-git') !== 'no-git') {
    return '仅无 Git 工作区支持初始化 Git';
  }
  if (project.id === GLOBAL_PROJECT_ID) {
    return '全局对话为内置项目，不支持初始化 Git';
  }
  const holder = normalizeLockHolder(project);
  if (holder) {
    return `存在运行中的写任务（${holder}），请等待完成后再初始化 Git`;
  }
  return null;
}

export function canInitWorkspaceGit(project: WorkspaceBadgeProjectLike): boolean {
  return workspaceGitInitBlockReason(project) === null;
}

function workspaceTypeLabel(type: WorkspaceType): string {
  switch (type) {
    case 'single-git':
      return '单仓库';
    case 'multi-git':
      return '多仓库';
    case 'no-git':
      return '无 Git';
  }
}

function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  return String(err);
}

export function WorkspaceTopologyBadge({
  project,
  onProjectUpdated,
  onNotice,
}: WorkspaceTopologyBadgeProps) {
  const badge = describeWorkspaceBadge(project);
  const initBlockReason = workspaceGitInitBlockReason(project);
  const initAllowed = initBlockReason === null;
  const repos = normalizeRepos(project);

  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<BusyAction>(null);
  const [feedback, setFeedback] = useState<FeedbackState | null>(null);
  const [confirmingInit, setConfirmingInit] = useState(false);
  const [alignRight, setAlignRight] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const projectIdRef = useRef(project.id);
  projectIdRef.current = project.id;

  useEffect(() => {
    setOpen(false);
    setBusy(null);
    setFeedback(null);
    setConfirmingInit(false);
  }, [project.id]);

  useEffect(() => {
    if (!initAllowed) setConfirmingInit(false);
  }, [initAllowed]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) {
        setOpen(false);
        setConfirmingInit(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
        setConfirmingInit(false);
      }
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  if (!badge) return null;

  const showFeedback = (message: string, tone: FeedbackTone) => {
    setFeedback({ message, tone });
    onNotice?.(message, tone);
  };

  const handleRescan = async () => {
    if (busy) return;
    const projectId = project.id;
    setBusy('rescan');
    setFeedback(null);
    try {
      const res = await api.rescanProjectWorkspace(projectId);
      if (projectIdRef.current !== projectId) return;
      setBusy(null);
      setConfirmingInit(false);
      const previousType = project.workspaceType ?? 'single-git';
      const message =
        res.workspace.workspaceType !== previousType
          ? `已重新扫描：工作区已切换为${workspaceTypeLabel(res.workspace.workspaceType)}`
          : '已重新扫描工作区';
      setFeedback({ message, tone: 'info' });
      onProjectUpdated?.(res.project);
      onNotice?.(message, 'info');
    } catch (err) {
      if (projectIdRef.current !== projectId) return;
      setBusy(null);
      showFeedback(`重新扫描失败：${errorMessage(err)}`, 'error');
    }
  };

  const handleInitGit = async () => {
    if (busy || !initAllowed) return;
    const projectId = project.id;
    setBusy('init');
    setFeedback(null);
    try {
      const res = await api.initProjectGit(projectId);
      if (projectIdRef.current !== projectId) return;
      setBusy(null);
      setConfirmingInit(false);
      const message = '已初始化 Git，工作区已升级为单仓库';
      setFeedback({ message, tone: 'info' });
      onProjectUpdated?.(res.project);
      onNotice?.(message, 'info');
    } catch (err) {
      if (projectIdRef.current !== projectId) return;
      setBusy(null);
      showFeedback(`初始化 Git 失败：${errorMessage(err)}`, 'error');
    }
  };

  return (
    <div className="wtb-root" ref={rootRef}>
      <button
        type="button"
        className={`wtb-trigger${open ? ' is-open' : ''}`}
        title={badge.title}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          const nextOpen = !open;
          if (nextOpen && typeof window !== 'undefined' && rootRef.current) {
            const rect = rootRef.current.getBoundingClientRect();
            setAlignRight(rect.left + 320 > window.innerWidth - 12);
          }
          setOpen(nextOpen);
          setConfirmingInit(false);
          setFeedback(null);
        }}
      >
        <span>{badge.label}</span>
        {badge.locked ? <span className="wtb-lock-mark">· 写入中</span> : null}
      </button>

      {open ? (
        <div
          className={`wtb-menu${alignRight ? ' is-align-right' : ''}`}
          role="dialog"
          aria-label={badge.title}
        >
          {badge.kind === 'multi-git' ? (
            <>
              <div className="wtb-head">
                <span className="wtb-title">工作区子仓库</span>
                <button
                  type="button"
                  className="wtb-btn"
                  disabled={busy !== null}
                  onClick={() => void handleRescan()}
                >
                  {busy === 'rescan' ? '扫描中…' : '重新扫描'}
                </button>
              </div>
              {feedback ? (
                <div className={`wtb-feedback is-${feedback.tone}`} role="status">
                  {feedback.message}
                </div>
              ) : null}
              <div className="wtb-repo-list">
                {repos.length === 0 ? (
                  <div className="wtb-empty">尚未发现子仓库</div>
                ) : (
                  repos.map((repo, index) => (
                    <div className="wtb-repo-row" key={`${repo.repoId}-${index}`}>
                      <div className="wtb-repo-main">
                        <span className="wtb-repo-id">{repo.repoId}</span>
                        <span className="wtb-repo-path" title={repo.relPath || '.'}>
                          {repo.relPath || '.'}
                        </span>
                      </div>
                      <span className="wtb-branch">{repo.defaultBranch || 'main'}</span>
                    </div>
                  ))
                )}
              </div>
              <p className="wtb-hint">只读调研可跨仓并行，写任务需指定单个目标子仓。</p>
            </>
          ) : (
            <>
              <div className="wtb-head">
                <span className="wtb-title">无 Git 工作区</span>
              </div>
              <p className="wtb-desc">
                当前为普通文件夹工作区：只读调研可并行；写任务串行执行，并由外置影子快照保护，不污染项目目录。
              </p>
              {badge.writeLockHolder ? (
                <div className="wtb-lock-card">
                  <div className="wtb-lock-label">当前写锁持有者</div>
                  <div className="wtb-lock-id" title={badge.writeLockHolder}>
                    {badge.writeLockHolder}
                  </div>
                </div>
              ) : null}
              {feedback ? (
                <div className={`wtb-feedback is-${feedback.tone}`} role="status">
                  {feedback.message}
                </div>
              ) : null}
              {confirmingInit && initAllowed ? (
                <div className="wtb-confirm">
                  <div className="wtb-confirm-text">
                    将在当前目录执行 git init，并移除旧的外置影子快照；确认后工作区将升级为单仓库。
                  </div>
                  <div className="wtb-confirm-actions">
                    <button
                      type="button"
                      className="wtb-btn wtb-btn-primary"
                      disabled={busy !== null}
                      onClick={() => void handleInitGit()}
                    >
                      {busy === 'init' ? '初始化中…' : '确认初始化'}
                    </button>
                    <button
                      type="button"
                      className="wtb-btn"
                      disabled={busy !== null}
                      onClick={() => setConfirmingInit(false)}
                    >
                      取消
                    </button>
                  </div>
                </div>
              ) : (
                <div className="wtb-actions">
                  <button
                    type="button"
                    className="wtb-btn"
                    disabled={busy !== null}
                    onClick={() => void handleRescan()}
                  >
                    {busy === 'rescan' ? '扫描中…' : '重新扫描'}
                  </button>
                  <button
                    type="button"
                    className="wtb-btn wtb-btn-primary"
                    disabled={!initAllowed || busy !== null}
                    title={initBlockReason ?? '在当前目录初始化 Git 仓库'}
                    onClick={() => {
                      setFeedback(null);
                      setConfirmingInit(true);
                    }}
                  >
                    初始化 Git
                  </button>
                </div>
              )}
              {!initAllowed ? <p className="wtb-block-reason">{initBlockReason}</p> : null}
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}
