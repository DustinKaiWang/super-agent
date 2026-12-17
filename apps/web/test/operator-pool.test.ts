import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import {
  resolvePoolCredentialLabels,
  type PoolCredentialLike,
  type PoolEntryLike,
} from '../src/lib/operator-pool.ts';

function credential(
  id: string,
  name: string,
  overrides: Partial<PoolCredentialLike> = {},
): PoolCredentialLike {
  return {
    id,
    name,
    enabled: true,
    priority: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    endpoints: [{ protocol: 'anthropic', enabled: true }],
    models: [{ id: 'claude-sonnet', enabled: true, protocols: ['anthropic'] }],
    ...overrides,
  };
}

function entry(
  harnessId: string,
  modelId: string,
  overrides: Partial<PoolEntryLike['harness']> = {},
): PoolEntryLike {
  return {
    harness: {
      id: harnessId,
      adapterId: 'claude-code',
      mode: 'sdk',
      preferredCredentialId: null,
      ...overrides,
    },
    model: { id: modelId, requestModel: modelId },
  };
}

describe('resolvePoolCredentialLabels', () => {
  it('labels same-model entries when the pool spans two distinct credentials', () => {
    const credentials = [
      credential('cred-a', 'Relay A', { priority: 0 }),
      credential('cred-b', 'Relay B', { priority: 1 }),
    ];
    const entries = [
      entry('h1', 'claude-sonnet', { preferredCredentialId: 'cred-a' }),
      entry('h2', 'claude-sonnet', { preferredCredentialId: 'cred-b' }),
    ];
    const labels = resolvePoolCredentialLabels(entries, credentials);
    assert.equal(labels.get('h1::claude-sonnet'), 'Relay A');
    assert.equal(labels.get('h2::claude-sonnet'), 'Relay B');
  });

  it('omits labels when every same-model entry resolves to a single credential', () => {
    const credentials = [
      credential('cred-a', 'Relay A'),
      credential('cred-b', 'Relay B', { priority: 1 }),
    ];
    const entries = [
      entry('h1', 'claude-sonnet'),
      entry('h2', 'claude-sonnet'),
    ];
    const labels = resolvePoolCredentialLabels(entries, credentials);
    assert.equal(labels.size, 0);
  });

  it('omits labels when each model only resolves to one credential', () => {
    const credentials = [
      credential('cred-a', 'Relay A', {
        models: [
          { id: 'claude-sonnet', enabled: true, protocols: ['anthropic'] },
          { id: 'claude-opus', enabled: true, protocols: ['anthropic'] },
        ],
      }),
      credential('cred-b', 'Relay B', {
        models: [{ id: 'claude-opus', enabled: true, protocols: ['anthropic'] }],
      }),
    ];
    const entries = [
      entry('h1', 'claude-sonnet'),
      entry('h2', 'claude-opus', { preferredCredentialId: 'cred-b' }),
    ];
    const labels = resolvePoolCredentialLabels(entries, credentials);
    assert.equal(labels.size, 0);
  });

  it('prefers preferredCredentialId over priority order like the server derivation', () => {
    const credentials = [
      credential('cred-a', 'Relay A', { priority: 0 }),
      credential('cred-b', 'Relay B', { priority: 5 }),
    ];
    const entries = [
      entry('h1', 'claude-sonnet', { preferredCredentialId: 'cred-b' }),
      entry('h2', 'claude-sonnet'),
    ];
    const labels = resolvePoolCredentialLabels(entries, credentials);
    assert.equal(labels.get('h1::claude-sonnet'), 'Relay B');
    assert.equal(labels.get('h2::claude-sonnet'), 'Relay A');
  });

  it('ignores CLI harnesses, disabled credentials/endpoints, and protocol mismatches', () => {
    const credentials = [
      credential('cred-disabled', 'Disabled', { enabled: false }),
      credential('cred-endpoint-off', 'Endpoint Off', {
        endpoints: [{ protocol: 'anthropic', enabled: false }],
      }),
      credential('cred-chat-only', 'Chat Only', {
        endpoints: [{ protocol: 'openai-chat', enabled: true }],
      }),
      credential('cred-anthropic', 'Anthropic Relay'),
    ];
    const entries = [
      entry('cli-h', 'claude-sonnet', { mode: 'cli' }),
      entry('sdk-h', 'claude-sonnet'),
    ];
    const labels = resolvePoolCredentialLabels(entries, credentials);
    assert.equal(labels.size, 0);
    assert.equal(labels.has('cli-h::claude-sonnet'), false);
  });

  it('an anthropic-only credential never serves deepseek, codex, or feishu-asr pools', () => {
    // Two anthropic credentials: cred-a (priority 0) and cred-b (priority 1).
    // claude-code pins cred-b; the non-anthropic harnesses must resolve nothing.
    // If the anthropic credential leaked into those adapters, the pool would span
    // two distinct credential sources and labels would appear.
    const credentials = [
      credential('cred-a', 'Relay A', { priority: 0 }),
      credential('cred-b', 'Relay B', { priority: 1 }),
    ];
    const entries = [
      entry('cc', 'claude-sonnet', { preferredCredentialId: 'cred-b' }),
      entry('ds', 'claude-sonnet', { adapterId: 'deepseek' }),
      entry('cx', 'claude-sonnet', { adapterId: 'codex' }),
      entry('asr', 'claude-sonnet', { adapterId: 'feishu-asr' }),
    ];
    const labels = resolvePoolCredentialLabels(entries, credentials);
    assert.equal(labels.size, 0);
    for (const harnessId of ['ds', 'cx', 'asr']) {
      assert.equal(labels.has(`${harnessId}::claude-sonnet`), false);
    }

    // DeepSeek does serve an openai-chat credential; combined with the claude-code
    // entry that yields two distinct sources, so labels do appear.
    const withChat = [
      ...credentials,
      credential('cred-chat', 'Chat Relay', {
        priority: 2,
        endpoints: [{ protocol: 'openai-chat', enabled: true }],
        models: [{ id: 'claude-sonnet', enabled: true, protocols: ['openai-chat'] }],
      }),
    ];
    const mixed = resolvePoolCredentialLabels(
      [
        entry('cc', 'claude-sonnet', { preferredCredentialId: 'cred-b' }),
        entry('ds', 'claude-sonnet', { adapterId: 'deepseek' }),
      ],
      withChat,
    );
    assert.equal(mixed.get('cc::claude-sonnet'), 'Relay B');
    assert.equal(mixed.get('ds::claude-sonnet'), 'Chat Relay');
  });

  it('skips credentials whose enabled endpoints and model protocols never overlap', () => {
    // cred-disjoint exposes an enabled `openai-chat` endpoint at priority 0 but
    // declares its model only under `anthropic`. It must never be labelled as the
    // source for a deepseek entry: only cred-chat (priority 1) is a real match,
    // so both deepseek entries share one source and no labels are emitted.
    const credentials = [
      credential('cred-disjoint', 'Disjoint Relay', {
        priority: 0,
        endpoints: [{ protocol: 'openai-chat', enabled: true }],
        models: [{ id: 'gpt-5-chat', enabled: true, protocols: ['anthropic'] }],
      }),
      credential('cred-chat', 'Chat Relay', {
        priority: 1,
        endpoints: [{ protocol: 'openai-chat', enabled: true }],
        models: [{ id: 'gpt-5-chat', enabled: true, protocols: ['openai-chat'] }],
      }),
      // Mirror case: enabled `anthropic` endpoint, model declared only as
      // `openai-chat`. It must not serve claude-code entries either.
      credential('cred-mirror', 'Mirror Relay', {
        priority: 0,
        endpoints: [{ protocol: 'anthropic', enabled: true }],
        models: [{ id: 'claude-sonnet', enabled: true, protocols: ['openai-chat'] }],
      }),
    ];
    const entries = [
      entry('ds-1', 'gpt-5-chat', { adapterId: 'deepseek' }),
      entry('ds-2', 'gpt-5-chat', {
        adapterId: 'deepseek',
        preferredCredentialId: 'cred-chat',
      }),
      entry('cc-1', 'claude-sonnet', { preferredCredentialId: null }),
    ];
    const labels = resolvePoolCredentialLabels(entries, credentials);
    assert.equal(labels.size, 0);
    assert.equal(labels.has('ds-1::gpt-5-chat'), false);
    assert.equal(labels.has('ds-2::gpt-5-chat'), false);
    assert.equal(labels.has('cc-1::claude-sonnet'), false);
  });

  it('falls back to credential id when the name is blank and ignores disabled models', () => {
    const credentials = [
      credential('cred-a', '   '),
      credential('cred-b', 'Relay B', {
        models: [
          { id: 'claude-sonnet', enabled: false, protocols: ['anthropic'] },
          { id: 'claude-opus', enabled: true, protocols: ['anthropic'] },
        ],
      }),
      credential('cred-c', 'Relay C', {
        models: [{ id: 'claude-opus', enabled: true, protocols: ['anthropic'] }],
      }),
      credential('cred-d', '', {
        models: [{ id: 'claude-sonnet', enabled: true, protocols: ['anthropic'] }],
      }),
    ];
    const entries = [
      entry('h1', 'claude-sonnet', { preferredCredentialId: 'cred-b' }),
      entry('h2', 'claude-opus', { preferredCredentialId: 'cred-b' }),
      entry('h3', 'claude-opus', { preferredCredentialId: 'cred-c' }),
      entry('h4', 'claude-sonnet', { preferredCredentialId: 'cred-d' }),
    ];
    const labels = resolvePoolCredentialLabels(entries, credentials);
    // cred-b disabled its claude-sonnet model, so h1 falls back to cred-a.
    assert.equal(labels.get('h1::claude-sonnet'), 'cred-a');
    assert.equal(labels.get('h4::claude-sonnet'), 'cred-d');
    assert.equal(labels.get('h2::claude-opus'), 'Relay B');
    assert.equal(labels.get('h3::claude-opus'), 'Relay C');
  });
});
