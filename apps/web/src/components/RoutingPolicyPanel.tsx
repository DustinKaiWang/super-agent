import { useCallback, useEffect, useRef, useState, type FocusEvent, type KeyboardEvent } from 'react';
import { api, ROUTING_POLICY_MAX_LENGTH, type RoutingPolicy } from '../api.ts';
import { t } from '../i18n/index.ts';
import {
  getMissingPolicySlots,
  matchSlotId,
  parseRoutingPolicyOrdered,
  ROUTING_POLICY_SLOTS,
  serializeRoutingPolicyOrdered,
  type PolicySection,
  type RoutingPolicySlotMeta,
} from '../lib/routing-policy-sections.ts';
import { RoutingPolicyMarkdown } from './RoutingPolicyMarkdown.tsx';

const ROUTING_POLICY_RECOMMENDED_CHARS = 1000;

type SaveStatus =
  | { kind: 'idle' }
  | { kind: 'saving' }
  | { kind: 'saved' }
  | { kind: 'error'; message: string };

interface ActiveEditDraft {
  id: string;
  title: string;
  body: string;
  isNew: boolean;
  origTitle: string;
  origBody: string;
}

function sourceText(policy: RoutingPolicy | null): string {
  if (!policy || (!policy.content && !policy.updatedAt)) return t('尚未配置');
  switch (policy.updatedBy) {
    case 'commander':
      return t('由 Commander 更新');
    case 'pelican':
      return t('由鹈鹕更新');
    case 'system':
      return t('系统初始化');
    default:
      return t('手动编辑');
  }
}

function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}

function findSlotMeta(slotId: string | null): RoutingPolicySlotMeta | null {
  if (!slotId) return null;
  return ROUTING_POLICY_SLOTS.find((s) => s.id === slotId) ?? null;
}

function mergeDraftIntoSections(sections: PolicySection[], draft: ActiveEditDraft): PolicySection[] {
  const title = draft.title.trim();
  const body = draft.body.trim();
  if (!title && !body) {
    return sections.filter((s) => s.id !== draft.id);
  }
  return sections.map((s) => {
    if (s.id !== draft.id) return s;
    if (s.kind === 'preamble') {
      return { ...s, body: draft.body };
    }
    return {
      ...s,
      title: draft.title,
      body: draft.body,
      matchedSlotId: matchSlotId(draft.title),
    };
  });
}

function AutoGrowTextarea(props: {
  dataKey: string;
  className: string;
  value: string;
  placeholder?: string;
  onChange: (value: string) => void;
}) {
  const ref = useRef<HTMLTextAreaElement | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [props.value]);
  return (
    <textarea
      ref={ref}
      data-rp-body={props.dataKey}
      className={props.className}
      rows={1}
      value={props.value}
      placeholder={props.placeholder}
      onChange={(e) => props.onChange(e.target.value)}
    />
  );
}

export interface RoutingPolicyPanelProps {
  routingPolicy?: RoutingPolicy | null;
  onRoutingPolicyChange?: (policy: RoutingPolicy) => void;
  onToast: (msg: string) => void;
}

