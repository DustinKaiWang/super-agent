import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { DiffFile, NodeInfo } from '@super-agent/protocol';
import { api, type ProjectBranchStatus } from '../api.ts';
import { t, useLang } from '../i18n/index.ts';
import { IconListTree } from './icons.tsx';
import { ContextBar, type ContextStatsView, type SessionUsageView } from './ContextBar.tsx';
import { ContextDetailModal } from './ContextDetailModal.tsx';

function splitDiffPath(file: string) {
  const separatorIndex = file.lastIndexOf('/');
  return separatorIndex < 0
    ? { directory: '', fileName: file }
    : { directory: `${file.slice(0, separatorIndex)}/`, fileName: file.slice(separatorIndex + 1) };
}

interface DiffPanelProps {
  projectId: string | null;
  fallbackBranch: string;
  diffs: DiffFile[];
  nodes: NodeInfo[];
  /** Whether the main branch is protected (absent on the backend means protected). */
  protectMainBranch: boolean;
  /** Persist the protection toggle via the parent (PATCH /api/projects/:id). */
  onProtectMainBranchChange: (next: boolean) => void;
  /** Refresh the project state + diff after a successful branch checkout / creation. */
  onAfterCheckout: () => void;
  /** Compact tools rendered in the "功能" grid directly above the nodes zone. */
  toolsSlot?: ReactNode;
  /** Pelican/global view: hide the branch switcher even while showing outputs. */
  hideBranchSection?: boolean;
  hideGitSection?: boolean;
  contextStats?: ContextStatsView | null;
  sessionUsage?: SessionUsageView | null;
  harnessLabel?: string | null;
  modelLabel?: string | null;
  compactSupported?: boolean;
  compactUnsupportedReason?: string | null;
  compacting?: boolean;
  onCompact?: () => void;
  onResetContext?: () => void;
}

function GitIcon() {
  return (
    <svg
      className="workspace-branch-icon"
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      aria-hidden="true"
    >
      <line x1="6" y1="3" x2="6" y2="15" />
      <circle cx="18" cy="6" r="3" />
      <circle cx="6" cy="18" r="3" />
      <path d="M18 9a9 9 0 0 1-9 9" />
    </svg>
  );
}

