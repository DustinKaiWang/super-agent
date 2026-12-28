import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CredentialModelPricingSchema,
  CredentialModelSchema,
  ModelPricingPresetSchema,
  SessionEventSchema,
  UsageAlertSettingsSchema,
  UsageBreakdownResponseSchema,
  UsageSessionItemSchema,
  UsageStatsSchema,
  UsageSummaryResponseSchema,
  normalizeUsageQuad,
} from './index.ts';

/* ---------------- normalizeUsageQuad ---------------- */

test('claude-code (Anthropic): input excludes cache', () => {
  const q = normalizeUsageQuad(
    {
      inputTokens: 1000,
      outputTokens: 500,
      cacheReadTokens: 4000,
      cacheCreationTokens: 2000,
      reasoningTokens: 300,
    },
    'claude-code',
  );
  assert.deepEqual(q, {
    uncachedInputTokens: 1000,
    cacheReadTokens: 4000,
    cacheCreationTokens: 2000,
    outputTokens: 500,
    totalInputTokens: 7000,
    totalTokens: 7500,
    reasoningTokens: 300,
    cacheHitRate: 4000 / 7000,
  });
});

test('codex: inputTokens includes cache and is de-overlapped', () => {
  const q = normalizeUsageQuad(
    {
      inputTokens: 10000,
      outputTokens: 800,
      cacheReadTokens: 6000,
      cacheCreationTokens: 1000,
    },
    'codex',
  );
  assert.equal(q.uncachedInputTokens, 3000);
  assert.equal(q.totalInputTokens, 10000);
  assert.equal(q.totalTokens, 10800);
  assert.equal(q.cacheHitRate, 6000 / 10000);
});

test('pi: input excludes cache by default unless inputIncludesCache=true', () => {
  const q = normalizeUsageQuad(
    {
      inputTokens: 5000,
      outputTokens: 200,
      cacheReadTokens: 2000,
    },
    'pi',
  );
  assert.equal(q.uncachedInputTokens, 5000);
  assert.equal(q.cacheReadTokens, 2000);
  assert.equal(q.totalInputTokens, 7000);
  assert.equal(q.totalTokens, 7200);
});

test('antigravity: input excludes cache regardless of cache fields', () => {
  const q = normalizeUsageQuad(
    {
      inputTokens: 200,
      outputTokens: 100,
      cacheReadTokens: 1000,
      cacheCreationTokens: 50,
    },
    'antigravity',
  );
  assert.equal(q.uncachedInputTokens, 200);
  assert.equal(q.totalInputTokens, 1250);
  assert.equal(q.totalTokens, 1350);
});

test('explicit inputIncludesCache=true overrides adapter default', () => {
  const q = normalizeUsageQuad(
    {
      inputTokens: 500,
      outputTokens: 10,
      cacheReadTokens: 100,
      cacheCreationTokens: 50,
      inputIncludesCache: true,
    },
    'claude-code',
  );
  assert.equal(q.uncachedInputTokens, 350);
  assert.equal(q.totalTokens, 510);
});

test('explicit inputIncludesCache=false overrides codex default', () => {
  const q = normalizeUsageQuad(
    {
      inputTokens: 500,
      outputTokens: 10,
      cacheReadTokens: 100,
      inputIncludesCache: false,
    },
    'codex',
  );
  assert.equal(q.uncachedInputTokens, 500);
  assert.equal(q.totalInputTokens, 600);
});

test('missing and negative values clamp to zero; empty input has zero hit rate', () => {
  const q = normalizeUsageQuad({});
  assert.deepEqual(q, {
    uncachedInputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 0,
    totalInputTokens: 0,
    totalTokens: 0,
    reasoningTokens: 0,
    cacheHitRate: 0,
  });

  const neg = normalizeUsageQuad(
    {
      inputTokens: -100,
      outputTokens: -5,
      cacheReadTokens: -50,
      cacheCreationTokens: -10,
      reasoningTokens: -1,
    },
    'codex',
  );
  assert.equal(neg.totalTokens, 0);
  assert.equal(neg.cacheHitRate, 0);
});

