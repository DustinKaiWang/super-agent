import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { GoalEvent, SessionEvent } from '@super-agent/protocol';
import {
  appendGoalEventBounded,
  appendSessionEventBounded,
  appendStreamChunkBounded,
  deleteSessionsFromRecord,
  flushPendingDeltas,
  getNextAfterSeq,
  MAX_CACHED_SESSIONS,
  MAX_GOAL_EVENTS_IN_MEMORY,
  MAX_SESSION_EVENTS_IN_MEMORY,
  MAX_STREAM_CHARS,
  mergeIncrementalSessionEvents,
  mergeSessionEvents,
  selectEvictedSessionIds,
  STREAM_TRUNCATED_PREFIX,
  touchSessionAccess,
} from '../src/lib/session-events.ts';

function makeSessionEvent(seq: number, id = `ev-${seq}`, text = `msg-${seq}`): SessionEvent {
  return {
    id,
    sessionId: 'sess-1',
    seq,
    type: 'assistant_msg',
    payload: { text },
    usage: null,
    createdAt: '2026-12-29T00:00:00.000Z',
  };
}

function makeGoalEvent(seq: number, id = `gev-${seq}`): GoalEvent {
  return {
    id,
    goalId: 'goal-1',
    seq,
    kind: 'status_changed',
    actor: 'runner',
    summary: `goal event ${seq}`,
    createdAt: '2026-12-29T00:00:00.000Z',
  };
}

test('appendSessionEventBounded caps 2000 events at MAX_SESSION_EVENTS_IN_MEMORY keeping newest', () => {
  let list: SessionEvent[] = [];
  for (let seq = 1; seq <= 2000; seq += 1) {
    list = appendSessionEventBounded(list, makeSessionEvent(seq));
  }
  assert.equal(list.length, MAX_SESSION_EVENTS_IN_MEMORY);
  assert.equal(list[0].seq, 2000 - MAX_SESSION_EVENTS_IN_MEMORY + 1);
  assert.equal(list[list.length - 1].seq, 2000);

  // Duplicate tail event returns same reference without growing or reallocating.
  const sameRef = appendSessionEventBounded(list, makeSessionEvent(2000));
  assert.equal(sameRef, list);

  // Duplicate earlier event returns same reference.
  const sameDupRef = appendSessionEventBounded(list, makeSessionEvent(1800));
  assert.equal(sameDupRef, list);

  // Out-of-order event inserts in ascending order and keeps cap.
  const inserted = appendSessionEventBounded(
    [makeSessionEvent(1), makeSessionEvent(3), makeSessionEvent(5)],
    makeSessionEvent(4),
    4,
  );
  assert.deepEqual(
    inserted.map((e) => e.seq),
    [1, 3, 4, 5],
  );
});

test('mergeSessionEvents and mergeIncrementalSessionEvents stay bounded and ordered', () => {
  const fullSnapshot = Array.from({ length: 1200 }, (_, i) => makeSessionEvent(i + 1));
  const boundedFull = mergeSessionEvents([], fullSnapshot);
  assert.equal(boundedFull.length, MAX_SESSION_EVENTS_IN_MEMORY);
  assert.equal(boundedFull[0].seq, 1200 - MAX_SESSION_EVENTS_IN_MEMORY + 1);
  assert.equal(boundedFull[boundedFull.length - 1].seq, 1200);

  // Incremental fast-path preserves earlier cached events and appends newer batch.
  const existing = [makeSessionEvent(1), makeSessionEvent(2), makeSessionEvent(3)];
  const incoming = [makeSessionEvent(4), makeSessionEvent(5)];
  const mergedInc = mergeIncrementalSessionEvents(existing, incoming, 4);
  assert.deepEqual(
    mergedInc.map((e) => e.seq),
    [2, 3, 4, 5],
  );

  // Incremental fallback deduplicates overlapping seq/id and prefers incoming.
  const overlap = mergeIncrementalSessionEvents(
    [makeSessionEvent(1, 'e1', 'old-1'), makeSessionEvent(2, 'e2', 'old-2')],
    [makeSessionEvent(2, 'e2', 'new-2'), makeSessionEvent(3, 'e3', 'new-3')],
    10,
  );
  assert.deepEqual(
    overlap.map((e) => ({ seq: e.seq, text: (e.payload as { text?: string }).text })),
    [
      { seq: 1, text: 'old-1' },
      { seq: 2, text: 'new-2' },
      { seq: 3, text: 'new-3' },
    ],
  );
});

