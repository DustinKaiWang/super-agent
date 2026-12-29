import type { GoalEvent, SessionEvent } from '@super-agent/protocol';

/** Maximum number of events retained in memory per session. */
export const MAX_SESSION_EVENTS_IN_MEMORY = 600;

/** Maximum number of cold (non-protected) sessions retained in memory caches. */
export const MAX_CACHED_SESSIONS = 16;

/** Maximum number of events retained in memory per goal. */
export const MAX_GOAL_EVENTS_IN_MEMORY = 300;

/** Maximum character length retained in memory for a single session's streaming tail. */
export const MAX_STREAM_CHARS = 200_000;

/** Prefix prepended when a session's streaming buffer exceeds `MAX_STREAM_CHARS`. */
export const STREAM_TRUNCATED_PREFIX = '…[earlier streaming output truncated]\n';

function isFiniteSeq(seq: unknown): seq is number {
  return typeof seq === 'number' && Number.isFinite(seq);
}

function capTail<T>(items: T[], max: number): T[] {
  if (max <= 0) return [];
  return items.length > max ? items.slice(items.length - max) : items;
}

/**
 * Return true only when `streamingText` contains non-whitespace characters.
 *
 * Pure whitespace chunks (e.g. `"\n"` or `" "`) must not suppress the thinking
 * indicator or render a blank row containing only `.stream-cursor`.
 */
export function hasVisibleStreamingText(streamingText: string): boolean {
  return streamingText.trim().length > 0;
}

/**
 * Compute the incremental `afterSeq` cursor for fetching only newer events
 * from the server. Returns `0` when the local cache is empty or has no
 * positive finite sequence number.
 */
export function getNextAfterSeq(events: readonly SessionEvent[] | undefined): number {
  if (!events || events.length === 0) return 0;
  let maxSeq = 0;
  for (let i = 0; i < events.length; i += 1) {
    const seq = events[i].seq;
    if (isFiniteSeq(seq) && seq > maxSeq) maxSeq = seq;
  }
  return maxSeq;
}

/**
 * Append a single real-time event to a session's bounded, ascending-`seq` cache.
 *
 * Uses an O(1) fast-path when the new event's `seq` is strictly greater than
 * the last cached event's `seq`, avoiding full scans and O(n log n) sorts.
 */
export function appendSessionEventBounded(
  existing: SessionEvent[],
  event: SessionEvent,
  max: number = MAX_SESSION_EVENTS_IN_MEMORY,
): SessionEvent[] {
  if (max <= 0) return [];
  if (existing.length === 0) return [event];

  const last = existing[existing.length - 1];
  if (event.id === last.id) return existing;

  if (isFiniteSeq(event.seq) && isFiniteSeq(last.seq) && event.seq > last.seq) {
    if (existing.length < max) {
      return [...existing, event];
    }
    return [...existing.slice(existing.length - max + 1), event];
  }

  // Fallback for duplicate or out-of-order events.
  if (existing.some((e) => e.id === event.id)) return existing;

  if (!isFiniteSeq(event.seq)) {
    return capTail([...existing, event], max);
  }

  let insertIdx = existing.length;
  for (let i = existing.length - 1; i >= 0; i -= 1) {
    const curSeq = existing[i].seq;
    if (isFiniteSeq(curSeq) && curSeq <= event.seq) {
      insertIdx = i + 1;
      break;
    }
    if (i === 0) insertIdx = 0;
  }

  const next = existing.slice();
  next.splice(insertIdx, 0, event);
  return capTail(next, max);
}

/**
 * Merge an incremental (`afterSeq > 0`) event batch into the locally cached
 * session timeline while preserving earlier cached events, deduplicating by
 * `id`/`seq`, keeping ascending `seq` order, and enforcing the memory bound.
 */
