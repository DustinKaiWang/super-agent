import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import {
  aggregatePoolRoutesByCredentialModel,
  buildAggregatedOperatorPool,
  buildCredentialRouteOptions,
  buildOperatorPoolRouteGroups,
  countProjectOperatorModels,
  filterAvailableOperatorModels,
  filterOperatorPoolRouteGroups,
  formatOperatorPoolWeightDelta,
  formatUniqueRouteHint,
  getEngineAvailableModels,
  getOperatorPoolAddCandidates,
  getUsableProjectOperatorModels,
  groupProjectModelsByCredential,
  isOperatorHarnessAvailable,
  isOperatorModelAvailable,
  isOperatorModelBackedByCredentials,
  isOperatorNodeAvailable,
  OPERATOR_POOL_WEIGHT_TIERS,
  operatorPoolWeightTier,
  operatorPoolWeightTierLabel,
  resolveOperatorPoolWeightView,
  resolvePoolCredentialLabels,
  resolveRouteCredentialName,
  type OperatorHarnessLike,
  type OperatorNodeLike,
  type PoolCredentialLike,
  type PoolEntryLike,
  type PoolRouteItemLike,
} from '../src/lib/operator-pool.ts';
import {
  buildPinnedSubscriptionModelsPayload,
  mergeCandidateModels,
  splitSubscriptionModels,
} from '../src/lib/credentials-api.ts';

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

  it('an anthropic-only credential never serves codex or feishu-asr pools, while pi can serve openai-chat', () => {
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
      entry('cx', 'claude-sonnet', { adapterId: 'codex' }),
      entry('asr', 'claude-sonnet', { adapterId: 'feishu-asr' }),
    ];
    const labels = resolvePoolCredentialLabels(entries, credentials);
    assert.equal(labels.size, 0);
    for (const harnessId of ['cx', 'asr']) {
      assert.equal(labels.has(`${harnessId}::claude-sonnet`), false);
    }

    // Pi serves openai-chat credentials as well; when pinned to the chat relay
    // alongside claude-code pinned to Relay B, two distinct sources appear.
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
        entry('pi-h', 'claude-sonnet', { adapterId: 'pi', preferredCredentialId: 'cred-chat' }),
      ],
      withChat,
    );
    assert.equal(mixed.get('cc::claude-sonnet'), 'Relay B');
    assert.equal(mixed.get('pi-h::claude-sonnet'), 'Chat Relay');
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

function node(id: string, overrides: Partial<OperatorNodeLike> = {}): OperatorNodeLike {
  return { id, name: id.toUpperCase(), enabled: true, status: 'online', ...overrides };
}

function harness(
  id: string,
  overrides: Partial<OperatorHarnessLike> = {},
): OperatorHarnessLike {
  return {
    id,
    adapterId: 'claude-code',
    nodeId: 'node-1',
    name: id,
    mode: 'sdk',
    enabled: true,
    availability: 'available',
    hasApiKey: false,
    credentialSources: [
      { credentialId: 'cred-a', credentialName: 'Relay A', protocol: 'anthropic', baseUrl: 'https://a' },
    ],
    models: [{ id: 'claude-sonnet', name: 'Claude Sonnet', requestModel: 'claude-sonnet' }],
    ...overrides,
  };
}

