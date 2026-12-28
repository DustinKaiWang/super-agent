import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CompactionLoopGuard } from '../src/compaction-guard.ts';

test('短时间连续 3 次无写入压缩触发熔断', () => {
  const guard = new CompactionLoopGuard();
  const t0 = 1_000_000;
  assert.equal(guard.recordCompaction(t0).tripped, false);
  guard.recordToolUse('Read');
  guard.recordToolUse('Grep');
  assert.equal(guard.recordCompaction(t0 + 20_000).tripped, false);
  guard.recordToolUse('Read');
  const result = guard.recordCompaction(t0 + 40_000);
  assert.equal(result.tripped, true);
  assert.equal(result.compactionCount, 3);
  assert.match(result.message, /\[COMPACTION_LOOP\]/);
  assert.match(result.message, /3 次/);
});

test('短时间连续 3 次低工具调用（≤6 次）压缩触发熔断', () => {
  const guard = new CompactionLoopGuard();
  const t0 = 2_000_000;
  assert.equal(guard.recordCompaction(t0).tripped, false);
  // Interval 1: has a write but only 3 tools.
  guard.recordToolUse('Write');
  guard.recordToolUse('Read');
  guard.recordToolUse('Read');
  assert.equal(guard.recordCompaction(t0 + 60_000).tripped, false);
  // Interval 2: has a write but only 6 tools.
  guard.recordToolUse('Edit');
  for (let i = 0; i < 5; i += 1) guard.recordToolUse('Read');
  const result = guard.recordCompaction(t0 + 120_000);
  assert.equal(result.tripped, true);
  assert.equal(result.compactionCount, 3);
  assert.match(result.message, /\[COMPACTION_LOOP\]/);
});

test('正常会话间隔充分（多工具调用 + 有写入）不误触发', () => {
  const guard = new CompactionLoopGuard();
  const t0 = 3_000_000;
  for (let c = 0; c < 4; c += 1) {
    guard.recordToolUse('Write');
    guard.recordToolUse('Edit');
    for (let i = 0; i < 10; i += 1) guard.recordToolUse('Read');
    const result = guard.recordCompaction(t0 + c * 120_000);
    assert.equal(result.tripped, false, `compaction ${c + 1} should not trip`);
  }
});

test('窗口外历史压缩不计入滑动窗口', () => {
  const guard = new CompactionLoopGuard({ windowMs: 10 * 60 * 1000 });
  const t0 = 4_000_000;
  guard.recordCompaction(t0);
  guard.recordCompaction(t0 + 100_000);
  // Third compaction 30 minutes later: only two compactions inside window.
  guard.recordToolUse('Read');
  const result = guard.recordCompaction(t0 + 30 * 60 * 1000);
  assert.equal(result.tripped, false);
  assert.equal(result.compactionCount, 1);
});
