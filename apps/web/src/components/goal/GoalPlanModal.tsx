import { useEffect, useMemo, useState, type FormEvent } from 'react';
import type { GoalArtifactRefInput, GoalDetail } from '@super-agent/protocol';
import { t, useLang } from '../../i18n/index.ts';
import {
  GoalArtifactGallery,
  inferGoalArtifactKind,
  rewriteGoalMarkdownImages,
} from './GoalArtifactPreview.tsx';
import { GoalMarkdownModal } from './GoalReportModal.tsx';

export interface GoalPlanModalProps {
  open: boolean;
  goalId: string;
  goalTitle: string;
  markdown: string | null;
  loading?: boolean;
  error?: string | null;
  /** Standalone plan file path when the server exposes one. */
  planPath?: string | null;
  onRefresh?: () => void;
  onClose: () => void;
  onToast?: (msg: string) => void;
}

async function fetchGoalDetail(goalId: string): Promise<GoalDetail | null> {
  try {
    const response = await fetch(`/api/goals/${encodeURIComponent(goalId)}`);
    if (!response.ok) return null;
    const payload = (await response.json()) as { goal?: GoalDetail };
    return payload.goal ?? null;
  } catch {
    return null;
  }
}

/**
 * Goal execution-plan modal: thin wrapper over the shared read-only Markdown
 * modal shell (`GoalMarkdownModal`), with baseline reference artifacts above
 * the plan body and relative Markdown image rewriting.
 */