describe('operator pool availability', () => {
  it('treats a node as available only when enabled and online', () => {
    assert.equal(isOperatorNodeAvailable(node('n1')), true);
    assert.equal(isOperatorNodeAvailable(node('n1', { status: 'offline' })), false);
    assert.equal(isOperatorNodeAvailable(node('n1', { enabled: false })), false);
    assert.equal(isOperatorNodeAvailable(null), false);
    assert.equal(isOperatorNodeAvailable(undefined), false);
  });

  it('filters offline/disabled nodes, unavailable engines, disabled models and credential-less SDK engines', () => {
    const nodes = [
      node('node-online'),
      node('node-offline', { status: 'offline' }),
      node('node-disabled', { enabled: false }),
    ];
    const harnesses: OperatorHarnessLike[] = [
      harness('ok', { nodeId: 'node-online' }),
      harness('h-offline-node', { nodeId: 'node-offline' }),
      harness('h-disabled-node', { nodeId: 'node-disabled' }),
      harness('h-unbound', { nodeId: '' }),
      harness('h-missing-node', { nodeId: 'ghost' }),
      harness('h-disabled', { nodeId: 'node-online', enabled: false }),
      harness('h-unavailable', { nodeId: 'node-online', availability: 'unavailable' }),
      harness('h-no-cred', { nodeId: 'node-online', credentialSources: [] }),
      harness('h-no-cred-fields', { nodeId: 'node-online', credentialSources: undefined }),
      harness('h-legacy-key', { nodeId: 'node-online', credentialSources: [], hasApiKey: true }),
      harness('h-cli', { nodeId: 'node-online', mode: 'cli', credentialSources: [] }),
    ];

    const entries = filterAvailableOperatorModels(harnesses, nodes);
    const ids = entries.map((e) => e.harness.id);
    assert.deepEqual(ids, ['ok', 'h-no-cred-fields', 'h-legacy-key', 'h-cli']);

    // Disabled models are skipped.
    const withDisabledModel = harness('h-models', {
      nodeId: 'node-online',
      models: [
        { id: 'm-on', enabled: true },
        { id: 'm-off', enabled: false },
      ],
    });
    assert.deepEqual(
      filterAvailableOperatorModels([withDisabledModel], nodes).map((e) => e.model.id),
      ['m-on'],
    );
    assert.equal(isOperatorModelAvailable({ id: 'm-off', enabled: false }), false);
    assert.equal(isOperatorModelAvailable({ id: 'm-on' }), true);
    assert.equal(isOperatorHarnessAvailable(harness('x', { credentialSources: [] }), nodes), false);
  });

  it('aggregates models across engines/nodes and dedupes name === id plus source capsules', () => {
    const nodes = [
      node('n1', { name: '主机一' }),
      node('n2', { name: '主机二' }),
      node('n3', { name: '主机三', status: 'offline' }),
    ];
    const engines = [
      { id: 'claude-code', name: 'Claude Code' },
      { id: 'deepseek', name: 'DeepSeek' },
    ];
    const harnesses: OperatorHarnessLike[] = [
      harness('h1', {
        adapterId: 'claude-code',
        nodeId: 'n1',
        models: [{ id: 'sonnet', name: 'sonnet', requestModel: 'sonnet' }],
      }),
      harness('h2', {
        adapterId: 'deepseek',
        nodeId: 'n2',
        models: [{ id: 'sonnet', name: 'Claude Sonnet', requestModel: 'claude-sonnet' }],
      }),
      harness('h3', {
        adapterId: 'claude-code',
        nodeId: 'n1',
        models: [{ id: 'sonnet', name: 'Claude Sonnet' }],
      }),
      harness('h-ghost', { nodeId: 'n1', availability: 'unavailable', models: [{ id: 'ghost-model', enabled: true }] }),
      harness('h-offline', { nodeId: 'n3', models: [{ id: 'other', enabled: true }] }),
    ];
    const rows = buildAggregatedOperatorPool(
      filterAvailableOperatorModels(harnesses, nodes),
      nodes,
      engines,
    );
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.equal(row.modelId, 'sonnet');
    // name === id => shown once as modelId, not duplicated.
    assert.equal(row.displayName, 'sonnet');
    assert.equal(row.subtitle, '');
    assert.equal(row.entries.length, 3);
    assert.deepEqual(
      row.sources.map((s) => s.key),
      ['claude-code::n1', 'deepseek::n2'],
    );
    assert.deepEqual(
      row.sources.map((s) => s.label),
      ['Claude Code · 主机一', 'DeepSeek · 主机二'],
    );

    const named = buildAggregatedOperatorPool(
      [{ harness: harness('h4', { nodeId: 'n1' }), model: { id: 'sonnet', name: 'Claude Sonnet', requestModel: 'claude-sonnet' } }],
      [nodes[0]],
      engines,
    );
    assert.equal(named[0].displayName, 'Claude Sonnet');
    assert.equal(named[0].subtitle, 'claude-sonnet');
  });
});

describe('getUsableProjectOperatorModels', () => {
  it('filters offline/disabled nodes, unavailable engines, credential-less SDK engines, disabled models and non-pooled models', () => {
    const nodes = [
      node('n-online'),
      node('n-offline', { status: 'offline' }),
      node('n-disabled', { enabled: false }),
    ];
    const harnesses: OperatorHarnessLike[] = [
      harness('ok', { nodeId: 'n-online', models: [{ id: 'm1', enabled: true }] }),
      harness('offline-node', { nodeId: 'n-offline', models: [{ id: 'm1', enabled: true }] }),
      harness('disabled-node', { nodeId: 'n-disabled', models: [{ id: 'm1', enabled: true }] }),
      harness('engine-off', { nodeId: 'n-online', enabled: false, models: [{ id: 'm1', enabled: true }] }),
      harness('engine-unavailable', { nodeId: 'n-online', availability: 'unavailable', models: [{ id: 'm1', enabled: true }] }),
      harness('no-cred', { nodeId: 'n-online', credentialSources: [], models: [{ id: 'm1', enabled: true }] }),
      harness('model-off', { nodeId: 'n-online', models: [{ id: 'm2', enabled: false }] }),
      harness('not-pooled', { nodeId: 'n-online', models: [{ id: 'm3', enabled: true }] }),
    ];
    const pool = new Set([
      'ok::m1',
      'offline-node::m1',
      'disabled-node::m1',
      'engine-off::m1',
      'engine-unavailable::m1',
      'no-cred::m1',
      'model-off::m2',
    ]);
    const entries = getUsableProjectOperatorModels(harnesses, nodes, pool);
    assert.deepEqual(entries.map((e) => `${e.harness.id}::${e.model.id}`), ['ok::m1']);
  });

  it('returns an empty list when no project models are usable', () => {
    const harnesses = [
      harness('h', { nodeId: 'n1', models: [{ id: 'm', enabled: false }] }),
    ];
    assert.deepEqual(getUsableProjectOperatorModels(harnesses, [node('n1')], new Set(['h::m'])), []);
    assert.deepEqual(getUsableProjectOperatorModels([], [], new Set()), []);
  });

  it('can include project-disabled models for the modal while default excludes them for counts', () => {
    const harnesses = [
      harness('h', {
        nodeId: 'n1',
        models: [
          { id: 'on', enabled: true },
          { id: 'off', enabled: false },
        ],
      }),
    ];
    const pool = new Set(['h::on', 'h::off']);
    assert.deepEqual(
      getUsableProjectOperatorModels(harnesses, [node('n1')], pool).map((e) => e.model.id),
      ['on'],
    );
    assert.deepEqual(
      getUsableProjectOperatorModels(harnesses, [node('n1')], pool, { includeProjectDisabled: true })
        .map((e) => e.model.id),
      ['on', 'off'],
    );
  });
});

