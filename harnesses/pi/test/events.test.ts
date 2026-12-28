import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AgentSessionEvent } from '@mariozechner/pi-coding-agent';
import type { HarnessEvent } from '@super-agent/protocol';
import { ActivityTracker, createTurnEventMapper, PiUsageAccumulator } from '../src/events.js';

type MessageUpdateEvent = Extract<AgentSessionEvent, { type: 'message_update' }>;
type AssistantMessage = Extract<
  MessageUpdateEvent['assistantMessageEvent'],
  { partial: unknown }
>['partial'];

function makeAssistantMessage(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text: 'hello' }],
    api: 'anthropic-messages',
    provider: 'super-agent',
    model: 'claude-sonnet-4-6',
    usage: {
      input: 100,
      output: 40,
      cacheRead: 20,
      cacheWrite: 10,
      totalTokens: 170,
      cost: {
        input: 0.001,
        output: 0.002,
        cacheRead: 0.0001,
        cacheWrite: 0.0002,
        total: 0.0033,
      },
    },
    stopReason: 'stop',
    timestamp: 1,
    ...overrides,
  };
}

describe('harnesses/pi events and usage', () => {
  it('throttles repeated activity events in the same phase within 3s', () => {
    const tracker = new ActivityTracker({ throttleMs: 3_000 });
    assert.deepEqual(tracker.observe('thinking', undefined, 1_000), { phase: 'thinking' });
    assert.equal(tracker.observe('thinking', undefined, 2_500), null);
    assert.deepEqual(tracker.observe('thinking', undefined, 4_000), { phase: 'thinking' });
    // Phase change emits immediately
    assert.deepEqual(tracker.observe('tool_input', 'read', 4_100), {
      phase: 'tool_input',
      tool: 'read',
    });
    // text delta resets phase to streaming so adjacent thinking/streaming is suppressed
    tracker.noteTextDelta(4_200);
    assert.equal(tracker.observe('streaming', undefined, 5_000), null);
  });

  it('accumulates non-overlapping usage and tracks last-request contextTokens', () => {
    const acc = new PiUsageAccumulator();
    acc.record({
      input: 100,
      output: 20,
      cacheRead: 30,
      cacheWrite: 5,
      totalTokens: 155,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
    });
    acc.record({
      input: 200,
      output: 50,
      cacheRead: 70,
      cacheWrite: 15,
      totalTokens: 335,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.025 },
    });

    const snap = acc.snapshot();
    assert.deepEqual(snap.usage, {
      inputTokens: 300,
      outputTokens: 70,
      cacheReadTokens: 100,
      cacheCreationTokens: 20,
      inputIncludesCache: false,
      costUsd: 0.035,
    });
    assert.equal(snap.contextTokens, 335);
    assert.equal(snap.contextTokensScope, 'last-request');
  });

  it('maps Pi AgentSessionEvents to HarnessEvents cleanly', () => {
    const events: HarnessEvent[] = [];
    let clock = 1_000;
    const mapper = createTurnEventMapper({
      sessionId: 's1',
      emit: (e) => events.push(e),
      now: () => clock,
    });

    const partial = makeAssistantMessage();
    mapper.handleEvent({ type: 'message_start', message: partial });
    clock += 100;
    mapper.handleEvent({
      type: 'message_update',
      message: partial,
      assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'hmm', partial },
    });
    clock += 500;
    // throttled second thinking_delta
    mapper.handleEvent({
      type: 'message_update',
      message: partial,
      assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'more', partial },
    });
    clock += 100;
    mapper.handleEvent({
      type: 'message_update',
      message: partial,
      assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: 'Hello ', partial },
    });
    mapper.handleEvent({
      type: 'message_update',
      message: partial,
      assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: 'world', partial },
    });
    mapper.handleEvent({
      type: 'tool_execution_start',
      toolCallId: 'c1',
      toolName: 'read',
      args: { path: 'README.md' },
    });
    mapper.handleEvent({
      type: 'tool_execution_end',
      toolCallId: 'c1',
      toolName: 'read',
      result: { content: [{ type: 'text', text: 'file contents' }] },
      isError: false,
    });
    mapper.handleEvent({ type: 'message_end', message: partial });

    assert.equal(events.filter((e) => e.type === 'activity').length, 2);
    assert.deepEqual(
      events.filter((e) => e.type === 'assistant_delta').map((e) => (e.type === 'assistant_delta' ? e.text : '')),
      ['Hello ', 'world'],
    );
    const toolCall = events.find((e) => e.type === 'tool_call');
    assert.ok(toolCall && toolCall.type === 'tool_call');
    assert.equal(toolCall.tool, 'read');
    const toolResult = events.find((e) => e.type === 'tool_result');
    assert.ok(toolResult && toolResult.type === 'tool_result');
    assert.equal(toolResult.output, 'file contents');
    assert.equal(toolResult.isError, false);

    const snap = mapper.getSnapshot();
    assert.equal(snap.text, 'Hello world');
    assert.equal(snap.usage.inputTokens, 100);
    assert.equal(snap.usage.outputTokens, 40);
    assert.equal(snap.usage.cacheReadTokens, 20);
    assert.equal(snap.usage.cacheCreationTokens, 10);
    assert.equal(snap.contextTokens, 170);
  });
});