export function GoalPlanModal({
  open,
  goalId,
  goalTitle,
  markdown,
  loading = false,
  error = null,
  planPath = null,
  onRefresh,
  onClose,
  onToast,
}: GoalPlanModalProps) {
  useLang();
  const [goalDetail, setGoalDetail] = useState<GoalDetail | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [formPath, setFormPath] = useState('');
  const [formTitle, setFormTitle] = useState('');
  const [formNote, setFormNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    setFormOpen(false);
    setFormPath('');
    setFormTitle('');
    setFormNote('');
    setFormError(null);
    if (!open || !goalId) {
      setGoalDetail(null);
      return;
    }
    let cancelled = false;
    setGoalDetail(null);
    void (async () => {
      const detail = await fetchGoalDetail(goalId);
      if (!cancelled && detail) setGoalDetail(detail);
    })();
    return () => {
      cancelled = true;
    };
  }, [open, goalId]);

  const rewrittenMarkdown = useMemo(
    () => (markdown ? rewriteGoalMarkdownImages(markdown, goalId) : markdown),
    [markdown, goalId],
  );

  const references = goalDetail?.references ?? [];

  const handleAddReference = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving) return;
    const cleanedPath = formPath.trim();
    if (!cleanedPath) {
      setFormError(t('请输入仓库相对路径'));
      return;
    }
    setSaving(true);
    setFormError(null);
    try {
      const detail = goalDetail ?? (await fetchGoalDetail(goalId));
      if (!detail) {
        setFormError(t('无法读取目标详情，请稍后重试'));
        return;
      }
      const title = formTitle.trim();
      const note = formNote.trim();
      const newReference: GoalArtifactRefInput = {
        kind: inferGoalArtifactKind(cleanedPath),
        path: cleanedPath,
        ...(title ? { title } : {}),
        ...(note ? { note } : {}),
      };
      const nextReferences = [...(detail.references ?? []), newReference];
      const response = await fetch(
        `/api/goals/${encodeURIComponent(goalId)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ references: nextReferences }),
        },
      );
      if (!response.ok) throw new Error(`PATCH failed: ${response.status}`);
      const payload = (await response.json()) as { goal?: GoalDetail };
      if (payload.goal) {
        setGoalDetail(payload.goal);
      } else {
        setGoalDetail({
          ...detail,
          references: nextReferences.map((reference, index) => ({
            id: reference.id ?? `reference-${index + 1}`,
            kind: reference.kind ?? inferGoalArtifactKind(reference.path),
            path: reference.path,
            ...(reference.title ? { title: reference.title } : {}),
            ...(reference.note ? { note: reference.note } : {}),
          })),
        });
      }
      setFormOpen(false);
      setFormPath('');
      setFormTitle('');
      setFormNote('');
      setFormError(null);
      onToast?.(t('已添加基准参考件'));
    } catch {
      setFormError(t('添加基准参考件失败，请重试'));
    } finally {
      setSaving(false);
    }
  };

  const planSlot = (
    <div className="ga-plan-extras">
      <section className="ga-plan-section" aria-label={t('基准参考件')}>
        <div className="ga-plan-section-head">
          <h3 className="ga-section-title">{t('基准参考件')}</h3>
          {references.length > 0 && (
            <span className="ga-criterion-kind">{references.length}</span>
          )}
          <button
            type="button"
            className="ga-btn"
            aria-expanded={formOpen}
            onClick={() => {
              setFormOpen((current) => !current);
              setFormError(null);
            }}
          >
            {formOpen ? t('收起') : t('添加基准参考件')}
          </button>
        </div>
        {references.length > 0 ? (
          <GoalArtifactGallery goalId={goalId} artifacts={references} />
        ) : (
          <div className="ga-empty">
            {t('尚未添加基准参考件，可添加原型图、HTML 原型或说明文档用于对照验收。')}
          </div>
        )}
        {formOpen && (
          <form className="ga-reference-form" onSubmit={handleAddReference}>
            <div className="ga-form-grid">
              <label className="ga-field ga-field-wide">
                <span className="ga-field-label">{t('仓库相对路径')}</span>
                <input
                  className="ga-input ga-input-path"
                  type="text"
                  value={formPath}
                  placeholder="docs/prototype/home.html"
                  onChange={(event) => setFormPath(event.target.value)}
                  disabled={saving}
                  required
                />
              </label>
              <label className="ga-field">
                <span className="ga-field-label">{t('标题')}</span>
                <input
                  className="ga-input"
                  type="text"
                  value={formTitle}
                  placeholder={t('可选，默认取文件名')}
                  onChange={(event) => setFormTitle(event.target.value)}
                  disabled={saving}
                />
              </label>
              <label className="ga-field ga-field-wide">
                <span className="ga-field-label">{t('用途 / 排除项说明')}</span>
                <textarea
                  className="ga-textarea"
                  value={formNote}
                  placeholder={t('例如：目标首页原型，排除分析模块')}
                  onChange={(event) => setFormNote(event.target.value)}
                  disabled={saving}
                />
              </label>
            </div>
            {formError && (
              <div className="ga-form-error" role="alert">
                {formError}
              </div>
            )}
            <div className="ga-form-actions">
              <span className="ga-form-hint">
                {t('路径相对于仓库根目录；图片、HTML 原型与文档均可添加。')}
              </span>
              <div className="ga-form-buttons">
                <button
                  type="button"
                  className="ga-btn"
                  disabled={saving}
                  onClick={() => {
                    setFormOpen(false);
                    setFormError(null);
                  }}
                >
                  {t('取消')}
                </button>
                <button
                  type="submit"
                  className="ga-btn ga-btn-primary"
                  disabled={saving}
                >
                  {saving ? t('保存中…') : t('保存参考件')}
                </button>
              </div>
            </div>
          </form>
        )}
      </section>
    </div>
  );

  return (
    <GoalMarkdownModal
      open={open}
      goalId={goalId}
      title={goalTitle}
      markdown={rewrittenMarkdown}
      loading={loading}
      error={error}
      path={planPath}
      fallbackTitle={t('执行计划')}
      viewGroupLabel={t('计划视图')}
      loadingLabel={t('正在加载执行计划…')}
      errorTitle={t('计划加载失败')}
      emptyTitle={t('暂无执行计划')}
      emptyDetail={t('任务生成执行计划后会显示在这里。')}
      topSlot={planSlot}
      onRefresh={onRefresh}
      onClose={onClose}
      onToast={onToast}
    />
  );
}
