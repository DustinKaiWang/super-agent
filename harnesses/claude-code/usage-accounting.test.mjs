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

test('extractClaudeUsage skips booleans and blank strings so later keys still win', () => {
  assert.deepEqual(
    extractClaudeUsage({
      input_tokens: true,
      inputTokens: 7,
      output_tokens: '   ',
      outputTokens: 5,
      cache_read_input_tokens: false,
      cacheReadTokens: 9,
      cache_creation_input_tokens: ' \t ',
      cacheCreationTokens: 4,
    }),
    {
      inputTokens: 7,
      outputTokens: 5,
      cacheReadTokens: 9,
      cacheCreationTokens: 4,
    },
  );
  // With no valid fallback the field stays at zero instead of 1 / 0.
  assert.deepEqual(extractClaudeUsage({ input_tokens: true, output_tokens: '  ' }), {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
  });
});

test('extractClaudeUsage accepts cacheReadTokens / cacheCreationTokens aliases', () => {
  assert.deepEqual(
    extractClaudeUsage({
      input_tokens: 1,
      output_tokens: 2,
      cacheReadTokens: 300,
      cacheCreationTokens: 40,
    }),
    {
      inputTokens: 1,
      outputTokens: 2,
      cacheReadTokens: 300,
      cacheCreationTokens: 40,
    },
  );
  // The new aliases are appended last, so original spellings keep priority.
  assert.deepEqual(
    extractClaudeUsage({
      cache_read_input_tokens: 800,
      cacheReadTokens: 1,
      cache_creation_input_tokens: 80,
      cacheCreationTokens: 2,
    }),
    {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 800,
      cacheCreationTokens: 80,
    },
  );
});

test('reconcileClaudeCostUsd returns null for null/undefined options without touching the baseline', () => {
  const baseline = new Map([['s6', { providerSessionId: 'conv_6', totalCostUsd: 1 }]]);

  assert.equal(reconcileClaudeCostUsd(baseline, null), null);
  assert.equal(reconcileClaudeCostUsd(baseline, undefined), null);
  assert.equal(reconcileClaudeCostUsd(baseline), null);
  assert.equal(baseline.size, 1);
  assert.deepEqual(baseline.get('s6'), { providerSessionId: 'conv_6', totalCostUsd: 1 });
});

test('reconcileClaudeCostUsd ignores a negative total and keeps the existing baseline', () => {
  const baseline = new Map();
  const base = { sessionId: 's3', providerSessionId: 'conv_3' };

  assert.equal(reconcileClaudeCostUsd(baseline, { ...base, totalCostUsd: 1 }), 1);
  const snapshot = { ...baseline.get('s3') };

  assert.equal(reconcileClaudeCostUsd(baseline, { ...base, totalCostUsd: -1 }), null);
  assert.deepEqual(baseline.get('s3'), snapshot);

  // A valid per-turn cost is still emitted as a fallback.
  assert.equal(reconcileClaudeCostUsd(baseline, { ...base, totalCostUsd: -1, costUsd: 0.4 }), 0.4);
  assert.deepEqual(baseline.get('s3'), snapshot);

  // The untouched baseline still deltas against the next valid total.
  assert.equal(reconcileClaudeCostUsd(baseline, { ...base, totalCostUsd: 1.5 }), 0.5);
});

test('reconcileClaudeCostUsd rejects a negative per-turn cost', () => {
  const baseline = new Map();

  assert.equal(reconcileClaudeCostUsd(baseline, { sessionId: 's4', costUsd: -0.5 }), null);
  assert.equal(reconcileClaudeCostUsd(baseline, { sessionId: 's4', costUsd: -0.5, totalCostUsd: -1 }), null);
  assert.equal(baseline.size, 0);
});

test('reconcileClaudeCostUsd deltas without IEEE-754 tail noise', () => {
  const baseline = new Map();
  const base = { sessionId: 's5', providerSessionId: 'conv_5' };

  assert.equal(reconcileClaudeCostUsd(baseline, { ...base, totalCostUsd: 0.1 }), 0.1);
  // 0.3 - 0.1 is 0.19999999999999998 without rounding.
  assert.equal(reconcileClaudeCostUsd(baseline, { ...base, totalCostUsd: 0.3 }), 0.2);
});