describe('credential-backed model validation', () => {
  const nodes = [node('node-1')];

  it('matches a model only when a credential offers the adapter protocol and the model speaks it', () => {
    const sdk = harness('cc', {
      adapterId: 'claude-code',
      nodeId: 'node-1',
      models: [
        { id: 'claude-sonnet', enabled: true },
        { id: 'claude-opus', enabled: true },
      ],
    });
    const credentials = [
      credential('cred-a', 'Relay A', {
        endpoints: [{ protocol: 'anthropic', enabled: true, baseUrl: 'https://a' }],
        models: [{ id: 'claude-sonnet', enabled: true, protocols: ['anthropic'] }],
      }),
    ];
    assert.equal(isOperatorModelBackedByCredentials(sdk, 'claude-sonnet', credentials), true);
    assert.equal(isOperatorModelBackedByCredentials(sdk, 'claude-opus', credentials), false);
  });

  it('rejects a model whose credential has no usable endpoint for the adapter protocol', () => {
    const sdk = harness('pi-h', {
      adapterId: 'pi',
      nodeId: 'node-1',
      models: [{ id: 'deepseek-chat', enabled: true }],
    });
    const credentials = [
      // Endpoint exists but is disabled.
      credential('cred-disabled-ep', 'Disabled EP', {
        endpoints: [{ protocol: 'openai-chat', enabled: false, baseUrl: 'https://a' }],
        models: [{ id: 'deepseek-chat', enabled: true, protocols: ['openai-chat'] }],
      }),
      // Credential disabled entirely.
      credential('cred-off', 'Off', {
        enabled: false,
        endpoints: [{ protocol: 'openai-chat', enabled: true, baseUrl: 'https://a' }],
        models: [{ id: 'deepseek-chat', enabled: true, protocols: ['openai-chat'] }],
      }),
      // Model protocols never overlap the adapter protocol (pi does not speak openai-audio).
      credential('cred-wrong-proto', 'Wrong Proto', {
        endpoints: [{ protocol: 'openai-audio', enabled: true, baseUrl: 'https://a' }],
        models: [{ id: 'deepseek-chat', enabled: true, protocols: ['openai-audio'] }],
      }),
      // Endpoint without base URL cannot dispatch.
      credential('cred-no-url', 'No URL', {
        endpoints: [{ protocol: 'openai-chat', enabled: true, baseUrl: '   ' }],
        models: [{ id: 'deepseek-chat', enabled: true, protocols: ['openai-chat'] }],
      }),
    ];
    assert.equal(isOperatorModelBackedByCredentials(sdk, 'deepseek-chat', credentials), false);
    assert.deepEqual(filterAvailableOperatorModels([sdk], nodes, credentials), []);

    const ok = credential('cred-ok', 'OK', {
      endpoints: [{ protocol: 'openai-chat', enabled: true, baseUrl: 'https://a' }],
      models: [{ id: 'deepseek-chat', enabled: true, protocols: ['openai-chat'] }],
    });
    assert.equal(isOperatorModelBackedByCredentials(sdk, 'deepseek-chat', [...credentials, ok]), true);
  });

  it('keeps CLI engines, unmanaged adapters and legacy inline-key SDK configs untouched', () => {
    const credentials: PoolCredentialLike[] = [];
    const cli = harness('cli', {
      mode: 'cli',
      nodeId: 'node-1',
      credentialSources: [],
      models: [{ id: 'gemini-4', enabled: true }],
    });
    assert.equal(isOperatorModelBackedByCredentials(cli, 'gemini-4', credentials), true);
    const legacy = harness('legacy', {
      adapterId: 'deepseek',
      nodeId: 'node-1',
      credentialSources: [],
      hasApiKey: true,
      models: [{ id: 'deepseek-chat', enabled: true }],
    });
    assert.equal(isOperatorModelBackedByCredentials(legacy, 'deepseek-chat', credentials), true);
    const unknownAdapter = harness('unknown', {
      adapterId: 'mystery',
      nodeId: 'node-1',
      models: [{ id: 'm', enabled: true }],
    });
    assert.equal(isOperatorModelBackedByCredentials(unknownAdapter, 'm', credentials), true);
  });

  it('filters Operator pool entries of SDK engines by credential support when credentials are supplied', () => {
    const sdk = harness('cc', {
      adapterId: 'claude-code',
      nodeId: 'node-1',
      models: [
        { id: 'claude-sonnet', enabled: true },
        { id: 'claude-ghost', enabled: true },
      ],
    });
    const credentials = [
      credential('cred-a', 'Relay A', {
        endpoints: [{ protocol: 'anthropic', enabled: true, baseUrl: 'https://a' }],
        models: [{ id: 'claude-sonnet', enabled: true, protocols: ['anthropic'] }],
      }),
    ];
    assert.deepEqual(
      filterAvailableOperatorModels([sdk], nodes).map((e) => e.model.id),
      ['claude-sonnet', 'claude-ghost'],
    );
    assert.deepEqual(
      filterAvailableOperatorModels([sdk], nodes, credentials).map((e) => e.model.id),
      ['claude-sonnet'],
    );
    assert.deepEqual(
      getUsableProjectOperatorModels(
        [sdk],
        nodes,
        new Set(['cc::claude-sonnet', 'cc::claude-ghost']),
        { credentials },
      ).map((e) => e.model.id),
      ['claude-sonnet'],
    );
  });

  it('offers only addable (available node/engine + credential-backed) not-in-pool models', () => {
    const credentials = [
      credential('cred-a', 'Relay A', {
        endpoints: [{ protocol: 'anthropic', enabled: true, baseUrl: 'https://a' }],
        models: [{ id: 'claude-sonnet', enabled: true, protocols: ['anthropic'] }],
      }),
    ];
    const harnesses: OperatorHarnessLike[] = [
      harness('ok', {
        nodeId: 'node-1',
        models: [
          { id: 'claude-sonnet', enabled: false },
          { id: 'claude-ghost', enabled: false },
          { id: 'claude-in-pool', enabled: true },
        ],
      }),
      harness('offline', { nodeId: 'ghost-node', models: [{ id: 'claude-sonnet', enabled: false }] }),
      harness('disabled', { nodeId: 'node-1', enabled: false, models: [{ id: 'claude-sonnet', enabled: false }] }),
      harness('unavailable', {
        nodeId: 'node-1',
        availability: 'unavailable',
        models: [{ id: 'claude-sonnet', enabled: false }],
      }),
    ];
    const entries = getOperatorPoolAddCandidates(harnesses, nodes, credentials);
    assert.deepEqual(
      entries.map((e) => `${e.harness.id}::${e.model.id}`),
      ['ok::claude-sonnet'],
    );
    // Without credentials no credential filtering applies.
    assert.deepEqual(
      getOperatorPoolAddCandidates(harnesses, nodes).map((e) => `${e.harness.id}::${e.model.id}`),
      ['ok::claude-sonnet', 'ok::claude-ghost'],
    );
  });
});

