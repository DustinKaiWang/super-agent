import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { api, ROUTING_POLICY_MAX_LENGTH, type RoutingPolicy } from '../api.ts';
import { t } from '../i18n/index.ts';
import { RoutingPolicyMarkdown } from './RoutingPolicyMarkdown.tsx';

/* ============================================================
   RoutingPolicyPanel (Phase 4 Wave 4B)

   Pure Markdown: the global routing policy is shown as rendered Markdown and
   edited as raw Markdown. The split 「分栏视图」 mode, its view-toggle buttons
   and the four-card split rendering are gone.

   Kept: update source / time / character-count hints, explicit save, revert to
   the previous version, blur + Ctrl/Cmd+S auto-save, and WS-driven sync that
   never clobbers an in-progress draft.
   ============================================================ */

const ROUTING_POLICY_RECOMMENDED_CHARS = 1000;

type SaveStatus =
  | { kind: 'idle' }
  | { kind: 'saving' }
  | { kind: 'saved' }
  | { kind: 'error'; message: string };

export interface RoutingPolicyPanelProps {
  routingPolicy?: RoutingPolicy | null;
  onRoutingPolicyChange?: (policy: RoutingPolicy) => void;
  onToast: (msg: string) => void;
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

export function RoutingPolicyPanel({
  routingPolicy,
  onRoutingPolicyChange,
  onToast,
}: RoutingPolicyPanelProps) {
  const initialContent = routingPolicy?.content ?? '';
  const [policyState, setPolicyState] = useState<RoutingPolicy | null>(routingPolicy ?? null);
  const [content, setContent] = useState(initialContent);
  const [editing, setEditing] = useState(false);
  const [reverting, setReverting] = useState(false);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>({ kind: 'idle' });

  const lastSavedRef = useRef(initialContent);
  const latestDraftRef = useRef(initialContent);
  const inFlightRef = useRef(false);
  const pendingSaveRef = useRef(false);
  const mountedRef = useRef(true);
  const onPolicyChangeRef = useRef(onRoutingPolicyChange);
  const onToastRef = useRef(onToast);

  onPolicyChangeRef.current = onRoutingPolicyChange;
  onToastRef.current = onToast;

  const applySaved = useCallback((updated: RoutingPolicy) => {
    lastSavedRef.current = updated.content;
    onPolicyChangeRef.current?.(updated);
    if (!mountedRef.current) return;
    setPolicyState(updated);
    if (latestDraftRef.current === updated.content || !latestDraftRef.current) {
      latestDraftRef.current = updated.content;
      setContent(updated.content);
    }
  }, []);

  const save = useCallback(
    async (nextContent: string, opts?: { silent?: boolean }) => {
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
        if (!opts?.silent && mountedRef.current) setSaveStatus({ kind: 'saved' });
        return;
      }
      if (inFlightRef.current) {
        pendingSaveRef.current = true;
        return;
      }
      inFlightRef.current = true;
      if (!opts?.silent && mountedRef.current) setSaveStatus({ kind: 'saving' });
      try {
        const updated = await api.updateRoutingPolicy(nextContent);
        applySaved(updated);
        if (mountedRef.current && !opts?.silent) setSaveStatus({ kind: 'saved' });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (mountedRef.current && !opts?.silent) setSaveStatus({ kind: 'error', message: msg });
        onToastRef.current(msg);
      } finally {
        inFlightRef.current = false;
        if (pendingSaveRef.current) {
          pendingSaveRef.current = false;
          const queued = latestDraftRef.current;
          if (queued !== lastSavedRef.current && queued.length <= ROUTING_POLICY_MAX_LENGTH) {
            void save(queued, opts);
          }
        }
      }
    },
    [applySaved],
  );

