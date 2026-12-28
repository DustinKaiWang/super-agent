import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  ContextBar,
  normalizeCumulativeUsage,
  summarizeContextStats,
  type ContextStatsView,
} from '../src/components/ContextBar.tsx';

function stats(overrides: Partial<ContextStatsView> = {}): ContextStatsView {
  return {
    contextTokens: 45_000,
    contextLimit: 120_000,
    autoCompactThreshold: 120_000,
    compactCount: 0,
    lastCompactAt: null,
    compactEvidence: 'event',
    ...overrides,
  };
}

describe('summarizeContextStats', () => {
  it('never renders a red full bar for turn-total scope (legacy 7856k snapshot)', () => {
    const summary = summarizeContextStats(
      stats({ contextTokens: 7_856_000, contextTokensScope: 'turn-total' }),
    );

    assert.equal(summary.turnTotalOnly, true);
    assert.equal(summary.usagePct, 0);
    assert.equal(summary.meterLevel, undefined);
    assert.equal(summary.meterWidthPct, 0);
    assert.equal(summary.valueText, '-- / 120k');
    assert.doesNotMatch(summary.valueText, /7856k|7856/);
    assert.match(String(summary.title), /(整轮累计|whole-turn cumulative)/);
  });

  it('keeps the original ratio math for last-request scope', () => {
    const summary = summarizeContextStats(
      stats({ contextTokens: 48_000, contextTokensScope: 'last-request' }),
    );

    assert.equal(summary.turnTotalOnly, false);
    assert.equal(summary.valueText, '48k / 120k');
    assert.equal(Math.round(summary.usagePct ?? -1), 40);
    assert.equal(summary.meterLevel, undefined);
    assert.match(String(summary.title), /48,000 \/ 120,000 · 40%/);
  });

  it('treats a missing scope as single-request (backs Claude Code / DeepSeek)', () => {
    const summary = summarizeContextStats(stats({ contextTokens: 48_000 }));

    assert.equal(summary.turnTotalOnly, false);
    assert.equal(summary.valueText, '48k / 120k');
    assert.equal(Math.round(summary.usagePct ?? -1), 40);
  });

  it('still flags warn / danger for last-request scopes above thresholds', () => {
    assert.equal(
      summarizeContextStats(stats({ contextTokens: 100_000, contextTokensScope: 'last-request' }))
        .meterLevel,
      'warn',
    );
    assert.equal(
      summarizeContextStats(stats({ contextTokens: 115_000, contextTokensScope: 'last-request' }))
        .meterLevel,
      'danger',
    );
    // ...but never for turn-total, no matter how large the cumulative number is.
    assert.equal(
      summarizeContextStats(stats({ contextTokens: 115_000_000, contextTokensScope: 'turn-total' }))
        .meterLevel,
      undefined,
    );
  });

  it('degrades to an em dash placeholder when turn-total has no known limit', () => {
    const summary = summarizeContextStats(
      stats({ contextTokens: 7_856_000, contextLimit: null, autoCompactThreshold: null, contextTokensScope: 'turn-total' }),
    );

    assert.equal(summary.hasLimit, false);
    assert.equal(summary.usagePct, null);
    assert.equal(summary.valueText, '--');
  });

  it('reports the empty state before the first turn', () => {
    const summary = summarizeContextStats(null);

    assert.equal(summary.hasData, false);
    assert.equal(summary.usagePct, null);
    assert.match(summary.valueText, /(等待首轮对话|Waiting for first turn)/);
  });
});

describe('ContextBar turn-total rendering', () => {
  it('renders 0% neutral meter and -- / 120k instead of a 7856k red bar', () => {
    const html = renderToStaticMarkup(
      createElement(ContextBar, {
        contextStats: stats({
          contextTokens: 7_856_000,
          contextLimit: 200_000,
          autoCompactThreshold: 120_000,
          contextTokensScope: 'turn-total',
        }),
      }),
    );

    assert.match(html, /-- \/ 120k/);
    assert.doesNotMatch(html, /7856k/);
    assert.doesNotMatch(html, /data-level="danger"/);
    assert.doesNotMatch(html, /data-level="warn"/);
    assert.match(html, /width:0%/);
    assert.match(html, /aria-valuenow="0"/);
  });

  it('leaves last-request rendering untouched', () => {
    const html = renderToStaticMarkup(
      createElement(ContextBar, {
        contextStats: stats({ contextTokens: 48_000, contextTokensScope: 'last-request' }),
      }),
    );

    assert.match(html, /48k \/ 120k/);
    assert.match(html, /aria-valuenow="40"/);
    assert.doesNotMatch(html, /-- \/ 120k/);
  });
});

describe('normalizeCumulativeUsage', () => {
  it('does not double count cache when inputIncludesCache is true', () => {
    const summary = normalizeCumulativeUsage({
      inputTokens: 100_000,
      outputTokens: 5_000,
      cacheReadTokens: 60_000,
      cacheCreationTokens: 10_000,
      costUsd: 1.5,
      inputIncludesCache: true,
    });

    assert.ok(summary);
    assert.equal(summary.uncachedInput, 30_000);
    assert.equal(summary.total, 30_000 + 60_000 + 10_000 + 5_000);
    assert.equal(summary.costUsd, 1.5);
  });

  it('adds cache on top of input when inputIncludesCache is absent', () => {
    const summary = normalizeCumulativeUsage({
      inputTokens: 30_000,
      outputTokens: 5_000,
      cacheReadTokens: 60_000,
    });

    assert.ok(summary);
    assert.equal(summary.uncachedInput, 30_000);
    assert.equal(summary.total, 95_000);
    assert.equal(summary.costUsd, null);
  });

  it('returns null for empty or missing usage', () => {
    assert.equal(normalizeCumulativeUsage(null), null);
    assert.equal(normalizeCumulativeUsage({ inputTokens: 0, outputTokens: 0 }), null);
  });
});
