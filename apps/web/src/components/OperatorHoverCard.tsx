/**
 * Full-area custom hover card for sidebar Operator list rows.
 *
 * - Rendered via createPortal on document.body with `position: fixed`, so it
 *   never gets clipped by the sidebar's `overflow-y: auto`.
 * - `pointer-events: none` keeps clicks and wheel scrolling untouched.
 * - Anchored to the row's right edge (rect.right + 8) and vertically clamped
 *   inside [12, innerHeight - cardHeight - 12].
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { SessionWithPinned } from '../api.ts';
import { t, useLang } from '../i18n/index.ts';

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
  onClose: () => void;
}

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
  low: '低',
  medium: '中',
  high: '高',
  max: '极高',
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
  onClose,
}: OperatorHoverCardProps) {
  useLang(); // re-render when the language toggles
  const cardRef = useRef<HTMLDivElement | null>(null);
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

  // Any scroll anywhere (the sidebar list included) or a window resize closes
  // the card immediately, so it never lags behind its anchor row.
  useEffect(() => {
    window.addEventListener('scroll', onClose, true);
    window.addEventListener('resize', onClose);
    return () => {
      window.removeEventListener('scroll', onClose, true);
      window.removeEventListener('resize', onClose);
    };
  }, [onClose]);

  const usage = op.usage;
  const showUsage = (usage?.inputTokens ?? 0) > 0 || (usage?.outputTokens ?? 0) > 0;
  const cacheTotal = (usage?.inputTokens ?? 0) + (usage?.cacheReadTokens ?? 0);
  const cachePct = cacheTotal > 0 ? Math.round(((usage?.cacheReadTokens ?? 0) / cacheTotal) * 100) : 0;
  const engineValue =
    `${harnessName}${harnessMode ? ` · ${harnessMode === 'cli' ? 'CLI' : 'SDK'}` : ''}` +
    (harnessNote && harnessNote !== harnessName ? ` · ${harnessNote}` : '');

  return createPortal(
    <div
      ref={cardRef}
      className="operator-hover-card"
      style={{ top: pos.top, left: pos.left }}
      role="tooltip"
    >
      <div className="ohc-head">
        <span className="ohc-title">{op.title}</span>
        <span className={`ohc-status ${STATUS_CLS[op.status] ?? 'muted'}`}>
          {t(STATUS_LABEL[op.status] ?? '待命')}
        </span>
      </div>
      <div className="ohc-grid">
        <span className="ohc-label">{t('节点')}</span>
        <span className="ohc-value">
          {nodeName} ({t(nodeKind === 'remote' ? '远程' : '本机')})
        </span>
        <span className="ohc-label">{t('引擎')}</span>
        <span className="ohc-value">{engineValue}</span>
        <span className="ohc-label">{t('模型')}</span>
        <span className="ohc-value mono">{op.modelId}</span>
        {op.branch ? (
          <>
            <span className="ohc-label">{t('分支')}</span>
            <span className="ohc-value mono">{op.branch}</span>
          </>
        ) : null}
        {op.reasoningEffort && op.reasoningEffort !== 'auto' ? (
          <>
            <span className="ohc-label">{t('思考')}</span>
            <span className="ohc-value">{t(EFFORT_LABEL[op.reasoningEffort] ?? '')}</span>
          </>
        ) : null}
        {showUsage ? (
          <>
            <span className="ohc-label">{t('用量')}</span>
            <span className="ohc-value mono">
              {t('输入')} {fmtTokens(usage.inputTokens)} · {t('输出')} {fmtTokens(usage.outputTokens)}
              {(usage.cacheReadTokens ?? 0) > 0 ? ` · ${t('缓存')} ${cachePct}%` : ''}
              {usage.costUsd != null && usage.costUsd > 0 ? ` · $${usage.costUsd.toFixed(2)}` : ''}
            </span>
          </>
        ) : null}
      </div>
      {op.summary ? <div className="ohc-summary">{op.summary}</div> : null}
    </div>,
    document.body,
  );
}