export function DiffPanel({
  projectId,
  fallbackBranch,
  diffs,
  nodes,
  protectMainBranch,
  onProtectMainBranchChange,
  onAfterCheckout,
  toolsSlot,
  hideBranchSection = false,
  hideGitSection = false,
  contextStats,
  sessionUsage,
  harnessLabel,
  modelLabel,
  compactSupported,
  compactUnsupportedReason,
  compacting,
  onCompact,
  onResetContext,
}: DiffPanelProps) {
  useLang();
  const [branchStatus, setBranchStatus] = useState<ProjectBranchStatus | null>(null);
  const [branchLoading, setBranchLoading] = useState(false);
  const [checkingOut, setCheckingOut] = useState(false);
  const [branchError, setBranchError] = useState<string | null>(null);
  const [contextDetailOpen, setContextDetailOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<'workspace' | 'environment'>(
    hideGitSection ? 'environment' : 'workspace',
  );

  const loadBranches = useCallback(async () => {
    if (hideGitSection || !projectId) {
      setBranchStatus(null);
      return;
    }
    setBranchLoading(true);
    try {
      const res = await api.getProjectBranches(projectId);
      setBranchStatus(res);
    } catch (err) {
      setBranchStatus(null);
      setBranchError(err instanceof Error ? err.message : String(err));
    } finally {
      setBranchLoading(false);
    }
  }, [projectId, hideGitSection]);

  useEffect(() => {
    setBranchError(null);
    void loadBranches();
  }, [loadBranches]);

  const uniqueDiffs = useMemo(() => {
    const byPath = new Map<string, DiffFile>();
    for (const diff of diffs) byPath.set(diff.file, diff);
    return Array.from(byPath.values());
  }, [diffs]);

  const totalAdd = uniqueDiffs.reduce((sum, diff) => sum + diff.add, 0);
  const totalDel = uniqueDiffs.reduce((sum, diff) => sum + diff.del, 0);

  const onlineNodes = useMemo(
    () => nodes.filter((node) => node.enabled !== false && node.status === 'online'),
    [nodes],
  );

  const currentBranch = branchStatus?.currentBranch ?? fallbackBranch;
  const branchOptions = useMemo(() => {
    const list = branchStatus?.branches ?? [];
    if (currentBranch && !list.includes(currentBranch)) return [currentBranch, ...list];
    return list;
  }, [branchStatus, currentBranch]);

  const handleCheckout = async (next: string) => {
    if (!projectId || checkingOut || next === currentBranch) return;
    setCheckingOut(true);
    setBranchError(null);
    try {
      const res = await api.checkoutProjectBranch(projectId, next);
      setBranchStatus((prev) =>
        prev
          ? {
              ...prev,
              currentBranch: res.currentBranch,
              branches: prev.branches.includes(res.currentBranch)
                ? prev.branches
                : [...prev.branches, res.currentBranch].sort((a, b) => a.localeCompare(b)),
            }
          : prev,
      );
      onAfterCheckout();
      void loadBranches();
    } catch (err) {
      setBranchError(err instanceof Error ? err.message : String(err));
    } finally {
      setCheckingOut(false);
    }
  };

  const onMainBranch = /(?:main|master)/i.test(currentBranch.trim());
  const showTabs = !hideGitSection;
  const activeWorkspaceTab = showTabs && activeTab === 'workspace';

  return (
    <aside className="inspector">
      <ContextBar
        contextStats={contextStats}
        sessionUsage={sessionUsage}
        onOpenDetail={() => setContextDetailOpen(true)}
      />

      {showTabs && (
        <nav className="inspector-tabs" aria-label={t('右栏视图')}>
          <button
            className={`inspector-tab${activeTab === 'workspace' ? ' active' : ''}`}
            type="button"
            aria-selected={activeTab === 'workspace'}
            onClick={() => setActiveTab('workspace')}
          >
            <span>{t('工作区')}</span>
            <span className="inspector-tab-badge">{uniqueDiffs.length}</span>
          </button>
          <button
            className={`inspector-tab${activeTab === 'environment' ? ' active' : ''}`}
            type="button"
            aria-selected={activeTab === 'environment'}
            onClick={() => setActiveTab('environment')}
          >
            <span>{t('环境')}</span>
            <span className="inspector-tab-badge">{onlineNodes.length}</span>
          </button>
        </nav>
      )}

      {activeWorkspaceTab && (
        <div className="workspace-view">
          {!hideBranchSection && (
            <section className="workspace-branch-card" aria-label={t('工作目标分支')}>
              <div className="workspace-branch-row">
                <GitIcon />
                {!projectId || (branchStatus && !branchStatus.isGitRepo) ? (
                  <span
                    className="workspace-branch-muted"
                    title={projectId ? t('非 Git 仓库') : t('未选择项目')}
                  >
                    {projectId ? t('非 Git 仓库') : t('未选择项目')}
                  </span>
                ) : (
                  <>
                    <select
                      className="select-chip workspace-branch-select"
                      value={currentBranch}
                      disabled={checkingOut || branchLoading || branchOptions.length === 0}
                      title={checkingOut ? t('正在切换分支…') : currentBranch}
                      onChange={(event) => void handleCheckout(event.target.value)}
                    >
                      {branchOptions.map((branch) => (
                        <option key={branch} value={branch}>{branch}</option>
                      ))}
                    </select>
                    <button
                      className="workspace-refresh-btn"
                      type="button"
                      aria-label={t('刷新分支')}
                      title={t('刷新分支')}
                      disabled={branchLoading || checkingOut}
                      onClick={() => void loadBranches()}
                    >
                      ⟳
                    </button>
                    {checkingOut && <span className="workspace-branch-spin" aria-hidden="true">⟳</span>}
                  </>
                )}
              </div>
              <div className="workspace-protection-row">
                <span className="workspace-protection-label">{t('主分支保护')}</span>
                <span className={`workspace-protection-status${protectMainBranch ? ' protected' : ''}`}>
                  {protectMainBranch ? t('已保护') : t('未保护')}
                </span>
                <label
                  className="switch workspace-protection-switch"
                  title={protectMainBranch ? t('主分支受保护') : t('主分支未保护')}
                >
                  <input
                    type="checkbox"
                    checked={protectMainBranch}
                    onChange={(event) => onProtectMainBranchChange(event.target.checked)}
                  />
                  <span className="slider" />
                </label>
              </div>
              {protectMainBranch && onMainBranch && (
                <div
                  className="workspace-protection-warning"
                  title={t('主分支受保护，请先切换工作目标分支')}
                >
                  {t('main/master 合入受限')}
                </div>
              )}
              {branchError && <div className="workspace-branch-error">{branchError}</div>}
            </section>
          )}

          <section className="workspace-files" aria-label={t('变更文件')}>
            <div className="rp-section-head">
              <span className="rp-section-title">{t('变更文件 ({n})', { n: uniqueDiffs.length })}</span>
              {uniqueDiffs.length > 0 && (
                <span className="rp-diff-totals">
                  <span className="rp-add">+{totalAdd}</span>
                  <span className="rp-del">-{totalDel}</span>
                </span>
              )}
            </div>
            {uniqueDiffs.length === 0 ? (
              <div className="workspace-files-empty">
                <IconListTree size={20} className="workspace-empty-icon" />
                <span>{t('当前工作区干净')}</span>
              </div>
            ) : (
              uniqueDiffs.map((diff) => {
                const { directory, fileName } = splitDiffPath(diff.file);
                return (
                  <div className="workspace-file-row" key={diff.file} title={diff.file}>
                    <span className={`workspace-file-kind ${diff.kind}`}>{diff.kind}</span>
                    <span className="workspace-file-path">
                      {directory && <span className="workspace-file-directory">{directory}</span>}
                      <span className="workspace-file-name">{fileName}</span>
                    </span>
                    <span className="workspace-file-lines">
                      <span className="rp-add">+{diff.add}</span>
                      {diff.del > 0 && <span className="rp-del">-{diff.del}</span>}
                    </span>
                  </div>
                );
              })
            )}
          </section>
        </div>
      )}

      {(!showTabs || activeTab === 'environment') && (
        <div className={`environment-view${showTabs ? '' : ' direct'}`}>
          {toolsSlot && (
            <section className="environment-tools" aria-label={t('功能')}>
              {toolsSlot}
            </section>
          )}
          <section className="environment-nodes" aria-label={t('可用节点')}>
            <div className="rp-section-head">
              <span className="rp-section-title">{t('可用节点 ({n})', { n: onlineNodes.length })}</span>
            </div>
            {onlineNodes.length === 0 ? (
              <div className="rp-empty">{t('暂无在线节点')}</div>
            ) : (
              <div className="environment-node-list">
                {onlineNodes.map((node) => {
                  const ramTotal = node.specs.ramTotalGb > 0
                    ? node.specs.ramTotalGb
                    : node.metrics.ramUsedGb + node.metrics.ramFreeGb;
                  const ramUsed = node.metrics.ramUsedGb > 0
                    ? node.metrics.ramUsedGb
                    : Math.max(0, ramTotal - node.metrics.ramFreeGb);
                  const gpu = node.metrics.gpu;
                  return (
                    <article className="environment-node-card" key={node.id}>
                      <div className="environment-node-head">
                        <span className="rp-online-dot" aria-hidden="true" />
                        <span className="environment-node-name" title={node.name}>{node.name}</span>
                        <span
                          className={`environment-node-operators${node.metrics.activeOperators > 0 ? ' busy' : ''}`}
                        >
                          {node.metrics.activeOperators > 0
                            ? t('运行 {n}', { n: node.metrics.activeOperators })
                            : t('空闲')}
                        </span>
                      </div>
                      <div
                        className="environment-node-badges"
                        title={`${node.specs.os} · ${node.specs.runtime}`}
                      >
                        <span>{node.specs.os}</span>
                        <span>{node.specs.runtime}</span>
                      </div>
                      <div className="environment-node-metrics">
                        <span>{t('CPU {n}%', { n: Math.round(node.metrics.cpuPct) })}</span>
                        <span>
                          {t('内存 {a}/{b}G', { a: ramUsed.toFixed(1), b: Math.round(ramTotal) })}
                        </span>
                        <span>{t('磁盘 {n}G 闲', { n: Math.round(node.metrics.diskFreeGb) })}</span>
                      </div>
                      {gpu && (
                        <div className="environment-node-vram">
                          <span title={gpu.name}>{gpu.name}</span>
                          <span>
                            {gpu.utilPct}% · {gpu.vramUsedGb.toFixed(1)}/{Math.round(gpu.vramTotalGb)}G
                          </span>
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      )}

      {contextDetailOpen && (
        <ContextDetailModal
          contextStats={contextStats}
          sessionUsage={sessionUsage}
          harnessLabel={harnessLabel}
          modelLabel={modelLabel}
          compactSupported={compactSupported}
          compactUnsupportedReason={compactUnsupportedReason}
          compacting={compacting}
          onCompact={onCompact}
          onResetContext={onResetContext}
          onClose={() => setContextDetailOpen(false)}
        />
      )}
    </aside>
  );
}