describe('getEngineAvailableModels', () => {
  const credentials = [
    credential('cred-a', 'Relay A', {
      endpoints: [{ protocol: 'anthropic', enabled: true, baseUrl: 'https://a' }],
      models: [
        { id: 'claude-sonnet', enabled: true, protocols: ['anthropic'] },
        { id: 'claude-ghost', enabled: false, protocols: ['anthropic'] },
      ],
    }),
  ];

  it('returns the full CLI catalog even when no model is in the Operator pool', () => {
    const cli = harness('antigravity', {
      adapterId: 'antigravity-cli',
      mode: 'cli',
      nodeId: 'node-1',
      credentialSources: [],
      models: [
        { id: 'gemini-4-hydrogen', enabled: false },
        { id: 'gemini-4-neon', enabled: false },
      ],
    });
    assert.deepEqual(
      getEngineAvailableModels(cli, credentials).map((m) => m.id),
      ['gemini-4-hydrogen', 'gemini-4-neon'],
    );
  });

  it('filters SDK engines to credential-backed models and skips filtering without credentials', () => {
    const sdk = harness('cc', {
      adapterId: 'claude-code',
      nodeId: 'node-1',
      models: [
        { id: 'claude-sonnet', enabled: false },
        { id: 'claude-ghost', enabled: false },
      ],
    });
    assert.deepEqual(
      getEngineAvailableModels(sdk, credentials).map((m) => m.id),
      ['claude-sonnet'],
    );
    assert.deepEqual(getEngineAvailableModels(sdk), sdk.models);
    assert.deepEqual(getEngineAvailableModels(sdk, []), sdk.models);
  });
});

describe('resolveRouteCredentialName', () => {
  const credentials = [
    credential('cred-a', 'Relay A', { priority: 0 }),
    credential('cred-b', 'Relay B', { priority: 1 }),
  ];

  it('returns the first eligible credential backing an SDK model', () => {
    const sdk = harness('sdk-1', { nodeId: 'node-1' });
    assert.equal(resolveRouteCredentialName(sdk, 'claude-sonnet', credentials), 'Relay A');
  });

  it('honours preferredCredentialId over priority order', () => {
    const sdk = harness('sdk-2', { nodeId: 'node-1', preferredCredentialId: 'cred-b' });
    assert.equal(resolveRouteCredentialName(sdk, 'claude-sonnet', credentials), 'Relay B');
  });

  it('falls back to credentialSources when no credential center row matches', () => {
    const sdk = harness('sdk-3', { nodeId: 'node-1', credentialSources: [] });
    assert.equal(
      resolveRouteCredentialName(sdk, 'claude-sonnet', [
        credential('cred-z', 'Relay Z', {
          models: [{ id: 'other-model', enabled: true, protocols: ['anthropic'] }],
        }),
      ]),
      '未绑定',
    );
    assert.equal(resolveRouteCredentialName(sdk, 'claude-sonnet', []), '未绑定');
  });

  it('reports 本机 CLI for CLI engines regardless of credentials', () => {
    const cli = harness('cli-1', { mode: 'cli', nodeId: 'node-1', credentialSources: [] });
    assert.equal(resolveRouteCredentialName(cli, 'claude-sonnet', credentials), '本机 CLI');
  });
});

