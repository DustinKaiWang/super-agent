import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  PromptTemplateEffectivePreview,
  PromptTemplateEntry,
  PromptTemplateKey,
  PromptTemplateMode,
} from '@super-agent/protocol';
import {
  draftFromEntry,
  getPromptTemplateMeta,
  hasPromptTemplateUnsavedChanges,
  listPromptTemplates,
  previewPromptTemplate,
  promptTemplateStats,
  PROMPT_TEMPLATE_GROUP_LABELS,
  PROMPT_TEMPLATE_META,
  resetPromptTemplate,
  updatePromptTemplate,
  type PromptTemplateDraft,
  type PromptTemplateGroup,
} from '../lib/prompt-templates-api.ts';
import { t, useLang } from '../i18n/index.ts';

/** Broadcast channel used by other surfaces to signal a template change. */
export const PROMPT_TEMPLATES_UPDATED_EVENT = 'sa:prompt-templates-updated';

export interface PromptTemplatesPanelProps {
  onToast: (msg: string) => void;
}

type StatusState =
  | { kind: 'idle' }
  | { kind: 'saving' }
  | { kind: 'saved' }
  | { kind: 'error'; message: string };

const MODES: ReadonlyArray<{ value: PromptTemplateMode; label: string }> = [
  { value: 'append', label: '追加到内置提示词之后' },
  { value: 'override', label: '完全替换内置提示词' },
];

const GROUP_ORDER: readonly PromptTemplateGroup[] = ['commander', 'goal', 'operator'];

interface DraftState {
  mode: PromptTemplateMode;
  customContent: string;
}

function draftFor(
  key: PromptTemplateKey,
  entries: PromptTemplateEntry[],
  drafts: Record<string, DraftState>,
): DraftState {
  const existing = drafts[key];
  if (existing) return existing;
  const entry = entries.find((e) => e.key === key);
  return entry ? draftFromEntry(entry) : { mode: 'append', customContent: '' };
}

/**
 * Settings → Prompt Templates.
 *
 * Five user-facing system-prompt slots, each editable in `append` or
 * `override` mode. Edits are explicit-save (the payload can be long, so
 * blur auto-save would be hostile), with per-slot unsaved detection, a
 * read-only view of the built-in default, reset-to-default, and an
 * effective-prompt preview fetched from the backend.
 */
