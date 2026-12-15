/**
 * Full-area custom hover card for sidebar Operator list rows.
 *
 * - Rendered via createPortal on document.body with `position: fixed`, so it
 *   never gets clipped by the sidebar's `overflow-y: auto`.
 * - The card accepts pointer events so the Operator ID can be copied in place;
 *   hover-out closes are delayed 180 ms (row side + card side) so moving the
 *   mouse from the row into the card never flickers the card away.
 * - Anchored to the row's right edge (rect.right + 8) and vertically clamped
 *   inside [12, innerHeight - cardHeight - 12].
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { OperatorWarning } from '@super-agent/protocol';
import type { SessionWithPinned } from '../api.ts';
import { t, useLang } from '../i18n/index.ts';
import { IconCheck, IconClose, IconCopy } from './icons.tsx';

interface OperatorHoverCardProps {
  op: SessionWithPinned;
  /** The hovered list row; provides the anchor rect for fixed positioning. */
  anchor: HTMLElement;
  nodeName: string;
  nodeKind: 'local' | 'remote';
  harnessName: string;
  harnessMode?: 'sdk' | 'cli';
  /** Custom engine remark; appended when it differs from the default name. */
  harnessNote?: string;
  /** Active patrol warning for this Operator (absent = none). */
  warning?: OperatorWarning | null;
  /** Copy the Operator ID to the clipboard. */
  onCopyId?: (id: string) => void;
  /** One-click stop for a warned, still-running Operator. */
  onStopOperator?: (id: string) => void;
  /** Called when the pointer enters the card: cancels the pending row-leave close. */
  onKeepOpen?: () => void;
  onClose: () => void;
}

/** Delay before the card closes after the pointer leaves it (ms). */
const CARD_LEAVE_CLOSE_DELAY = 180;
/** How long the "已复制" feedback stays on the copy button (ms). */
const COPIED_FEEDBACK_MS = 1400;

const STATUS_LABEL: Record<string, string> = {
  running: '运行中',
  queued: '待命',
  waiting_approval: '待审批',
  done: '已完成',
  merged: '已合并',
  failed: '执行异常',
  idle: '待命',
};

const STATUS_CLS: Record<string, string> = {
  running: 'running',
  queued: 'running',
  waiting_approval: 'approval',
  done: 'done',
  merged: 'done',
  failed: 'danger',
  idle: 'muted',
};

/** Non-default thinking effort tiers shown in the key-value grid (`auto` hides the row). */
const EFFORT_LABEL: Record<string, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  max: 'Max',
};