describe('buildOperatorPoolRouteGroups', () => {
  const credentials = [
    credential('cred-a', 'Relay A', { priority: 0 }),
    credential('cred-b', 'Relay B', { priority: 1 }),
  ];
  const nodes: OperatorNodeLike[] = [node('node-1', { name: 'Local Mac' }), node('node-2')];
  const engines = [
    { id: 'claude-code', name: 'Claude Code' },
    { id: 'antigravity-cli', name: 'Antigravity' },
  ];

  it('groups routes per model and exposes engine, node, credential and availability', () => {
    const entries = [
      { harness: harness('sdk-1', { nodeId: 'node-1', preferredCredentialId: 'cred-b' }), model: { id: 'claude-sonnet', name: 'Claude Sonnet', requestModel: 'claude-sonnet' } },
      {
        harness: harness('cli-1', {
          adapterId: 'antigravity-cli',
          mode: 'cli',
          nodeId: 'node-2',
          credentialSources: [],
          models: [{ id: 'claude-sonnet', name: 'Claude Sonnet', requestModel: 'claude-sonnet' }],
        }),
        model: { id: 'claude-sonnet', name: 'Claude Sonnet', requestModel: 'claude-sonnet' },
      },
    ];
    const groups = buildOperatorPoolRouteGroups(entries, nodes, engines, credentials);
    assert.equal(groups.length, 1);
    const group = groups[0];
    assert.equal(group.modelId, 'claude-sonnet');
    assert.equal(group.displayName, 'Claude Sonnet');
    assert.equal(group.routes.length, 2);
    assert.equal(group.nodeCount, 2);
    assert.equal(group.engineCount, 2);

    const sdkRoute = group.routes.find((route) => route.harnessId === 'sdk-1');
    assert.ok(sdkRoute);
    assert.equal(sdkRoute.engineId, 'claude-code');
    assert.equal(sdkRoute.engineName, 'Claude Code');
    assert.equal(sdkRoute.mode, 'SDK');
    assert.equal(sdkRoute.nodeId, 'node-1');
    assert.equal(sdkRoute.nodeLabel, 'Local Mac');
    assert.equal(sdkRoute.credentialName, 'Relay B');
    assert.equal(sdkRoute.available, true);

    const cliRoute = group.routes.find((route) => route.harnessId === 'cli-1');
    assert.ok(cliRoute);
    assert.equal(cliRoute.engineName, 'Antigravity');
    assert.equal(cliRoute.mode, 'CLI');
    assert.equal(cliRoute.credentialName, '本机 CLI');
  });

  it('drops entries on offline nodes or disabled models', () => {
    const offline = node('node-off', { status: 'offline' });
    const entries = [
      { harness: harness('sdk-off', { nodeId: 'node-off' }), model: { id: 'claude-sonnet', enabled: true } },
      { harness: harness('sdk-off-model', { nodeId: 'node-1' }), model: { id: 'claude-sonnet', enabled: false } },
    ];
    const groups = buildOperatorPoolRouteGroups(entries, [offline, node('node-1')], engines, credentials);
    assert.equal(groups.length, 0);
  });

  it('passes through defaultReasoningEffort and falls back to auto when unset', () => {
    const entries = [
      {
        harness: harness('sdk-high', { nodeId: 'node-1' }),
        model: { id: 'claude-sonnet', name: 'Claude Sonnet', defaultReasoningEffort: 'high' as const },
      },
      {
        harness: harness('sdk-auto', { nodeId: 'node-2' }),
        model: { id: 'claude-sonnet', name: 'Claude Sonnet' },
      },
    ];
    const groups = buildOperatorPoolRouteGroups(entries, nodes, engines, credentials);
    assert.equal(groups.length, 1);
    const byHarness = new Map(groups[0].routes.map((route) => [route.harnessId, route]));
    assert.equal(byHarness.get('sdk-high')?.defaultReasoningEffort, 'high');
    assert.equal(byHarness.get('sdk-auto')?.defaultReasoningEffort, 'auto');
  });
});

describe('filterOperatorPoolRouteGroups', () => {
  const nodes: OperatorNodeLike[] = [node('node-1'), node('node-2')];
  const engines = [
    { id: 'claude-code', name: 'Claude Code' },
    { id: 'antigravity-cli', name: 'Antigravity' },
  ];
  const credentials = [credential('cred-a', 'Relay A')];
  const build = () =>
    buildOperatorPoolRouteGroups(
      [
        {
          harness: harness('sdk-1', { nodeId: 'node-1' }),
          model: { id: 'claude-sonnet', name: 'Claude Sonnet' },
        },
        {
          harness: harness('sdk-2', {
            adapterId: 'antigravity-cli',
            mode: 'cli',
            nodeId: 'node-2',
            credentialSources: [],
          }),
          model: { id: 'claude-sonnet', name: 'Claude Sonnet' },
        },
        {
          harness: harness('sdk-3', { nodeId: 'node-2', models: [{ id: 'claude-opus' }] }),
          model: { id: 'claude-opus', name: 'Claude Opus' },
        },
      ],
      nodes,
      engines,
      credentials,
    );

  it('filters routes by node and drops groups left empty', () => {
    const filtered = filterOperatorPoolRouteGroups(build(), { nodeId: 'node-1' });
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].modelId, 'claude-sonnet');
    assert.deepEqual(filtered[0].routes.map((route) => route.harnessId), ['sdk-1']);
    assert.equal(filtered[0].nodeCount, 1);
  });

  it('filters routes by engine and keeps the remaining route counts in sync', () => {
    const filtered = filterOperatorPoolRouteGroups(build(), { engineId: 'antigravity-cli' });
    assert.equal(filtered.length, 1);
    assert.deepEqual(filtered[0].routes.map((route) => route.harnessId), ['sdk-2']);
    assert.equal(filtered[0].engineCount, 1);
    assert.equal(filtered[0].nodeCount, 1);
  });

  it('returns every route when the filter is empty', () => {
    const all = build();
    const filtered = filterOperatorPoolRouteGroups(all, {});
    assert.equal(filtered.length, all.length);
    assert.deepEqual(
      filtered.map((group) => group.modelId),
      ['claude-sonnet', 'claude-opus'],
    );
  });
});

