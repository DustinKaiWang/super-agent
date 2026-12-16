import { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { t } from '../i18n/index.ts';
import { cacheHitPct, type ContextStatsView, type SessionUsageView } from './ContextBar.tsx';

interface ContextDetailModalProps {
  contextStats?: ContextStatsView | null;
  sessionUsage?: SessionUsageView | null;
  harnessLabel?: string | null;
  modelLabel?: string | null;
  compactSupported?: boolean;
  compactUnsupportedReason?: string | null;
  compacting?: boolean;
  onCompact?: () => void;
  onResetContext?: () => void;
  onClose: () => void;
}

function formatTokenCount(value: number | null): string {
  if (value === null) return '—';
  return value.toLocaleString();
}

function formatCompactAt(value: string | null): string {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

export function ContextDetailModal({
  contextStats,
  sessionUsage,
  harnessLabel,
  modelLabel,
  compactSupported = true,
  compactUnsupportedReason,
  compacting = false,
  onCompact,
  onResetContext,
  onClose,
}: ContextDetailModalProps) {
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  const contextTokens = contextStats?.contextTokens ?? null;
  const denominator = contextStats?.autoCompactThreshold ?? contextStats?.contextLimit ?? null;
  const usagePct = contextTokens !== null && denominator && denominator > 0
    ? Math.max(0, Math.min(100, (contextTokens / denominator) * 100))
    : null;
  const cachePct = cacheHitPct(sessionUsage);
  const isLastRequest = contextStats?.contextTokensScope === 'last-request';
  const meterLevel = usagePct === null
    ? undefined
    : isLastRequest
      ? usagePct >= 90
        ? 'danger'
        : usagePct >= 75
          ? 'warn'
          : 'normal'
      : 'muted';
  const subtitle = [harnessLabel, modelLabel].filter(Boolean).join(' · ');
  const compactDisabled = !compactSupported || compacting;
  const compactDisabledTitle = compacting
    ? t('正在压缩…')
    : !compactSupported
      ? compactUnsupportedReason || t('该引擎不支持手动 /compact')
      : undefined;

  return createPortal(
    <div className="context-modal-overlay" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <section className="context-modal" role="dialog" aria-modal="true" aria-labelledby="context-modal-title">
        <header className="context-modal-head">
          <div className="context-modal-title-wrap">
            <h2 id="context-modal-title">{t('上下文详情')}</h2>
            {subtitle && <span className="context-modal-subtitle" title={subtitle}>{subtitle}</span>}
          </div>
          <button className="context-modal-close" type="button" aria-label={t('关闭')} onClick={onClose}>×</button>
        </header>

        <div className="context-modal-body">
          <div className="context-overview-card">
            <div className="context-overview-row">
              <span>{t('当前窗口')}</span>
              <span className="context-overview-value">{formatTokenCount(contextTokens)}</span>
            </div>
            <div className="context-overview-row">
              <span>{t('统计口径')}</span>
              <span className="context-overview-value">
                {isLastRequest ? t('单次请求窗口') : t('本轮多步累计')}
              </span>
            </div>
            <div className="context-overview-row">
              <span>{t('自动阈值 / 模型上限')}</span>
              <span className="context-overview-value">{formatTokenCount(denominator)}</span>
            </div>
            <div className={`context-meter modal${usagePct === null ? ' indeterminate' : ''}`}>
              {usagePct !== null && (
                <span
                  className="context-meter-fill"
                  data-level={meterLevel}
                  style={{ width: `${Math.max(2, usagePct)}%` }}
                />
              )}
            </div>
            <p className="context-source">
              {contextStats?.compactEvidence === 'event'
                ? t('已接入引擎压缩事件')
                : t('基于最新一轮输入 + 缓存读取 token 近似估算')}
            </p>
            {!isLastRequest && (
              <p className="context-source">
                {t('多步工具调用会累加每步输入 token，因此数值可能高于单次自动压缩阈值，不代表未触发压缩。')}
              </p>
            )}
          </div>

          <div className="context-metric-grid">
            <div className="context-metric-card">
              <span className="context-metric-label">{t('输入 Token（累计）')}</span>
              <span className="context-metric-value">{formatTokenCount(sessionUsage?.inputTokens ?? null)}</span>
            </div>
            <div className="context-metric-card">
              <span className="context-metric-label">{t('输出 Token（累计）')}</span>
              <span className="context-metric-value">{formatTokenCount(sessionUsage?.outputTokens ?? null)}</span>
            </div>
            <div className="context-metric-card">
              <span className="context-metric-label">{t('缓存读取')}</span>
              <span className="context-metric-value">
                {formatTokenCount(sessionUsage?.cacheReadTokens ?? null)}
                {cachePct !== null && <em>{t('缓存 {n}%', { n: cachePct })}</em>}
              </span>
            </div>
            <div className="context-metric-card">
              <span className="context-metric-label">{t('累计费用')}</span>
              <span className="context-metric-value">
                {sessionUsage?.costUsd == null ? '—' : `$${sessionUsage.costUsd.toFixed(4)}`}
              </span>
            </div>
            <div className="context-metric-card">
              <span className="context-metric-label">{t('已自动/手动压缩次数')}</span>
              <span className="context-metric-value">{contextStats ? String(contextStats.compactCount) : '—'}</span>
            </div>
            <div className="context-metric-card">
              <span className="context-metric-label">{t('最近压缩时间')}</span>
              <span className="context-metric-value" title={contextStats?.lastCompactAt ?? undefined}>
                {formatCompactAt(contextStats?.lastCompactAt ?? null)}
              </span>
            </div>
          </div>

          <div className="context-capability">
            <span className={compactSupported ? '' : 'unsupported'}>{t('手动 /compact')}</span>
            <span className="context-capability-detail">
              {compactSupported
                ? t('当前引擎支持手动压缩')
                : compactUnsupportedReason || t('该引擎不支持手动 /compact')}
            </span>
            <span className="context-capability-detail">
              {contextStats?.autoCompactThreshold
                ? t('自动压缩阈值：{n}', { n: formatTokenCount(contextStats.autoCompactThreshold) })
                : t('未配置自动压缩阈值')}
            </span>
          </div>
        </div>

        <footer className="context-modal-footer">
          {onResetContext && (
            <button className="context-btn secondary" type="button" onClick={onResetContext}>
              {t('重置上下文')}
            </button>
          )}
          <div className="context-footer-spacer" />
          {onCompact && (
            <button
              className="context-btn secondary"
              type="button"
              disabled={compactDisabled}
              title={compactDisabledTitle}
              onClick={onCompact}
            >
              {t('手动压缩')}
            </button>
          )}
          <button className="context-btn primary" type="button" onClick={onClose}>{t('关闭')}</button>
        </footer>
      </section>
    </div>,
    document.body,
  );
}
