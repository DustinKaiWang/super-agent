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

interface ContextBarProps {
  contextStats?: ContextStatsView | null;
}

function formatTokens(value: number): string {
  if (value < 1000) return String(value);
  const thousands = value / 1000;
  return `${thousands >= 100 ? Math.round(thousands) : Math.round(thousands * 10) / 10}k`;
}

export function ContextBar({ contextStats }: ContextBarProps) {
  const hasData = Boolean(contextStats);
  const contextTokens = contextStats?.contextTokens ?? null;
  const limit = contextStats?.autoCompactThreshold ?? contextStats?.contextLimit ?? null;
  const hasLimit = limit !== null && limit > 0;
  const usagePct =
    contextTokens !== null && hasLimit
      ? Math.max(0, Math.min(100, (contextTokens / limit) * 100))
      : null;
  const meterLevel =
    usagePct === null
      ? undefined
      : usagePct >= 90
        ? 'danger'
        : usagePct >= 75
          ? 'warn'
          : undefined;

  const valueText = !hasData
    ? t('等待首轮对话')
    : contextTokens === null
      ? '—'
      : hasLimit
        ? `${formatTokens(contextTokens)} / ${formatTokens(limit)}`
        : formatTokens(contextTokens);

  const title = !hasData
    ? t('等待首轮对话后生成上下文数据')
    : contextTokens === null
      ? undefined
      : hasLimit
        ? `${contextTokens.toLocaleString()} / ${limit.toLocaleString()}${usagePct === null ? '' : ` · ${Math.round(usagePct)}%`}`
        : contextTokens.toLocaleString();

  return (
    <section className="context-bar" aria-label={t('上下文')} title={title}>
      <div className="context-primary-row">
        <span className="context-title">{t('上下文')}</span>
        <span className={`context-value${hasData ? '' : ' muted'}`}>{valueText}</span>
      </div>
      {contextTokens !== null && hasLimit && usagePct !== null && (
        <div
          className="context-meter"
          role="progressbar"
          aria-label={t('上下文')}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(usagePct)}
        >
          <span
            className="context-meter-fill"
            data-level={meterLevel}
            style={{ width: `${Math.max(2, usagePct)}%` }}
          />
        </div>
      )}
    </section>
  );
}