describe('operator pool real-time weight', () => {
  it('offers the three compact preset tiers (20 / 50 / 80)', () => {
    assert.deepEqual(
      OPERATOR_POOL_WEIGHT_TIERS.map((tier) => [tier.key, tier.value]),
      [
        ['low', 20],
        ['medium', 50],
        ['high', 80],
      ],
    );
  });

  it('falls back to the neutral default 50 when weight is missing or invalid', () => {
    for (const raw of [undefined, null, Number.NaN, Number.POSITIVE_INFINITY]) {
      const view = resolveOperatorPoolWeightView(raw);
      assert.equal(view.weight, 50);
      assert.equal(view.tier, 'medium');
      assert.equal(view.isCustom, false);
      assert.equal(view.scoreDelta, 0);
    }
    assert.equal(resolveOperatorPoolWeightView(undefined).weight, 50);
  });

  it('maps the 20/50/80 presets to low/medium/high with their score deltas', () => {
    const low = resolveOperatorPoolWeightView(20);
    assert.deepEqual(
      { weight: low.weight, tier: low.tier, isCustom: low.isCustom, scoreDelta: low.scoreDelta },
      { weight: 20, tier: 'low', isCustom: false, scoreDelta: -18 },
    );

    const medium = resolveOperatorPoolWeightView(50);
    assert.deepEqual(
      { weight: medium.weight, tier: medium.tier, isCustom: medium.isCustom, scoreDelta: medium.scoreDelta },
      { weight: 50, tier: 'medium', isCustom: false, scoreDelta: 0 },
    );

    const high = resolveOperatorPoolWeightView(80);
    assert.deepEqual(
      { weight: high.weight, tier: high.tier, isCustom: high.isCustom, scoreDelta: high.scoreDelta },
      { weight: 80, tier: 'high', isCustom: false, scoreDelta: 18 },
    );
  });

  it('buckets custom weights into the nearest tier at the 35/65 boundaries', () => {
    assert.equal(operatorPoolWeightTier(0), 'low');
    assert.equal(operatorPoolWeightTier(34), 'low');
    assert.equal(operatorPoolWeightTier(35), 'medium');
    assert.equal(operatorPoolWeightTier(50), 'medium');
    assert.equal(operatorPoolWeightTier(65), 'medium');
    assert.equal(operatorPoolWeightTier(66), 'high');
    assert.equal(operatorPoolWeightTier(100), 'high');

    // Custom values stay attached to the closest tier and keep their exact weight.
    const ninety = resolveOperatorPoolWeightView(90);
    assert.equal(ninety.weight, 90);
    assert.equal(ninety.tier, 'high');
    assert.equal(ninety.isCustom, true);
    assert.equal(ninety.scoreDelta, 24);

    const ten = resolveOperatorPoolWeightView(10);
    assert.equal(ten.weight, 10);
    assert.equal(ten.tier, 'low');
    assert.equal(ten.isCustom, true);
    assert.equal(ten.scoreDelta, -24);
  });

  it('clamps out-of-range weights into 0–100 and rounds fractions', () => {
    const high = resolveOperatorPoolWeightView(150);
    assert.equal(high.weight, 100);
    assert.equal(high.tier, 'high');
    assert.equal(high.scoreDelta, 30);

    const low = resolveOperatorPoolWeightView(-5);
    assert.equal(low.weight, 0);
    assert.equal(low.tier, 'low');
    assert.equal(low.scoreDelta, -30);

    const rounded = resolveOperatorPoolWeightView(79.6);
    assert.equal(rounded.weight, 80);
    assert.equal(rounded.isCustom, false);
    assert.equal(rounded.tier, 'high');
  });

  it('formats signed score deltas and exposes Chinese i18n source keys for tiers', () => {
    assert.equal(formatOperatorPoolWeightDelta(18), '+18');
    assert.equal(formatOperatorPoolWeightDelta(0), '0');
    assert.equal(formatOperatorPoolWeightDelta(-18), '-18');
    assert.equal(formatOperatorPoolWeightDelta(24), '+24');

    assert.equal(operatorPoolWeightTierLabel('low'), '低');
    assert.equal(operatorPoolWeightTierLabel('medium'), '中');
    assert.equal(operatorPoolWeightTierLabel('high'), '高');
  });
});

describe('aggregatePoolRoutesByCredentialModel', () => {
  it('folds model × harness × node routes into credential → model rows with mean weight', () => {
    const routes: PoolRouteItemLike[] = [
      {
        credentialId: 'cred-1',
        credentialName: 'opencdoe-40',
        credentialKind: 'api',
        harnessId: 'h-cc-local',
        adapterId: 'claude-code',
        nodeId: 'n1',
        nodeName: 'local-asus',
        modelId: 'glm-5',
        modelName: 'GLM-5',
        enabled: true,
        weight: 80,
        available: true,
        unavailableReason: null,
        updatedBy: 'user',
      },
      {
        credentialId: 'cred-1',
        credentialName: 'opencdoe-40',
        credentialKind: 'api',
        harnessId: 'h-pi-linux',
        adapterId: 'pi',
        nodeId: 'n2',
        nodeName: 'linux-node',
        modelId: 'glm-5',
        modelName: 'GLM-5',
        enabled: false,
        weight: 20,
        available: true,
        unavailableReason: null,
        updatedBy: 'system',
      },
    ];

    const groups = aggregatePoolRoutesByCredentialModel(routes);
    assert.equal(groups.length, 1);
    assert.equal(groups[0]!.credentialName, 'opencdoe-40');
    assert.equal(groups[0]!.models.length, 1);
    const row = groups[0]!.models[0]!;
    assert.equal(row.routes.length, 2);
    assert.deepEqual(row.adapterIds, ['claude-code', 'pi']);
    assert.deepEqual(row.nodeNames, ['local-asus', 'linux-node']);
    assert.equal(row.weight, 50);
    assert.equal(row.weightsMixed, true);
    assert.equal(row.enabled, true);
    assert.equal(row.allEnabled, false);
    assert.equal(row.updatedBy, 'user');
  });
});

