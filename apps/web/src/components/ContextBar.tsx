import type { ContextTokensScope } from '@super-agent/protocol';
import { t } from '../i18n/index.ts';

export interface ContextStatsView {
  contextTokens: number;
  contextLimit: number | null;
  autoCompactThreshold: number | null;
  compactCount: number;
  lastCompactAt: string | null;
  compactEvidence: 'event' | 'none';
  contextTokensScope?: ContextTokensScope;
}

export interface SessionUsageView {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  costUsd?: number | null;
}

interface ContextBarProps {
  contextStats?: ContextStatsView | null;
  sessionUsage?: SessionUsageView | null;
  onOpenDetail: () => void;
}

function formatTokens(value: number | null): string {
  if (value === null) return '—';
  if (value < 1000) return String(value);
  const thousands = value / 1000;
  return `${thousands >= 100 ? Math.round(thousands) : Math.round(thousands * 10) / 10}k`;
}

export function cacheHitPct(usage: SessionUsageView | null | undefined): number | null {
  const denominator = (usage?.inputTokens ?? 0) + (usage?.cacheReadTokens ?? 0);
  if (denominator <= 0 || !usage) return null;
  return Math.round((usage.cacheReadTokens / denominator) * 100);
}

export function ContextBar({ contextStats, sessionUsage, onOpenDetail }: ContextBarProps) {
  const hasData = Boolean(contextStats || sessionUsage);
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

  return (
    <section className="context-bar" aria-label={t('上下文')}>
      <div className="context-primary-row">
        <span className="context-title">{t('上下文')}</span>
        <span
          className={`context-value${hasData ? '' : ' muted'}`}
          title={hasData ? undefined : t('等待首轮对话后生成上下文数据')}
        >
          {!hasData
            ? t('等待首轮对话')
            : contextTokens === null
              ? '—'
              : denominator
                ? `${formatTokens(contextTokens)} / ${formatTokens(denominator)}`
                : formatTokens(contextTokens)}
        </span>
        <button className="context-detail-btn" type="button" onClick={onOpenDetail}>
          {t('详情')}
        </button>
      </div>
      <div
        className={`context-meter${usagePct === null ? ' indeterminate' : ''}`}
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={usagePct === null ? undefined : Math.round(usagePct)}
      >
        {usagePct !== null && (
          <span
            className="context-meter-fill"
            data-level={meterLevel}
            style={{ width: `${Math.max(2, usagePct)}%` }}
          />
        )}
      </div>
      <div className="context-meta-row">
        {hasData && (
          <span className="context-meta-item context-scope">
            {isLastRequest ? t('单次窗口') : t('本轮累计')}
          </span>
        )}
        {cachePct !== null && <span className="context-meta-item">{t('缓存 {n}%', { n: cachePct })}</span>}
        {(contextStats?.compactCount ?? 0) > 0 && (
          <span className="context-meta-item">{t('已压缩 {n} 次', { n: contextStats?.compactCount ?? 0 })}</span>
        )}
        {contextStats?.compactEvidence === 'none' && (
          <span className="context-meta-item subtle" title={t('基于最新一轮输入 + 缓存读取 token 近似估算')}>
            {t('本轮近似')}
          </span>
        )}
        {cachePct === null && (contextStats?.compactCount ?? 0) === 0 && contextStats?.compactEvidence !== 'none' && (
          <span className="context-meta-item">{hasData ? t('暂无压缩记录') : t('等待首轮对话')}</span>
        )}
      </div>
    </section>
  );
}
