import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { formatDuration } from '../src/lib/duration.ts';

describe('formatDuration', () => {
  it('shows sub-minute durations in seconds', () => {
    assert.equal(formatDuration(0), '0s');
    assert.equal(formatDuration(4), '4s');
    assert.equal(formatDuration(59), '59s');
  });

  it('switches to minutes + seconds at 60s', () => {
    assert.equal(formatDuration(60), '1m 0s');
    assert.equal(formatDuration(73), '1m 13s');
    assert.equal(formatDuration(3599), '59m 59s');
  });

  it('clamps negative and fractional input', () => {
    assert.equal(formatDuration(-5), '0s');
    assert.equal(formatDuration(4.9), '4s');
  });
});
