import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { AgentSessionEventListener, CreateAgentSessionOptions } from '@mariozechner/pi-coding-agent';
import type { HarnessEvent } from '@super-agent/protocol';
import {
  ActiveSessionRegistry,
  handleCompactSession,
  handleRunTurn,
  type PiSessionLike,
} from '../src/session-runner.js';

function createTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sa-pi-test-'));
}

interface AssistantMessageOverrides {
  text?: string;
  content?: unknown[];
  stopReason?: string;
  output?: number;
}

function assistantMessage(overrides: AssistantMessageOverrides = {}) {
  const { text = 'done!', output = 8, ...rest } = overrides;
  return {
    role: 'assistant',
    content: rest.content ?? [{ type: 'text', text }],
    api: 'anthropic-messages',
    provider: 'super-agent',
    model: 'claude-sonnet-4-6',
    usage: {
      input: 10,
      output,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 10 + output,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: rest.stopReason ?? 'stop',
    timestamp: Date.now(),
  };
}

function createFakeSession(options: {
  sessionId: string;
  sessionFile?: string;
  onPrompt: (emit: (event: unknown) => void) => void | Promise<void>;
}): { session: PiSessionLike } {
  let listener: AgentSessionEventListener | undefined;
  const session: PiSessionLike = {
    sessionId: options.sessionId,
    sessionFile: options.sessionFile,
    subscribe: (fn) => {
      listener = fn;
      return () => {
        listener = undefined;
      };
    },
    prompt: async () => {
      await options.onPrompt((event) =>
        listener?.(event as Parameters<AgentSessionEventListener>[0]),
      );
    },
    abort: async () => {},
    compact: async () => ({ summary: '', firstKeptEntryId: '', tokensBefore: 0 }),
    dispose: () => {},
  };
  return { session };
}

describe('harnesses/pi session runner', () => {
  it('emits CONFIG_REQUIRED when apiKey is missing without creating a session', async () => {
    const events: HarnessEvent[] = [];
    let created = false;
    await handleRunTurn(
      {
        type: 'run_turn',
        reqId: 'r1',
        sessionId: 's1',
        model: 'claude-sonnet-4-6',
        cwd: os.tmpdir(),
        permissionLevel: 'read-only',
        prompt: 'hi',
      },
      (e) => events.push(e),
      {
        createSession: async () => {
          created = true;
          throw new Error('should not be called');
        },
      },
    );

    assert.equal(created, false);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.type, 'error');
    if (events[0]?.type === 'error') {
      assert.equal(events[0].code, 'CONFIG_REQUIRED');
    }
  });

  it('uses isolated agentDir, respects tool allowlist, and emits turn_completed', async () => {
    const tmpRoot = createTempDir();
    const events: HarnessEvent[] = [];
    let capturedOptions: CreateAgentSessionOptions | undefined;
    let listener: AgentSessionEventListener | undefined;

    try {
      const fakeSession: PiSessionLike = {
        sessionId: 'pi-sid-1',
        sessionFile: path.join(tmpRoot, 'super-agent-pi-sdk', 'sess-1', 'sessions', 'pi-sid-1.jsonl'),
        subscribe: (fn) => {
          listener = fn;
          return () => {
            listener = undefined;
          };
        },
        prompt: async () => {
          listener?.({
            type: 'message_end',
            message: {
              role: 'assistant',
              content: [{ type: 'text', text: 'done!' }],
              api: 'openai-completions',
              provider: 'super-agent',
              model: 'gpt-4o',
              usage: {
                input: 12,
                output: 8,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 20,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.001 },
              },
              stopReason: 'stop',
              timestamp: Date.now(),
            },
          });
        },
        abort: async () => {},
        compact: async () => ({ summary: '', firstKeptEntryId: '', tokensBefore: 0 }),
        dispose: () => {},
      };

      await handleRunTurn(
        {
          type: 'run_turn',
          reqId: 'r2',
          sessionId: 'sess-1',
          model: 'gpt-4o',
          cwd: tmpRoot,
          permissionLevel: 'read-only',
          reasoningEffort: 'max',
          systemPrompt: 'Custom system prompt',
          systemAppend: 'Appended instructions',
          provider: {
            protocol: 'openai-chat',
            baseUrl: 'https://relay.example.com/v1',
            apiKey: 'fake-key',
          },
          prompt: 'inspect repo',
        },
        (e) => events.push(e),
        {
          tmpRoot,
          createSession: async (opts) => {
            capturedOptions = opts;
            return { session: fakeSession };
          },
        },
      );

      assert.ok(capturedOptions);
      assert.equal(
        capturedOptions.agentDir,
        path.join(tmpRoot, 'super-agent-pi-sdk', 'sess-1'),
      );
      assert.deepEqual(capturedOptions.tools, ['read', 'grep', 'find', 'ls']);
      assert.equal(capturedOptions.thinkingLevel, 'xhigh');
      assert.equal(capturedOptions.model?.api, 'openai-completions');
      assert.equal(capturedOptions.resourceLoader?.getSystemPrompt(), 'Custom system prompt');
      assert.deepEqual(capturedOptions.resourceLoader?.getAppendSystemPrompt(), [
        'Appended instructions',
      ]);

      const completed = events.find((e) => e.type === 'turn_completed');
      assert.ok(completed && completed.type === 'turn_completed');
      assert.equal(completed.text, 'done!');
      assert.equal(completed.providerSessionId, fakeSession.sessionFile);
      assert.equal(completed.usage.inputTokens, 12);
      assert.equal(completed.usage.outputTokens, 8);
      assert.equal(completed.contextTokens, 20);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('emits CANCELLED and never turn_completed when cancelled', async () => {
    const tmpRoot = createTempDir();
    const events: HarnessEvent[] = [];
    const registry = new ActiveSessionRegistry();
    let abortedCalled = false;

    try {
      const fakeSession: PiSessionLike = {
        sessionId: 'pi-sid-cancel',
        sessionFile: undefined,
        subscribe: () => () => {},
        prompt: async () => {
          await registry.cancel('sess-cancel');
        },
        abort: async () => {
          abortedCalled = true;
        },
        compact: async () => ({ summary: '', firstKeptEntryId: '', tokensBefore: 0 }),
        dispose: () => {},
      };

      await handleRunTurn(
        {
          type: 'run_turn',
          reqId: 'r3',
          sessionId: 'sess-cancel',
          model: 'claude-sonnet-4-6',
          cwd: tmpRoot,
          permissionLevel: 'workspace-auto',
          provider: {
            protocol: 'anthropic',
            apiKey: 'fake-key',
          },
          prompt: 'long task',
        },
        (e) => events.push(e),
        {
          tmpRoot,
          registry,
          createSession: async () => ({ session: fakeSession }),
        },
      );

      assert.equal(abortedCalled, true);
      assert.equal(
        events.some((e) => e.type === 'turn_completed'),
        false,
      );
      const errEvent = events.find((e) => e.type === 'error');
      assert.ok(errEvent && errEvent.type === 'error');
      assert.equal(errEvent.code, 'CANCELLED');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('emits OUTPUT_TRUNCATED and never turn_completed when the final message hit stopReason=length', async () => {
    const tmpRoot = createTempDir();
    const events: HarnessEvent[] = [];

    try {
      const { session: fakeSession } = createFakeSession({
        sessionId: 'pi-sid-length',
        // Thinking consumed the whole maxTokens budget: no tool call, no visible text.
        onPrompt: (emit) => {
          emit({
            type: 'message_end',
            message: assistantMessage({
              content: [{ type: 'thinking', thinking: 'long reasoning...' }],
              stopReason: 'length',
              output: 64_000,
            }),
          });
        },
      });

      await handleRunTurn(
        {
          type: 'run_turn',
          reqId: 'r4',
          sessionId: 'sess-length',
          model: 'claude-sonnet-4-6',
          cwd: tmpRoot,
          permissionLevel: 'workspace-auto',
          provider: { protocol: 'anthropic', apiKey: 'fake-key' },
          prompt: 'hard task',
        },
        (e) => events.push(e),
        { tmpRoot, createSession: async () => ({ session: fakeSession }) },
      );

      assert.equal(
        events.some((e) => e.type === 'turn_completed'),
        false,
      );
      const errEvent = events.find((e) => e.type === 'error');
      assert.ok(errEvent && errEvent.type === 'error');
      assert.equal(errEvent.code, 'OUTPUT_TRUNCATED');
      assert.match(errEvent.message, /stopReason=length/);
      assert.match(errEvent.message, /maxTokens=64000/);
      assert.match(errEvent.message, /outputTokens=64000/);
      assert.match(errEvent.message, /toolCalls=0/);
      assert.match(errEvent.message, /visibleText=false/);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('still completes when only an intermediate message was truncated and the final one stopped', async () => {
    const tmpRoot = createTempDir();
    const events: HarnessEvent[] = [];

    try {
      const { session: fakeSession } = createFakeSession({
        sessionId: 'pi-sid-recovered',
        onPrompt: (emit) => {
          emit({
            type: 'message_end',
            message: assistantMessage({
              content: [{ type: 'toolCall', id: 'c1', name: 'read', arguments: {} }],
              stopReason: 'length',
              output: 64_000,
            }),
          });
          emit({ type: 'tool_execution_start', toolCallId: 'c1', toolName: 'read', args: {} });
          emit({
            type: 'tool_execution_end',
            toolCallId: 'c1',
            toolName: 'read',
            result: { content: [{ type: 'text', text: 'file' }] },
            isError: false,
          });
          emit({ type: 'message_end', message: assistantMessage({ text: 'all done' }) });
        },
      });

      await handleRunTurn(
        {
          type: 'run_turn',
          reqId: 'r5',
          sessionId: 'sess-recovered',
          model: 'claude-sonnet-4-6',
          cwd: tmpRoot,
          permissionLevel: 'workspace-auto',
          provider: { protocol: 'anthropic', apiKey: 'fake-key' },
          prompt: 'hard task',
        },
        (e) => events.push(e),
        { tmpRoot, createSession: async () => ({ session: fakeSession }) },
      );

      assert.equal(
        events.some((e) => e.type === 'error'),
        false,
      );
      const completed = events.find((e) => e.type === 'turn_completed');
      assert.ok(completed && completed.type === 'turn_completed');
      assert.equal(completed.text, 'all done');
      assert.equal(completed.usage.outputTokens, 64_008);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('recovers the final stopReason from agent_end when message_end was missed', async () => {
    const tmpRoot = createTempDir();
    const events: HarnessEvent[] = [];

    try {
      const truncated = assistantMessage({
        content: [{ type: 'thinking', thinking: 'long reasoning...' }],
        stopReason: 'length',
        output: 64_000,
      });
      const { session: fakeSession } = createFakeSession({
        sessionId: 'pi-sid-agent-end',
        onPrompt: (emit) => {
          emit({ type: 'agent_end', messages: [truncated] });
        },
      });

      await handleRunTurn(
        {
          type: 'run_turn',
          reqId: 'r6',
          sessionId: 'sess-agent-end',
          model: 'claude-sonnet-4-6',
          cwd: tmpRoot,
          permissionLevel: 'workspace-auto',
          provider: { protocol: 'anthropic', apiKey: 'fake-key' },
          prompt: 'hard task',
        },
        (e) => events.push(e),
        { tmpRoot, createSession: async () => ({ session: fakeSession }) },
      );

      assert.equal(
        events.some((e) => e.type === 'turn_completed'),
        false,
      );
      const errEvent = events.find((e) => e.type === 'error');
      assert.ok(errEvent && errEvent.type === 'error');
      assert.equal(errEvent.code, 'OUTPUT_TRUNCATED');
      assert.match(errEvent.message, /stopReason=length/);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('compacts session and emits compacted event', async () => {
    const tmpRoot = createTempDir();
    const events: HarnessEvent[] = [];
    let compactArg: string | undefined;

    try {
      const fakeSession: PiSessionLike = {
        sessionId: 'pi-sid-compact',
        sessionFile: path.join(tmpRoot, 's.jsonl'),
        subscribe: () => () => {},
        prompt: async () => {},
        abort: async () => {},
        compact: async (instructions) => {
          compactArg = instructions;
          return {
            summary: 'Compact summary',
            firstKeptEntryId: 'entry-1',
            tokensBefore: 4200,
          };
        },
        dispose: () => {},
      };

      await handleCompactSession(
        {
          type: 'compact_session',
          reqId: 'rc1',
          sessionId: 'sess-c1',
          providerSessionId: 'pi-sid-compact',
          model: 'claude-sonnet-4-6',
          cwd: tmpRoot,
          permissionLevel: 'workspace-auto',
          provider: {
            protocol: 'anthropic',
            apiKey: 'fake-key',
          },
          customInstructions: 'keep decisions',
        },
        (e) => events.push(e),
        {
          tmpRoot,
          createSession: async () => ({ session: fakeSession }),
        },
      );

      assert.equal(compactArg, 'keep decisions');
      const compacted = events.find((e) => e.type === 'compacted');
      assert.ok(compacted && compacted.type === 'compacted');
      assert.equal(compacted.preTokens, 4200);
      assert.equal(compacted.summary, 'Compact summary');
      assert.equal(compacted.trigger, 'manual');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