export function mergeIncrementalSessionEvents(
  existing: SessionEvent[],
  incoming: SessionEvent[],
  max: number = MAX_SESSION_EVENTS_IN_MEMORY,
): SessionEvent[] {
  if (max <= 0) return [];
  if (incoming.length === 0) return capTail(existing, max);
  if (existing.length === 0) return capTail(incoming, max);

  const lastExisting = existing[existing.length - 1];
  const firstIncoming = incoming[0];
  if (isFiniteSeq(lastExisting.seq) && isFiniteSeq(firstIncoming.seq) && firstIncoming.seq > lastExisting.seq) {
    let ascending = true;
    for (let i = 1; i < incoming.length; i += 1) {
      if (!isFiniteSeq(incoming[i].seq) || incoming[i].seq <= incoming[i - 1].seq) {
        ascending = false;
        break;
      }
    }
    if (ascending) {
      const total = existing.length + incoming.length;
      if (total <= max) return [...existing, ...incoming];
      if (incoming.length >= max) return incoming.slice(incoming.length - max);
      const keepFromExisting = max - incoming.length;
      return [...existing.slice(existing.length - keepFromExisting), ...incoming];
    }
  }

  const byId = new Map<string, SessionEvent>();
  const idBySeq = new Map<number, string>();

  for (const ev of existing) {
    byId.set(ev.id, ev);
    if (isFiniteSeq(ev.seq)) idBySeq.set(ev.seq, ev.id);
  }

  for (const ev of incoming) {
    if (isFiniteSeq(ev.seq)) {
      const prevIdForSeq = idBySeq.get(ev.seq);
      if (prevIdForSeq && prevIdForSeq !== ev.id) {
        byId.delete(prevIdForSeq);
      }
      idBySeq.set(ev.seq, ev.id);
    }
    byId.set(ev.id, ev);
  }

  const merged = Array.from(byId.values()).sort((a, b) => a.seq - b.seq);
  return capTail(merged, max);
}

/**
 * Merge a freshly fetched session event snapshot with locally cached events
 * (for example, real-time WS events with a higher `seq` that arrived while the
 * HTTP request was in flight).
 *
 * - Never drops an existing snapshot if the incoming array is empty.
 * - Deduplicates by `id` and `seq` when preserving newer local events.
 * - Keeps events sorted by ascending `seq`.
 * - Caps the returned timeline to the latest `max` events.
 */
export function mergeSessionEvents(
  existing: SessionEvent[],
  incoming: SessionEvent[],
  max: number = MAX_SESSION_EVENTS_IN_MEMORY,
): SessionEvent[] {
  if (max <= 0) return [];
  if (existing.length === 0) return capTail(incoming, max);
  if (incoming.length === 0) return capTail(existing, max);

  const byId = new Map<string, SessionEvent>();
  const seqSet = new Set<number>();
  let maxIncomingSeq = -Infinity;

  for (const ev of incoming) {
    byId.set(ev.id, ev);
    if (isFiniteSeq(ev.seq)) {
      seqSet.add(ev.seq);
      if (ev.seq > maxIncomingSeq) maxIncomingSeq = ev.seq;
    }
  }

  let added = false;
  for (const ev of existing) {
    if (byId.has(ev.id)) continue;
    const hasSeq = isFiniteSeq(ev.seq);
    if (hasSeq && seqSet.has(ev.seq)) continue;
    if (hasSeq && ev.seq > maxIncomingSeq) {
      byId.set(ev.id, ev);
      seqSet.add(ev.seq);
      added = true;
    }
  }

  if (!added) return capTail(incoming, max);
  const sorted = Array.from(byId.values()).sort((a, b) => a.seq - b.seq);
  return capTail(sorted, max);
}

/**
 * Append a single Goal event to a goal's bounded, ascending-`seq` cache.
 *
 * Uses an O(1) tail fast-path when `event.seq > last.seq` and falls back to
 * duplicate check + localized sorted insertion only for out-of-order events.
 */
export function appendGoalEventBounded(
  existing: GoalEvent[],
  event: GoalEvent,
  max: number = MAX_GOAL_EVENTS_IN_MEMORY,
): GoalEvent[] {
  if (max <= 0) return [];
  if (existing.length === 0) return [event];

  const last = existing[existing.length - 1];
  if (event.id === last.id) return existing;

  if (isFiniteSeq(event.seq) && isFiniteSeq(last.seq) && event.seq > last.seq) {
    if (existing.length < max) {
      return [...existing, event];
    }
    return [...existing.slice(existing.length - max + 1), event];
  }

  if (existing.some((e) => e.id === event.id)) return existing;

  if (!isFiniteSeq(event.seq)) {
    return capTail([...existing, event], max);
  }

  let insertIdx = existing.length;
  for (let i = existing.length - 1; i >= 0; i -= 1) {
    const curSeq = existing[i].seq;
    if (isFiniteSeq(curSeq) && curSeq <= event.seq) {
      insertIdx = i + 1;
      break;
    }
    if (i === 0) insertIdx = 0;
  }

  const next = existing.slice();
  next.splice(insertIdx, 0, event);
  return capTail(next, max);
}

