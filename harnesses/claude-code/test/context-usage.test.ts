import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  computeSingleRequestContextTokens,
  resolveTurnContextFields,
} from '../src/context-usage.ts';

test('computeSingleRequestContextTokens sums input, cache read, and cache creation', () => {
  assert.equal(
    computeSingleRequestContextTokens({
      input_tokens: 120,
      cache_read_input_tokens: 800,
      cache_creation_input_tokens: 80,
      output_tokens: 45,
    }),
    1000,
  );
});

test('computeSingleRequestContextTokens tolerates missing or zero usage fields', () => {
  assert.equal(computeSingleRequestContextTokens({ input_tokens: 50 }), 50);
  assert.equal(
    computeSingleRequestContextTokens({ cache_read_input_tokens: 260 }),
    260,
  );
  assert.equal(computeSingleRequestContextTokens({ output_tokens: 30 }), null);
  assert.equal(computeSingleRequestContextTokens({}), null);
  assert.equal(computeSingleRequestContextTokens(null), null);
  assert.equal(computeSingleRequestContextTokens('invalid'), null);
});

test('resolveTurnContextFields reports last-request with exact occupancy', () => {
  assert.deepEqual(resolveTurnContextFields(1000), {
    contextTokens: 1000,
    contextTokensScope: 'last-request',
  });
});

test('resolveTurnContextFields omits contextTokens when no single-request usage was captured', () => {
  const fields = resolveTurnContextFields(0);
  assert.deepEqual(fields, { contextTokensScope: 'turn-total' });
  assert.equal(Object.prototype.hasOwnProperty.call(fields, 'contextTokens'), false);
});
