import { useCallback, useEffect, useState } from 'react';
import {
  listPromptTemplates,
  promptTemplateStats,
  resetPromptTemplate,
  updatePromptTemplate,
} from '../lib/prompt-templates-api.ts';
import { t, useLang } from '../i18n/index.ts';
import './prompt-templates.css';

const GLOBAL_INSTRUCTIONS_KEY = 'commander.interactive' as const;

type SaveStatus =
  | { kind: 'idle' }
  | { kind: 'saving' }
  | { kind: 'saved' }
  | { kind: 'error'; message: string };

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function GlobalInstructionsCard() {
  useLang();

  const [draft, setDraft] = useState('');
  const [savedContent, setSavedContent] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<SaveStatus>({ kind: 'idle' });

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const templates = await listPromptTemplates();
      const entry = templates.find((item) => item.key === GLOBAL_INSTRUCTIONS_KEY);
      const content = entry?.customContent ?? '';
      setDraft(content);
      setSavedContent(content);
      setStatus({ kind: 'idle' });
    } catch (err) {
      setLoadError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const dirty = draft !== savedContent;
  const stats = promptTemplateStats(draft);

  const handleChange = (value: string) => {
    setDraft(value);
    if (status.kind !== 'idle') setStatus({ kind: 'idle' });
  };

  const handleClear = () => {
    setDraft('');
    setStatus({ kind: 'idle' });
  };

  const handleSave = async () => {
    if (loading || saving || !dirty) return;
    const trimmed = draft.trim();
    setSaving(true);
    setStatus({ kind: 'saving' });
    try {
      if (trimmed) {
        await updatePromptTemplate({
          key: GLOBAL_INSTRUCTIONS_KEY,
          mode: 'append',
          customContent: trimmed,
        });
      } else {
        await resetPromptTemplate(GLOBAL_INSTRUCTIONS_KEY);
      }
      setDraft(trimmed);
      setSavedContent(trimmed);
      setStatus({ kind: 'saved' });
    } catch (err) {
      setStatus({ kind: 'error', message: errorMessage(err) });
    } finally {
      setSaving(false);
    }
  };

  let statusNode = null;
  if (status.kind === 'saving') {
    statusNode = (
      <span className="gi-status" role="status">
        {t('保存中…')}
      </span>
    );
  } else if (status.kind === 'saved') {
    statusNode = (
      <span className="gi-status ok" role="status">
        {t('保存成功')}
      </span>
    );
  } else if (status.kind === 'error') {
    statusNode = (
      <span className="gi-status error" role="alert" title={status.message}>
        {t('保存失败：{error}', { error: status.message })}
      </span>
    );
  } else if (loading) {
    statusNode = <span className="gi-status">{t('加载中…')}</span>;
  }

  return (
    <section className="gi-root" aria-labelledby="global-instructions-title">
      <div className="gi-head">
        <span id="global-instructions-title" className="gi-title">
          {t('全局附加指令')}
        </span>
        <span className="gi-desc">
          {t('追加到 Commander 系统提示词末尾，适合个人通用偏好；项目规范建议写在仓库 AGENTS.md。')}
        </span>
      </div>
      <div className="gi-body">
        {loadError ? (
          <div className="gi-errorbar" role="alert">
            <span className="gi-error-text" title={loadError}>
              {t('加载失败：{error}', { error: loadError })}
            </span>
            <button type="button" className="btn btn-sm" onClick={() => void load()}>
              {t('重试')}
            </button>
          </div>
        ) : (
          <>
            <textarea
              className="gi-textarea"
              rows={4}
              spellCheck={false}
              disabled={loading || saving}
              value={draft}
              placeholder={t('例如：默认简洁中文回复，给方案先亮推荐倾向。')}
              aria-label={t('全局附加指令')}
              onChange={(e) => handleChange(e.target.value)}
            />
            <div className="gi-toolbar">
              <div className="gi-meta">
                <span className="gi-counter" title={t('字符数 / 估算 Token')}>
                  {t('{chars} 字符 · 约 {tokens} tokens', {
                    chars: stats.charCount,
                    tokens: stats.estimatedTokens,
                  })}
                </span>
                {statusNode}
              </div>
              <div className="gi-actions">
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={loading || saving || draft.length === 0}
                  onClick={handleClear}
                >
                  {t('清空')}
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={loading || saving || !dirty}
                  onClick={() => void handleSave()}
                >
                  {t('保存')}
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </section>
  );
}