/**
 * Append a streaming text chunk while keeping total length bounded to
 * `maxChars`. When truncated, keeps the newest tail with a short prefix.
 */
export function appendStreamChunkBounded(
  current: string,
  chunk: string,
  maxChars: number = MAX_STREAM_CHARS,
): string {
  if (maxChars <= 0) return '';
  if (!chunk) {
    if (current.length <= maxChars) return current;
    if (maxChars <= STREAM_TRUNCATED_PREFIX.length) return current.slice(-maxChars);
    return STREAM_TRUNCATED_PREFIX + current.slice(-(maxChars - STREAM_TRUNCATED_PREFIX.length));
  }

  const combined = current + chunk;
  if (combined.length <= maxChars) return combined;
  if (maxChars <= STREAM_TRUNCATED_PREFIX.length) return combined.slice(-maxChars);
  const tailBudget = maxChars - STREAM_TRUNCATED_PREFIX.length;
  return STREAM_TRUNCATED_PREFIX + combined.slice(-tailBudget);
}

/**
 * Apply a batch of buffered per-session streaming delta chunks in one immutable
 * state update. Returns `prev` untouched when `pending` is empty.
 */
export function flushPendingDeltas(
  prev: Record<string, string>,
  pending: ReadonlyMap<string, string>,
  maxChars: number = MAX_STREAM_CHARS,
): Record<string, string> {
  if (pending.size === 0) return prev;
  let next: Record<string, string> | null = null;
  for (const [sid, chunk] of pending) {
    if (!chunk) continue;
    const current = prev[sid] ?? '';
    const updated = appendStreamChunkBounded(current, chunk, maxChars);
    if (updated !== current) {
      if (!next) next = { ...prev };
      next[sid] = updated;
    }
  }
  return next ?? prev;
}

/**
 * Move `sessionId` to the end (most recently used) of an LRU access list.
 */
export function touchSessionAccess(accessOrder: string[], sessionId: string): string[] {
  const idx = accessOrder.indexOf(sessionId);
  if (idx === accessOrder.length - 1 && idx >= 0) return accessOrder;
  const next = idx >= 0 ? accessOrder.slice(0, idx).concat(accessOrder.slice(idx + 1)) : accessOrder.slice();
  next.push(sessionId);
  return next;
}

/**
 * Select the coldest non-protected session IDs to evict so the number of
 * cached sessions stays within `maxSessions`. Protected IDs are never evicted.
 */
export function selectEvictedSessionIds(
  cachedKeys: Iterable<string>,
  accessOrder: readonly string[],
  protectedIds: ReadonlySet<string>,
  maxSessions: number = MAX_CACHED_SESSIONS,
): string[] {
  const keySet = new Set(cachedKeys);
  if (keySet.size <= maxSessions) return [];

  let overflow = keySet.size - maxSessions;
  const evicted: string[] = [];
  const seen = new Set<string>();

  // Evict least-recently-used keys tracked in `accessOrder` first.
  for (const id of accessOrder) {
    if (overflow <= 0) break;
    seen.add(id);
    if (!keySet.has(id) || protectedIds.has(id)) continue;
    evicted.push(id);
    overflow -= 1;
  }

  // Fallback for any cached keys not yet recorded in `accessOrder`.
  if (overflow > 0) {
    for (const id of keySet) {
      if (overflow <= 0) break;
      if (seen.has(id) || protectedIds.has(id)) continue;
      evicted.push(id);
      overflow -= 1;
    }
  }

  return evicted;
}

/**
 * Delete a list of session IDs from a cache record, returning `prev` unchanged
 * if none of the keys were present (prevents unnecessary React re-renders).
 */
export function deleteSessionsFromRecord<T>(
  prev: Record<string, T>,
  idsToDelete: readonly string[],
): Record<string, T> {
  if (idsToDelete.length === 0) return prev;
  let next: Record<string, T> | null = null;
  for (const id of idsToDelete) {
    if (id in prev) {
      if (!next) next = { ...prev };
      delete next[id];
    }
  }
  return next ?? prev;
}
