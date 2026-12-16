import assert from 'node:assert/strict';
import test from 'node:test';
import {
  extractClaudeUsage,
  reconcileClaudeCostUsd,
} from './usage-accounting.mjs';

test('extractClaudeUsage reads cacheCreationTokens from both Anthropic spellings', () => {
  assert.deepEqual(
    extractClaudeUsage({
      input_tokens: 120,
      output_tokens: 45,
      cache_read_input_tokens: 800,
      cache_creation_input_tokens: 80,
    }),
    {
      inputTokens: 120,
      outputTokens: 45,
      cacheReadTokens: 800,
      cacheCreationTokens: 80,
    },
  );
  assert.deepEqual(
    extractClaudeUsage({
      inputTokens: 10,
      outputTokens: 5,
      cacheReadInputTokens: 30,
      cacheCreationInputTokens: 20,
    }),
    {
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 30,
      cacheCreationTokens: 20,
    },
  );
  assert.deepEqual(extractClaudeUsage(null), {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
  });
});

test('reconcileClaudeCostUsd emits per-turn deltas across cumulative result totals', () => {
  const baseline = new Map();
  const base = { sessionId: 's1', providerSessionId: 'conv_1' };

  assert.equal(reconcileClaudeCostUsd(baseline, { ...base, totalCostUsd: 0.5 }), 0.5);
  assert.equal(reconcileClaudeCostUsd(baseline, { ...base, totalCostUsd: 0.75 }), 0.25);
  assert.equal(reconcileClaudeCostUsd(baseline, { ...base, totalCostUsd: 0.75 }), 0);
  assert.equal(reconcileClaudeCostUsd(baseline, { ...base, totalCostUsd: 1.25 }), 0.5);
});

test('reconcileClaudeCostUsd resets when the total drops or the provider session changes', () => {
  const baseline = new Map();

  assert.equal(
    reconcileClaudeCostUsd(baseline, { sessionId: 's1', providerSessionId: 'conv_1', totalCostUsd: 1.5 }),
    1.5,
  );
  // Lower cumulative value signals a recreated/switched conversation.
  assert.equal(
    reconcileClaudeCostUsd(baseline, { sessionId: 's1', providerSessionId: 'conv_1', totalCostUsd: 0.25 }),
    0.25,
  );
  // Same session, increasing again -> delta from the reset baseline.
  assert.equal(
    reconcileClaudeCostUsd(baseline, { sessionId: 's1', providerSessionId: 'conv_1', totalCostUsd: 0.5 }),
    0.25,
  );
  // Provider session id change resets even when the total is higher.
  assert.equal(
    reconcileClaudeCostUsd(baseline, { sessionId: 's1', providerSessionId: 'conv_2', totalCostUsd: 2 }),
    2,
  );
});

test('reconcileClaudeCostUsd treats per-turn cost_usd as a single-turn value', () => {
  const baseline = new Map();
  assert.equal(
    reconcileClaudeCostUsd(baseline, { sessionId: 's2', providerSessionId: 'conv_2', costUsd: 0.12 }),
    0.12,
  );
  assert.equal(baseline.size, 0);
  assert.equal(reconcileClaudeCostUsd(baseline, { sessionId: 's2' }), null);
});
