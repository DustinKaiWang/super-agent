import { createContext, useContext } from 'react';
import type { ContextTokensScope, UsageStats } from '@super-agent/protocol';
import { t } from '../i18n/index.ts';
import { formatTokens as formatCumulativeTokens } from '../lib/usage-api.ts';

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

/**
 * Active session's cumulative usage, supplied via context by the host so the
 * right-rail ContextBar stays decoupled from session wiring.
 */
export const SessionUsageContext = createContext<UsageStats | null>(null);
export const SessionUsageProvider = SessionUsageContext.Provider;

function formatTokens(value: number): string {
  if (value < 1000) return String(value);
  const thousands = value / 1000;
  return `${thousands >= 100 ? Math.round(thousands) : Math.round(thousands * 10) / 10}k`;
}

export interface ContextBarSummary {
  hasData: boolean;
  /** True when the engine only reports a whole-turn cumulative total (no single-request window). */
  turnTotalOnly: boolean;
  hasLimit: boolean;
  /** 0–100 meter occupancy, or `null` when the meter must stay hidden. */
  usagePct: number | null;
  meterLevel: 'warn' | 'danger' | undefined;
  valueText: string;
  title: string | undefined;
  /** Rendered fill width in percent (excludes the 2% "something is there" floor). */
  meterWidthPct: number;
}

/**
 * Pure display math for the right-rail context bar.
 *
 * Single-request scopes (`last-request` or unset) keep the original
 * `used / limit` math. Engines that only report a whole-turn cumulative total
 * (`turn-total`, e.g. Codex SDK or legacy persisted sessions) cannot describe
 * a single window, so the meter is pinned to 0% and the value degrades to
 * `-- / limit` instead of painting a red full bar from a stale 7856k number.
 */
export function summarizeContextStats(
  contextStats: ContextStatsView | null | undefined,
): ContextBarSummary {
  const hasData = Boolean(contextStats);
  const turnTotalOnly = contextStats?.contextTokensScope === 'turn-total';
  const contextTokens = contextStats?.contextTokens ?? null;
  const limit = contextStats?.autoCompactThreshold ?? contextStats?.contextLimit ?? null;
  const hasLimit = limit !== null && limit > 0;

  if (!hasData) {
    return {
      hasData: false,
      turnTotalOnly: false,
      hasLimit: false,
      usagePct: null,
      meterLevel: undefined,
      valueText: t('等待首轮对话'),
      title: t('等待首轮对话后生成上下文数据'),
      meterWidthPct: 0,
    };
  }

  if (turnTotalOnly) {
    const unknownWindow = t('该引擎仅上报整轮累计用量，单次上下文窗口占用未知，请参考左侧「累计」总用量');
    return {
      hasData: true,
      turnTotalOnly: true,
      hasLimit,
      usagePct: hasLimit ? 0 : null,
      meterLevel: undefined,
      valueText: hasLimit ? `-- / ${formatTokens(limit)}` : '--',
      title: hasLimit ? `${unknownWindow} · ${limit.toLocaleString()}` : unknownWindow,
      meterWidthPct: 0,
    };
  }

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

  const valueText =
    contextTokens === null
      ? '—'
      : hasLimit
        ? `${formatTokens(contextTokens)} / ${formatTokens(limit)}`
        : formatTokens(contextTokens);

  const title =
    contextTokens === null
      ? undefined
      : hasLimit
        ? `${contextTokens.toLocaleString()} / ${limit.toLocaleString()}${usagePct === null ? '' : ` · ${Math.round(usagePct)}%`}`
        : contextTokens.toLocaleString();

  return {
    hasData: true,
    turnTotalOnly: false,
    hasLimit,
    usagePct,
    meterLevel,
    valueText,
    title,
    meterWidthPct: usagePct === null ? 0 : Math.max(2, usagePct),
  };
}

interface CumulativeUsageSummary {
  uncachedInput: number;
  output: number;
  cacheRead: number;
  cacheCreation: number;
  total: number;
  costUsd: number | null;
}

export function normalizeCumulativeUsage(
  usage: UsageStats | null | undefined,
): CumulativeUsageSummary | null {
  if (!usage) return null;
  const rawInput = Math.max(0, usage.inputTokens ?? 0);
  const cacheRead = Math.max(0, usage.cacheReadTokens ?? 0);
  const cacheCreation = Math.max(0, usage.cacheCreationTokens ?? 0);
  const output = Math.max(0, usage.outputTokens ?? 0);
  const uncachedInput = usage.inputIncludesCache
    ? Math.max(0, rawInput - cacheRead - cacheCreation)
    : rawInput;
  const total = uncachedInput + cacheRead + cacheCreation + output;
  if (total <= 0) return null;
  return {
    uncachedInput,
    output,
    cacheRead,
    cacheCreation,
    total,
    costUsd: usage.costUsd ?? null,
  };
}

export function ContextBar({ contextStats }: ContextBarProps) {
  const cumulativeUsage = normalizeCumulativeUsage(useContext(SessionUsageContext));
  const summary = summarizeContextStats(contextStats);
  const { hasData, hasLimit, usagePct, meterLevel, valueText, title, meterWidthPct } = summary;

  const cumulativeTitle = cumulativeUsage
    ? [
        `${t('本会话累计')} ${cumulativeUsage.total.toLocaleString()}`,
        `${t('输入')} ${cumulativeUsage.uncachedInput.toLocaleString()}`,
        `${t('输出')} ${cumulativeUsage.output.toLocaleString()}`,
        `${t('缓存读')} ${cumulativeUsage.cacheRead.toLocaleString()}`,
        `${t('缓存写')} ${cumulativeUsage.cacheCreation.toLocaleString()}`,
        cumulativeUsage.costUsd !== null
          ? `${t('费用')} $${cumulativeUsage.costUsd.toFixed(2)}`
          : `${t('费用')} —`,
      ].join('\n')
    : undefined;

  return (
    <section className="context-bar" aria-label={t('上下文')} title={title}>
      <div className="context-primary-row">
        <span className="context-title">{t('上下文')}</span>
        {cumulativeUsage && (
          <span className="context-cumulative" title={cumulativeTitle}>
            {t('累计 {tokens}', {
              tokens: formatCumulativeTokens(cumulativeUsage.total),
            })}
          </span>
        )}
        <span className={`context-value${hasData ? '' : ' muted'}`}>{valueText}</span>
      </div>
      {hasLimit && usagePct !== null && (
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
            style={{ width: `${meterWidthPct}%` }}
          />
        </div>
      )}
    </section>
  );
}
