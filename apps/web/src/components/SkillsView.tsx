import { useState } from 'react';
import type { SkillRecord, SkillScope } from '@super-agent/protocol';
import { api, type UpdateSkillPatch } from '../api.ts';
import { t, useLang } from '../i18n/index.ts';
import './skills-view.css';

export interface SkillsViewProps {
  skills: SkillRecord[];
  /** Platform skills directory (empty = unknown, hides the path bar). */
  skillsDir: string;
  onUpdateSkill: (id: string, patch: UpdateSkillPatch) => Promise<SkillRecord>;
  onRefreshSkills: () => void;
  onToast: (msg: string) => void;
  /** Optional: renders a close (×) button in the title bar. */
  onClose?: () => void;
}

const SCOPES: Array<{ value: SkillScope; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'commander', label: 'Commander' },
  { value: 'operator', label: 'Operator' },
];

export function SkillsView({
  skills,
  skillsDir,
  onUpdateSkill,
  onRefreshSkills,
  onToast,
  onClose,
}: SkillsViewProps) {
  useLang();

  const [busyId, setBusyId] = useState<string | null>(null);

  const handleToggle = async (s: SkillRecord, enabled: boolean) => {
    setBusyId(s.id);
    try {
      await onUpdateSkill(s.id, { enabled });
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleScope = async (s: SkillRecord, scope: SkillScope) => {
    if (s.scope === scope) return;
    setBusyId(s.id);
    try {
      await onUpdateSkill(s.id, { scope });
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleOpenDir = async () => {
    try {
      await api.openSkillsDir();
      onToast(t('已打开技能目录'));
    } catch (err) {
      // Opening failed: surface the directory path so the user can open it manually.
      const msg = err instanceof Error ? err.message : String(err);
      onToast(skillsDir ? `${t('打开失败，请手动打开')}: ${skillsDir}` : msg);
    }
  };

  const handleCopyDir = async () => {
    try {
      await navigator.clipboard.writeText(skillsDir);
      onToast(t('已复制路径'));
    } catch {
      onToast(t('复制失败'));
    }
  };

  const renderCard = (s: SkillRecord) => (
    <div className={`skills-card ${s.enabled ? '' : 'is-disabled'}`} key={s.id}>
      <div className="skills-card-row1">
        <span className="skills-card-name" title={s.name}>
          {s.name}
        </span>
        {s.id !== s.name && (
          <span className="skills-card-id mono" title={s.id}>
            {s.id}
          </span>
        )}
        <label className="switch" title={s.enabled ? t('已启用') : t('已停用')}>
          <input
            type="checkbox"
            checked={s.enabled}
            disabled={busyId === s.id}
            onChange={(e) => void handleToggle(s, e.target.checked)}
          />
          <span className="slider" />
        </label>
      </div>

      <div className="skills-card-desc" title={s.description}>
        {s.description}
      </div>

      <div className="skills-card-foot">
        <div className="skills-scopes">
          {SCOPES.map((sc) => (
            <button
              key={sc.value}
              type="button"
              className={`skills-scope ${s.scope === sc.value ? 'active' : ''}`}
              disabled={busyId === s.id}
              title={s.scope === sc.value ? undefined : t('点击切换适用角色')}
              onClick={() => void handleScope(s, sc.value)}
            >
              {sc.value === 'all' ? t(sc.label) : sc.label}
            </button>
          ))}
        </div>
        {s.files.length > 0 && (
          <span className="skills-card-files mono">{t('{n} 个文件', { n: s.files.length })}</span>
        )}
      </div>
    </div>
  );

  return (
    <div className="skills-view">
      <header className="skills-head">
        <div className="skills-head-text">
          <h1 className="skills-title">{t('技能中心')}</h1>
          <p className="skills-sub">
            {t('将含 SKILL.md 的技能文件夹放入平台专属目录即可自动生效，与本机引擎完全隔离')}
          </p>
        </div>
        <div className="skills-head-actions">
          <button className="btn btn-sm btn-primary" onClick={() => void handleOpenDir()}>
            {t('打开技能目录')}
          </button>
          <button className="btn btn-sm" onClick={onRefreshSkills}>
            {t('刷新')}
          </button>
          {onClose && (
            <button className="sm-close" title={t('关闭设置 (Esc)')} onClick={onClose}>
              ×
            </button>
          )}
        </div>
      </header>

      {skillsDir && (
        <div className="skills-dir-bar">
          <span className="skills-dir-label">{t('技能目录')}</span>
          <span className="skills-dir-path mono" title={skillsDir}>
            {skillsDir}
          </span>
          <button
            type="button"
            className="skills-dir-copy"
            title={t('复制路径')}
            onClick={() => void handleCopyDir()}
          >
            {t('复制')}
          </button>
        </div>
      )}

      <div className="skills-scroll">
        {skills.length === 0 ? (
          <div className="skills-empty">
            <div className="skills-empty-title">{t('平台技能目录还是空的')}</div>
            <p className="skills-empty-sub">
              {t('点击「打开技能目录」，将包含 SKILL.md 的技能文件夹放入后点击刷新即可生效。')}
            </p>
            <div className="skills-empty-actions">
              <button className="btn btn-sm btn-primary" onClick={() => void handleOpenDir()}>
                {t('打开技能目录')}
              </button>
            </div>
          </div>
        ) : (
          <div className="skills-grid">{skills.map((s) => renderCard(s))}</div>
        )}
      </div>
    </div>
  );
}