export function PromptTemplatesPanel({ onToast }: PromptTemplatesPanelProps) {
  useLang();

  const [entries, setEntries] = useState<PromptTemplateEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [activeKey, setActiveKey] = useState<PromptTemplateKey>(PROMPT_TEMPLATE_META[0].key);
  const [drafts, setDrafts] = useState<Record<string, DraftState>>({});
  const [statusByKey, setStatusByKey] = useState<Record<string, StatusState>>({});
  const [showDefault, setShowDefault] = useState(false);

  const [preview, setPreview] = useState<PromptTemplateEffectivePreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const [busyKey, setBusyKey] = useState<PromptTemplateKey | null>(null);
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const entriesRef = useRef(entries);
  entriesRef.current = entries;

  const applyEntries = useCallback((next: PromptTemplateEntry[]) => {
    setEntries(next);
    // Sync drafts for slots the user has not touched with unsaved edits.
    setDrafts((prev) => {
      const out: Record<string, DraftState> = { ...prev };
      for (const entry of next) {
        const persistedDraft = draftFromEntry(entry);
        const current = prev[entry.key];
        if (!current || !hasPromptTemplateUnsavedChanges(current, entry)) {
          out[entry.key] = persistedDraft;
        }
      }
      return out;
    });
  }, []);

  const reload = useCallback(async () => {
    setLoadError(null);
    try {
      applyEntries(await listPromptTemplates());
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [applyEntries]);

  useEffect(() => {
    void reload();
  }, [reload]);

  // Another surface (e.g. the Commander/Goal wizards) saved a template:
  // refresh our copy without discarding unsaved local edits.
  useEffect(() => {
    const onUpdated = (ev: Event) => {
      const detail = (ev as CustomEvent<unknown>).detail;
      const list = (detail as { templates?: PromptTemplateEntry[] } | undefined)?.templates;
      if (Array.isArray(list) && list.length > 0) applyEntries(list);
      else void reload();
    };
    window.addEventListener(PROMPT_TEMPLATES_UPDATED_EVENT, onUpdated);
    return () => window.removeEventListener(PROMPT_TEMPLATES_UPDATED_EVENT, onUpdated);
  }, [applyEntries, reload]);

  const activeEntry = useMemo(
    () => entries.find((e) => e.key === activeKey) ?? null,
    [entries, activeKey],
  );
  const activeMeta = getPromptTemplateMeta(activeKey);
  const activeDraft = draftFor(activeKey, entries, drafts);
  const dirty = activeEntry ? hasPromptTemplateUnsavedChanges(activeDraft, activeEntry) : false;
  const activeStatus = statusByKey[activeKey] ?? { kind: 'idle' as const };
  const stats = promptTemplateStats(activeDraft.customContent);
  const activePreview = preview && preview.key === activeKey ? preview : null;

  const dirtyKeys = useMemo(() => {
    const set = new Set<string>();
    for (const entry of entries) {
      const draft = drafts[entry.key];
      if (draft && hasPromptTemplateUnsavedChanges(draft, entry)) set.add(entry.key);
    }
    return set;
  }, [entries, drafts]);

  const patchDraft = (key: PromptTemplateKey, patch: Partial<DraftState>) => {
    setDrafts((prev) => ({
      ...prev,
      [key]: { ...draftFor(key, entries, prev), ...patch },
    }));
    setStatusByKey((prev) => (prev[key]?.kind === 'idle' ? prev : { ...prev, [key]: { kind: 'idle' } }));
  };

  const selectKey = (key: PromptTemplateKey) => {
    if (key === activeKey) return;
    setActiveKey(key);
    setPreview(null);
    setPreviewError(null);
    setShowDefault(false);
  };

  const handleSave = async () => {
    if (!activeEntry || !dirty || busyKey) return;
    setBusyKey(activeKey);
    setStatusByKey((prev) => ({ ...prev, [activeKey]: { kind: 'saving' } }));
    try {
      const saved = await updatePromptTemplate({
        key: activeKey,
        mode: activeDraft.mode,
        customContent: activeDraft.customContent,
      });
      if (saved) {
        applyEntries(
          entriesRef.current.some((e) => e.key === saved.key)
            ? entriesRef.current.map((e) => (e.key === saved.key ? saved : e))
            : [...entriesRef.current, saved],
        );
        setDrafts((prev) => ({ ...prev, [saved.key]: draftFromEntry(saved) }));
      }
      setStatusByKey((prev) => ({ ...prev, [activeKey]: { kind: 'saved' } }));
      setPreview(null);
      onToast(t('提示词模板已保存'));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setStatusByKey((prev) => ({ ...prev, [activeKey]: { kind: 'error', message } }));
      onToast(message);
    } finally {
      setBusyKey(null);
    }
  };

  const handleReset = async () => {
    if (!activeEntry || busyKey) return;
    if (!window.confirm(t('确定恢复「{name}」的内置默认提示词吗？自定义内容将被清除。', {
      name: t(activeMeta.title),
    }))) {
      return;
    }
    setBusyKey(activeKey);
    setStatusByKey((prev) => ({ ...prev, [activeKey]: { kind: 'saving' } }));
    try {
      const saved = await resetPromptTemplate(activeKey);
      const fallback: PromptTemplateEntry = {
        ...activeEntry,
        mode: 'append',
        customContent: '',
        isCustomized: false,
        updatedAt: null,
      };
      const next = saved ?? fallback;
      applyEntries(
        entriesRef.current.some((e) => e.key === next.key)
          ? entriesRef.current.map((e) => (e.key === next.key ? next : e))
          : [...entriesRef.current, next],
      );
      setDrafts((prev) => ({ ...prev, [next.key]: draftFromEntry(next) }));
      setStatusByKey((prev) => ({ ...prev, [activeKey]: { kind: 'saved' } }));
      setPreview(null);
      onToast(t('已恢复内置默认提示词'));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setStatusByKey((prev) => ({ ...prev, [activeKey]: { kind: 'error', message } }));
      onToast(message);
    } finally {
      setBusyKey(null);
    }
  };

  const handlePreview = async () => {
    if (!activeEntry || previewLoading) return;
    setPreviewLoading(true);
    setPreviewError(null);
    try {
      setPreview(await previewPromptTemplate(activeKey));
    } catch (err) {
      setPreview(null);
      setPreviewError(err instanceof Error ? err.message : String(err));
    } finally {
      setPreviewLoading(false);
    }
  };

  const grouped = GROUP_ORDER.map((group) => ({
    group,
    items: PROMPT_TEMPLATE_META.filter((m) => m.group === group),
  }));

  const statusLine = (() => {
    if (activeStatus.kind === 'saving') {
      return <span className="prompt-tpl-status">{t('保存中…')}</span>;
    }
    if (activeStatus.kind === 'saved') {
      return (
        <span className="prompt-tpl-status is-ok" role="status">
          {t('已自动保存')}
        </span>
      );
    }
    if (activeStatus.kind === 'error') {
      return (
        <span className="prompt-tpl-status is-error" role="alert">
          {activeStatus.message || t('保存失败')}
        </span>
      );
    }
    if (dirty) {
      return <span className="prompt-tpl-status is-warn">{t('有未保存的修改')}</span>;
    }
    return <span className="prompt-tpl-status" aria-hidden="true" />;
  })();

  return (
    <div className="prompt-tpl-wrap">
      <div className="sm-card prompt-tpl-intro">
        <div className="prompt-tpl-intro-text">
          <span className="prompt-tpl-intro-title">{t('系统提示词模板')}</span>
          <span className="prompt-tpl-intro-desc">
            {t('为 5 个关键提示词槽位追加或替换内置内容；修改后需点击保存，生效提示词可随时预览。')}
          </span>
        </div>
      </div>

      {loadError && (
        <div className="prompt-tpl-errorbar" role="alert">
          <span className="prompt-tpl-errorbar-text" title={loadError}>
            {t('加载提示词模板失败：{error}', { error: loadError })}
          </span>
          <button type="button" className="btn btn-sm" onClick={() => void reload()}>
            {t('重试')}
          </button>
        </div>
      )}

      <div className="prompt-tpl-body">
        <div className="prompt-tpl-list" role="tablist" aria-label={t('提示词模板列表')}>
          {grouped.map(({ group, items }) => (
            <div className="prompt-tpl-group" key={group}>
              <div className="prompt-tpl-group-title">{t(PROMPT_TEMPLATE_GROUP_LABELS[group])}</div>
              {items.map((meta) => {
                const entry = entries.find((e) => e.key === meta.key);
                const customized = entry?.isCustomized === true;
                const hasUnsaved = dirtyKeys.has(meta.key);
                return (
                  <button
                    key={meta.key}
                    type="button"
                    role="tab"
                    aria-selected={activeKey === meta.key}
                    className={`prompt-tpl-item ${activeKey === meta.key ? 'active' : ''}`}
                    onClick={() => selectKey(meta.key)}
                  >
                    <span className="prompt-tpl-item-row">
                      <span className="prompt-tpl-item-title" title={t(meta.title)}>
                        {t(meta.title)}
                      </span>
                      {hasUnsaved && <span className="prompt-tpl-dot" title={t('有未保存的修改')} />}
                    </span>
                    <span className="prompt-tpl-item-row">
                      <span className="prompt-tpl-item-key mono" title={meta.key}>
                        {meta.key}
                      </span>
                      <span
                        className={`badge ${customized ? 'done' : 'neutral'} prompt-tpl-badge`}
                      >
                        {customized ? t('已自定义') : t('默认')}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          ))}
        </div>

        <div className="prompt-tpl-editor">
          <div className="prompt-tpl-editor-head">
            <div className="prompt-tpl-editor-titles">
              <span className="prompt-tpl-editor-title">{t(activeMeta.title)}</span>
              <span className="prompt-tpl-editor-key mono" title={activeKey}>
                {activeKey}
              </span>
            </div>
            <span className="prompt-tpl-editor-desc" title={t(activeMeta.desc)}>
              {t(activeMeta.desc)}
            </span>
          </div>

          <div className="prompt-tpl-mode" role="group" aria-label={t('生效方式')}>
            {MODES.map((m) => (
              <button
                key={m.value}
                type="button"
                className={`prompt-tpl-mode-btn ${activeDraft.mode === m.value ? 'active' : ''}`}
                aria-pressed={activeDraft.mode === m.value}
                disabled={loading || !activeEntry}
                onClick={() => patchDraft(activeKey, { mode: m.value })}
              >
                {t(m.label)}
              </button>
            ))}
          </div>

          {activeDraft.mode === 'override' && (
            <div className="prompt-tpl-warn" role="note">
              {t('覆盖模式会完全替换内置提示词，内置的安全与流程约束将不再生效，请谨慎使用。')}
            </div>
          )}

          <textarea
            className="note-input prompt-tpl-textarea mono"
            rows={12}
            spellCheck={false}
            disabled={loading || !activeEntry}
            value={activeDraft.customContent}
            placeholder={t(activeMeta.placeholder)}
            onChange={(e) => patchDraft(activeKey, { customContent: e.target.value })}
          />

          <div className="prompt-tpl-toolbar">
            <span className="prompt-tpl-counter" title={t('字符数 / 估算 Token')}>
              {t('{chars} 字符 · 约 {tokens} tokens', {
                chars: stats.charCount,
                tokens: stats.estimatedTokens,
              })}
            </span>
            <div className="prompt-tpl-actions">
              {statusLine}
              <button
                type="button"
                className="btn btn-sm"
                disabled={loading || !activeEntry || busyKey !== null}
                onClick={() => void handleReset()}
              >
                {t('恢复默认')}
              </button>
              <button
                type="button"
                className="btn btn-sm"
                disabled={loading || !activeEntry || previewLoading}
                onClick={() => void handlePreview()}
              >
                {previewLoading ? t('生成中…') : t('预览生效提示词')}
              </button>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={!dirty || busyKey !== null}
                onClick={() => void handleSave()}
              >
                {busyKey === activeKey ? t('保存中…') : t('保存')}
              </button>
            </div>
          </div>

          {previewError && (
            <div className="prompt-tpl-errorbar" role="alert">
              <span className="prompt-tpl-errorbar-text" title={previewError}>
                {t('获取生效提示词失败：{error}', { error: previewError })}
              </span>
            </div>
          )}

          {activePreview && (
            <div className="prompt-tpl-preview">
              <div className="prompt-tpl-preview-head">
                <span className="prompt-tpl-preview-title">{t('生效提示词预览')}</span>
                <span className="prompt-tpl-preview-meta">
                  {t('约 {tokens} tokens · {chars} 字符', {
                    tokens: activePreview.estimatedTokens,
                    chars: activePreview.charCount,
                  })}
                </span>
              </div>
              <pre className="prompt-tpl-preview-pre mono">{activePreview.effectivePrompt}</pre>
            </div>
          )}

          <div className="prompt-tpl-default">
            <button
              type="button"
              className="prompt-tpl-default-toggle"
              aria-expanded={showDefault}
              disabled={!activeEntry}
              onClick={() => setShowDefault((v) => !v)}
            >
              {showDefault ? t('收起内置默认提示词') : t('展开内置默认提示词')}
            </button>
            {showDefault && (
              <pre className="prompt-tpl-preview-pre mono">
                {activeEntry?.defaultContent
                  ? activeEntry.defaultContent
                  : t('（该槽位暂无内置默认内容）')}
              </pre>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