describe('groupProjectModelsByCredential', () => {
  it('groups by credential → model without repeating credential names and merges harness targets', () => {
    const nodes: OperatorNodeLike[] = [
      { id: 'n1', name: 'local-asus', enabled: true, status: 'online' },
      { id: 'n2', name: 'linux-node', enabled: true, status: 'online' },
    ];
    const harnesses = [
      {
        id: 'h-cc',
        adapterId: 'claude-code',
        name: 'Claude Code',
        nodeId: 'n1',
        enabled: true,
        availability: 'available',
        credentialId: 'cred-op',
        credentialName: 'opencdoe-40',
        credentialKind: 'api' as const,
        models: [
          {
            id: 'glm-5',
            name: 'GLM-5',
            enabled: true,
            credentialId: 'cred-op',
            credentialName: 'opencdoe-40',
            credentialKind: 'api' as const,
          },
        ],
      },
      {
        id: 'h-pi',
        adapterId: 'pi',
        name: 'Pi',
        nodeId: 'n2',
        enabled: true,
        availability: 'available',
        credentialId: 'cred-op',
        credentialName: 'opencdoe-40',
        credentialKind: 'api' as const,
        models: [
          {
            id: 'glm-5',
            name: 'GLM-5',
            enabled: false,
            credentialId: 'cred-op',
            credentialName: 'opencdoe-40',
            credentialKind: 'api' as const,
          },
        ],
      },
    ];
    const poolIds = new Set(['h-cc::glm-5', 'h-pi::glm-5']);
    const groups = groupProjectModelsByCredential(harnesses, nodes, poolIds);
    assert.equal(groups.length, 1);
    assert.equal(groups[0]!.credentialName, 'opencdoe-40');
    assert.equal(groups[0]!.models.length, 1);
    const model = groups[0]!.models[0]!;
    assert.equal(model.targets.length, 2);
    assert.equal(model.partial, true);
    assert.equal(model.checked, false);
    assert.deepEqual(model.adapterIds, ['claude-code', 'pi']);
    assert.deepEqual(model.nodeNames, ['local-asus', 'linux-node']);
  });
});

