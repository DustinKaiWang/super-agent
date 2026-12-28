/** Scope of the `contextTokens` metric reported on `turn_completed`.
 * `last-request` means a single model request's real prompt occupancy;
 * `turn-total` means only turn-wide aggregate usage was available. */
export type ContextTokensScope = 'last-request' | 'turn-total';

/** Compute the real context occupancy of one Anthropic API request from an
 * `assistant` message's `usage` block. Anthropic reports uncached input and
 * both cache buckets separately, so the single-request prompt size is their
 * sum. Returns null when the usage block carries no positive token count. */
export function computeSingleRequestContextTokens(usage: unknown): number | null {
  if (!usage || typeof usage !== 'object') return null;
  const u = usage as Record<string, unknown>;
  const positiveInt = (value: unknown): number => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
  };
  const total =
    positiveInt(u.input_tokens) +
    positiveInt(u.cache_read_input_tokens) +
    positiveInt(u.cache_creation_input_tokens);
  return total > 0 ? total : null;
}

/** Build the optional `turn_completed` context fields from the last captured
 * single-request occupancy. Omits `contextTokens` when no exact value exists. */
export function resolveTurnContextFields(lastRequestContextTokens: number): {
  contextTokens?: number;
  contextTokensScope: ContextTokensScope;
} {
  if (Number.isFinite(lastRequestContextTokens) && lastRequestContextTokens > 0) {
    return {
      contextTokens: Math.trunc(lastRequestContextTokens),
      contextTokensScope: 'last-request',
    };
  }
  return { contextTokensScope: 'turn-total' };
}
