import { z } from 'zod';
import { CredentialModelPricingSchema } from './credentials.js';

/* ============================================================
   TOKEN USAGE LEDGER & ANALYTICS CONTRACTS
   Shared request/response schemas and canonical usage accounting
   used by server aggregation, web display and node harnesses.
   ============================================================ */

export const UsageRangeSchema = z.enum(['today', '7d', '30d', 'all']);
export type UsageRange = z.infer<typeof UsageRangeSchema>;

export const UsageGroupBySchema = z.enum([
  'project',
  'model',
  'role',
  'harness',
  'node',
  'credential',
]);
export type UsageGroupBy = z.infer<typeof UsageGroupBySchema>;

export const UsageLedgerRoleSchema = z.enum(['pelican', 'commander', 'operator']);
export type UsageLedgerRole = z.infer<typeof UsageLedgerRoleSchema>;

export const UsageLedgerChannelSchema = z.enum(['web', 'feishu']);
export type UsageLedgerChannel = z.infer<typeof UsageLedgerChannelSchema>;

/** `exact` = all contributing rows have complete token breakdowns; `partial` otherwise. */
export const UsagePrecisionSchema = z.enum(['exact', 'partial']);
export type UsagePrecision = z.infer<typeof UsagePrecisionSchema>;

export const UsageAlertSettingsSchema = z.object({
  dailyTokenLimit: z.number().int().nonnegative().nullable().optional(),
  feishuCompletionFooter: z.boolean().default(false),
});
export type UsageAlertSettings = z.infer<typeof UsageAlertSettingsSchema>;

export const UsageDailyPointSchema = z.object({
  /** Local calendar day in `YYYY-MM-DD` form. */
  date: z.string(),
  /** Commander + Pelican tokens. */
  strongTokens: z.number().nonnegative(),
  /** Operator tokens. */
  weakTokens: z.number().nonnegative(),
  totalTokens: z.number().nonnegative(),
  uncachedInputTokens: z.number().nonnegative(),
  cacheReadTokens: z.number().nonnegative(),
  cacheCreationTokens: z.number().nonnegative(),
  outputTokens: z.number().nonnegative(),
  turnCount: z.number().nonnegative(),
});
export type UsageDailyPoint = z.infer<typeof UsageDailyPointSchema>;

export const UsageCurrencyMapSchema = z.record(z.enum(['USD', 'CNY']), z.number());
export type UsageCurrencyMap = z.infer<typeof UsageCurrencyMapSchema>;

export const UsageSummaryResponseSchema = z.object({
  range: UsageRangeSchema,
  projectId: z.string().nullable(),
  totals: z.object({
    totalTokens: z.number().nonnegative(),
    totalInputTokens: z.number().nonnegative(),
    uncachedInputTokens: z.number().nonnegative(),
    cacheReadTokens: z.number().nonnegative(),
    cacheCreationTokens: z.number().nonnegative(),
    outputTokens: z.number().nonnegative(),
    reasoningTokens: z.number().nonnegative(),
    cacheHitRate: z.number().nonnegative(),
    cacheSavedTokens: z.number().nonnegative(),
    turnCount: z.number().nonnegative(),
  }),
  roleSplit: z.object({
    strongTokens: z.number().nonnegative(),
    weakTokens: z.number().nonnegative(),
    pelicanTokens: z.number().nonnegative(),
    commanderTokens: z.number().nonnegative(),
    operatorTokens: z.number().nonnegative(),
    weakRatio: z.number().nonnegative(),
  }),
  costs: z.object({
    reportedCostUsd: z.number().nullable(),
    estimatedByCurrency: UsageCurrencyMapSchema,
  }),
  alert: z.object({
    dailyTokenLimit: z.number().int().nonnegative().nullable(),
    todayTokens: z.number().nonnegative(),
    exceeded: z.boolean(),
  }),
  trend: z.array(UsageDailyPointSchema),
});
export type UsageSummaryResponse = z.infer<typeof UsageSummaryResponseSchema>;

export const UsageBreakdownItemSchema = z.object({
  key: z.string(),
  label: z.string(),
  sublabel: z.string().optional(),
  totalTokens: z.number().nonnegative(),
  uncachedInputTokens: z.number().nonnegative(),
  cacheReadTokens: z.number().nonnegative(),
  cacheCreationTokens: z.number().nonnegative(),
  outputTokens: z.number().nonnegative(),
  cacheHitRate: z.number().nonnegative(),
  turnCount: z.number().nonnegative(),
  reportedCostUsd: z.number().nullable(),
  estimatedByCurrency: UsageCurrencyMapSchema,
});
export type UsageBreakdownItem = z.infer<typeof UsageBreakdownItemSchema>;

export const UsageBreakdownResponseSchema = z.object({
  range: UsageRangeSchema,
  projectId: z.string().nullable().optional(),
  groupBy: UsageGroupBySchema,
  precision: UsagePrecisionSchema,
  items: z.array(UsageBreakdownItemSchema),
});
export type UsageBreakdownResponse = z.infer<typeof UsageBreakdownResponseSchema>;

