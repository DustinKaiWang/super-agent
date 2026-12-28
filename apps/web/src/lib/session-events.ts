import type { SessionEvent } from '@super-agent/protocol';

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
 * Merge a freshly fetched session event snapshot with locally cached events
 * (for example, real-time WS events with a higher `seq` that arrived while the
 * HTTP request was in flight).
 *
 * - Never drops an existing snapshot if the incoming array is empty.
 * - Deduplicates by `id` and `seq` when preserving newer local events.
 * - Keeps events sorted by ascending `seq`.
 */
export function mergeSessionEvents(
  existing: SessionEvent[],
  incoming: SessionEvent[],
): SessionEvent[] {
  if (existing.length === 0) return incoming;
  if (incoming.length === 0) return existing;

  const byId = new Map<string, SessionEvent>();
  const seqSet = new Set<number>();
  let maxIncomingSeq = -Infinity;

  for (const ev of incoming) {
    byId.set(ev.id, ev);
    if (typeof ev.seq === 'number' && Number.isFinite(ev.seq)) {
      seqSet.add(ev.seq);
      if (ev.seq > maxIncomingSeq) maxIncomingSeq = ev.seq;
    }
  }

  let added = false;
  for (const ev of existing) {
    if (byId.has(ev.id)) continue;
    const hasSeq = typeof ev.seq === 'number' && Number.isFinite(ev.seq);
    if (hasSeq && seqSet.has(ev.seq)) continue;
    if (hasSeq && ev.seq > maxIncomingSeq) {
      byId.set(ev.id, ev);
      seqSet.add(ev.seq);
      added = true;
    }
  }

  if (!added) return incoming;
  return Array.from(byId.values()).sort((a, b) => a.seq - b.seq);
}
