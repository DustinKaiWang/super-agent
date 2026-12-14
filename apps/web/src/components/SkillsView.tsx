import { useMemo, useState } from 'react';
import { GLOBAL_PROJECT_ID } from '@super-agent/protocol';
import type { Project, SkillRecord, SkillScope } from '@super-agent/protocol';
import {
  api,
  type CreateSkillBody,
  type ImportSkillDirBody,
  type UpdateSkillPatch,
} from '../api.ts';
import { t, useLang } from '../i18n/index.ts';
import './skills-view.css';

export interface SkillsViewProps {
  skills: SkillRecord[];
  projects: Project[];
  onCreateSkill: (body: CreateSkillBody) => Promise<SkillRecord>;
  onImportSkillDir: (body: ImportSkillDirBody) => Promise<SkillRecord>;
  onUpdateSkill: (id: string, patch: UpdateSkillPatch) => Promise<SkillRecord>;
  onDeleteSkill: (id: string) => Promise<void>;
  onToast: (msg: string) => void;
  /** Optional: renders a close (×) button in the title bar. */
  onClose?: () => void;
}

type SkillFilter = 'all' | 'enabled' | 'global' | 'commander' | 'operator';

const FILTERS: Array<{ value: SkillFilter; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'enabled', label: '已启用' },
  { value: 'global', label: '全局' },
  { value: 'commander', label: 'Commander' },
  { value: 'operator', label: 'Operator' },
];

/** Strip trailing path separators for single-line display (never mutates data). */
function cleanPath(value: string | null | undefined): string {
  return (value ?? '').replace(/[\\/]+$/, '').trim();
}