export const UsageSessionItemSchema = z.object({
  sessionId: z.string(),
  title: z.string(),
  role: UsageLedgerRoleSchema,
  projectId: z.string(),
  projectName: z.string(),
  modelId: z.string(),
  harnessId: z.string(),
  totalTokens: z.number().nonnegative(),
  uncachedInputTokens: z.number().nonnegative(),
  cacheReadTokens: z.number().nonnegative(),
  outputTokens: z.number().nonnegative(),
  cacheHitRate: z.number().nonnegative(),
  turnCount: z.number().nonnegative(),
  reportedCostUsd: z.number().nullable(),
  estimatedByCurrency: UsageCurrencyMapSchema,
  lastUsedAt: z.string(),
});
export type UsageSessionItem = z.infer<typeof UsageSessionItemSchema>;

export const UsageTopSessionsResponseSchema = z.object({
  range: UsageRangeSchema,
  projectId: z.string().nullable().optional(),
  precision: UsagePrecisionSchema,
  items: z.array(UsageSessionItemSchema),
});
export type UsageTopSessionsResponse = z.infer<typeof UsageTopSessionsResponseSchema>;

export const SessionSubtreeUsageSchema = z.object({
  sessionId: z.string(),
  ownTotalTokens: z.number().nonnegative(),
  childrenTotalTokens: z.number().nonnegative(),
  combinedTotalTokens: z.number().nonnegative(),
  ownTurnCount: z.number().nonnegative(),
  childrenCount: z.number().int().nonnegative(),
  cacheHitRate: z.number().nonnegative(),
});
export type SessionSubtreeUsage = z.infer<typeof SessionSubtreeUsageSchema>;

export const ModelPricingPresetSchema = z.object({
  id: z.string(),
  label: z.string(),
  matchPattern: z.string(),
  pricing: CredentialModelPricingSchema,
});
export type ModelPricingPreset = z.infer<typeof ModelPricingPresetSchema>;

/* ============================================================
   USAGE NORMALIZATION (non-overlapping token quad)
   ============================================================ */

export interface UsageRawInput {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  reasoningTokens?: number;
  inputIncludesCache?: boolean;
}

export interface NormalizedUsageQuad {
  /** Fresh (non-cached) prompt input tokens. */
  uncachedInputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  outputTokens: number;
  /** uncachedInputTokens + cacheReadTokens + cacheCreationTokens */
  totalInputTokens: number;
  /** totalInputTokens + outputTokens */
  totalTokens: number;
  /** Clamped to outputTokens; never exceeds it. */
  reasoningTokens: number;
  /** cacheReadTokens / totalInputTokens, or 0 when there is no input. */
  cacheHitRate: number;
}

/** Adapters whose `inputTokens` already includes cache read/creation tokens. */
const INPUT_INCLUDES_CACHE_ADAPTERS = new Set(['codex', 'deepseek']);

function toNonNegativeInt(value: number | undefined): number {
  return Math.max(0, Math.round(value ?? 0));
}

/**
 * Normalize raw per-turn token counters into a canonical, non-overlapping
 * four-tuple (uncached input / cache read / cache creation / output) plus
 * derived totals and cache hit rate.
 *
 * Some adapters (codex, deepseek) report an inclusive `inputTokens` that
 * already counts cache read/creation tokens; others (e.g. Anthropic-style
 * claude-code / antigravity) report only fresh input. An explicit
 * `inputIncludesCache` always wins over the adapter default.
 */
export function normalizeUsageQuad(
  raw: UsageRawInput,
  adapterId?: string,
): NormalizedUsageQuad {
  const cacheReadTokens = toNonNegativeInt(raw.cacheReadTokens);
  const cacheCreationTokens = toNonNegativeInt(raw.cacheCreationTokens);
  const rawInput = toNonNegativeInt(raw.inputTokens);
  const includesCache =
    typeof raw.inputIncludesCache === 'boolean'
      ? raw.inputIncludesCache
      : adapterId !== undefined && INPUT_INCLUDES_CACHE_ADAPTERS.has(adapterId);
  const uncachedInputTokens = includesCache
    ? Math.max(0, rawInput - cacheReadTokens - cacheCreationTokens)
    : rawInput;
  const outputTokens = toNonNegativeInt(raw.outputTokens);
  const reasoningTokens = Math.min(outputTokens, toNonNegativeInt(raw.reasoningTokens));
  const totalInputTokens = uncachedInputTokens + cacheReadTokens + cacheCreationTokens;
  const totalTokens = totalInputTokens + outputTokens;
  const cacheHitRate = totalInputTokens > 0 ? cacheReadTokens / totalInputTokens : 0;

  return {
    uncachedInputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    outputTokens,
    totalInputTokens,
    totalTokens,
    reasoningTokens,
    cacheHitRate,
  };
}