test('inclusive input smaller than cache totals yields zero uncached', () => {
  const q = normalizeUsageQuad(
    {
      inputTokens: 1000,
      outputTokens: 50,
      cacheReadTokens: 800,
      cacheCreationTokens: 400,
    },
    'codex',
  );
  assert.equal(q.uncachedInputTokens, 0);
  assert.equal(q.totalInputTokens, 1200);
  assert.equal(q.totalTokens, 1250);
});

test('reasoningTokens is clamped to outputTokens and rounded/non-negative', () => {
  const q = normalizeUsageQuad({
    outputTokens: 100,
    reasoningTokens: 999,
  });
  assert.equal(q.reasoningTokens, 100);

  const q2 = normalizeUsageQuad({
    outputTokens: 10,
    reasoningTokens: -3,
  });
  assert.equal(q2.reasoningTokens, 0);
});

test('fractional counters are rounded before arithmetic', () => {
  const q = normalizeUsageQuad({
    inputTokens: 10.6,
    cacheReadTokens: 4.4,
    cacheCreationTokens: 1.5,
    outputTokens: 3.4,
  });
  assert.equal(q.uncachedInputTokens, 11);
  assert.equal(q.cacheReadTokens, 4);
  assert.equal(q.cacheCreationTokens, 2);
  assert.equal(q.outputTokens, 3);
  assert.equal(q.totalTokens, 20);
});

/* ---------------- schemas ---------------- */

test('UsageStatsSchema keeps defaults and accepts optional richer fields', () => {
  const legacy = UsageStatsSchema.parse({});
  assert.deepEqual(legacy, { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: null });
  assert.equal(legacy.cacheCreationTokens, undefined);

  const rich = UsageStatsSchema.parse({
    inputTokens: 10,
    outputTokens: 20,
    cacheReadTokens: 30,
    costUsd: 0.5,
    cacheCreationTokens: 40,
    reasoningTokens: 5,
    inputIncludesCache: true,
  });
  assert.equal(rich.cacheCreationTokens, 40);
  assert.equal(rich.reasoningTokens, 5);
  assert.equal(rich.inputIncludesCache, true);
});

test('SessionEventSchema preserves richer usage fields (no Zod strip)', () => {
  const ev = SessionEventSchema.parse({
    id: 'e1',
    sessionId: 's1',
    seq: 1,
    type: 'assistant_msg',
    payload: {},
    usage: {
      inputTokens: 1,
      outputTokens: 2,
      cacheReadTokens: 3,
      costUsd: null,
      cacheCreationTokens: 4,
      reasoningTokens: 1,
      inputIncludesCache: false,
    },
    createdAt: '2026-01-01T00:00:00Z',
  });
  assert.equal(ev.usage?.cacheCreationTokens, 4);
  assert.equal(ev.usage?.reasoningTokens, 1);
  assert.equal(ev.usage?.inputIncludesCache, false);
});

test('CredentialModelPricingSchema defaults currency and rejects negatives', () => {
  const p = CredentialModelPricingSchema.parse({});
  assert.equal(p.currency, 'USD');
  assert.equal(p.inputPerMillion, undefined);
  assert.equal(CredentialModelPricingSchema.parse({ currency: 'CNY' }).currency, 'CNY');
  assert.equal(CredentialModelPricingSchema.safeParse({ inputPerMillion: -1 }).success, false);
  assert.equal(CredentialModelPricingSchema.safeParse({ currency: 'EUR' }).success, false);
});