export function SkillsView({
  skills,
  projects,
  onCreateSkill,
  onImportSkillDir,
  onUpdateSkill,
  onDeleteSkill,
  onToast,
  onClose,
}: SkillsViewProps) {
  useLang();

  const [filter, setFilter] = useState<SkillFilter>('all');
  const [search, setSearch] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);

  // Create / edit modal
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [fName, setFName] = useState('');
  const [fId, setFId] = useState('');
  const [fDesc, setFDesc] = useState('');
  const [fScope, setFScope] = useState<SkillScope>('all');
  const [fProjectMode, setFProjectMode] = useState<'all' | 'specific'>('all');
  const [fProjectIds, setFProjectIds] = useState<string[]>([]);
  const [fContent, setFContent] = useState('');
  const [saving, setSaving] = useState(false);

  // Manual import-path modal (fallback when the OS picker cannot be invoked)
  const [importOpen, setImportOpen] = useState(false);
  const [importPath, setImportPath] = useState('');
  const [importing, setImporting] = useState(false);

  const nonGlobalProjects = useMemo(
    () => projects.filter((p) => p.id !== GLOBAL_PROJECT_ID),
    [projects],
  );

  const editingRecord = editingId ? skills.find((s) => s.id === editingId) ?? null : null;

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return skills.filter((s) => {
      if (filter === 'enabled' && !s.enabled) return false;
      if (filter === 'global' && s.projectIds.length > 0) return false;
      if (filter === 'commander' && s.scope !== 'commander') return false;
      if (filter === 'operator' && s.scope !== 'operator') return false;
      if (q) {
        const hay = `${s.name} ${s.id} ${s.description}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [skills, filter, search]);

  const scopeLabel = (scope: SkillScope): string =>
    scope === 'commander' ? t('仅 Commander') : scope === 'operator' ? t('仅 Operator') : t('全部角色');

  const openCreate = () => {
    setEditingId(null);
    setFName('');
    setFId('');
    setFDesc('');
    setFScope('all');
    setFProjectMode('all');
    setFProjectIds([]);
    setFContent('');
    setEditorOpen(true);
  };

  const openEdit = (s: SkillRecord) => {
    setEditingId(s.id);
    setFName(s.name);
    setFId(s.id);
    setFDesc(s.description);
    setFScope(s.scope);
    setFProjectMode(s.projectIds.length > 0 ? 'specific' : 'all');
    setFProjectIds(s.projectIds);
    setFContent(s.content);
    setEditorOpen(true);
  };

  const handleSave = async () => {
    if (!fName.trim()) {
      onToast(t('请填写技能名称'));
      return;
    }
    const projectIds = fProjectMode === 'specific' ? fProjectIds : [];
    setSaving(true);
    try {
      if (editingId) {
        await onUpdateSkill(editingId, {
          name: fName.trim(),
          description: fDesc.trim(),
          content: fContent,
          scope: fScope,
          projectIds,
        });
        onToast(t('已保存技能'));
      } else {
        const body: CreateSkillBody = {
          name: fName.trim(),
          description: fDesc.trim(),
          content: fContent,
          scope: fScope,
          projectIds,
        };
        if (fId.trim()) body.id = fId.trim();
        await onCreateSkill(body);
        onToast(t('已创建技能'));
      }
      setEditorOpen(false);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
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

  const handleRescan = async (s: SkillRecord) => {
    setBusyId(s.id);
    try {
      await onUpdateSkill(s.id, { rescanFiles: true });
      onToast(t('已重新扫描源目录'));
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (s: SkillRecord) => {
    if (!window.confirm(t('确定删除技能「{name}」吗？', { name: s.name }))) return;
    try {
      await onDeleteSkill(s.id);
      onToast(t('已删除技能'));
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    }
  };

  const handleImportClick = async () => {
    try {
      const res = await api.pickDirectory();
      if (res.ok && res.path) {
        try {
          await onImportSkillDir({ dirPath: res.path });
          onToast(t('已导入技能'));
        } catch (err) {
          onToast(err instanceof Error ? err.message : String(err));
        }
        return;
      }
      // User canceled the native dialog: stay put.
      if (res.canceled) return;
      // `fallbackRequired` (or an unexpected shape): ask for a manual path.
      setImportPath('');
      setImportOpen(true);
    } catch {
      setImportPath('');
      setImportOpen(true);
    }
  };

  const handleImportSubmit = async () => {
    const dirPath = importPath.trim();
    if (!dirPath) {
      onToast(t('请输入包含 SKILL.md 的目录路径'));
      return;
    }
    setImporting(true);
    try {
      await onImportSkillDir({ dirPath });
      onToast(t('已导入技能'));
      setImportOpen(false);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setImporting(false);
    }
  };

  const renderCard = (s: SkillRecord) => {
    const projectCount = s.projectIds.length;
    return (
      <div className={`skills-card ${s.enabled ? '' : 'is-disabled'}`} key={s.id}>
        <div className="skills-card-row1">
          <span className="skills-card-name" title={s.name}>
            {s.name}
          </span>
          <span className="skills-card-id mono" title={s.id}>
            {s.id}
          </span>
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

        <div className="skills-card-meta">
          <span className="skills-tag">{scopeLabel(s.scope)}</span>
          <span className="skills-tag">
            {projectCount === 0 ? t('全局项目') : t('指定 {n} 个项目', { n: projectCount })}
          </span>
          {s.files.length > 0 && (
            <span className="skills-tag mono">{t('{n} 个附属文件', { n: s.files.length })}</span>
          )}
        </div>

        <div className="skills-card-desc" title={s.description}>
          {s.description || t('（无描述）')}
        </div>

        <div className="skills-card-foot">
          <span className="skills-card-source mono" title={s.sourceDir ?? undefined}>
            {s.sourceDir ? cleanPath(s.sourceDir) : t('平台内建')}
          </span>
          <div className="skills-card-actions">
            {s.sourceDir && (
              <button
                className="btn btn-sm"
                disabled={busyId === s.id}
                onClick={() => void handleRescan(s)}
              >
                {t('重扫')}
              </button>
            )}
            <button className="btn btn-sm" onClick={() => openEdit(s)}>
              {t('编辑')}
            </button>
            <button className="btn btn-sm btn-ghost-danger" onClick={() => void handleDelete(s)}>
              {t('删除')}
            </button>
          </div>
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
            {t('由平台独立托管，不与本机引擎 Skill 目录冲突；会话仅注入轻量索引，按需加载正文')}
          </p>
        </div>
        <div className="skills-head-actions">
          <button className="btn btn-sm" onClick={() => void handleImportClick()}>
            {t('导入目录')}
          </button>
          <button className="btn btn-sm btn-primary" onClick={openCreate}>
            {t('+ 新建技能')}
          </button>
          {onClose && (
            <button className="sm-close" title={t('关闭设置 (Esc)')} onClick={onClose}>
              ×
            </button>
          )}
        </div>
      </header>

      <div className="skills-toolbar">
        <div className="skills-filters">
          {FILTERS.map((f) => (
            <button
              key={f.value}
              type="button"
              className={`skills-filter ${filter === f.value ? 'active' : ''}`}
              onClick={() => setFilter(f.value)}
            >
              {t(f.label)}
            </button>
          ))}
        </div>
        <div className="skills-search">
          <svg
            width="13"
            height="13"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            aria-hidden="true"
          >
            <circle cx="11" cy="11" r="8" />
            <path d="m21 21-4.3-4.3" />
          </svg>
          <input
            className="note-input"
            placeholder={t('搜索名称 / ID / 描述')}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
      </div>

      <div className="skills-scroll">
        {filtered.length === 0 ? (
          <div className="skills-empty">
            {skills.length === 0 ? (
              <>
                <div className="skills-empty-title">{t('还没有技能')}</div>
                <p className="skills-empty-sub">
                  {t('导入包含 SKILL.md 的目录，或直接新建一个平台技能。')}
                </p>
                <div className="skills-empty-actions">
                  <button className="btn btn-sm" onClick={() => void handleImportClick()}>
                    {t('导入目录')}
                  </button>
                  <button className="btn btn-sm btn-primary" onClick={openCreate}>
                    {t('+ 新建技能')}
                  </button>
                </div>
              </>
            ) : (
              <div className="skills-empty-title">{t('没有匹配的技能')}</div>
            )}
          </div>
        ) : (
          <div className="skills-grid">{filtered.map((s) => renderCard(s))}</div>
        )}
      </div>

      {/* ==================== MODAL: CREATE / EDIT SKILL ==================== */}
      {editorOpen && (
        <div
          className="skills-modal-backdrop"
          onClick={(e) => e.target === e.currentTarget && setEditorOpen(false)}
        >
          <div className="skills-modal" onClick={(e) => e.stopPropagation()}>
            <div className="skills-modal-head">
              <span>{editingId ? t('编辑技能') : t('新建技能')}</span>
              <button className="icon-btn" onClick={() => setEditorOpen(false)}>
                ✕
              </button>
            </div>

            <div className="skills-modal-body">
              <div className="skills-form-row2">
                <div className="skills-field">
                  <label className="skills-field-label">
                    {t('技能名称')}
                    <span className="skills-required">*</span>
                  </label>
                  <input
                    className="note-input"
                    placeholder={t('例如：代码审查')}
                    value={fName}
                    onChange={(e) => setFName(e.target.value)}
                  />
                </div>
                <div className="skills-field">
                  <label className="skills-field-label">{t('技能 ID')}</label>
                  <input
                    className="note-input mono"
                    disabled={Boolean(editingId)}
                    placeholder={t('留空自动生成')}
                    value={fId}
                    onChange={(e) => setFId(e.target.value)}
                  />
                </div>
              </div>

              <div className="skills-field">
                <label className="skills-field-label">{t('触发描述')}</label>
                <input
                  className="note-input"
                  placeholder={t('简述模型应在何时调用 read_skill 读取此技能')}
                  value={fDesc}
                  onChange={(e) => setFDesc(e.target.value)}
                />
              </div>

              <div className="skills-form-row2">
                <div className="skills-field">
                  <label className="skills-field-label">{t('适用角色')}</label>
                  <select
                    className="note-input"
                    value={fScope}
                    onChange={(e) => setFScope(e.target.value as SkillScope)}
                  >
                    <option value="all">{t('全部角色')}</option>
                    <option value="commander">{t('仅 Commander')}</option>
                    <option value="operator">{t('仅 Operator')}</option>
                  </select>
                </div>
                <div className="skills-field">
                  <label className="skills-field-label">{t('项目范围')}</label>
                  <select
                    className="note-input"
                    value={fProjectMode}
                    onChange={(e) => setFProjectMode(e.target.value as 'all' | 'specific')}
                  >
                    <option value="all">{t('全部项目（全局）')}</option>
                    <option value="specific">{t('仅指定项目')}</option>
                  </select>
                </div>
              </div>

              {fProjectMode === 'specific' && (
                <div className="skills-field">
                  <label className="skills-field-label">{t('选择项目')}</label>
                  {nonGlobalProjects.length === 0 ? (
                    <div className="empty-note">{t('暂无项目可选')}</div>
                  ) : (
                    <div className="skills-project-grid">
                      {nonGlobalProjects.map((p) => (
                        <label className="skills-check" key={p.id}>
                          <input
                            type="checkbox"
                            checked={fProjectIds.includes(p.id)}
                            onChange={(e) =>
                              setFProjectIds((prev) =>
                                e.target.checked
                                  ? prev.includes(p.id)
                                    ? prev
                                    : [...prev, p.id]
                                  : prev.filter((x) => x !== p.id),
                              )
                            }
                          />
                          <span title={cleanPath(p.name)}>{cleanPath(p.name)}</span>
                        </label>
                      ))}
                    </div>
                  )}
                </div>
              )}

              <div className="skills-field">
                <label className="skills-field-label">{t('SKILL.md 正文')}</label>
                <textarea
                  className="note-input mono skills-textarea"
                  placeholder={t('在此编写技能正文（Markdown）')}
                  value={fContent}
                  onChange={(e) => setFContent(e.target.value)}
                />
              </div>

              {editingRecord && editingRecord.sourceDir && (
                <div className="skills-readonly-box">
                  <div
                    className="skills-readonly-path mono"
                    title={editingRecord.sourceDir}
                  >
                    {cleanPath(editingRecord.sourceDir)}
                  </div>
                  {editingRecord.files.length > 0 && (
                    <ul className="skills-readonly-files">
                      {editingRecord.files.map((f) => (
                        <li key={f} className="mono">
                          {f}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </div>

            <div className="skills-modal-foot">
              <button className="btn" onClick={() => setEditorOpen(false)}>
                {t('取消')}
              </button>
              <button className="btn btn-primary" disabled={saving} onClick={() => void handleSave()}>
                {saving ? t('保存中...') : editingId ? t('保存') : t('创建')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ==================== MODAL: IMPORT DIRECTORY (MANUAL PATH) ==================== */}
      {importOpen && (
        <div
          className="skills-modal-backdrop"
          onClick={(e) => e.target === e.currentTarget && setImportOpen(false)}
        >
          <div className="skills-modal skills-modal-sm" onClick={(e) => e.stopPropagation()}>
            <div className="skills-modal-head">
              <span>{t('导入技能目录')}</span>
              <button className="icon-btn" onClick={() => setImportOpen(false)}>
                ✕
              </button>
            </div>
            <div className="skills-modal-body">
              <div className="skills-field">
                <label className="skills-field-label">{t('目录路径')}</label>
                <input
                  className="note-input mono"
                  autoFocus
                  placeholder={t('粘贴包含 SKILL.md 的目录绝对路径')}
                  value={importPath}
                  onChange={(e) => setImportPath(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void handleImportSubmit();
                  }}
                />
              </div>
              <p className="skills-hint">
                {t('将读取该目录下的 SKILL.md 作为技能正文，并登记其中的附属文件。')}
              </p>
            </div>
            <div className="skills-modal-foot">
              <button className="btn" onClick={() => setImportOpen(false)}>
                {t('取消')}
              </button>
              <button
                className="btn btn-primary"
                disabled={importing || !importPath.trim()}
                onClick={() => void handleImportSubmit()}
              >
                {importing ? t('导入中...') : t('导入')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
