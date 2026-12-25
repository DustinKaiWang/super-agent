import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_OPERATOR_POOL_WEIGHT,
  MAX_OPERATOR_POOL_WEIGHT,
  MIN_OPERATOR_POOL_WEIGHT,
  OPERATOR_POOL_WEIGHT_MAX_SCORE_DELTA,
  OperatorPoolConfigSchema,
  OperatorPoolEntrySchema,
  computeOperatorPoolWeightScoreDelta,
  normalizeOperatorPoolWeight,
} from '../src/index.ts';

const baseEntry = {
  credentialId: 'cred-1',
  harnessId: 'codex',
  modelId: 'gpt-5',
  enabled: true,
};

test('weight constants are locked', () => {
  assert.equal(MIN_OPERATOR_POOL_WEIGHT, 0);
  assert.equal(MAX_OPERATOR_POOL_WEIGHT, 100);
  assert.equal(DEFAULT_OPERATOR_POOL_WEIGHT, 50);
  assert.equal(OPERATOR_POOL_WEIGHT_MAX_SCORE_DELTA, 30);
});

test('legacy entry without weight parses to default 50', () => {
  const parsed = OperatorPoolEntrySchema.parse(baseEntry);
  assert.equal(parsed.weight, DEFAULT_OPERATOR_POOL_WEIGHT);
});

test('explicit weight within bounds is preserved', () => {
  for (const weight of [MIN_OPERATOR_POOL_WEIGHT, 20, 50, 80, MAX_OPERATOR_POOL_WEIGHT]) {
    assert.equal(OperatorPoolEntrySchema.parse({ ...baseEntry, weight }).weight, weight);
  }
});

test('out-of-range, fractional and non-numeric weights are rejected by schema', () => {
  for (const weight of [-1, 101, 50.5, Number.NaN, Number.POSITIVE_INFINITY, '50']) {
    assert.equal(OperatorPoolEntrySchema.safeParse({ ...baseEntry, weight }).success, false, `weight=${String(weight)}`);
  }
});

test('pool config parses legacy entries lacking weight', () => {
  const parsed = OperatorPoolConfigSchema.parse({
    configured: true,
    entries: [baseEntry, { ...baseEntry, credentialId: 'cred-2', weight: 80 }],
  });
  assert.deepEqual(
    parsed.entries.map((e) => e.weight),
    [DEFAULT_OPERATOR_POOL_WEIGHT, 80],
  );
});

test('normalizeOperatorPoolWeight handles missing and non-finite values', () => {
  assert.equal(normalizeOperatorPoolWeight(undefined), 50);
  assert.equal(normalizeOperatorPoolWeight(null), 50);
  assert.equal(normalizeOperatorPoolWeight(Number.NaN), 50);
  assert.equal(normalizeOperatorPoolWeight(Number.POSITIVE_INFINITY), 50);
  assert.equal(normalizeOperatorPoolWeight(Number.NEGATIVE_INFINITY), 50);
});

test('normalizeOperatorPoolWeight clamps and rounds', () => {
  assert.equal(normalizeOperatorPoolWeight(-50), 0);
  assert.equal(normalizeOperatorPoolWeight(0), 0);
  assert.equal(normalizeOperatorPoolWeight(20), 20);
  assert.equal(normalizeOperatorPoolWeight(49.6), 50);
  assert.equal(normalizeOperatorPoolWeight(80), 80);
  assert.equal(normalizeOperatorPoolWeight(100), 100);
  assert.equal(normalizeOperatorPoolWeight(250), 100);
});

test('computeOperatorPoolWeightScoreDelta maps known weights', () => {
  assert.equal(computeOperatorPoolWeightScoreDelta(100), 30);
  assert.equal(computeOperatorPoolWeightScoreDelta(80), 18);
  assert.equal(computeOperatorPoolWeightScoreDelta(50), 0);
  assert.equal(computeOperatorPoolWeightScoreDelta(20), -18);
  assert.equal(computeOperatorPoolWeightScoreDelta(0), -30);
});

test('computeOperatorPoolWeightScoreDelta clamps extremes and defaults missing input', () => {
  assert.equal(computeOperatorPoolWeightScoreDelta(undefined), 0);
  assert.equal(computeOperatorPoolWeightScoreDelta(null), 0);
  assert.equal(computeOperatorPoolWeightScoreDelta(Number.NaN), 0);
  assert.equal(computeOperatorPoolWeightScoreDelta(999), 30);
  assert.equal(computeOperatorPoolWeightScoreDelta(-999), -30);
  // 60 -> ((10 / 50) * 30) = 6; 55 -> 3; 65 -> 9
  assert.equal(computeOperatorPoolWeightScoreDelta(60), 6);
  assert.equal(computeOperatorPoolWeightScoreDelta(55), 3);
  assert.equal(computeOperatorPoolWeightScoreDelta(65), 9);
  assert.equal(computeOperatorPoolWeightScoreDelta(51), 0.6);
});