  // Load initial policy when the parent did not pass one.
  useEffect(() => {
    if (routingPolicy) return;
    let cancelled = false;
    void api
      .getRoutingPolicy()
      .then((p) => {
        if (cancelled) return;
        setPolicyState(p);
        lastSavedRef.current = p.content;
        if (latestDraftRef.current === initialContent || !latestDraftRef.current) {
          latestDraftRef.current = p.content;
          setContent(p.content);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Sync external WS-driven updates without clobbering an in-progress draft.
  useEffect(() => {
    if (!routingPolicy) return;
    setPolicyState(routingPolicy);
    const isDirty = latestDraftRef.current !== lastSavedRef.current;
    lastSavedRef.current = routingPolicy.content;
    if (!isDirty) {
      latestDraftRef.current = routingPolicy.content;
      setContent(routingPolicy.content);
    }
  }, [routingPolicy]);

  // Flush an unsaved draft on unmount (tab switch / modal close).
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const toFlush = latestDraftRef.current;
      if (toFlush !== lastSavedRef.current && toFlush.length <= ROUTING_POLICY_MAX_LENGTH) {
        void api.updateRoutingPolicy(toFlush).then(
          (updated) => {
            lastSavedRef.current = updated.content;
            onPolicyChangeRef.current?.(updated);
          },
          () => {
            /* unmount flush failure is silent; the dialog is already closing */
          },
        );
      }
    };
  }, []);

  const handleChange = (value: string) => {
    latestDraftRef.current = value;
    setContent(value);
    if (saveStatus.kind !== 'idle') setSaveStatus({ kind: 'idle' });
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      void save(latestDraftRef.current);
    }
  };

  const handleRevert = async () => {
    if (reverting) return;
    setReverting(true);
    try {
      const res = await api.revertRoutingPolicy();
      const reverted = res.policy;
      lastSavedRef.current = reverted.content;
      latestDraftRef.current = reverted.content;
      onPolicyChangeRef.current?.(reverted);
      if (mountedRef.current) {
        setPolicyState(reverted);
        setContent(reverted.content);
        setSaveStatus({ kind: 'saved' });
      }
      onToastRef.current(res.changed ? t('已恢复到上一版本') : t('没有可恢复的上一版本'));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (mountedRef.current) setSaveStatus({ kind: 'error', message: msg });
      onToastRef.current(msg);
    } finally {
      setReverting(false);
    }
  };

  const len = content.length;
  const overLimit = len > ROUTING_POLICY_MAX_LENGTH;
  const overRecommended = !overLimit && len > ROUTING_POLICY_RECOMMENDED_CHARS;
  const lastReason = policyState?.lastReason?.trim() ?? '';
  const updatedAtText = policyState?.updatedAt ? formatTime(policyState.updatedAt) : '';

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
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setEditing((prev) => !prev)}
            title={editing ? t('完成编辑并保存') : t('编辑 Markdown 原文')}
          >
            {editing ? t('完成') : t('编辑')}
          </button>
          <button
            type="button"
            className="btn btn-sm"
            disabled={overLimit || saveStatus.kind === 'saving'}
            onClick={() => void save(latestDraftRef.current)}
          >
            {t('保存')}
          </button>
          <button
            type="button"
            className="btn btn-sm"
            disabled={reverting}
            title={t('恢复到上一次保存的版本')}
            onClick={() => void handleRevert()}
          >
            {reverting ? t('恢复中…') : t('恢复上版')}
          </button>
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

      {editing ? (
        <textarea
          className="routing-policy-textarea"
          rows={18}
          value={content}
          placeholder={t('例如：简单检索与改动优先派给轻量模型；跨文件重构使用强模型；...')}
          onChange={(e) => handleChange(e.target.value)}
          onBlur={() => void save(latestDraftRef.current)}
          onKeyDown={handleKeyDown}
        />
      ) : content.trim() ? (
        <div className="routing-policy-markdown">
          <RoutingPolicyMarkdown text={content} />
        </div>
      ) : (
        <p className="rp-card-desc">{t('尚未配置调度策略，点击「编辑」撰写 Markdown。')}</p>
      )}
    </div>
  );
}

export default RoutingPolicyPanel;
