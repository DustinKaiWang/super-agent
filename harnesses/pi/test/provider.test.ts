import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  buildIsolatedAgentDir,
  buildIsolatedSessionDir,
  buildPiModel,
  DEFAULT_MAX_TOKENS,
  mapReasoningEffortToThinkingLevel,
  normalizeProtocol,
  parseCustomHeaders,
  validateApiKey,
} from '../src/provider.js';
import { toolsForPermissionLevel } from '../src/tools.js';

describe('harnesses/pi provider helpers', () => {
  it('defaults maxTokens to 64_000 so thinking + output fit in one response', () => {
    assert.equal(DEFAULT_MAX_TOKENS, 64_000);
    for (const protocol of ['anthropic', 'openai-chat', 'openai-responses'] as const) {
      const model = buildPiModel({
        model: 'claude-sonnet-4-6',
        provider: { protocol, apiKey: 'test-key' },
      });
      assert.equal(model.maxTokens, 64_000);
    }
  });

  it('constructs Model objects for all three supported protocols', () => {
    const anthropic = buildPiModel({
      model: 'claude-sonnet-4-6',
      provider: {
        protocol: 'anthropic',
        baseUrl: 'https://relay.example.com/anthropic/',
        apiKey: 'test-key',
      },
    });
    assert.equal(anthropic.api, 'anthropic-messages');
    assert.equal(anthropic.baseUrl, 'https://relay.example.com/anthropic');
    assert.equal(anthropic.id, 'claude-sonnet-4-6');

    const chat = buildPiModel({
      model: 'gpt-4o',
      provider: {
        protocol: 'openai-chat',
        baseUrl: 'https://relay.example.com/v1/',
        apiKey: 'test-key',
      },
    });
    assert.equal(chat.api, 'openai-completions');
    assert.equal(chat.baseUrl, 'https://relay.example.com/v1');

    const responses = buildPiModel({
      model: 'gpt-4.1',
      provider: {
        protocol: 'openai-responses',
        apiKey: 'test-key',
      },
    });
    assert.equal(responses.api, 'openai-responses');
    assert.equal(responses.baseUrl, 'https://api.openai.com/v1');
  });

  it('infers protocol from baseUrl when omitted', () => {
    assert.equal(normalizeProtocol(undefined, 'https://api.anthropic.com'), 'anthropic');
    assert.equal(normalizeProtocol(undefined, 'https://proxy.local/anthropic/v1'), 'anthropic');
    assert.equal(normalizeProtocol(undefined, 'https://proxy.local/v1'), 'openai-chat');
  });

  it('parses customHeaders and expands {{session_id}} template', () => {
    const headers = parseCustomHeaders(
      'X-Trace: req-{{session_id}}\nAuthorization: Bearer custom',
      'sess-42',
    );
    assert.deepEqual(headers, {
      'X-Trace': 'req-sess-42',
      Authorization: 'Bearer custom',
    });
  });

  it('maps reasoningEffort to Pi thinkingLevel', () => {
    assert.equal(mapReasoningEffortToThinkingLevel(undefined), undefined);
    assert.equal(mapReasoningEffortToThinkingLevel('auto'), undefined);
    assert.equal(mapReasoningEffortToThinkingLevel('low'), 'low');
    assert.equal(mapReasoningEffortToThinkingLevel('medium'), 'medium');
    assert.equal(mapReasoningEffortToThinkingLevel('high'), 'high');
    assert.equal(mapReasoningEffortToThinkingLevel('max'), 'xhigh');
  });

  it('rejects missing or blank apiKey with CONFIG_REQUIRED', () => {
    assert.equal(validateApiKey(undefined).ok, false);
    const blank = validateApiKey({ apiKey: '   ' });
    assert.equal(blank.ok, false);
    if (!blank.ok) {
      assert.equal(blank.code, 'CONFIG_REQUIRED');
    }
    const valid = validateApiKey({ apiKey: ' sk-test ' });
    assert.deepEqual(valid, { ok: true, apiKey: 'sk-test' });
  });

  it('builds isolated agentDir and sessionDir under temp root, never ~/.pi', () => {
    const tmpRoot = path.resolve('/tmp', 'sa-pi-unit-root');
    const agentDir = buildIsolatedAgentDir('sess/unsafe:id*1', tmpRoot);
    assert.equal(agentDir, path.join(tmpRoot, 'super-agent-pi-sdk', 'sess_unsafe_id_1'));
    assert.equal(buildIsolatedSessionDir(agentDir), path.join(agentDir, 'sessions'));
    assert.equal(agentDir.includes(path.join(os.homedir(), '.pi')), false);
  });

  it('maps permission levels to strict tool allowlists', () => {
    assert.deepEqual(toolsForPermissionLevel('read-only'), ['read', 'grep', 'find', 'ls']);
    for (const level of ['workspace-auto', 'full-auto'] as const) {
      const tools = toolsForPermissionLevel(level);
      assert.ok(tools.includes('read'));
      assert.ok(tools.includes('edit'));
      assert.ok(tools.includes('write'));
      assert.ok(tools.includes('bash'));
    }
  });
});
