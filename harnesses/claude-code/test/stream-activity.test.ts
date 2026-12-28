import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_ACTIVITY_THROTTLE_MS,
  StreamActivityTracker,
} from '../src/stream-activity.js';

test('thinking_delta emits throttled activity events without flooding', () => {
  const tracker = new StreamActivityTracker({ throttleMs: 3_000 });

  assert.deepEqual(
    tracker.observeStreamEvent({ type: 'content_block_start', content_block: { type: 'thinking' } }, 1_000),
    { phase: 'thinking' },
  );
  // Rapid thinking deltas within throttle window are suppressed.
  assert.equal(
    tracker.observeStreamEvent({ type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'a' } }, 1_500),
    null,
  );
  assert.equal(
    tracker.observeStreamEvent({ type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'b' } }, 3_999),
    null,
  );
  // Once throttle interval elapses, another keepalive fires.
  assert.deepEqual(
    tracker.observeStreamEvent({ type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'c' } }, 4_000),
    { phase: 'thinking' },
  );
});

test('tool_use input_json_delta tracks tool name, throttles, and clears on stop', () => {
  const tracker = new StreamActivityTracker();

  assert.deepEqual(
    tracker.observeStreamEvent(
      { type: 'content_block_start', content_block: { type: 'tool_use', name: 'Write' } },
      0,
    ),
    { phase: 'tool_input', tool: 'Write' },
  );
  assert.equal(
    tracker.observeStreamEvent(
      { type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '{"file_path":' } },
      500,
    ),
    null,
  );
  assert.deepEqual(
    tracker.observeStreamEvent(
      { type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '"a.ts"}' } },
      DEFAULT_ACTIVITY_THROTTLE_MS,
    ),
    { phase: 'tool_input', tool: 'Write' },
  );
  assert.equal(tracker.observeStreamEvent({ type: 'content_block_stop' }, DEFAULT_ACTIVITY_THROTTLE_MS + 10), null);
  assert.deepEqual(
    tracker.observeStreamEvent(
      { type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '{}' } },
      DEFAULT_ACTIVITY_THROTTLE_MS + 20,
    ),
    { phase: 'tool_input' },
  );
});

test('message_start and message_delta emit activity while noteTextDelta suppresses duplicate streaming pulse', () => {
  const tracker = new StreamActivityTracker({ throttleMs: 3_000 });

  assert.deepEqual(tracker.observeStreamEvent({ type: 'message_start' }, 100), { phase: 'starting' });
  tracker.noteTextDelta(200);
  // Immediately following message_delta stays suppressed because text_delta already refreshed watchdog.
  assert.equal(tracker.observeStreamEvent({ type: 'message_delta' }, 500), null);
  assert.deepEqual(tracker.observeStreamEvent({ type: 'message_delta' }, 3_200), { phase: 'streaming' });
});
