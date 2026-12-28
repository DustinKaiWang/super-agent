import { useCallback, useEffect, useState } from 'react';
import type { SkillExternalSourceInfo, SkillRecord, SkillScope } from '@super-agent/protocol';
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

/** Compact origin label for a skill record; `platform` skills stay unlabeled. */
function originLabel(s: SkillRecord): string | null {
  if (s.origin === 'agents') return '~/.agents';
  if (s.origin === 'claude') return '~/.claude';
  return null;
}

/** Host-directory source keys toggle independently; build the minimal patch. */
function sourcePatch(key: SkillExternalSourceInfo['key'], enabled: boolean) {
  return key === 'agents' ? { agents: enabled } : { claude: enabled };
}

export function splitSkillsByOrigin(skills: SkillRecord[]): {
  builtinSkills: SkillRecord[];
  customSkills: SkillRecord[];
} {
  const builtinSkills: SkillRecord[] = [];
  const customSkills: SkillRecord[] = [];
  for (const skill of skills) {
    if (skill.origin === 'builtin') builtinSkills.push(skill);
    else customSkills.push(skill);
  }
  return { builtinSkills, customSkills };
}

export function builtinScopeLabel(scope: SkillScope): string {
  if (scope === 'commander') return '适用：Commander';
  if (scope === 'operator') return '适用：Operator';
  return '适用：全部';
}