describe('countProjectOperatorModels', () => {
  it('deduplicates across nodes and harnesses while keeping executable routeCount', () => {
    const nodes: OperatorNodeLike[] = [
      { id: 'n1', name: 'local-win', enabled: true, status: 'online' },
      { id: 'n2', name: 'linux-node', enabled: true, status: 'online' },
    ];
    const harnesses = [
      {
        id: 'h-cc-1',
        adapterId: 'claude-code',
        name: 'Claude Code',
        nodeId: 'n1',
        enabled: true,
        availability: 'available',
        credentialId: 'cred-a',
        credentialName: 'Cred A',
        credentialKind: 'api' as const,
        models: [
          { id: 'm1', name: 'M1', enabled: true },
          { id: 'm2', name: 'M2', enabled: true },
        ],
      },
      {
        id: 'h-pi-1',
        adapterId: 'pi',
        name: 'Pi',
        nodeId: 'n1',
        enabled: true,
        availability: 'available',
        credentialId: 'cred-a',
        credentialName: 'Cred A',
        credentialKind: 'api' as const,
        models: [
          { id: 'm1', name: 'M1', enabled: true },
          { id: 'm2', name: 'M2', enabled: true },
        ],
      },
      {
        id: 'h-cc-2',
        adapterId: 'claude-code',
        name: 'Claude Code',
        nodeId: 'n2',
        enabled: true,
        availability: 'available',
        credentialId: 'cred-a',
        credentialName: 'Cred A',
        credentialKind: 'api' as const,
        models: [
          { id: 'm1', name: 'M1', enabled: true },
          { id: 'm2', name: 'M2', enabled: true },
        ],
      },
    ];
    const poolIds = new Set([
      'h-cc-1::m1',
      'h-cc-1::m2',
      'h-pi-1::m1',
      'h-pi-1::m2',
      'h-cc-2::m1',
      'h-cc-2::m2',
    ]);
    const counts = countProjectOperatorModels(harnesses, nodes, poolIds);
    const groups = groupProjectModelsByCredential(harnesses, nodes, poolIds);
    const groupEnabledSum = groups.reduce((sum, g) => sum + g.enabledCount, 0);
    assert.equal(counts.enabledModelCount, 2);
    assert.equal(counts.totalModelCount, 2);
    assert.equal(counts.routeCount, 6);
    assert.equal(counts.enabledModelCount, groupEnabledSum);
  });

  it('counts partial models as enabled, excludes project-disabled models, and honors global pool filter', () => {
    const nodes: OperatorNodeLike[] = [
      { id: 'n1', name: 'local-win', enabled: true, status: 'online' },
      { id: 'n2', name: 'linux-node', enabled: true, status: 'online' },
    ];
    const harnesses = [
      {
        id: 'h-cc',
        adapterId: 'claude-code',
        name: 'Claude Code',
        nodeId: 'n1',
        enabled: true,
        availability: 'available',
        credentialId: 'cred-a',
        credentialName: 'Cred A',
        credentialKind: 'api' as const,
        models: [
          // partial: enabled on h-cc, disabled on h-pi
          { id: 'm-partial', name: 'Partial', enabled: true },
          // fully disabled at project level
          { id: 'm-disabled', name: 'Disabled', enabled: false },
          // excluded from global pool
          { id: 'm-unpooled', name: 'Unpooled', enabled: true },
        ],
      },
      {
        id: 'h-pi',
        adapterId: 'pi',
        name: 'Pi',
        nodeId: 'n2',
        enabled: true,
        availability: 'available',
        credentialId: 'cred-a',
        credentialName: 'Cred A',
        credentialKind: 'api' as const,
        models: [
          { id: 'm-partial', name: 'Partial', enabled: false },
          { id: 'm-disabled', name: 'Disabled', enabled: false },
        ],
      },
    ];
    const poolIds = new Set([
      'h-cc::m-partial',
      'h-pi::m-partial',
      'h-cc::m-disabled',
      'h-pi::m-disabled',
    ]);
    const counts = countProjectOperatorModels(harnesses, nodes, poolIds);
    const groups = groupProjectModelsByCredential(harnesses, nodes, poolIds);
    assert.equal(counts.enabledModelCount, 1);
    assert.equal(counts.totalModelCount, 2);
    assert.equal(counts.routeCount, 1);
    assert.equal(
      counts.enabledModelCount,
      groups.reduce((sum, g) => sum + g.enabledCount, 0),
    );
  });

  it('matches modal counts when filtered through getUsableProjectOperatorModels with offline nodes', () => {
    const nodes: OperatorNodeLike[] = [
      { id: 'n1', name: 'local-win', enabled: true, status: 'online' },
      { id: 'n2', name: 'offline-node', enabled: true, status: 'offline' },
    ];
    const harnesses = [
      {
        id: 'h-online',
        adapterId: 'claude-code',
        name: 'Claude Code',
        nodeId: 'n1',
        enabled: true,
        availability: 'available',
        credentialId: 'cred-a',
        credentialName: 'Cred A',
        credentialKind: 'api' as const,
        models: [{ id: 'm1', name: 'M1', enabled: true }],
      },
      {
        id: 'h-offline',
        adapterId: 'pi',
        name: 'Pi',
        nodeId: 'n2',
        enabled: true,
        availability: 'available',
        credentialId: 'cred-b',
        credentialName: 'Cred B',
        credentialKind: 'api' as const,
        models: [{ id: 'm2', name: 'M2', enabled: true }],
      },
    ];
    const globalPool = new Set(['h-online::m1', 'h-offline::m2']);
    const modalEntries = getUsableProjectOperatorModels(harnesses, nodes, globalPool, {
      includeProjectDisabled: true,
    });
    const projectPoolIds = new Set(modalEntries.map((e) => `${e.harness.id}::${e.model.id}`));
    const usableHarnesses = harnesses
      .map((h) => ({ ...h, models: h.models.filter((m) => projectPoolIds.has(`${h.id}::${m.id}`)) }))
      .filter((h) => h.models.length > 0);
    const counts = countProjectOperatorModels(usableHarnesses, nodes, projectPoolIds);
    assert.equal(counts.enabledModelCount, 1);
    assert.equal(counts.totalModelCount, 1);
    assert.equal(counts.routeCount, 1);
  });
});

describe('subscription pinned model helpers', () => {
  it('splits enabled pinned models from legacy disabled candidates and saves only enabled ones', () => {
    const { selected, candidates } = splitSubscriptionModels([
      { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', protocols: [], defaultPerm: 'workspace-auto', enabled: true },
      { id: 'old-disabled-1', name: 'Old Disabled', protocols: [], defaultPerm: 'workspace-auto', enabled: false },
    ]);
    assert.equal(selected.length, 1);
    assert.equal(selected[0]!.id, 'gemini-2.5-pro');
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0]!.id, 'old-disabled-1');

    const merged = mergeCandidateModels(candidates, [
      { id: 'old-disabled-1', name: 'Old Disabled' },
      { id: 'o3', name: 'o3' },
    ]);
    assert.equal(merged.added, 1);
    assert.equal(merged.candidates.length, 2);

    const payload = buildPinnedSubscriptionModelsPayload(selected);
    assert.equal(payload.length, 1);
    assert.equal(payload[0]!.id, 'gemini-2.5-pro');
    assert.equal(payload[0]!.enabled, true);
  });
});

describe('CommanderEngineSwitcher route hygiene', () => {
  it('filters disabled models and formats hints without duplicate segments', () => {
    const options = buildCredentialRouteOptions([
      {
        id: 'h-ag',
        adapterId: 'antigravity',
        name: 'antigravity',
        nodeId: 'n1',
        enabled: true,
        availability: 'available',
        credentialId: 'sub-ag',
        credentialName: 'antigravity',
        credentialKind: 'subscription',
        models: [
          { id: 'm-on', name: 'Model On', enabled: true },
          { id: 'm-off', name: 'Model Off', enabled: false },
        ],
      },
    ]);
    assert.equal(options.length, 1);
    assert.equal(options[0]!.modelId, 'm-on');
    assert.equal(formatUniqueRouteHint(['Antigravity', 'antigravity', 'local']), 'Antigravity · local');
  });
});