test('LRU eviction protects active sessions and evicts coldest sessions only', () => {
  let order: string[] = [];
  const total = MAX_CACHED_SESSIONS + 5;
  const cache: Record<string, number> = {};
  for (let i = 1; i <= total; i += 1) {
    const id = `s-${i}`;
    cache[id] = i;
    order = touchSessionAccess(order, id);
  }
  // Protect the very oldest two sessions (active chat + open Goal Runner).
  const protectedIds = new Set(['s-1', 's-2']);
  const evicted = selectEvictedSessionIds(Object.keys(cache), order, protectedIds, MAX_CACHED_SESSIONS);
  assert.equal(evicted.length, 5);
  assert.deepEqual(evicted, ['s-3', 's-4', 's-5', 's-6', 's-7']);
  assert.ok(!evicted.includes('s-1'));
  assert.ok(!evicted.includes('s-2'));

  const pruned = deleteSessionsFromRecord(cache, evicted);
  assert.equal(Object.keys(pruned).length, MAX_CACHED_SESSIONS);
  assert.ok('s-1' in pruned);
  assert.ok('s-2' in pruned);
  assert.ok(!('s-3' in pruned));

  // Deleting absent keys preserves object identity to avoid extra React renders.
  assert.equal(deleteSessionsFromRecord(pruned, ['does-not-exist']), pruned);
});

test('getNextAfterSeq returns highest finite positive seq or 0 when empty', () => {
  assert.equal(getNextAfterSeq(undefined), 0);
  assert.equal(getNextAfterSeq([]), 0);
  assert.equal(getNextAfterSeq([makeSessionEvent(0)]), 0);
  assert.equal(getNextAfterSeq([makeSessionEvent(1), makeSessionEvent(5), makeSessionEvent(12)]), 12);
  assert.equal(
    getNextAfterSeq([
      makeSessionEvent(3),
      { ...makeSessionEvent(99), seq: Number.NaN },
      makeSessionEvent(7),
    ]),
    7,
  );
});

test('appendGoalEventBounded deduplicates, keeps order, and enforces cap', () => {
  let list: GoalEvent[] = [];
  for (let seq = 1; seq <= MAX_GOAL_EVENTS_IN_MEMORY + 150; seq += 1) {
    list = appendGoalEventBounded(list, makeGoalEvent(seq));
  }
  assert.equal(list.length, MAX_GOAL_EVENTS_IN_MEMORY);
  assert.equal(list[0].seq, 151);
  assert.equal(list[list.length - 1].seq, MAX_GOAL_EVENTS_IN_MEMORY + 150);

  // Dedupe returns same reference.
  assert.equal(appendGoalEventBounded(list, makeGoalEvent(list[list.length - 1].seq)), list);

  // Out-of-order insertion keeps ascending seq order.
  const outOfOrder = appendGoalEventBounded(
    [makeGoalEvent(1), makeGoalEvent(3), makeGoalEvent(10)],
    makeGoalEvent(5),
    10,
  );
  assert.deepEqual(
    outOfOrder.map((e) => e.seq),
    [1, 3, 5, 10],
  );
});

test('appendStreamChunkBounded and flushPendingDeltas bound memory and respect clear-before-flush', () => {
  const chunkA = 'a'.repeat(MAX_STREAM_CHARS - 10);
  const chunkB = 'b'.repeat(500);
  const truncated = appendStreamChunkBounded(chunkA, chunkB, MAX_STREAM_CHARS);
  assert.equal(truncated.length, MAX_STREAM_CHARS);
  assert.ok(truncated.startsWith(STREAM_TRUNCATED_PREFIX));
  assert.ok(truncated.endsWith(chunkB));

  // Subsequent overflow does not accumulate duplicate prefixes.
  const truncatedAgain = appendStreamChunkBounded(truncated, 'c'.repeat(500), MAX_STREAM_CHARS);
  assert.equal(truncatedAgain.length, MAX_STREAM_CHARS);
  assert.ok(truncatedAgain.startsWith(STREAM_TRUNCATED_PREFIX));
  assert.equal(
    truncatedAgain.indexOf(STREAM_TRUNCATED_PREFIX, STREAM_TRUNCATED_PREFIX.length),
    -1,
  );

  // Batch flush merges multiple sessions and skips cleared sessions (race safety).
  const pending = new Map<string, string>();
  pending.set('s1', 'hello ');
  pending.set('s2', 'stale-after-finish');
  // Simulate session.event/assistant_msg clearing s2 before the timer fires.
  pending.delete('s2');
  pending.set('s1', (pending.get('s1') ?? '') + 'world');

  const prev = { s1: 'prefix:', s2: '' };
  const next = flushPendingDeltas(prev, pending, 100);
  assert.equal(next.s1, 'prefix:hello world');
  assert.equal(next.s2, '');

  // Empty pending map returns prev untouched.
  pending.clear();
  assert.equal(flushPendingDeltas(next, pending, 100), next);
});