export function isExternalReadOnlySkill(
  skill: Pick<SkillRecord, 'origin' | 'readOnly'>,
): boolean {
  return skill.readOnly && skill.origin !== 'builtin';
}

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
  const [externalSources, setExternalSources] = useState<SkillExternalSourceInfo[]>([]);
  const [busySource, setBusySource] = useState<string | null>(null);
  const [previewSkill, setPreviewSkill] = useState<SkillRecord | null>(null);

  const { builtinSkills, customSkills } = splitSkillsByOrigin(skills);

  /**
   * External host directories (`~/.agents/skills`, `~/.claude/skills`) are not
   * part of the `skills` prop, so this view re-reads them itself. Re-runs
   * whenever the parent refreshes `skills` (mount, manual refresh, WS sync).
   */
  const reloadExternalSources = useCallback(async () => {
    try {
      const res = await api.listSkills();
      if (res.externalSources) setExternalSources(res.externalSources);
    } catch {
      /* silent: the skills list itself already surfaced any backend error */
    }
  }, []);

  useEffect(() => {
    void reloadExternalSources();
  }, [reloadExternalSources, skills]);

  useEffect(() => {
    if (!previewSkill) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      // Capture-phase stop so the surrounding settings modal stays open.
      event.stopImmediatePropagation();
      setPreviewSkill(null);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [previewSkill]);

  const handleSourceToggle = async (src: SkillExternalSourceInfo, enabled: boolean) => {
    if (busySource) return;
    setBusySource(src.key);
    try {
      const res = await api.updateSkillExternalSources(sourcePatch(src.key, enabled));
      setExternalSources(res.externalSources);
      onRefreshSkills();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusySource(null);
    }
  };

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

  const renderBuiltinCard = (s: SkillRecord) => (
    <div className="skills-card is-builtin" key={s.id}>
      <div className="skills-card-row1">
        <span className="skills-card-name" title={s.name}>
          {s.name}
        </span>
        {s.id !== s.name && (
          <span className="skills-card-id mono" title={s.id}>
            {s.id}
          </span>
        )}
        <span className="skills-builtin-badge">{t('平台内置 · 随版本更新')}</span>
      </div>

      <div className="skills-card-desc" title={s.description}>
        {s.description}
      </div>

      <div className="skills-card-foot">
        <span className="skills-scope-pill">{t(builtinScopeLabel(s.scope))}</span>
        <div className="skills-builtin-meta">
          {s.files.length > 0 && (
            <span className="skills-card-files mono">{t('{n} 个文件', { n: s.files.length })}</span>
          )}
          <button
            type="button"
            className="skills-builtin-view"
            onClick={() => setPreviewSkill(s)}
          >
            {t('查看说明')}
          </button>
        </div>
      </div>
    </div>
  );

  const renderCard = (s: SkillRecord) => {
    const origin = originLabel(s);
    return (
      <div className={`skills-card ${s.enabled ? '' : 'is-disabled'}`} key={s.id}>
        <div className="skills-card-row1">
          <span className="skills-card-name" title={s.name}>
            {s.name}
          </span>
          {origin && (
            <span className="skills-card-origin mono" title={`${t('来源')}: ${origin}`}>
              {origin}
            </span>
          )}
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

        {isExternalReadOnlySkill(s) && (
          <div className="skills-card-readonly">
            {t('来自只读外部目录，如需修改请编辑对应宿主目录，或在平台创建同名技能覆盖')}
          </div>
        )}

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
  };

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
          <span className="skills-dir-label">
            {t('Super Agent 专属安装目录（由平台直接安装与管理）')}
          </span>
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
        {builtinSkills.length > 0 && (
          <section className="skills-section skills-builtin-section">
            <div className="skills-section-head">
              <h2 className="skills-section-title">{t('平台内置技能')}</h2>
              <p className="skills-section-sub">
                {t('随平台版本自动更新，始终生效，不支持修改或停用')}
              </p>
            </div>
            <div className="skills-grid">{builtinSkills.map(renderBuiltinCard)}</div>
          </section>
        )}

        <section className="skills-section skills-custom-section">
          <div className="skills-section-head">
            <h2 className="skills-section-title">{t('自定义与外部技能')}</h2>
          </div>

          {externalSources.length > 0 && (
            <section className="skills-sources">
              <div className="skills-sources-title">{t('外部 Skill 目录（只读加载）')}</div>
              <div className="skills-sources-grid">
                {externalSources.map((src) => (
                  <div
                    className={`skills-source-card ${src.enabled ? '' : 'is-off'}`}
                    key={src.key}
                  >
                    <div className="skills-source-row1">
                      <span className="skills-source-label mono" title={src.label}>
                        {src.label}
                      </span>
                      <label
                        className="switch"
                        title={src.enabled ? t('已启用') : t('已停用')}
                      >
                        <input
                          type="checkbox"
                          checked={src.enabled}
                          disabled={busySource === src.key}
                          onChange={(e) => void handleSourceToggle(src, e.target.checked)}
                        />
                        <span className="slider" />
                      </label>
                    </div>
                    <div className="skills-source-path mono" title={src.dir}>
                      {src.dir}
                    </div>
                    <div className="skills-source-meta">
                      <span
                        className={`skills-source-state ${src.exists ? '' : 'is-missing'}`}
                      >
                        {src.exists ? t('目录存在') : t('目录不存在')}
                      </span>
                      <span className="skills-source-count">
                        {t('已扫描 {n} 个技能', { n: src.skillCount })}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
              <p className="skills-sources-note">
                {t(
                  '加载优先级：平台内置 > Super Agent > ~/.agents/skills > ~/.claude/skills；外部目录只读，不会修改宿主文件。',
                )}
              </p>
            </section>
          )}

          {customSkills.length === 0 ? (
            <div className="skills-empty">
              <div className="skills-empty-title">{t('平台技能目录还是空的')}</div>
              <p className="skills-empty-sub">
                {t('点击「打开技能目录」，将包含 SKILL.md 的技能文件夹放入后点击刷新即可生效。')}
              </p>
              <div className="skills-empty-actions">
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() => void handleOpenDir()}
                >
                  {t('打开技能目录')}
                </button>
              </div>
            </div>
          ) : (
            <div className="skills-grid">{customSkills.map((s) => renderCard(s))}</div>
          )}
        </section>
      </div>

      {previewSkill && (
        <div className="skills-preview-backdrop" onClick={() => setPreviewSkill(null)}>
          <div
            className="skills-preview-modal"
            role="dialog"
            aria-modal="true"
            aria-label={previewSkill.name}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="skills-preview-head">
              <div className="skills-preview-head-text">
                <div className="skills-preview-title" title={previewSkill.name}>
                  {previewSkill.name}
                </div>
                <div className="skills-preview-sub mono" title={previewSkill.id}>
                  {previewSkill.id !== previewSkill.name
                    ? previewSkill.id
                    : t('平台内置 · 随版本更新')}
                </div>
              </div>
              <button
                type="button"
                className="skills-preview-close"
                title={t('关闭预览 (Esc)')}
                autoFocus
                onClick={() => setPreviewSkill(null)}
              >
                ×
              </button>
            </div>
            <div className="skills-preview-body">
              <pre className="skills-preview-content mono">{previewSkill.content}</pre>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
