import { useMemo, useState } from 'react';
import type { Project } from '@super-agent/protocol';
import { t, useLang } from '../../i18n/index.ts';
import {
  filterProjectsForSettings,
  sortProjectsForSettings,
  splitProjectsByVisibility,
} from '../../lib/project-visibility.ts';

export interface ProjectsSettingsSectionProps {
  projects: readonly Project[];
  activeProjectId: string | null;
  onToggleHidden: (projectId: string, hidden: boolean) => Promise<void>;
  onShowAll: () => Promise<void>;
  onToast: (msg: string) => void;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function cleanDisplayPath(value: string | null | undefined): string {
  return (value ?? '').replace(/[\\/]+$/, '').trim();
}

/**
 * Settings → Project Management: control which bound projects appear in the
 * left sidebar. Hiding only affects sidebar display; no files, sessions, or
 * configuration are deleted.
 */
export function ProjectsSettingsSection({
  projects,
  activeProjectId,
  onToggleHidden,
  onShowAll,
  onToast,
}: ProjectsSettingsSectionProps) {
  useLang();
  const [query, setQuery] = useState('');
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  const [showingAll, setShowingAll] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const { boundProjects, visibleProjects, hiddenProjects } = useMemo(
    () => splitProjectsByVisibility(projects),
    [projects],
  );

  // Keep rows in a stable order (pinned first, then incoming order) so toggling
  // visibility never causes items to jump under the user's cursor.
  const orderedBoundProjects = useMemo(
    () => sortProjectsForSettings(boundProjects),
    [boundProjects],
  );

  const filteredProjects = useMemo(
    () => filterProjectsForSettings(orderedBoundProjects, query),
    [orderedBoundProjects, query],
  );

  const handleToggle = async (project: Project, nextVisible: boolean) => {
    const nextHidden = !nextVisible;
    setError(null);
    setBusyIds((prev) => {
      const next = new Set(prev);
      next.add(project.id);
      return next;
    });
    try {
      await onToggleHidden(project.id, nextHidden);
    } catch (err) {
      const msg = errorText(err);
      setError(msg);
      onToast(t('更新项目显示状态失败：{msg}', { msg }));
    } finally {
      setBusyIds((prev) => {
        const next = new Set(prev);
        next.delete(project.id);
        return next;
      });
    }
  };

  const handleShowAll = async () => {
    if (hiddenProjects.length === 0 || showingAll) return;
    setError(null);
    setShowingAll(true);
    try {
      await onShowAll();
      onToast(t('已恢复显示全部项目'));
    } catch (err) {
      const msg = errorText(err);
      setError(msg);
      onToast(t('恢复显示全部项目失败：{msg}', { msg }));
    } finally {
      setShowingAll(false);
    }
  };

  return (
    <div className="sm-projects-section">
      <div className="sm-projects-toolbar">
        <div className="sm-projects-meta">
          <span className="sm-projects-summary">
            {t('当前显示 {visible} / 共 {total} 个项目', {
              visible: visibleProjects.length,
              total: boundProjects.length,
            })}
          </span>
          {hiddenProjects.length > 0 && (
            <span className="badge neutral">
              {t('已隐藏 {n}', { n: hiddenProjects.length })}
            </span>
          )}
        </div>
        <div className="sm-projects-actions">
          <input
            type="text"
            className="sm-projects-search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('按名称或路径筛选项目')}
            aria-label={t('按名称或路径筛选项目')}
          />
          <button
            type="button"
            className="btn btn-sm"
            disabled={hiddenProjects.length === 0 || showingAll || busyIds.size > 0}
            onClick={() => void handleShowAll()}
          >
            {showingAll ? t('处理中...') : t('全部显示')}
          </button>
        </div>
      </div>

      {error && (
        <div className="sm-projects-error" role="alert">
          {error}
        </div>
      )}

      <div className="sm-group">
        {boundProjects.length === 0 ? (
          <div className="sm-projects-empty">
            {t('暂无已绑定项目')}
          </div>
        ) : filteredProjects.length === 0 ? (
          <div className="sm-projects-empty">
            {t('没有匹配筛选条件的项目')}
          </div>
        ) : (
          filteredProjects.map((project) => {
            const displayName = cleanDisplayPath(project.name);
            const displayPath = cleanDisplayPath(project.repoPath);
            const isHidden = Boolean(project.hidden);
            const isActive = project.id === activeProjectId;
            const isBusy = showingAll || busyIds.has(project.id);
            const switchLabel = isHidden
              ? t('在左侧边栏显示 {name}', { name: displayName })
              : t('在左侧边栏隐藏 {name}', { name: displayName });

            return (
              <div
                key={project.id}
                className={`sm-row sm-project-row ${isHidden ? 'is-hidden' : ''}`}
              >
                <div className="sm-row-label sm-project-info">
                  <div className="sm-project-head">
                    <span className="sm-row-title sm-project-name" title={displayName}>
                      {displayName}
                    </span>
                    {project.pinned && (
                      <span className="badge neutral">{t('置顶')}</span>
                    )}
                    {isActive && (
                      <span className="badge neutral">{t('当前')}</span>
                    )}
                    {isHidden && (
                      <span className="badge neutral">{t('已隐藏')}</span>
                    )}
                  </div>
                  <span className="sm-project-path" title={displayPath}>
                    {displayPath}
                  </span>
                </div>
                <div className="sm-row-control sm-project-control">
                  <span className="sm-project-state-label">
                    {isHidden ? t('已隐藏') : t('显示中')}
                  </span>
                  <label className="switch" title={switchLabel}>
                    <input
                      type="checkbox"
                      checked={!isHidden}
                      disabled={isBusy}
                      aria-label={switchLabel}
                      onChange={(e) => void handleToggle(project, e.target.checked)}
                    />
                    <span className="slider" />
                  </label>
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
