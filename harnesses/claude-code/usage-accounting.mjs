// Pure usage/cost accounting helpers for the Claude Code adapter.
//
// Kept as plain ESM so it can be exercised directly with `node --test` without
// the TypeScript build step. Keep this module dependency-free and platform
// neutral.

function toTokenInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

function firstDefinedNumber(obj, keys) {
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) continue;
    const value = obj[key];
    if (value === undefined || value === null || value === '') continue;
    // `Number(true) === 1` and `Number('   ') === 0` would otherwise mask a
    // later, legitimate fallback key.
    if (typeof value === 'boolean') continue;
    if (typeof value === 'string' && value.trim() === '') continue;
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

/** Extract the normalized Anthropic usage fields from a `result.usage` block. */
export function extractClaudeUsage(usage) {
  const u = usage && typeof usage === 'object' ? usage : {};
  return {
    inputTokens: toTokenInt(firstDefinedNumber(u, ['input_tokens', 'inputTokens'])),
    outputTokens: toTokenInt(firstDefinedNumber(u, ['output_tokens', 'outputTokens'])),
    cacheReadTokens: toTokenInt(
      firstDefinedNumber(u, [
        'cache_read_input_tokens',
        'cacheReadInputTokens',
        'cache_read_tokens',
        'cacheReadTokens',
      ]),
    ),
    cacheCreationTokens: toTokenInt(
      firstDefinedNumber(u, [
        'cache_creation_input_tokens',
        'cacheCreationInputTokens',
        'cache_creation_tokens',
        'cacheCreationTokens',
      ]),
    ),
  };
}

/**
 * Reconcile a Claude `result` message's cost into a single-turn delta.
 *
 * `total_cost_usd` is cumulative for the whole provider session, while the
 * server sums each emitted turn usage. We therefore remember the last total
 * reported per adapter session and emit only the delta. A lower total (or a
 * provider session id change) means the session was recreated / switched, so
 * the new total is treated as a fresh session starting from zero.
 *
 * If an event only carries a single-turn `cost_usd` (no `total_cost_usd`), it
 * is emitted as-is without touching the cumulative baseline.
 */
export function reconcileClaudeCostUsd(baselineBySession, options) {
  if (options === null || options === undefined) return null;
  const { sessionId, providerSessionId = null, totalCostUsd, costUsd } = options;

  const hasTotal =
    typeof totalCostUsd === 'number' && Number.isFinite(totalCostUsd) && totalCostUsd >= 0;
  const hasPerTurn = typeof costUsd === 'number' && Number.isFinite(costUsd) && costUsd >= 0;

  if (!hasTotal) {
    return hasPerTurn ? costUsd : null;
  }

  const key = String(sessionId ?? '');
  const prev = baselineBySession.get(key);
  const providerChanged = Boolean(
    prev &&
      prev.providerSessionId &&
      providerSessionId &&
      String(prev.providerSessionId) !== String(providerSessionId),
  );
  const total = totalCostUsd;
  let delta;
  if (!prev || providerChanged || total < prev.totalCostUsd) {
    delta = total;
  } else {
    // `toFixed(12)` strips IEEE-754 tail noise so 0.3 - 0.1 is exactly 0.2.
    delta = Number((total - prev.totalCostUsd).toFixed(12));
  }

  baselineBySession.set(key, {
    providerSessionId: providerSessionId ?? prev?.providerSessionId ?? null,
    totalCostUsd: total,
  });
  return Math.max(0, delta);
}