test('CredentialModelSchema accepts optional pricing and stays backward compatible', () => {
  const legacy = CredentialModelSchema.parse({ id: 'm1', name: 'M1' });
  assert.equal(legacy.pricing, undefined);
  assert.equal(legacy.context1m, undefined);

  const withPricing = CredentialModelSchema.parse({
    id: 'm1',
    name: 'M1',
    context1m: true,
    pricing: { currency: 'CNY', inputPerMillion: 2, outputPerMillion: 8 },
  });
  assert.equal(withPricing.context1m, true);
  assert.equal(withPricing.pricing?.currency, 'CNY');
  assert.equal(withPricing.pricing?.inputPerMillion, 2);
});

test('ModelPricingPresetSchema parses valid preset', () => {
  const preset = ModelPricingPresetSchema.parse({
    id: 'p1',
    label: 'Claude Sonnet',
    matchPattern: 'claude-sonnet*',
    pricing: { inputPerMillion: 3 },
  });
  assert.equal(preset.pricing.currency, 'USD');
});

test('UsageAlertSettingsSchema defaults', () => {
  const s = UsageAlertSettingsSchema.parse({});
  assert.equal(s.feishuCompletionFooter, false);
  assert.equal(s.dailyTokenLimit, undefined);
  assert.equal(UsageAlertSettingsSchema.safeParse({ dailyTokenLimit: -1 }).success, false);
});

test('UsageSummaryResponseSchema parses a full summary', () => {
  const summary = UsageSummaryResponseSchema.parse({
    range: '7d',
    projectId: null,
    totals: {
      totalTokens: 100,
      totalInputTokens: 80,
      uncachedInputTokens: 30,
      cacheReadTokens: 40,
      cacheCreationTokens: 10,
      outputTokens: 20,
      reasoningTokens: 5,
      cacheHitRate: 0.5,
      cacheSavedTokens: 40,
      turnCount: 3,
    },
    roleSplit: {
      strongTokens: 60,
      weakTokens: 40,
      pelicanTokens: 10,
      commanderTokens: 50,
      operatorTokens: 40,
      weakRatio: 0.4,
    },
    costs: {
      reportedCostUsd: null,
      estimatedByCurrency: { USD: 0.01, CNY: 0.07 },
    },
    alert: { dailyTokenLimit: 1000, todayTokens: 50, exceeded: false },
    trend: [
      {
        date: '2026-01-01',
        strongTokens: 60,
        weakTokens: 40,
        totalTokens: 100,
        uncachedInputTokens: 30,
        cacheReadTokens: 40,
        cacheCreationTokens: 10,
        outputTokens: 20,
        turnCount: 3,
      },
    ],
  });
  assert.equal(summary.range, '7d');
  assert.equal(summary.trend.length, 1);
});

test('UsageBreakdownResponseSchema and UsageSessionItemSchema parse', () => {
  const breakdown = UsageBreakdownResponseSchema.parse({
    range: '30d',
    groupBy: 'model',
    precision: 'exact',
    items: [
      {
        key: 'm1',
        label: 'Model 1',
        sublabel: 'credential-1',
        totalTokens: 10,
        uncachedInputTokens: 5,
        cacheReadTokens: 3,
        cacheCreationTokens: 1,
        outputTokens: 1,
        cacheHitRate: 0.33,
        turnCount: 1,
        reportedCostUsd: null,
        estimatedByCurrency: {},
      },
    ],
  });
  assert.equal(breakdown.items[0]?.key, 'm1');

  const item = UsageSessionItemSchema.parse({
    sessionId: 's1',
    title: 'T',
    role: 'operator',
    projectId: 'p1',
    projectName: 'P',
    modelId: 'm1',
    harnessId: 'h1',
    totalTokens: 10,
    uncachedInputTokens: 5,
    cacheReadTokens: 3,
    outputTokens: 2,
    cacheHitRate: 0.3,
    turnCount: 1,
    reportedCostUsd: 0,
    estimatedByCurrency: { USD: 0 },
    lastUsedAt: '2026-01-01T00:00:00Z',
  });
  assert.equal(item.role, 'operator');
  assert.equal(UsageSessionItemSchema.safeParse({ ...item, role: 'pelican' }).success, true);
});
