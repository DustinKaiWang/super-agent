import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import type { SessionEvent } from '@super-agent/protocol';
import { hasVisibleStreamingText, mergeSessionEvents } from '../src/lib/session-events.ts';

function readCss(relPath: string): string {
  return readFileSync(fileURLToPath(new URL(relPath, import.meta.url)), 'utf8');
}

function makeEvent(seq: number, id = `ev-${seq}`, text = `msg-${seq}`): SessionEvent {
  return {
    id,
    sessionId: 'sess-1',
    seq,
    type: 'assistant_msg',
    payload: { text },
    usage: null,
    createdAt: `2026-12-28T00:00:0${seq % 10}Z`,
  };
}

test('.chat-scroll never uses CSS mask-image (prevents Electron GPU blackout)', () => {
  const css = readCss('../src/styles/chat.css');
  // Match every `.chat-scroll { ... }` block (there are two in chat.css).
  const blocks = [...css.matchAll(/\.chat-scroll\s*\{([^}]*)\}/g)];
  assert.ok(blocks.length >= 1, 'expected at least one .chat-scroll rule');
  for (const [, body] of blocks) {
    assert.doesNotMatch(body, /(?:-webkit-)?mask-image\s*:/i);
  }
});

test('hasVisibleStreamingText rejects empty and whitespace-only chunks', () => {
  assert.equal(hasVisibleStreamingText(''), false);
  assert.equal(hasVisibleStreamingText(' '), false);
  assert.equal(hasVisibleStreamingText('\n\t  \r\n'), false);
  assert.equal(hasVisibleStreamingText('hello'), true);
  assert.equal(hasVisibleStreamingText('\npartial'), true);
});

test('mergeSessionEvents preserves newer real-time WS events and deduplicates by id/seq', () => {
  const ev1 = makeEvent(1, 'e1');
  const ev2 = makeEvent(2, 'e2');
  const ev3 = makeEvent(3, 'e3');
  const ev4 = makeEvent(4, 'e4');

  // Local cache already received seq 3 & 4 via WS while full fetch only had seq 1..2.
  const merged = mergeSessionEvents([ev1, ev2, ev3, ev4], [ev1, ev2]);
  assert.deepEqual(
    merged.map((e) => e.seq),
    [1, 2, 3, 4],
  );

  // Incoming snapshot with duplicate id/seq replaces without duplication.
  const ev2Updated = makeEvent(2, 'e2', 'updated');
  const deduped = mergeSessionEvents([ev2, ev3], [ev1, ev2Updated]);
  assert.deepEqual(
    deduped.map((e) => ({ seq: e.seq, text: (e.payload as { text?: string }).text })),
    [
      { seq: 1, text: 'msg-1' },
      { seq: 2, text: 'updated' },
      { seq: 3, text: 'msg-3' },
    ],
  );

  // Empty incoming response does not wipe an already loaded timeline.
  assert.deepEqual(mergeSessionEvents([ev1, ev2], []), [ev1, ev2]);
  // Empty local cache accepts incoming snapshot as-is.
  assert.deepEqual(mergeSessionEvents([], [ev1, ev2]), [ev1, ev2]);
});