/** Compact token count: 42130 → "42.1k", 1250000 → "1.3m". */
function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}m`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

export function OperatorHoverCard({
  op,
  anchor,
  nodeName,
  nodeKind,
  harnessName,
  harnessMode,
  harnessNote,
  warning,
  onCopyId,
  onStopOperator,
  onKeepOpen,
  onClose,
}: OperatorHoverCardProps) {
  useLang(); // re-render when the language toggles
  const cardRef = useRef<HTMLDivElement | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const copiedTimerRef = useRef<number | null>(null);
  const [copied, setCopied] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number }>(() => {
    const rect = anchor.getBoundingClientRect();
    return {
      top: Math.max(12, Math.min(rect.top, window.innerHeight - 240)),
      left: Math.min(rect.right + 8, window.innerWidth - 300),
    };
  });

  // Measure the real card height and clamp the vertical position before paint.
  useLayoutEffect(() => {
    const el = cardRef.current;
    if (!el) return;
    const rect = anchor.getBoundingClientRect();
    const h = el.offsetHeight;
    const maxTop = Math.max(12, window.innerHeight - h - 12);
    setPos({
      top: Math.max(12, Math.min(rect.top, maxTop)),
      left: Math.min(rect.right + 8, window.innerWidth - 300),
    });
  }, [anchor]);

  const clearPendingClose = () => {
    if (closeTimerRef.current === null) return;
    window.clearTimeout(closeTimerRef.current);
    closeTimerRef.current = null;
  };

  // Any scroll (including sidebar and main panel), resize, Escape, window blur,
  // or an outside pointer press closes the card immediately. This prevents the
  // portal from remaining visible after the pointer's leave event is lost.
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      onClose();
    };
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Element && (cardRef.current?.contains(target) || anchor.contains(target))) return;
      onClose();
    };

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('blur', onClose);
    window.addEventListener('scroll', onClose, true);
    window.addEventListener('resize', onClose);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('blur', onClose);
      window.removeEventListener('scroll', onClose, true);
      window.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('resize', onClose);
    };
  }, [anchor, onClose]);

  // A hover card must never retain a pending timer or copied state across rows.
  useEffect(() => {
    return () => {
      clearPendingClose();
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
      setCopied(false);
    };
  }, [op]);

  /** Pointer left the card: close after the grace delay (cancelable on re-enter). */
  const handleCardMouseLeave = () => {
    clearPendingClose();
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      onClose();
    }, CARD_LEAVE_CLOSE_DELAY);
  };

  /** Pointer re-entered the card: cancel any pending close. */
  const handleCardMouseEnter = () => {
    clearPendingClose();
    onKeepOpen?.();
  };

  const handleCopy = () => {
    onCopyId?.(op.id);
    setCopied(true);
    if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = window.setTimeout(() => {
      copiedTimerRef.current = null;
      setCopied(false);
    }, COPIED_FEEDBACK_MS);
  };

  const usage = op.usage;
  const showUsage = (usage?.inputTokens ?? 0) > 0 || (usage?.outputTokens ?? 0) > 0;
  const cacheTotal = (usage?.inputTokens ?? 0) + (usage?.cacheReadTokens ?? 0);
  const cachePct = cacheTotal > 0 ? Math.round(((usage?.cacheReadTokens ?? 0) / cacheTotal) * 100) : 0;
  const nodeValue = `${nodeName} (${t(nodeKind === 'remote' ? '远程' : '本机')})`;
  const effortValue = op.reasoningEffort ? (EFFORT_LABEL[op.reasoningEffort] ?? '') : '';
  const usageText = showUsage ? [
    `${t('输入')} ${fmtTokens(usage?.inputTokens ?? 0)}`,
    `${t('输出')} ${fmtTokens(usage?.outputTokens ?? 0)}`,
    (usage?.cacheReadTokens ?? 0) > 0 ? `${t('缓存')} ${cachePct}%` : '',
    usage?.costUsd != null && usage.costUsd > 0 ? `${usage.costUsd.toFixed(2)}` : '',
  ].filter(Boolean).join(` · `) : '';
  const engineValue =
    `${harnessName}${harnessMode ? ` · ${harnessMode === 'cli' ? 'CLI' : 'SDK'}` : ''}` +
    (harnessNote && harnessNote !== harnessName ? ` · ${harnessNote}` : '');

  return createPortal(
    <div
      ref={cardRef}
      className="operator-hover-card"
      style={{ top: pos.top, left: pos.left }}
      role="tooltip"
      onMouseEnter={handleCardMouseEnter}
      onMouseLeave={handleCardMouseLeave}
    >
      {warning && (
        <div className="ohc-warning">
          <div className="ohc-warning-head">
            <span className="ohc-warning-title">{t('运行异常预警')}</span>
            {op.status === 'running' && onStopOperator && (
              <button
                type="button"
                className="ohc-stop-btn"
                title={t('停止当前运行')}
                onClick={() => onStopOperator(op.id)}
              >
                {t('停止')}
              </button>
            )}
          </div>
          <div className="ohc-warning-detail" title={warning.detail}>
            {warning.detail}
          </div>
        </div>
      )}
      <button type="button" className="ohc-close-btn" aria-label={t('关闭')} title={t('Esc 关闭')} onClick={onClose}>
        <IconClose />
      </button>
      <div className="ohc-head">
        <span className="ohc-title">{op.title}</span>
        <span className={`ohc-status ${STATUS_CLS[op.status] ?? 'muted'}`}>
          {t(STATUS_LABEL[op.status] ?? '待命')}
        </span>
      </div>
      <div className="ohc-id-row">
        <span className="ohc-id mono" title={op.id}>
          {op.id}
        </span>
        <button
          type="button"
          className={`ohc-copy-btn ${copied ? 'is-copied' : ''}`}
          title={copied ? t('已复制') : t('复制 ID')}
          aria-label={copied ? t('已复制') : t('复制 ID')}
          onClick={handleCopy}
        >
          {copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
        </button>
      </div>
      <div className="ohc-grid">
        <span className="ohc-label">{t('节点')}</span>
        <span className="ohc-value" title={nodeValue}>{nodeValue}</span>
        <span className="ohc-label">{t('引擎')}</span>
        <span className="ohc-value" title={engineValue}>{engineValue}</span>
        <span className="ohc-label">{t('模型')}</span>
        <span className="ohc-value" title={op.modelId}>{op.modelId}</span>
        {op.branch && !op.branch.startsWith('global/') ? (
          <>
            <span className="ohc-label">{t('分支')}</span>
            <span className="ohc-value mono" title={op.branch}>{op.branch}</span>
          </>
        ) : (
          <>
            <span className="ohc-label">{t('任务区')}</span>
            <span className="ohc-value">{t('独立任务区')}</span>
          </>
        )}
        {op.reasoningEffort && op.reasoningEffort !== 'auto' ? (
          <>
            <span className="ohc-label">Effort</span>
            <span className="ohc-value">{EFFORT_LABEL[op.reasoningEffort] ?? ''}</span>
          </>
        ) : null}
        {showUsage ? (
          <>
            <span className="ohc-label">{t('用量')}</span>
            <span className="ohc-value mono" title={usageText}>{usageText}</span>
          </>
        ) : null}
      </div>
      {op.summary ? <div className="ohc-summary">{op.summary}</div> : null}
    </div>,
    document.body,
  );
}
