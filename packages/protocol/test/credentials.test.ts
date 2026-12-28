import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CredentialAdapterIdSchema,
  CredentialCandidateSchema,
  CredentialEndpointsOverrideHelper,
  CredentialKindSchema,
  CredentialNodeStatusSchema,
  CredentialPublicSchema,
  CredentialSchema,
  CreateSubscriptionCredentialRequestSchema,
  HarnessConfigSchema,
  HarnessModeSchema,
  ModelConfigSchema,
  UpdateCredentialNodesRequestSchema,
  adapterToCredentialProtocols,
  deriveProtocolEndpointUrl,
  resolveCompatibleAdaptersForProtocols,
  resolveEffectiveAdaptersForCredential,
  type Credential,
} from '../src/index.ts';

const NOW = '2026-01-01T00:00:00.000Z';

/** Legacy API credential: no kind / baseUrl / enabledAdapters / nodeIds / subscription. */
function legacyApiCredential(): Record<string, unknown> {
  return {
    id: 'cred-legacy',
    name: 'Legacy relay',
    apiKey: 'sk-legacy',
    endpoints: [{ protocol: 'anthropic', baseUrl: 'https://relay.example.com' }],
    models: [],
    customHeaders: {},
    priority: 0,
    enabled: true,
    fixAnthropicUsage: false,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function apiCredential(overrides: Record<string, unknown> = {}): Credential {
  return CredentialSchema.parse({
    id: 'cred-api',
    name: 'API relay',
    apiKey: 'sk-test',
    baseUrl: 'https://relay.example.com',
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  });
}

function subscriptionCredential(overrides: Record<string, unknown> = {}): Credential {
  return CredentialSchema.parse({
    id: 'cred-sub',
    name: '订阅',
    kind: 'subscription',
    apiKey: '',
    subscription: { adapterId: 'claude-code', nodeId: 'node-1' },
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  });
}

/* ============================================================
   1. Legacy API credentials stay 100% backward compatible
   ============================================================ */

test('legacy API credential parses with the new defaults', () => {
  const parsed = CredentialSchema.parse(legacyApiCredential());
  assert.equal(parsed.kind, 'api');
  assert.equal(parsed.baseUrl, '');
  assert.equal(parsed.enabledAdapters, undefined);
  assert.deepEqual(parsed.nodeIds, []);
  assert.equal(parsed.subscription, null);
  // Legacy fields are untouched.
  assert.equal(parsed.apiKey, 'sk-legacy');
  assert.equal(parsed.endpoints.length, 1);
  assert.equal(parsed.endpoints[0].protocol, 'anthropic');
  assert.equal(parsed.endpoints[0].enabled, true);
  assert.equal(parsed.endpoints[0].lastTestedAt, null);
  assert.equal(parsed.priority, 0);
  assert.equal(parsed.enabled, true);
  assert.equal(parsed.fixAnthropicUsage, false);
});

test('minimal legacy credential (only id / name / timestamps) still parses', () => {
  const parsed = CredentialSchema.parse({
    id: 'cred-min',
    name: 'minimal',
    createdAt: NOW,
    updatedAt: NOW,
  });
  assert.equal(parsed.kind, 'api');
  assert.equal(parsed.apiKey, '');
  assert.equal(parsed.baseUrl, '');
  assert.deepEqual(parsed.endpoints, []);
  assert.deepEqual(parsed.models, []);
  assert.deepEqual(parsed.customHeaders, {});
  assert.equal(parsed.enabledAdapters, undefined);
  assert.deepEqual(parsed.nodeIds, []);
  assert.equal(parsed.subscription, null);
});

test('credential kind / adapter enums expose the agreed contract', () => {
  assert.deepEqual(CredentialKindSchema.options, ['api', 'subscription']);
  assert.deepEqual(CredentialAdapterIdSchema.options, [
    'claude-code',
    'codex',
    'pi',
    'antigravity',
    'grok-build',
  ]);
});

/* ============================================================
   2. Subscription credentials
   ============================================================ */

test('subscription credential parses with an empty api key', () => {
  const parsed = subscriptionCredential({
    subscription: { adapterId: 'claude-code', nodeId: 'node-1', nodeName: 'MacBook' },
  });
  assert.equal(parsed.kind, 'subscription');
  assert.equal(parsed.apiKey, '');
  const sub = parsed.subscription;
  assert.ok(sub);
  assert.equal(sub.adapterId, 'claude-code');
  assert.equal(sub.nodeId, 'node-1');
  assert.equal(sub.nodeName, 'MacBook');
  assert.equal(sub.authStatus, 'unknown');
  assert.equal(sub.cliVersion, null);
  assert.equal(sub.detectedAt, null);
});

test('subscription keeps the offline node name snapshot and auth status', () => {
  const parsed = subscriptionCredential({
    subscription: {
      adapterId: 'antigravity',
      nodeId: 'node-9',
      nodeName: '离线节点',
      authStatus: 'offline',
      cliVersion: '1.5.31',
      detectedAt: NOW,
    },
  });
  assert.equal(parsed.subscription?.nodeName, '离线节点');
  assert.equal(parsed.subscription?.authStatus, 'offline');
  assert.equal(parsed.subscription?.cliVersion, '1.5.31');
  assert.equal(parsed.subscription?.detectedAt, NOW);
});

test('subscription rejects unknown adapter ids and empty node ids', () => {
  assert.throws(
    () =>
      subscriptionCredential({
        subscription: { adapterId: 'unknown-adapter', nodeId: 'node-1' },
      }),
    /invalid_enum_value/,
  );
  assert.throws(
    () => subscriptionCredential({ subscription: { adapterId: 'pi', nodeId: '' } }),
    /too_small/,
  );
});

test('public credential keeps the new fields, drops apiKey and accepts nodeStatuses', () => {
  const cred = apiCredential({
    kind: 'api',
    enabledAdapters: ['claude-code', 'pi'],
    nodeIds: ['node-1', 'node-2'],
  });
  const { apiKey, ...rest } = cred;
  assert.ok(apiKey.length > 0);

  const pub = CredentialPublicSchema.parse({
    ...rest,
    hasApiKey: true,
    apiKeyMasked: 'sk-***',
    nodeStatuses: [
      {
        nodeId: 'node-1',
        nodeName: 'MacBook',
        status: 'online',
        cliReady: { 'claude-code': true, codex: false },
      },
      { nodeId: 'node-2', nodeName: '离线节点', status: 'offline', enabled: false },
    ],
  });
  assert.equal('apiKey' in pub, false);
  assert.equal(pub.kind, 'api');
  assert.equal(pub.baseUrl, 'https://relay.example.com');
  assert.deepEqual(pub.enabledAdapters, ['claude-code', 'pi']);
  assert.deepEqual(pub.nodeIds, ['node-1', 'node-2']);
  assert.equal(pub.subscription, null);
  assert.equal(pub.nodeStatuses?.length, 2);
  assert.equal(pub.nodeStatuses?.[0].enabled, true);
  assert.equal(pub.nodeStatuses?.[0].cliReady?.['claude-code'], true);
  assert.equal(pub.nodeStatuses?.[1].enabled, false);
  assert.equal(pub.nodeStatuses?.[1].cliReady, undefined);

  const legacyPub = CredentialPublicSchema.parse({
    id: 'cred-legacy',
    name: 'legacy',
    createdAt: NOW,
    updatedAt: NOW,
    hasApiKey: false,
    apiKeyMasked: '',
  });
  assert.equal(legacyPub.nodeStatuses, undefined);
  assert.equal(legacyPub.kind, 'api');
});

test('node status schema requires a non-empty node id', () => {
  const parsed = CredentialNodeStatusSchema.parse({
    nodeId: 'node-1',
    nodeName: 'MacBook',
    status: 'unknown',
  });
  assert.equal(parsed.enabled, true);
  assert.throws(
    () => CredentialNodeStatusSchema.parse({ nodeId: '', nodeName: 'x', status: 'online' }),
    /too_small/,
  );
  assert.throws(
    () => CredentialNodeStatusSchema.parse({ nodeId: 'n', nodeName: 'x', status: 'weird' }),
    /invalid_enum_value/,
  );
});

test('failover candidate accepts an optional credentialKind', () => {
  const base = {
    credentialId: 'cred-1',
    credentialName: 'relay',
    protocol: 'anthropic',
    baseUrl: 'https://relay.example.com',
    apiKey: 'sk-test',
    customHeaders: {},
    priority: 0,
  };
  assert.equal(CredentialCandidateSchema.parse(base).credentialKind, undefined);
  assert.equal(
    CredentialCandidateSchema.parse({ ...base, credentialKind: 'api' }).credentialKind,
    'api',
  );
  assert.throws(
    () => CredentialCandidateSchema.parse({ ...base, credentialKind: 'bogus' }),
    /invalid_enum_value/,
  );
});

/* ============================================================
   3. deriveProtocolEndpointUrl
   ============================================================ */

test('deriveProtocolEndpointUrl: bare domain', () => {
  assert.equal(
    deriveProtocolEndpointUrl('https://api.example.com', 'openai-responses'),
    'https://api.example.com/v1',
  );
  assert.equal(
    deriveProtocolEndpointUrl('https://api.example.com', 'openai-chat'),
    'https://api.example.com/v1',
  );
  assert.equal(
    deriveProtocolEndpointUrl('https://api.example.com', 'openai-audio'),
    'https://api.example.com/v1',
  );
  assert.equal(
    deriveProtocolEndpointUrl('https://api.example.com', 'anthropic'),
    'https://api.example.com',
  );
});

test('deriveProtocolEndpointUrl: explicit paths are preserved', () => {
  assert.equal(
    deriveProtocolEndpointUrl('https://host/api/paas/v4', 'openai-chat'),
    'https://host/api/paas/v4',
  );
  assert.equal(
    deriveProtocolEndpointUrl('https://host/compatible-mode/v1', 'openai-responses'),
    'https://host/compatible-mode/v1',
  );
  assert.equal(
    deriveProtocolEndpointUrl('https://host/api/anthropic', 'anthropic'),
    'https://host/api/anthropic',
  );
  // Anthropic drops a trailing /v1 (SDK appends /v1/messages itself).
  assert.equal(deriveProtocolEndpointUrl('https://host/v1', 'anthropic'), 'https://host');
  assert.equal(deriveProtocolEndpointUrl('https://host/v1', 'openai-responses'), 'https://host/v1');
  assert.equal(deriveProtocolEndpointUrl('https://host/v1/v1', 'openai-chat'), 'https://host/v1');
});

test('deriveProtocolEndpointUrl: trailing slashes are trimmed', () => {
  assert.equal(deriveProtocolEndpointUrl('https://host/', 'openai-chat'), 'https://host/v1');
  assert.equal(deriveProtocolEndpointUrl('https://host/', 'anthropic'), 'https://host');
  assert.equal(deriveProtocolEndpointUrl('https://host/api//', 'openai-chat'), 'https://host/api');
  assert.equal(deriveProtocolEndpointUrl('https://host/api/', 'anthropic'), 'https://host/api');
});

test('deriveProtocolEndpointUrl: empty / invalid input yields an empty string', () => {
  assert.equal(deriveProtocolEndpointUrl('', 'openai-chat'), '');
  assert.equal(deriveProtocolEndpointUrl('   ', 'anthropic'), '');
  assert.equal(deriveProtocolEndpointUrl('not-a-url', 'openai-responses'), '');
  assert.equal(deriveProtocolEndpointUrl('ftp://host', 'openai-responses'), '');
});

/* ============================================================
   4. Adapter resolution
   ============================================================ */

test('resolveCompatibleAdaptersForProtocols: single protocol is native-only', () => {
  assert.deepEqual(resolveCompatibleAdaptersForProtocols(['anthropic']), ['claude-code', 'pi']);
  assert.deepEqual(resolveCompatibleAdaptersForProtocols(['openai-responses']), [
    'codex',
    'pi',
    'grok-build',
  ]);
  assert.deepEqual(resolveCompatibleAdaptersForProtocols(['openai-chat']), ['pi', 'grok-build']);
  assert.deepEqual(resolveCompatibleAdaptersForProtocols(['openai-audio']), []);
  assert.deepEqual(resolveCompatibleAdaptersForProtocols([]), []);
});

test('adapterToCredentialProtocols: grok-build supports OpenAI Chat and Responses', () => {
  assert.deepEqual(adapterToCredentialProtocols('grok-build'), [
    'openai-chat',
    'openai-responses',
  ]);
});

test('resolveCompatibleAdaptersForProtocols: multi protocol is de-duplicated in stable order', () => {
  assert.deepEqual(
    resolveCompatibleAdaptersForProtocols(['anthropic', 'openai-responses']),
    ['claude-code', 'codex', 'pi', 'grok-build'],
  );
  assert.deepEqual(
    resolveCompatibleAdaptersForProtocols(['openai-responses', 'anthropic']),
    ['claude-code', 'codex', 'pi', 'grok-build'],
  );
  assert.deepEqual(
    resolveCompatibleAdaptersForProtocols(['anthropic', 'anthropic', 'openai-chat']),
    ['claude-code', 'pi', 'grok-build'],
  );
  // Antigravity speaks no credential API protocol (pure CLI subscription).
  assert.deepEqual(
    resolveCompatibleAdaptersForProtocols([
      'anthropic',
      'openai-responses',
      'openai-chat',
      'openai-audio',
    ]),
    ['claude-code', 'codex', 'pi', 'grok-build'],
  );
});

test('resolveEffectiveAdaptersForCredential: api credential without explicit selection', () => {
  const cred = apiCredential({
    endpoints: [
      { protocol: 'anthropic', baseUrl: 'https://relay.example.com' },
      { protocol: 'openai-chat', baseUrl: 'https://relay.example.com/v1' },
    ],
  });
  assert.deepEqual(resolveEffectiveAdaptersForCredential(cred), [
    'claude-code',
    'pi',
    'grok-build',
  ]);

  const nulled = apiCredential({
    endpoints: [{ protocol: 'openai-responses', baseUrl: 'https://relay.example.com/v1' }],
    enabledAdapters: null,
  });
  assert.deepEqual(resolveEffectiveAdaptersForCredential(nulled), ['codex', 'pi', 'grok-build']);
});

test('resolveEffectiveAdaptersForCredential: explicit selection narrows but never widens', () => {
  const endpoints = [
    { protocol: 'anthropic', baseUrl: 'https://relay.example.com' },
    { protocol: 'openai-chat', baseUrl: 'https://relay.example.com/v1' },
  ];
  const narrowed = apiCredential({ endpoints, enabledAdapters: ['codex', 'pi'] });
  assert.deepEqual(resolveEffectiveAdaptersForCredential(narrowed), ['pi']);

  const kept = apiCredential({ endpoints, enabledAdapters: ['claude-code', 'pi'] });
  assert.deepEqual(resolveEffectiveAdaptersForCredential(kept), ['claude-code', 'pi']);

  const deduped = apiCredential({ endpoints, enabledAdapters: ['pi', 'pi'] });
  assert.deepEqual(resolveEffectiveAdaptersForCredential(deduped), ['pi']);

  const none = apiCredential({ endpoints, enabledAdapters: [] });
  assert.deepEqual(resolveEffectiveAdaptersForCredential(none), []);
});

test('resolveEffectiveAdaptersForCredential: disabled endpoints do not contribute', () => {
  const cred = apiCredential({
    endpoints: [
      { protocol: 'anthropic', baseUrl: 'https://relay.example.com', enabled: false },
      { protocol: 'openai-responses', baseUrl: 'https://relay.example.com/v1', enabled: true },
    ],
  });
  assert.deepEqual(resolveEffectiveAdaptersForCredential(cred), ['codex', 'pi', 'grok-build']);

  const allDisabled = apiCredential({
    endpoints: [{ protocol: 'anthropic', baseUrl: 'https://relay.example.com', enabled: false }],
  });
  assert.deepEqual(resolveEffectiveAdaptersForCredential(allDisabled), []);
});

test('resolveEffectiveAdaptersForCredential: subscription credentials resolve to their adapter', () => {
  const sub = subscriptionCredential({
    subscription: { adapterId: 'antigravity', nodeId: 'node-1' },
    // Endpoints / explicit selection must be ignored for subscriptions.
    endpoints: [{ protocol: 'anthropic', baseUrl: 'https://relay.example.com' }],
    enabledAdapters: ['pi'],
  });
  assert.deepEqual(resolveEffectiveAdaptersForCredential(sub), ['antigravity']);

  const detached = subscriptionCredential({ subscription: null });
  assert.deepEqual(resolveEffectiveAdaptersForCredential(detached), []);

  const grokSub = subscriptionCredential({
    subscription: { adapterId: 'grok-build', nodeId: 'node-2' },
    endpoints: [{ protocol: 'anthropic', baseUrl: 'https://relay.example.com' }],
    enabledAdapters: ['pi'],
  });
  assert.deepEqual(resolveEffectiveAdaptersForCredential(grokSub), ['grok-build']);
});

test('resolveEffectiveAdaptersForCredential: grok-build explicit selection respects protocol compatibility', () => {
  const openaiCred = apiCredential({
    endpoints: [{ protocol: 'openai-chat', baseUrl: 'https://relay.example.com/v1' }],
    enabledAdapters: ['grok-build'],
  });
  assert.deepEqual(resolveEffectiveAdaptersForCredential(openaiCred), ['grok-build']);

  const anthropicOnly = apiCredential({
    endpoints: [{ protocol: 'anthropic', baseUrl: 'https://relay.example.com' }],
    enabledAdapters: ['grok-build'],
  });
  assert.deepEqual(resolveEffectiveAdaptersForCredential(anthropicOnly), []);
});

/* ============================================================
   5. Harness / model routing identifiers
   ============================================================ */

test('ModelConfigSchema carries credentialId / credentialName / credentialKind', () => {
  const base = {
    id: 'model-1',
    harnessId: 'harness-1',
    name: 'claude-sonnet-4',
    source: 'detected',
    enabled: true,
    defaultPerm: 'workspace-auto',
    note: '',
  };

  const withCredential = ModelConfigSchema.parse({
    ...base,
    credentialId: 'cred-1',
    credentialName: 'Relay',
    credentialKind: 'subscription',
  });
  assert.equal(withCredential.credentialId, 'cred-1');
  assert.equal(withCredential.credentialName, 'Relay');
  assert.equal(withCredential.credentialKind, 'subscription');

  const legacy = ModelConfigSchema.parse(base);
  assert.equal(legacy.credentialId, undefined);
  assert.equal(legacy.credentialName, undefined);
  assert.equal(legacy.credentialKind, undefined);

  const nulled = ModelConfigSchema.parse({
    ...base,
    credentialId: null,
    credentialName: null,
    credentialKind: null,
  });
  assert.equal(nulled.credentialId, null);
  assert.equal(nulled.credentialName, null);
  assert.equal(nulled.credentialKind, null);

  assert.throws(
    () => ModelConfigSchema.parse({ ...base, credentialKind: 'bogus' }),
    /invalid_enum_value/,
  );
});

test('HarnessConfigSchema carries credentialId / credentialName / credentialKind', () => {
  const base = {
    id: 'harness-1',
    adapterId: 'claude-code',
    name: 'Claude Code',
    protocol: 'anthropic',
    enabled: true,
    note: '',
    lastSyncedAt: null,
    models: [],
    nodes: ['node-1'],
  };

  const withCredential = HarnessConfigSchema.parse({
    ...base,
    credentialId: 'cred-1',
    credentialName: 'Relay',
    credentialKind: 'api',
  });
  assert.equal(withCredential.credentialId, 'cred-1');
  assert.equal(withCredential.credentialName, 'Relay');
  assert.equal(withCredential.credentialKind, 'api');
  assert.equal(withCredential.mode, 'sdk');

  const legacy = HarnessConfigSchema.parse(base);
  assert.equal(legacy.credentialId, undefined);
  assert.equal(legacy.credentialName, undefined);
  assert.equal(legacy.credentialKind, undefined);
  assert.equal(legacy.preferredCredentialId, null);

  assert.throws(
    () => HarnessConfigSchema.parse({ ...base, credentialKind: 'bogus' }),
    /invalid_enum_value/,
  );
});

test('HarnessModeSchema stays sdk / cli (wire compatible with node-daemon)', () => {
  assert.deepEqual(HarnessModeSchema.options, ['sdk', 'cli']);
});

/* ============================================================
   Shared request schemas
   ============================================================ */

test('CreateSubscriptionCredentialRequestSchema validates the minimal payload', () => {
  const parsed = CreateSubscriptionCredentialRequestSchema.parse({
    name: 'Claude Code 订阅',
    adapterId: 'claude-code',
    nodeId: 'node-1',
  });
  assert.equal(parsed.name, 'Claude Code 订阅');
  assert.equal(parsed.adapterId, 'claude-code');
  assert.equal(parsed.nodeId, 'node-1');
  assert.equal(parsed.nodeName, undefined);
  assert.equal(parsed.models, undefined);
  assert.equal(parsed.enabled, undefined);

  const full = CreateSubscriptionCredentialRequestSchema.parse({
    name: 'Pi 订阅',
    adapterId: 'pi',
    nodeId: 'node-2',
    nodeName: 'MacBook',
    models: [{ id: 'm1', name: 'pi-model' }],
    enabled: false,
  });
  assert.equal(full.nodeName, 'MacBook');
  assert.equal(full.models?.length, 1);
  assert.equal(full.models?.[0].enabled, true);
  assert.equal(full.enabled, false);

  assert.throws(
    () =>
      CreateSubscriptionCredentialRequestSchema.parse({
        name: '',
        adapterId: 'pi',
        nodeId: 'node-1',
      }),
    /too_small/,
  );
  assert.throws(
    () =>
      CreateSubscriptionCredentialRequestSchema.parse({
        name: 'x',
        adapterId: 'pi',
        nodeId: '',
      }),
    /too_small/,
  );
  assert.throws(
    () =>
      CreateSubscriptionCredentialRequestSchema.parse({
        name: 'x',
        adapterId: 'nope',
        nodeId: 'node-1',
      }),
    /invalid_enum_value/,
  );
});

test('UpdateCredentialNodesRequestSchema requires an explicit node id list', () => {
  assert.deepEqual(UpdateCredentialNodesRequestSchema.parse({ nodeIds: [] }).nodeIds, []);
  assert.deepEqual(
    UpdateCredentialNodesRequestSchema.parse({ nodeIds: ['node-1', 'node-2'] }).nodeIds,
    ['node-1', 'node-2'],
  );
  assert.throws(() => UpdateCredentialNodesRequestSchema.parse({}), /invalid_type/);
  assert.throws(() => UpdateCredentialNodesRequestSchema.parse({ nodeIds: [''] }), /too_small/);
});

test('CredentialEndpointsOverrideHelper applies overrides on top of the single base URL', () => {
  const helper = CredentialEndpointsOverrideHelper;

  assert.equal(
    helper.resolve('anthropic', 'https://relay.example.com', null),
    'https://relay.example.com',
  );
  assert.equal(
    helper.resolve('openai-chat', 'https://relay.example.com', undefined),
    'https://relay.example.com/v1',
  );
  assert.equal(
    helper.resolve('openai-chat', 'https://relay.example.com', { 'openai-chat': 'https://other/v2' }),
    'https://other/v2',
  );
  // Blank overrides fall back to the derived single base URL.
  assert.equal(
    helper.resolve('openai-responses', 'https://relay.example.com', { 'openai-responses': '  ' }),
    'https://relay.example.com/v1',
  );
  assert.equal(helper.resolve('anthropic', '', {}), '');

  const endpoints = helper.build(
    'https://relay.example.com',
    ['anthropic', 'openai-chat'],
    { anthropic: 'https://anthropic.example.com/v1' },
  );
  assert.deepEqual(endpoints, [
    {
      protocol: 'anthropic',
      baseUrl: 'https://anthropic.example.com',
      enabled: true,
      lastTestedAt: null,
      lastTestOk: null,
      lastTestError: null,
    },
    {
      protocol: 'openai-chat',
      baseUrl: 'https://relay.example.com/v1',
      enabled: true,
      lastTestedAt: null,
      lastTestOk: null,
      lastTestError: null,
    },
  ]);

  assert.deepEqual(helper.schema.parse(undefined), {});
});