export function RoutingPolicyPanel({
  routingPolicy,
  onRoutingPolicyChange,
  onToast,
}: RoutingPolicyPanelProps) {
  const initialContent = routingPolicy?.content ?? '';
  const [policyState, setPolicyState] = useState<RoutingPolicy | null>(routingPolicy ?? null);
  const [content, setContent] = useState(initialContent);
  const [sections, setSections] = useState<PolicySection[]>(() =>
    parseRoutingPolicyOrdered(initialContent),
  );
  const [view, setView] = useState<'sections' | 'raw'>('sections');
  const [editDraft, setEditDraft] = useState<ActiveEditDraft | null>(null);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>({ kind: 'idle' });

  const lastSavedRef = useRef(initialContent);
  const latestDraftRef = useRef(initialContent);
  const sectionsRef = useRef(sections);
  const editDraftRef = useRef<ActiveEditDraft | null>(null);
  const inFlightRef = useRef(false);
  const pendingSaveRef = useRef(false);
  const mountedRef = useRef(true);
  const focusTargetRef = useRef<'title' | 'body'>('body');
  const nextCustomSeqRef = useRef(0);
  const onPolicyChangeRef = useRef(onRoutingPolicyChange);
  const onToastRef = useRef(onToast);

  sectionsRef.current = sections;
  editDraftRef.current = editDraft;
  onPolicyChangeRef.current = onRoutingPolicyChange;
  onToastRef.current = onToast;

  const autoSavePolicy = useCallback(async (nextContent: string, opts?: { silent?: boolean }) => {
    latestDraftRef.current = nextContent;
    if (nextContent.length > ROUTING_POLICY_MAX_LENGTH) {
      if (!opts?.silent && mountedRef.current) {
        setSaveStatus({
          kind: 'error',
          message: t('内容超过 4000 字符上限，请精简后再保存'),
        });
      }
      return;
    }
    if (nextContent === lastSavedRef.current) {
      return;
    }
    if (inFlightRef.current) {
      pendingSaveRef.current = true;
      return;
    }
    inFlightRef.current = true;
    if (!opts?.silent && mountedRef.current) {
      setSaveStatus({ kind: 'saving' });
    }
    try {
      const updated = await api.updateRoutingPolicy(nextContent);
      lastSavedRef.current = updated.content;
      onPolicyChangeRef.current?.(updated);
      if (mountedRef.current) {
        setPolicyState(updated);
        if (latestDraftRef.current === nextContent) {
          latestDraftRef.current = updated.content;
          setContent(updated.content);
          setSections(parseRoutingPolicyOrdered(updated.content));
        }
        if (!opts?.silent) setSaveStatus({ kind: 'saved' });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (mountedRef.current && !opts?.silent) {
        setSaveStatus({ kind: 'error', message: msg });
      }
      onToastRef.current(msg);
    } finally {
      inFlightRef.current = false;
      if (pendingSaveRef.current) {
        pendingSaveRef.current = false;
        const queued = latestDraftRef.current;
        if (queued !== lastSavedRef.current && queued.length <= ROUTING_POLICY_MAX_LENGTH) {
          void autoSavePolicy(queued, opts);
        }
      }
    }
  }, []);

  // Load initial policy when parent did not pass it.
  useEffect(() => {
    if (routingPolicy) return;
    let cancelled = false;
    void api
      .getRoutingPolicy()
      .then((p) => {
        if (cancelled) return;
        setPolicyState(p);
        lastSavedRef.current = p.content;
        if (latestDraftRef.current === lastSavedRef.current || !latestDraftRef.current) {
          latestDraftRef.current = p.content;
          setContent(p.content);
          setSections(parseRoutingPolicyOrdered(p.content));
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Sync external WS-driven updates without clobbering active drafts.
  useEffect(() => {
    if (!routingPolicy) return;
    setPolicyState(routingPolicy);
    const isDirty = latestDraftRef.current !== lastSavedRef.current || editDraftRef.current !== null;
    lastSavedRef.current = routingPolicy.content;
    if (!isDirty) {
      latestDraftRef.current = routingPolicy.content;
      setContent(routingPolicy.content);
      setSections(parseRoutingPolicyOrdered(routingPolicy.content));
    }
  }, [routingPolicy]);

  // Focus the freshly opened title or body field.
  const editingId = editDraft?.id ?? null;
  useEffect(() => {
    if (!editingId) return;
    const selector =
      focusTargetRef.current === 'title'
        ? `input[data-rp-title="${editingId}"]`
        : `textarea[data-rp-body="${editingId}"]`;
    const el =
      document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector) ??
      document.querySelector<HTMLTextAreaElement>(`textarea[data-rp-body="${editingId}"]`);
    if (!el) return;
    el.focus();
    const end = el.value.length;
    try {
      el.setSelectionRange(end, end);
    } catch {
      /* non-text input */
    }
  }, [editingId]);

  const commitActiveEdit = useCallback((): string => {
    const draft = editDraftRef.current;
    if (!draft) return latestDraftRef.current;
    const merged = mergeDraftIntoSections(sectionsRef.current, draft);
    const serialized = serializeRoutingPolicyOrdered(merged, { includeEmpty: true });
    editDraftRef.current = null;
    sectionsRef.current = merged;
    latestDraftRef.current = serialized;
    setEditDraft(null);
    setSections(merged);
    setContent(serialized);
    return serialized;
  }, []);

  // Flush active edit & unsaved draft on unmount (tab switch / modal close).
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const draft = editDraftRef.current;
      let toFlush = latestDraftRef.current;
      if (draft) {
        const merged = mergeDraftIntoSections(sectionsRef.current, draft);
        toFlush = serializeRoutingPolicyOrdered(merged, { includeEmpty: true });
        editDraftRef.current = null;
        latestDraftRef.current = toFlush;
      }
      if (toFlush !== lastSavedRef.current && toFlush.length <= ROUTING_POLICY_MAX_LENGTH) {
        void api.updateRoutingPolicy(toFlush).then(
          (updated) => {
            lastSavedRef.current = updated.content;
            onPolicyChangeRef.current?.(updated);
          },
          () => {
            /* unmount flush failure is silent; dialog is already closing */
          },
        );
      }
    };
  }, []);

  const handleViewSwitch = (nextView: 'sections' | 'raw') => {
    if (nextView === view) return;
    const flushedContent = editDraftRef.current ? commitActiveEdit() : latestDraftRef.current;
    if (flushedContent !== lastSavedRef.current) {
      void autoSavePolicy(flushedContent);
    }
    if (nextView === 'sections') {
      setSections(parseRoutingPolicyOrdered(flushedContent));
    } else {
      setContent(flushedContent);
    }
    setView(nextView);
  };

  const handleStartEdit = (section: PolicySection, focus: 'title' | 'body' = 'body') => {
    if (editDraftRef.current && editDraftRef.current.id !== section.id) {
      const committed = commitActiveEdit();
      void autoSavePolicy(committed);
    }
    focusTargetRef.current = section.kind === 'preamble' ? 'body' : focus;
    setEditDraft({
      id: section.id,
      title: section.title,
      body: section.body,
      isNew: false,
      origTitle: section.title,
      origBody: section.body,
    });
  };

  const handleCardBlur = (e: FocusEvent<HTMLDivElement>) => {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    const committed = commitActiveEdit();
    void autoSavePolicy(committed);
  };

  const handleCardKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      const draft = editDraftRef.current;
      if (!draft) return;
      editDraftRef.current = null;
      setEditDraft(null);
      if (draft.isNew) {
        const cleaned = sectionsRef.current.filter((s) => s.id !== draft.id);
        const serialized = serializeRoutingPolicyOrdered(cleaned, { includeEmpty: true });
        sectionsRef.current = cleaned;
        latestDraftRef.current = serialized;
        setSections(cleaned);
        setContent(serialized);
      }
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      const committed = commitActiveEdit();
      void autoSavePolicy(committed);
    }
  };

  const handleDeleteSection = (id: string) => {
    if (editDraftRef.current?.id === id) {
      editDraftRef.current = null;
      setEditDraft(null);
    }
    const nextSections = sectionsRef.current.filter((s) => s.id !== id);
    const serialized = serializeRoutingPolicyOrdered(nextSections, { includeEmpty: true });
    sectionsRef.current = nextSections;
    latestDraftRef.current = serialized;
    setSections(nextSections);
    setContent(serialized);
    void autoSavePolicy(serialized);
  };

  const handleAddSlot = (slot: RoutingPolicySlotMeta) => {
    if (editDraftRef.current) {
      const committed = commitActiveEdit();
      void autoSavePolicy(committed);
    }
    const id = `new-slot-${slot.id}-${nextCustomSeqRef.current++}`;
    const title = slot.heading.replace(/^##\s*/, '').trim();
    const added: PolicySection = {
      id,
      kind: 'section',
      title,
      body: '',
      matchedSlotId: slot.id,
    };
    const nextSections = [...sectionsRef.current, added];
    sectionsRef.current = nextSections;
    setSections(nextSections);
    focusTargetRef.current = 'body';
    setEditDraft({ id, title, body: '', isNew: true, origTitle: title, origBody: '' });
  };

  const handleAddCustomSection = () => {
    if (editDraftRef.current) {
      const committed = commitActiveEdit();
      void autoSavePolicy(committed);
    }
    const id = `new-custom-${nextCustomSeqRef.current++}`;
    const added: PolicySection = {
      id,
      kind: 'section',
      title: '',
      body: '',
      matchedSlotId: null,
    };
    const nextSections = [...sectionsRef.current, added];
    sectionsRef.current = nextSections;
    setSections(nextSections);
    focusTargetRef.current = 'title';
    setEditDraft({ id, title: '', body: '', isNew: true, origTitle: '', origBody: '' });
  };

  const handleRawChange = (value: string) => {
    latestDraftRef.current = value;
    setContent(value);
    if (saveStatus.kind === 'saved' || saveStatus.kind === 'error') {
      setSaveStatus({ kind: 'idle' });
    }
  };

  const handleRawBlur = () => {
    void autoSavePolicy(latestDraftRef.current);
  };

  const handleRawKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      void autoSavePolicy(latestDraftRef.current);
    }
  };

  // Compute live length including any uncommitted card edit draft.
  const effectiveContent = editDraft
    ? serializeRoutingPolicyOrdered(mergeDraftIntoSections(sections, editDraft), {
        includeEmpty: true,
      })
    : content;
  const len = effectiveContent.length;
  const overLimit = len > ROUTING_POLICY_MAX_LENGTH;
  const overRecommended = !overLimit && len > ROUTING_POLICY_RECOMMENDED_CHARS;
  const lastReason = policyState?.lastReason?.trim() ?? '';
  const updatedAtText = policyState?.updatedAt ? formatTime(policyState.updatedAt) : '';
  const missingSlots = getMissingPolicySlots(sections);

  let sectionNumber = 0;
  const renderedCards = sections.map((section, idx) => {
    const isEditing = editDraft?.id === section.id;
    const isPreamble = section.kind === 'preamble';
    const indexLabel = isPreamble ? null : String(++sectionNumber).padStart(2, '0');
    const slotMeta = findSlotMeta(
      isEditing ? matchSlotId(editDraft.title) : section.matchedSlotId,
    );
    const displayTitle = isPreamble
      ? t('其他自定义段落')
      : section.title || t('未命名章节');
    const isFull =
      isPreamble ||
      (sections.length % 2 === 1 && idx === sections.length - 1);
    const classes = ['rp-card'];
    if (isFull) classes.push('is-full');
    if (section.matchedSlotId === 'cost') classes.push('is-accent');
    if (isEditing) classes.push('is-editing');

    return (
      <div
        key={section.id}
        className={classes.join(' ')}
        onBlur={isEditing ? handleCardBlur : undefined}
        onKeyDown={isEditing ? handleCardKeyDown : undefined}
      >
        <div className="rp-card-head">
          {indexLabel && (
            <span className="rp-card-index" aria-hidden="true">
              {indexLabel}
            </span>
          )}
          <span className="rp-card-head-text">
            {isEditing && !isPreamble ? (
              <input
                type="text"
                data-rp-title={section.id}
                className="routing-policy-section-title-input"
                value={editDraft.title}
                placeholder={t('输入章节标题')}
                onChange={(e) =>
                  setEditDraft((prev) =>
                    prev && prev.id === section.id ? { ...prev, title: e.target.value } : prev,
                  )
                }
              />
            ) : (
              <span className="rp-card-title">{displayTitle}</span>
            )}
            {slotMeta && <span className="rp-card-desc">{t(slotMeta.desc)}</span>}
          </span>
          {!isEditing && (
            <button
              type="button"
              className="rp-card-toggle"
              onClick={() => handleStartEdit(section, 'body')}
            >
              {t('编辑')}
            </button>
          )}
          <button
            type="button"
            className="routing-policy-section-delete-btn"
            aria-label={t('删除章节')}
            title={t('删除章节')}
            onMouseDown={(e) => {
              if (isEditing) e.preventDefault();
            }}
            onClick={() => handleDeleteSection(section.id)}
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path
                d="M4 4l8 8M12 4l-8 8"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
              />
            </svg>
          </button>
        </div>

        {isEditing ? (
          <AutoGrowTextarea
            dataKey={section.id}
            className="rp-card-textarea"
            value={editDraft.body}
            placeholder={t('支持 Markdown：标题、列表、引用、代码块、加粗、斜体、链接')}
            onChange={(v) =>
              setEditDraft((prev) =>
                prev && prev.id === section.id ? { ...prev, body: v } : prev,
              )
            }
          />
        ) : (
          <div
            className="rp-card-preview"
            role="button"
            tabIndex={0}
            onClick={() => handleStartEdit(section, 'body')}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                handleStartEdit(section, 'body');
              }
            }}
          >
            {section.body.trim() ? (
              <RoutingPolicyMarkdown text={section.body} keyPrefix={section.id} />
            ) : (
              <p className="rp-card-desc">{t('点击编辑内容…')}</p>
            )}
          </div>
        )}
      </div>
    );
  });

  return (
    <div className="routing-policy-card">
      <div className="routing-policy-toolbar">
        <div className="routing-policy-toolbar-left">
          <span className="badge neutral">{sourceText(policyState)}</span>
          {updatedAtText && (
            <span className="routing-policy-time" title={updatedAtText}>
              {t('更新于 {time}', { time: updatedAtText })}
            </span>
          )}
          <span
            className={`routing-policy-counter ${overLimit ? 'is-over' : overRecommended ? 'is-warn' : ''}`}
            title={t('建议控制在 1000 字以内，上限 {max} 字符', {
              max: ROUTING_POLICY_MAX_LENGTH,
            })}
          >
            {t('{n} 字 · 建议 ≤1000 字', { n: len })}
          </span>
          {saveStatus.kind === 'saving' && (
            <span className="routing-policy-autosave is-saving">{t('保存中…')}</span>
          )}
          {saveStatus.kind === 'saved' && (
            <span className="routing-policy-autosave is-saved">{t('已保存')}</span>
          )}
          {saveStatus.kind === 'error' && (
            <span className="routing-policy-autosave is-error" title={saveStatus.message}>
              {saveStatus.message}
            </span>
          )}
        </div>
        <div className="routing-policy-toolbar-right">
          <div className="routing-policy-view-toggle" role="group" aria-label={t('视图切换')}>
            <button
              type="button"
              className={`routing-policy-view-btn ${view === 'sections' ? 'active' : ''}`}
              aria-pressed={view === 'sections'}
              onClick={() => handleViewSwitch('sections')}
            >
              {t('分栏视图')}
            </button>
            <button
              type="button"
              className={`routing-policy-view-btn ${view === 'raw' ? 'active' : ''}`}
              aria-pressed={view === 'raw'}
              onClick={() => handleViewSwitch('raw')}
            >
              {t('Markdown 原文')}
            </button>
          </div>
        </div>
      </div>

      {lastReason && (
        <div className="routing-policy-reason-bar" title={lastReason}>
          {t('变更原因：{reason}', { reason: lastReason })}
        </div>
      )}

      {overLimit && (
        <div className="routing-policy-error" role="alert">
          {t('内容超过 4000 字符上限，请精简后再保存')}
        </div>
      )}

      {view === 'sections' ? (
        <>
          {renderedCards.length > 0 && (
            <div className="routing-policy-sections">{renderedCards}</div>
          )}
          <div className="rp-capsules">
            <span className="rp-capsules-label">{t('可补充模块')}</span>
            {missingSlots.map((slot) => (
              <button
                key={slot.id}
                type="button"
                className="rp-capsule"
                title={t(slot.desc)}
                onClick={() => handleAddSlot(slot)}
              >
                <span className="rp-capsule-plus" aria-hidden="true">+</span>
                <span className="rp-capsule-index">{slot.index}</span>
                <span className="rp-capsule-title">{t(slot.title)}</span>
              </button>
            ))}
            <button
              type="button"
              className="rp-capsule"
              title={t('新增一个自定义 ## 章节')}
              onClick={handleAddCustomSection}
            >
              <span className="rp-capsule-plus" aria-hidden="true">+</span>
              <span className="rp-capsule-title">{t('自定义章节')}</span>
            </button>
          </div>
        </>
      ) : (
        <textarea
          className="routing-policy-textarea"
          rows={18}
          value={content}
          placeholder={t(
            '例如：简单检索与改动优先派给轻量模型；跨文件重构使用强模型；...',
          )}
          onChange={(e) => handleRawChange(e.target.value)}
          onBlur={handleRawBlur}
          onKeyDown={handleRawKeyDown}
        />
      )}
    </div>
  );
}
