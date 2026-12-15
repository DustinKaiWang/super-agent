import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { DiffFile, NodeInfo } from '@super-agent/protocol';
import { api, type ProjectBranchStatus } from '../api.ts';
import { t, useLang } from '../i18n/index.ts';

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
  /** Pelican/global commander: hide the Git-only branch zone but keep outputs. */
  /** Pelican/global view: hide the branch switcher even while showing outputs. */
  hideBranchSection?: boolean;
  hideGitSection?: boolean;
}

function GitIcon() {
  return (
    <svg
      className="rp-branch-icon"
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

/**
 * Right rail (288px): two stacked zones —
 *   1. live available nodes (fixed top, capped at 32%, own scroll)
 *   2. work-target branch (switch + main-branch protection)
 *      and changed-file line counts (fills remaining height)
 */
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
}: DiffPanelProps) {
  useLang();
  const [branchStatus, setBranchStatus] = useState<ProjectBranchStatus | null>(null);
  const [branchLoading, setBranchLoading] = useState(false);
  const [checkingOut, setCheckingOut] = useState(false);
  const [branchError, setBranchError] = useState<string | null>(null);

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

  // Merge snapshots may list the same path repeatedly (e.g. an old session's
  // `.gitignore` / `package.json`). Keep the last record per path so the list,
  // file count and +/- totals all reflect the deduplicated set.
  const uniqueDiffs = useMemo(() => {
    const byPath = new Map<string, DiffFile>();
    for (const d of diffs) byPath.set(d.file, d);
    return Array.from(byPath.values());
  }, [diffs]);

  const totalAdd = uniqueDiffs.reduce((sum, d) => sum + d.add, 0);
  const totalDel = uniqueDiffs.reduce((sum, d) => sum + d.del, 0);

  const onlineNodes = useMemo(
    () => nodes.filter((n) => n.enabled !== false && n.status === 'online'),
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

  return (
    <aside className="inspector">
      {/* Zone 0 — compact tools grid (extensible; e.g. the Chrome capsule) */}
      {toolsSlot && (
        <section className="rp-tools" aria-label={t('功能')}>
          <div className="rp-section-head">
            <span className="rp-section-title">{t('功能')}</span>
          </div>
          <div className="rp-tools-grid">{toolsSlot}</div>
        </section>
      )}

      {/* Zone 1 — live available nodes (fixed top, capped at 32%, own scroll) */}
      <section className="rp-nodes" aria-label={t('可用节点')}>
        <div className="rp-section-head">
          <span className="rp-section-title">{t('可用节点 ({n})', { n: onlineNodes.length })}</span>
        </div>
        {onlineNodes.length === 0 ? (
          <div className="rp-empty">{t('暂无在线节点')}</div>
        ) : (
          <div className="rp-node-list">
            {onlineNodes.map((n) => {
              const active = n.metrics.activeOperators;
              const ramTotal =
                n.specs.ramTotalGb > 0
                  ? n.specs.ramTotalGb
                  : n.metrics.ramUsedGb + n.metrics.ramFreeGb;
              const gpu = n.metrics.gpu;
              const gpuText = gpu
                ? ` · GPU ${gpu.utilPct}% ${gpu.vramUsedGb}/${gpu.vramTotalGb}G`
                : '';
              const diskText = t('磁盘 {free}G 可用{gpu}', { free: Math.round(n.metrics.diskFreeGb), gpu: gpuText });
              return (
                <div className="rp-node-card" key={n.id}>
                  <div className="rp-node-row1">
                    <span className="rp-online-dot" aria-hidden="true" />
                    <span className="rp-node-name" title={n.name}>
                      {n.name}
                    </span>
                    <span className={`rp-node-slot ${active > 0 ? 'busy' : ''}`}>
                      {active > 0 ? t('运行 {n}', { n: active }) : t('空闲')}
                    </span>
                  </div>
                  <div className="rp-node-row2">
                    {t('CPU {cpu}% · 内存 {used}/{total}G', {
                      cpu: Math.round(n.metrics.cpuPct),
                      used: n.metrics.ramUsedGb.toFixed(1),
                      total: ramTotal.toFixed(1),
                    })}
                  </div>
                  <div className="rp-node-row2" title={diskText}>
                    {diskText}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Zone 2 — branch switcher + changed-file line counts (fills remaining).
          Hidden in the project-less Pelican view (non-Git dir). */}
      {!hideGitSection && (
      <div className="rp-bottom">
        {!hideBranchSection && (
        <div className="rp-top">
          <div className="rp-branch-head">
            <span className="rp-branch-heading">{t('工作目标分支')}</span>
          </div>

          {!projectId || (branchStatus && !branchStatus.isGitRepo) ? (
            <div className="rp-branch-muted">
              <GitIcon />
              <span>{projectId ? t('非 Git 仓库') : t('未选择项目')}</span>
            </div>
          ) : (
            <>
              <div className="rp-branch-row">
                <GitIcon />
                <select
                  className="select-chip rp-branch-select"
                  value={currentBranch}
                  disabled={checkingOut || branchLoading || branchOptions.length === 0}
                  title={checkingOut ? t('正在切换分支…') : t('切换 Git 分支')}
                  onChange={(e) => void handleCheckout(e.target.value)}
                >
                  {branchOptions.map((b) => (
                    <option key={b} value={b}>
                      {b}
                    </option>
                  ))}
                </select>
                {checkingOut && <span className="rp-branch-spin" aria-hidden="true">⟳</span>}
              </div>

              <div className="rp-protect-row">
                <span className="rp-protect-label">{t('主分支保护')}</span>
                <label
                  className="switch rp-protect-switch"
                  title={protectMainBranch ? t('主分支受保护') : t('主分支未保护')}
                >
                  <input
                    type="checkbox"
                    checked={protectMainBranch}
                    onChange={(e) => onProtectMainBranchChange(e.target.checked)}
                  />
                  <span className="slider" />
                </label>
              </div>

              {protectMainBranch && onMainBranch && (
                <div className="rp-protect-hint">
                  {t('主分支受保护，禁止向含 main/master 字样的分支合入，请先切换工作目标分支')}
                </div>
              )}
            </>
          )}

          {branchError && <div className="rp-branch-error">{branchError}</div>}
        </div>
        )}

        <section className="rp-files" aria-label={t('变更文件')}>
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
            <div className="rp-empty">{t('当前工作区干净')}</div>
          ) : (
            uniqueDiffs.map((d) => (
              <div className="rp-file-row" key={d.file} title={d.file}>
                <span className={`rp-file-kind ${d.kind}`}>{d.kind}</span>
                <span className="rp-file-path">{d.file}</span>
                <span className="rp-file-lines">
                  <span className="rp-add">+{d.add}</span>
                  {d.del > 0 && <span className="rp-del">-{d.del}</span>}
                </span>
              </div>
            ))
          )}
        </section>
      </div>
      )}
    </aside>
  );
}
