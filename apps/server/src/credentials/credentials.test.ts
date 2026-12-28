import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  adapterToCredentialProtocols,
  isCredentialHttpUrl,
  normalizeCredentialBaseUrl,
  type Credential,
  type CredentialModel,
  type ModelConfig,
} from '@super-agent/protocol';
import {
  CredentialStore,
  backfillCredentialCustomHeaders,
  backfillCredentialModelContext1m,
  deriveModelsForSdkHarness,
  initCredentialsSchema,
  isAutoCredentialNote,
  maskApiKey,
  migrateLegacyHarnessCredentials,
  stripAutoCredentialNote,
} from './credential-store.js';
import {
  buildModelListUrls,
  fetchCredentialModels,
  resolveCredentialCandidates,
  sanitizeCredentialError,
  testCredentialProtocol,
} from './credential-probe.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/* ============================================================
   Legacy auto credential note cleanup
   ============================================================ */

test('auto credential note helpers only match pure credential labels', () => {
  assert.equal(isAutoCredentialNote('凭据：Relay'), true);
  assert.equal(isAutoCredentialNote('凭据: relay-a'), true);
  assert.equal(isAutoCredentialNote(' 凭据：Relay '), true);
  assert.equal(isAutoCredentialNote('凭据：Relay 手写备注'), false);
  assert.equal(isAutoCredentialNote('凭据：'), false);
  assert.equal(isAutoCredentialNote('主力写代码，优先派单'), false);
  assert.equal(isAutoCredentialNote(''), false);
  assert.equal(isAutoCredentialNote(null), false);

  assert.equal(stripAutoCredentialNote('凭据：Relay'), '');
  assert.equal(stripAutoCredentialNote('凭据：Relay 手写备注'), '凭据：Relay 手写备注');
  assert.equal(stripAutoCredentialNote('主力写代码，优先派单'), '主力写代码，优先派单');
  assert.equal(stripAutoCredentialNote(undefined), '');
});

/* ============================================================
   Protocol mapping & masking
   ============================================================ */

test('adapterToCredentialProtocols maps known adapters and tolerates unknown ids', () => {
  assert.deepEqual(adapterToCredentialProtocols('claude-code'), ['anthropic']);
  // codex pins `wire_api = "responses"`, so `openai-chat` must never match it.
  assert.deepEqual(adapterToCredentialProtocols('codex'), ['openai-responses']);
  // Pi is a pure-Node multi-protocol SDK adapter supporting Anthropic,
  // OpenAI Chat Completions, and OpenAI Responses endpoints.
  assert.deepEqual(adapterToCredentialProtocols('pi'), [
    'anthropic',
    'openai-chat',
    'openai-responses',
  ]);
  assert.deepEqual(adapterToCredentialProtocols('feishu-asr'), ['openai-audio']);
  assert.deepEqual(adapterToCredentialProtocols('something-else'), []);
});

test('codex credentials resolution never falls through to openai-chat-only wallets', () => {
  const credentials: Credential[] = [
    {
      id: 'cred-chat-only',
      name: 'Chat Only',
      kind: 'api',
      baseUrl: '',
      nodeIds: [],
      subscription: null,
      apiKey: 'sk-chat-00000001',
      endpoints: [
        {
          protocol: 'openai-chat',
          baseUrl: 'https://chat.example.com/v1',
          enabled: true,
          lastTestedAt: null,
          lastTestOk: null,
          lastTestError: null,
        },
      ],
      models: [
        {
          id: 'gpt-5-codex',
          name: 'GPT-5 Codex',
          protocols: ['openai-chat'],
          defaultPerm: 'workspace-auto',
          enabled: true,
        },
      ],
      customHeaders: {},
      fixAnthropicUsage: false,
      priority: 0,
      enabled: true,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
    {
      id: 'cred-responses',
      name: 'Responses',
      kind: 'api',
      baseUrl: '',
      nodeIds: [],
      subscription: null,
      apiKey: 'sk-resp-00000002',
      endpoints: [
        {
          protocol: 'openai-responses',
          baseUrl: 'https://resp.example.com/v1',
          enabled: true,
          lastTestedAt: null,
          lastTestOk: null,
          lastTestError: null,
        },
      ],
      models: [
        {
          id: 'gpt-5-codex',
          name: 'GPT-5 Codex',
          protocols: ['openai-responses'],
          defaultPerm: 'workspace-auto',
          enabled: true,
        },
      ],
      customHeaders: {},
      fixAnthropicUsage: false,
      priority: 3,
      enabled: true,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
  ];

  // Only the protocols reported for `codex` are queried for candidate resolution.
  const codexProtocols = adapterToCredentialProtocols('codex');
  assert.deepEqual(codexProtocols, ['openai-responses']);
  const resolved = codexProtocols.flatMap((protocol) =>
    resolveCredentialCandidates(credentials, { protocol, modelId: 'gpt-5-codex' }),
  );
  assert.deepEqual(resolved.map((c) => c.credentialId), ['cred-responses']);
  assert.deepEqual(resolved.map((c) => c.protocol), ['openai-responses']);

  // The chat-only wallet stays usable for `openai-chat` consumers (deepseek).
  const chatResolved = resolveCredentialCandidates(credentials, {
    protocol: 'openai-chat',
    modelId: 'gpt-5-codex',
  });
  assert.deepEqual(chatResolved.map((c) => c.credentialId), ['cred-chat-only']);
});

test('maskApiKey masks keys without exposing middle bytes', () => {
  assert.equal(maskApiKey('sk-super-secret-1234'), 'sk-••••1234');
  assert.equal(maskApiKey(''), '');
  assert.equal(maskApiKey('short'), '••••••••');
});

/* ============================================================
   CredentialStore CRUD & public masking
   ============================================================ */

test('CredentialStore CRUD, masking, and empty-key update preserve behavior', () => {
  const db = new DatabaseSync(':memory:');
  initCredentialsSchema(db);
  const store = new CredentialStore(db);

  const secret = 'sk-super-secret-1234';
  const created = store.createCredential({
    name: 'OpenCode Relay',
    apiKey: secret,
    endpoints: [
      { protocol: 'anthropic', baseUrl: 'https://opencode.ai/zen' },
      { protocol: 'openai-chat', baseUrl: 'https://opencode.ai/v1', enabled: false },
    ],
    models: [
      { id: 'claude-opus-4-6', name: 'Claude Opus', protocols: ['anthropic'], tier: 'strong' },
    ],
    priority: 2,
  });

  assert.equal(created.hasApiKey, true);
  assert.equal(created.apiKeyMasked, 'sk-••••1234');
  assert.equal(Object.prototype.hasOwnProperty.call(created, 'apiKey'), false);
  assert.equal(JSON.stringify(store.listCredentials()).includes(secret), false);
  assert.equal(created.priority, 2);
  assert.equal(created.endpoints.length, 2);
  assert.equal(created.endpoints[1].enabled, false);
  assert.equal(created.endpoints[0].baseUrl, 'https://opencode.ai/zen');
  assert.equal(created.models[0].defaultPerm, 'workspace-auto');
  assert.equal(created.models[0].enabled, true);

  // Internal view exposes the real key for server-side dispatch.
  const internal = store.getCredentialInternal(created.id);
  assert.equal(internal?.apiKey, secret);

  // Empty key update must retain the stored secret.
  const renamed = store.updateCredential(created.id, { name: 'Renamed', apiKey: '   ' });
  assert.equal(renamed?.name, 'Renamed');
  assert.equal(renamed?.hasApiKey, true);
  assert.equal(store.getCredentialInternal(created.id)?.apiKey, secret);

  // Non-empty key update replaces the secret.
  const rotated = store.updateCredential(created.id, { apiKey: 'sk-rotated-key-9999' });
  assert.equal(rotated?.apiKeyMasked, 'sk-••••9999');
  assert.equal(store.getCredentialInternal(created.id)?.apiKey, 'sk-rotated-key-9999');

  // Updating endpoints preserves models.
  const withTest = store.recordEndpointTestResult(created.id, 'anthropic', {
    ok: false,
    error: '鉴权失败（HTTP 401）',
  });
  assert.equal(withTest?.endpoints[0].lastTestOk, false);
  assert.equal(withTest?.endpoints[0].lastTestError, '鉴权失败（HTTP 401）');
  assert.ok(withTest?.endpoints[0].lastTestedAt);
  assert.equal(withTest?.models.length, 1);

  const okTest = store.recordEndpointTestResult(created.id, 'anthropic', { ok: true });
  assert.equal(okTest?.endpoints[0].lastTestOk, true);
  assert.equal(okTest?.endpoints[0].lastTestError, null);

  assert.equal(store.deleteCredential(created.id), true);
  assert.equal(store.getCredential(created.id), null);
  assert.equal(store.deleteCredential(created.id), false);
  db.close();
});

test('CredentialStore persists, trims, updates, and clears customHeaders', () => {
  const db = new DatabaseSync(':memory:');
  const store = new CredentialStore(db);

  const created = store.createCredential({
    name: 'Headers Relay',
    apiKey: 'sk-headers-1234',
    customHeaders: {
      ' x-opencode-session ': ' {{session_id}} ',
      '': 'dropped',
      'X-Static': ' yes ',
    },
  });
  assert.deepEqual(created.customHeaders, {
    'x-opencode-session': '{{session_id}}',
    'X-Static': 'yes',
  });
  assert.deepEqual(store.getCredential(created.id)?.customHeaders, created.customHeaders);
  assert.deepEqual(store.listCredentials()[0].customHeaders, created.customHeaders);
  const internal = store.getCredentialInternal(created.id)!;
  assert.deepEqual(internal.customHeaders, created.customHeaders);

  // Updating other fields preserves customHeaders.
  const renamed = store.updateCredential(created.id, { name: 'Renamed Headers' });
  assert.deepEqual(renamed?.customHeaders, created.customHeaders);

  // Explicit headers replace; explicit {} clears.
  const updated = store.updateCredential(created.id, {
    customHeaders: { Authorization: 'Bearer custom', 'X-New': 'v' },
  });
  assert.deepEqual(updated?.customHeaders, { Authorization: 'Bearer custom', 'X-New': 'v' });
  const cleared = store.updateCredential(created.id, { customHeaders: {} });
  assert.deepEqual(cleared?.customHeaders, {});
  db.close();
});

test('CredentialStore persists, updates, and reads model context1m', () => {
  const db = new DatabaseSync(':memory:');
  const store = new CredentialStore(db);

  const created = store.createCredential({
    name: 'Anthropic Relay',
    apiKey: 'sk-1m-00000001',
    endpoints: [{ protocol: 'anthropic', baseUrl: 'https://anthropic.example.com' }],
    models: [
      {
        id: 'claude-opus-4-6',
        name: 'Opus',
        protocols: ['anthropic'],
        context1m: true,
      },
    ],
  });
  assert.equal(created.models[0].context1m, true);
  assert.equal(store.getCredentialInternal(created.id)?.models[0].context1m, true);

  const updated = store.updateCredential(created.id, {
    models: [
      {
        id: 'claude-opus-4-6',
        name: 'Opus',
        protocols: ['anthropic'],
        context1m: false,
      },
    ],
  });
  assert.equal(updated?.models[0].context1m, false);
  assert.equal(store.getCredentialInternal(created.id)?.models[0].context1m, false);
  db.close();
});

test('CredentialStore persists USD/CNY pricing, preserves it on updates, and clears via null', () => {
  const db = new DatabaseSync(':memory:');
  const store = new CredentialStore(db);

  const created = store.createCredential({
    name: 'Priced Relay',
    apiKey: 'sk-pricing-0001',
    endpoints: [{ protocol: 'anthropic', baseUrl: 'https://pricing.example.com' }],
    models: [
      {
        id: 'claude-opus-4-6',
        name: 'Opus',
        protocols: ['anthropic'],
        pricing: {
          currency: 'USD',
          inputPerMillion: 5,
          outputPerMillion: 25,
          cacheReadPerMillion: 0.5,
          cacheCreationPerMillion: 6.25,
        },
      },
      {
        id: 'deepseek-chat',
        name: 'DeepSeek',
        protocols: ['openai-chat'],
        pricing: { currency: 'CNY', inputPerMillion: 2, outputPerMillion: 8 },
      },
      {
        id: 'empty-pricing',
        name: 'Empty Pricing',
        protocols: ['openai-chat'],
        pricing: {},
      },
      {
        id: 'null-pricing',
        name: 'Null Pricing',
        protocols: ['openai-chat'],
        pricing: null,
      },
    ],
  });

  const usd = created.models.find((m) => m.id === 'claude-opus-4-6')!;
  assert.deepEqual(usd.pricing, {
    currency: 'USD',
    inputPerMillion: 5,
    outputPerMillion: 25,
    cacheReadPerMillion: 0.5,
    cacheCreationPerMillion: 6.25,
  });
  const cny = created.models.find((m) => m.id === 'deepseek-chat')!;
  assert.deepEqual(cny.pricing, { currency: 'CNY', inputPerMillion: 2, outputPerMillion: 8 });
  for (const id of ['empty-pricing', 'null-pricing']) {
    const model = created.models.find((m) => m.id === id)!;
    assert.equal(Object.prototype.hasOwnProperty.call(model, 'pricing'), false);
  }
  assert.deepEqual(store.getCredentialInternal(created.id)?.models[0].pricing, usd.pricing);
  assert.deepEqual(store.listCredentials()[0].models[0].pricing, usd.pricing);

  // Updating unrelated credential fields preserves existing pricing.
  const renamed = store.updateCredential(created.id, { name: 'Priced Relay Renamed' });
  assert.deepEqual(renamed?.models[0].pricing, usd.pricing);

  // Saving models without pricing preserves stored pricing by model id.
  const preserved = store.updateCredential(created.id, {
    models: [
      { id: 'claude-opus-4-6', name: 'Opus Updated', protocols: ['anthropic'] },
      { id: 'deepseek-chat', name: 'DeepSeek Updated', protocols: ['openai-chat'] },
      { id: 'new-model', name: 'New Model', protocols: ['anthropic'] },
    ],
  });
  assert.deepEqual(
    preserved?.models.find((m) => m.id === 'claude-opus-4-6')?.pricing,
    usd.pricing,
  );
  assert.deepEqual(
    preserved?.models.find((m) => m.id === 'deepseek-chat')?.pricing,
    cny.pricing,
  );
  const added = preserved?.models.find((m) => m.id === 'new-model')!;
  assert.equal(Object.prototype.hasOwnProperty.call(added, 'pricing'), false);

  // Explicit pricing replaces; pricing: null and all-empty objects clear it.
  const updatedPricing = store.updateCredential(created.id, {
    models: [
      {
        id: 'claude-opus-4-6',
        name: 'Opus Updated',
        protocols: ['anthropic'],
        pricing: { currency: 'CNY', inputPerMillion: 10, outputPerMillion: 40 },
      },
      {
        id: 'deepseek-chat',
        name: 'DeepSeek Updated',
        protocols: ['openai-chat'],
        pricing: null,
      },
      {
        id: 'new-model',
        name: 'New Model',
        protocols: ['anthropic'],
        pricing: { currency: 'USD' },
      },
    ],
  });
  assert.deepEqual(
    updatedPricing?.models.find((m) => m.id === 'claude-opus-4-6')?.pricing,
    { currency: 'CNY', inputPerMillion: 10, outputPerMillion: 40 },
  );
  assert.ok(updatedPricing);
  for (const id of ['deepseek-chat', 'new-model']) {
    const clearedModel: CredentialModel = updatedPricing.models.find((m) => m.id === id)!;
    assert.equal(Object.prototype.hasOwnProperty.call(clearedModel, 'pricing'), false);
  }

  // Reloading from SQLite preserves both saved pricing and cleared state.
  const reopened = new CredentialStore(db);
  const persisted = reopened.getCredentialInternal(created.id)!;
  assert.deepEqual(
    persisted.models.find((m) => m.id === 'claude-opus-4-6')?.pricing,
    { currency: 'CNY', inputPerMillion: 10, outputPerMillion: 40 },
  );
  assert.equal(
    Object.prototype.hasOwnProperty.call(
      persisted.models.find((m) => m.id === 'deepseek-chat'),
      'pricing',
    ),
    false,
  );
  db.close();
});

test('legacy credentials DB without pricing columns reads and persists model pricing', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE credentials (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      api_key TEXT NOT NULL DEFAULT '',
      endpoints_json TEXT NOT NULL DEFAULT '[]',
      models_json TEXT NOT NULL DEFAULT '[]',
      priority INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
  const ts = '2026-01-01T00:00:00.000Z';
  db.prepare(
    `INSERT INTO credentials (id, name, api_key, endpoints_json, models_json, priority, enabled, created_at, updated_at)
     VALUES (?, ?, ?, '[]', ?, 0, 1, ?, ?)`,
  ).run(
    'cred-legacy',
    'Legacy Relay',
    'sk-legacy-1234',
    JSON.stringify([{ id: 'legacy-model', name: 'Legacy Model', protocols: ['anthropic'] }]),
    ts,
    ts,
  );

  // Per-model fields live in schemaless models_json; old DBs need no pricing DDL.
  const store = new CredentialStore(db);
  const legacy = store.getCredentialInternal('cred-legacy')!;
  assert.equal(legacy.models[0].pricing, undefined);
  const columns = db.prepare('PRAGMA table_info(credentials)').all() as Array<{ name?: string }>;
  assert.ok(columns.some((column) => column.name === 'custom_headers'));

  const updated = store.updateCredential('cred-legacy', {
    models: [
      {
        id: 'legacy-model',
        name: 'Legacy Model',
        protocols: ['anthropic'],
        pricing: { currency: 'CNY', inputPerMillion: 1.5, outputPerMillion: 6 },
      },
    ],
  });
  assert.deepEqual(updated?.models[0].pricing, {
    currency: 'CNY',
    inputPerMillion: 1.5,
    outputPerMillion: 6,
  });

  const row = db
    .prepare('SELECT models_json FROM credentials WHERE id = ?')
    .get('cred-legacy') as { models_json?: string };
  const storedModels = JSON.parse(String(row.models_json)) as Array<{ pricing?: unknown }>;
  assert.deepEqual(storedModels[0].pricing, {
    currency: 'CNY',
    inputPerMillion: 1.5,
    outputPerMillion: 6,
  });

  const reopened = new CredentialStore(db);
  assert.deepEqual(reopened.getCredentialInternal('cred-legacy')?.models[0].pricing, {
    currency: 'CNY',
    inputPerMillion: 1.5,
    outputPerMillion: 6,
  });
  db.close();
});

test('backfillCredentialModelContext1m backfills once and never overrides explicit values', () => {
  const db = new DatabaseSync(':memory:');
  initCredentialsSchema(db);
  db.exec(`
    CREATE TABLE models (
      harness_id TEXT NOT NULL,
      id TEXT NOT NULL,
      name TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'detected',
      enabled INTEGER NOT NULL DEFAULT 1,
      default_perm TEXT NOT NULL DEFAULT 'workspace-auto',
      note TEXT NOT NULL DEFAULT '',
      tier TEXT,
      context_1m INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (harness_id, id)
    );
  `);
  db.prepare(
    `INSERT INTO models (harness_id, id, name, context_1m) VALUES (?, ?, ?, ?)`,
  ).run('h1', 'claude-opus-4-6', 'Opus', 1);
  db.prepare(
    `INSERT INTO models (harness_id, id, name, context_1m) VALUES (?, ?, ?, ?)`,
  ).run('h1', 'claude-sonnet-4-6', 'Sonnet', 0);

  const ts = '2026-01-01T00:00:00.000Z';
  const insertCred = db.prepare(
    `INSERT INTO credentials (id, name, api_key, endpoints_json, models_json, priority, enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 0, 1, ?, ?)`,
  );
  insertCred.run(
    'cred-anthropic',
    'Anthropic Cred',
    'sk-1',
    JSON.stringify([
      { protocol: 'anthropic', baseUrl: 'https://anthropic.example.com', enabled: true },
    ]),
    JSON.stringify([
      { id: 'claude-opus-4-6', name: 'Opus', protocols: ['anthropic'] },
      { id: 'claude-sonnet-4-6', name: 'Sonnet', protocols: ['anthropic'] },
    ]),
    ts,
    ts,
  );
  insertCred.run(
    'cred-explicit-false',
    'Explicit False',
    'sk-2',
    JSON.stringify([
      { protocol: 'anthropic', baseUrl: 'https://anthropic.example.com', enabled: true },
    ]),
    JSON.stringify([
      {
        id: 'claude-opus-4-6',
        name: 'Opus',
        protocols: ['anthropic'],
        context1m: false,
      },
    ]),
    ts,
    ts,
  );
  insertCred.run(
    'cred-chat-only',
    'Chat Only',
    'sk-3',
    JSON.stringify([
      { protocol: 'openai-chat', baseUrl: 'https://chat.example.com/v1', enabled: true },
    ]),
    JSON.stringify([
      { id: 'claude-opus-4-6', name: 'Opus', protocols: ['openai-chat'] },
    ]),
    ts,
    ts,
  );
  insertCred.run(
    'cred-anthropic-endpoint',
    'Anthropic Endpoint Only',
    'sk-4',
    JSON.stringify([
      { protocol: 'anthropic', baseUrl: 'https://anthropic.example.com', enabled: true },
    ]),
    JSON.stringify([
      { id: 'claude-opus-4-6', name: 'Opus', protocols: ['openai-chat'] },
    ]),
    ts,
    ts,
  );

  // Only models with context_1m=1 in legacy table get considered.
  const updated = backfillCredentialModelContext1m(db);
  assert.equal(updated, 2);

  const store = new CredentialStore(db);
  const anthropic = store.getCredentialInternal('cred-anthropic')!;
  assert.equal(anthropic.models.find((m) => m.id === 'claude-opus-4-6')?.context1m, true);
  assert.equal(
    anthropic.models.find((m) => m.id === 'claude-sonnet-4-6')?.context1m,
    undefined,
  );

  // Explicit false is preserved even though the model speaks anthropic.
  const explicitFalse = store.getCredentialInternal('cred-explicit-false')!;
  assert.equal(explicitFalse.models[0].context1m, false);

  // Neither anthropic protocol nor anthropic endpoint => untouched.
  const chatOnly = store.getCredentialInternal('cred-chat-only')!;
  assert.equal(chatOnly.models[0].context1m, undefined);

  // Credential exposes an anthropic endpoint => eligible even if the model's
  // protocols list does not mention anthropic.
  const endpointOnly = store.getCredentialInternal('cred-anthropic-endpoint')!;
  assert.equal(endpointOnly.models[0].context1m, true);

  // User turns 1M back off; repeated initialization must not re-enable it.
  store.updateCredential('cred-anthropic', {
    models: anthropic.models.map((m) =>
      m.id === 'claude-opus-4-6' ? { ...m, context1m: false } : m,
    ),
  });
  assert.equal(backfillCredentialModelContext1m(db), 0);
  new CredentialStore(db);
  assert.equal(
    store.getCredentialInternal('cred-anthropic')!.models.find(
      (m) => m.id === 'claude-opus-4-6',
    )?.context1m,
    false,
  );
  db.close();
});

/* ============================================================
   SDK engine model derivation (single source of truth)
   ============================================================ */

const LEGACY_MODEL: ModelConfig = {
  id: 'legacy-model',
  harnessId: 'legacy-harness',
  name: 'Legacy Model',
  requestModel: 'legacy-model',
  context1m: false,
  source: 'detected',
  enabled: true,
  defaultPerm: 'workspace-auto',
  note: 'legacy',
  baseUrl: '',
  hasApiKey: false,
  apiKeyMasked: '',
  customHeaders: '',
};

test('deriveModelsForSdkHarness filters by protocol, honors preference, dedupes and falls back', () => {
  const db = new DatabaseSync(':memory:');
  initCredentialsSchema(db);
  const store = new CredentialStore(db);

  const credPreferred = store.createCredential({
    name: 'Preferred Relay',
    apiKey: 'sk-pref-00000001',
    endpoints: [{ protocol: 'anthropic', baseUrl: 'https://pref.example.com' }],
    models: [
      {
        id: 'shared-model',
        name: 'Shared From Preferred',
        protocols: ['anthropic', 'openai-chat'],
        tier: 'strong',
        context1m: false,
      },
      {
        id: 'claude-haiku-4-5',
        name: 'Haiku',
        protocols: ['anthropic'],
        context1m: true,
      },
    ],
    priority: 5,
  });
  const credClaude = store.createCredential({
    name: 'Claude Relay',
    apiKey: 'sk-claude-0000002',
    endpoints: [{ protocol: 'anthropic', baseUrl: 'https://claude.example.com' }],
    models: [
      {
        id: 'shared-model',
        name: 'Shared From Claude',
        protocols: ['anthropic'],
        tier: 'fast',
      },
      {
        id: 'claude-opus-4-6',
        name: 'Opus',
        protocols: ['anthropic'],
        tier: 'strong',
        defaultPerm: 'read-only',
        context1m: true,
      },
      {
        id: 'claude-sonnet-4-6',
        name: 'Sonnet Disabled',
        protocols: ['anthropic'],
        enabled: false,
      },
    ],
    priority: 2,
  });
  const credResponses = store.createCredential({
    name: 'Responses Relay',
    apiKey: 'sk-resp-00000003',
    endpoints: [{ protocol: 'openai-responses', baseUrl: 'https://resp.example.com/v1' }],
    models: [
      {
        id: 'gpt-5-codex',
        name: 'GPT-5 Codex',
        protocols: ['openai-responses'],
        tier: 'strong',
      },
      { id: 'claude-opus-4-6', name: 'Wrong Protocol', protocols: ['openai-chat'] },
    ],
    priority: 0,
  });
  const credChat = store.createCredential({
    name: 'Chat Relay',
    apiKey: 'sk-chat-00000004',
    endpoints: [{ protocol: 'openai-chat', baseUrl: 'https://chat.example.com/v1' }],
    models: [
      {
        id: 'deepseek-chat',
        name: 'DeepSeek Chat',
        protocols: ['openai-chat'],
        context1m: true,
      },
      {
        id: 'deepseek-reasoner',
        name: 'DeepSeek Reasoner',
        protocols: ['anthropic'],
        context1m: true,
      },
    ],
    priority: 0,
  });
  store.createCredential({
    name: 'Disabled Cred',
    apiKey: 'sk-disabled-00005',
    endpoints: [{ protocol: 'anthropic', baseUrl: 'https://disabled.example.com' }],
    models: [{ id: 'disabled-model', name: 'Disabled', protocols: ['anthropic'] }],
    enabled: false,
  });
  store.createCredential({
    name: 'Disabled Endpoint Cred',
    apiKey: 'sk-ep-00000000006',
    endpoints: [
      { protocol: 'anthropic', baseUrl: 'https://ep.example.com', enabled: false },
    ],
    models: [{ id: 'endpoint-disabled-model', name: 'EP Disabled', protocols: ['anthropic'] }],
  });

  // Claude Code: pinned preferredCredentialId isolates strictly to that credential.
  const claudeModels = deriveModelsForSdkHarness(
    db,
    {
      id: 'cc-1',
      adapterId: 'claude-code',
      mode: 'sdk',
      preferredCredentialId: credPreferred.id,
    },
    [LEGACY_MODEL],
  );
  assert.deepEqual(
    claudeModels.map((m) => m.id),
    ['shared-model', 'claude-haiku-4-5'],
  );
  assert.equal(claudeModels.every((m) => m.harnessId === 'cc-1'), true);
  assert.equal(claudeModels.every((m) => m.source === 'custom' && m.enabled), true);
  assert.equal(claudeModels.every((m) => m.credentialId === credPreferred.id && m.credentialKind === 'api'), true);
  const shared = claudeModels.find((m) => m.id === 'shared-model')!;
  assert.equal(shared.name, 'Shared From Preferred');
  assert.equal(shared.tier, 'strong');
  assert.equal(shared.context1m, false);
  assert.equal(shared.note, '');
  assert.equal(claudeModels.every((m) => m.note === ''), true);
  const haiku = claudeModels.find((m) => m.id === 'claude-haiku-4-5')!;
  assert.equal(haiku.context1m, true);
  // Without preferredCredentialId, all enabled same-protocol credentials are merged & deduped.
  const unpinnedClaudeModels = deriveModelsForSdkHarness(
    db,
    {
      id: 'cc-1',
      adapterId: 'claude-code',
      mode: 'sdk',
    },
    [LEGACY_MODEL],
  );
  const opus = unpinnedClaudeModels.find((m) => m.id === 'claude-opus-4-6')!;
  assert.equal(opus.context1m, true);
  assert.equal(opus.defaultPerm, 'read-only');
  assert.equal(opus.tier, 'strong');
  assert.equal(opus.requestModel, 'claude-opus-4-6');
  assert.equal(opus.baseUrl, '');
  assert.equal(opus.hasApiKey, false);
  assert.equal(opus.apiKeyMasked, '');
  assert.equal(opus.customHeaders, '');
  assert.equal(unpinnedClaudeModels.some((m) => m.id === 'claude-sonnet-4-6'), false);
  assert.equal(unpinnedClaudeModels.some((m) => m.id === 'disabled-model'), false);
  assert.equal(unpinnedClaudeModels.some((m) => m.id === 'endpoint-disabled-model'), false);
  assert.equal(unpinnedClaudeModels.some((m) => m.id === 'legacy-model'), false);

  // Codex: only openai-responses credential models, never openai-chat ones.
  const codexModels = deriveModelsForSdkHarness(
    db,
    { id: 'codex-1', adapterId: 'codex', mode: 'sdk' },
    [LEGACY_MODEL],
  );
  assert.deepEqual(
    codexModels.map((m) => m.id),
    ['gpt-5-codex'],
  );
  assert.equal(codexModels[0].context1m, false);
  assert.equal(codexModels[0].note, '');
  assert.equal(codexModels[0].tier, 'strong');

  // Pi supports all three LLM protocols (anthropic, openai-chat, openai-responses).
  const piModels = deriveModelsForSdkHarness(
    db,
    { id: 'pi-1', adapterId: 'pi', mode: 'sdk' },
    [LEGACY_MODEL],
  );
  assert.equal(piModels.some((m) => m.id === 'deepseek-chat'), true);
  assert.equal(piModels.every((m) => m.note === ''), true);

  // CLI mode returns legacy models untouched even when credentials exist.
  const legacyInput = [LEGACY_MODEL];
  const cliResult = deriveModelsForSdkHarness(
    db,
    { id: 'cc-cli', adapterId: 'claude-code', mode: 'cli' },
    legacyInput,
  );
  assert.equal(cliResult, legacyInput);

  // No matching credential models => legacy fallback; unknown adapter likewise.
  const emptyDb = new DatabaseSync(':memory:');
  initCredentialsSchema(emptyDb);
  assert.deepEqual(
    deriveModelsForSdkHarness(
      emptyDb,
      { id: 'cc-empty', adapterId: 'claude-code', mode: 'sdk' },
      [LEGACY_MODEL],
    ),
    [LEGACY_MODEL],
  );
  assert.deepEqual(
    deriveModelsForSdkHarness(
      db,
      { id: 'other-1', adapterId: 'unknown-engine', mode: 'sdk' },
      [LEGACY_MODEL],
    ),
    [LEGACY_MODEL],
  );
  // Raw DB without a credentials table still falls back gracefully.
  const bareDb = new DatabaseSync(':memory:');
  assert.deepEqual(
    deriveModelsForSdkHarness(
      bareDb,
      { id: 'cc-bare', adapterId: 'claude-code', mode: 'sdk' },
      [LEGACY_MODEL],
    ),
    [LEGACY_MODEL],
  );

  emptyDb.close();
  bareDb.close();
  db.close();
});

test('reorderCredentials assigns priorities in the given order', () => {
  const db = new DatabaseSync(':memory:');
  const store = new CredentialStore(db);
  const a = store.createCredential({ name: 'A', apiKey: 'sk-aaaaaaaa-1111' });
  const b = store.createCredential({ name: 'B', apiKey: 'sk-bbbbbbbb-2222' });
  const c = store.createCredential({ name: 'C', apiKey: 'sk-cccccccc-3333' });
  assert.deepEqual(
    store.listCredentials().map((x) => x.name),
    ['A', 'B', 'C'],
  );

  store.reorderCredentials([c.id, a.id, b.id]);
  const reordered = store.listCredentials();
  assert.deepEqual(
    reordered.map((x) => x.name),
    ['C', 'A', 'B'],
  );
  assert.deepEqual(
    reordered.map((x) => x.priority),
    [0, 1, 2],
  );
  db.close();
});

/* ============================================================
   Legacy migration
   ============================================================ */

function seedLegacyDb(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE harnesses (
      id TEXT PRIMARY KEY,
      adapter_id TEXT NOT NULL DEFAULT '',
      node_id TEXT NOT NULL DEFAULT '',
      name TEXT NOT NULL,
      protocol TEXT NOT NULL DEFAULT 'stdio',
      mode TEXT NOT NULL DEFAULT 'sdk',
      cli_path TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      note TEXT NOT NULL DEFAULT '',
      base_url TEXT NOT NULL DEFAULT '',
      api_key TEXT NOT NULL DEFAULT '',
      custom_headers TEXT NOT NULL DEFAULT '',
      last_synced_at TEXT
    );
    CREATE TABLE models (
      harness_id TEXT NOT NULL,
      id TEXT NOT NULL,
      name TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'detected',
      enabled INTEGER NOT NULL DEFAULT 1,
      default_perm TEXT NOT NULL DEFAULT 'workspace-auto',
      note TEXT NOT NULL DEFAULT '',
      tier TEXT,
      base_url TEXT NOT NULL DEFAULT '',
      api_key TEXT NOT NULL DEFAULT '',
      custom_headers TEXT NOT NULL DEFAULT '',
      request_model TEXT NOT NULL DEFAULT '',
      context_1m INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (harness_id, id)
    );
  `);

  const key = 'sk-opencode-shared-5678';
  const cards: Array<{
    id: string;
    adapterId: string;
    nodeId: string;
    baseUrl: string;
    models: Array<{ id: string; name: string; tier?: string; enabled?: number; perm?: string }>;
  }> = [
    {
      id: 'cc-asus',
      adapterId: 'claude-code',
      nodeId: 'local-asus',
      baseUrl: 'https://opencode.ai/zen',
      models: [
        { id: 'claude-opus-4-6', name: 'Claude Opus 4.6', tier: 'strong' },
        { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', tier: 'balanced' },
      ],
    },
    {
      id: 'cc-linux',
      adapterId: 'claude-code',
      nodeId: 'linux-node',
      baseUrl: 'https://opencode.ai/zen/',
      models: [
        { id: 'claude-opus-4-6', name: 'Claude Opus 4.6', tier: 'strong' },
        { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5', tier: 'fast', enabled: 0, perm: 'read-only' },
      ],
    },
    {
      id: 'codex-asus',
      adapterId: 'codex',
      nodeId: 'local-asus',
      baseUrl: 'https://opencode.ai/v1',
      models: [{ id: 'gpt-5-codex', name: 'GPT-5 Codex', tier: 'strong' }],
    },
    {
      id: 'codex-linux',
      adapterId: 'codex',
      nodeId: 'linux-node',
      baseUrl: 'https://opencode.ai/v1',
      models: [{ id: 'gpt-5-codex', name: 'GPT-5 Codex', tier: 'strong' }],
    },
    {
      id: 'ds-asus',
      adapterId: 'pi',
      nodeId: 'local-asus',
      baseUrl: 'https://opencode.ai',
      models: [
        { id: 'deepseek-chat', name: 'DeepSeek Chat', tier: 'balanced' },
        { id: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
      ],
    },
    {
      id: 'ds-linux',
      adapterId: 'pi',
      nodeId: 'linux-node',
      baseUrl: 'https://opencode.ai',
      models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat', tier: 'balanced' }],
    },
  ];

  const insertHarness = db.prepare(
    `INSERT INTO harnesses (id, adapter_id, node_id, name, mode, enabled, base_url, api_key)
     VALUES (?, ?, ?, ?, 'sdk', 1, ?, ?)`,
  );
  const insertModel = db.prepare(
    `INSERT INTO models (harness_id, id, name, enabled, default_perm, tier)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  for (const card of cards) {
    insertHarness.run(
      card.id,
      card.adapterId,
      card.nodeId,
      `${card.adapterId} @ ${card.nodeId}`,
      card.baseUrl,
      key,
    );
    for (const m of card.models) {
      insertModel.run(
        card.id,
        m.id,
        m.name,
        m.enabled ?? 1,
        m.perm ?? 'workspace-auto',
        m.tier ?? null,
      );
    }
  }
}

test('migration aggregates six duplicate legacy SDK cards into one multi-protocol credential', () => {
  const db = new DatabaseSync(':memory:');
  seedLegacyDb(db);
  const beforeHarnessCount = (
    db.prepare('SELECT COUNT(*) AS cnt FROM harnesses').get() as { cnt: number }
  ).cnt;
  const beforeModelCount = (
    db.prepare('SELECT COUNT(*) AS cnt FROM models').get() as { cnt: number }
  ).cnt;

  const result = migrateLegacyHarnessCredentials(db);
  assert.equal(result.migrated, true);
  assert.equal(result.created, 1);
  assert.equal(result.credentialIds.length, 1);

  const store = new CredentialStore(db);
  const all = store.listCredentials();
  assert.equal(all.length, 1);
  const cred = store.getCredentialInternal(all[0].id)!;
  assert.equal(cred.apiKey, 'sk-opencode-shared-5678');
  assert.equal(all[0].hasApiKey, true);
  assert.equal(all[0].apiKeyMasked, 'sk-••••5678');

  // Protocols merged across claude-code (anthropic), codex (responses only), pi (anthropic+chat+responses).
  const endpointProtocols = cred.endpoints.map((e) => e.protocol).sort();
  assert.deepEqual(endpointProtocols, ['anthropic', 'openai-chat', 'openai-responses']);
  const anthropicEndpoint = cred.endpoints.find((e) => e.protocol === 'anthropic')!;
  assert.equal(anthropicEndpoint.baseUrl, 'https://opencode.ai/zen');
  const responsesEndpoint = cred.endpoints.find((e) => e.protocol === 'openai-responses')!;
  assert.equal(responsesEndpoint.baseUrl, 'https://opencode.ai/v1');

  // Models deduped, with protocol unions where the same model appears on multiple engines.
  const modelIds = cred.models.map((m) => m.id).sort();
  assert.deepEqual(modelIds, [
    'claude-haiku-4-5',
    'claude-opus-4-6',
    'claude-sonnet-4-6',
    'deepseek-chat',
    'gpt-5-codex',
  ]);
  const opus = cred.models.find((m) => m.id === 'claude-opus-4-6')!;
  assert.deepEqual([...opus.protocols].sort(), ['anthropic', 'openai-chat', 'openai-responses']);
  assert.equal(opus.tier, 'strong');
  const haiku = cred.models.find((m) => m.id === 'claude-haiku-4-5')!;
  assert.equal(haiku.enabled, false);
  assert.equal(haiku.defaultPerm, 'read-only');
  assert.equal(haiku.tier, 'fast');

  // Legacy tables are untouched.
  assert.equal(
    (db.prepare('SELECT COUNT(*) AS cnt FROM harnesses').get() as { cnt: number }).cnt,
    beforeHarnessCount,
  );
  assert.equal(
    (db.prepare('SELECT COUNT(*) AS cnt FROM models').get() as { cnt: number }).cnt,
    beforeModelCount,
  );

  // Idempotent: second run is a no-op.
  const second = migrateLegacyHarnessCredentials(db);
  assert.equal(second.migrated, false);
  assert.equal(second.created, 0);
  assert.equal(store.listCredentials().length, 1);
  db.close();
});

test('migration is skipped when credentials already exist and groups by key + host', () => {
  const db = new DatabaseSync(':memory:');
  seedLegacyDb(db);
  const store = new CredentialStore(db);
  store.createCredential({ name: 'Existing', apiKey: 'sk-existing-0000' });
  const res = migrateLegacyHarnessCredentials(db);
  assert.equal(res.migrated, false);
  assert.equal(store.listCredentials().length, 1);
  assert.equal(store.listCredentials()[0].name, 'Existing');

  // Separate DB: different hosts with the same key must not merge.
  const db2 = new DatabaseSync(':memory:');
  db2.exec(`
    CREATE TABLE harnesses (
      id TEXT PRIMARY KEY,
      adapter_id TEXT NOT NULL DEFAULT '',
      name TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT 'sdk',
      enabled INTEGER NOT NULL DEFAULT 1,
      base_url TEXT NOT NULL DEFAULT '',
      api_key TEXT NOT NULL DEFAULT ''
    );
  `);
  db2
    .prepare(
      `INSERT INTO harnesses (id, adapter_id, name, mode, enabled, base_url, api_key)
       VALUES (?, ?, ?, 'sdk', 1, ?, ?)`,
    )
    .run('h1', 'claude-code', 'h1', 'https://relay-a.example.com/v1', 'sk-same-key-1234');
  db2
    .prepare(
      `INSERT INTO harnesses (id, adapter_id, name, mode, enabled, base_url, api_key)
       VALUES (?, ?, ?, 'sdk', 1, ?, ?)`,
    )
    .run('h2', 'codex', 'h2', 'https://relay-b.example.com/v1', 'sk-same-key-1234');
  const res2 = migrateLegacyHarnessCredentials(db2);
  assert.equal(res2.created, 2);
  db.close();
  db2.close();
});

/* ============================================================
   Candidate resolution
   ============================================================ */

test('migration merges legacy harness custom_headers into the created credential', () => {
  const db = new DatabaseSync(':memory:');
  seedLegacyDb(db);
  db.prepare('UPDATE harnesses SET custom_headers = ? WHERE id = ?').run(
    'x-opencode-session: {{session_id}}\nX-Legacy: 1',
    'cc-asus',
  );
  db.prepare('UPDATE harnesses SET custom_headers = ? WHERE id = ?').run(
    'x-opencode-session: {{session_id}}',
    'codex-asus',
  );

  const result = migrateLegacyHarnessCredentials(db);
  assert.equal(result.migrated, true);
  const store = new CredentialStore(db);
  const cred = store.getCredentialInternal(result.credentialIds[0])!;
  assert.deepEqual(cred.customHeaders, {
    'x-opencode-session': '{{session_id}}',
    'X-Legacy': '1',
  });
  db.close();
});

test('backfill adds custom_headers column and fills empty migrated credentials idempotently', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE credentials (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      api_key TEXT NOT NULL DEFAULT '',
      endpoints_json TEXT NOT NULL DEFAULT '[]',
      models_json TEXT NOT NULL DEFAULT '[]',
      priority INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE harnesses (
      id TEXT PRIMARY KEY,
      adapter_id TEXT NOT NULL DEFAULT '',
      name TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT 'sdk',
      enabled INTEGER NOT NULL DEFAULT 1,
      base_url TEXT NOT NULL DEFAULT '',
      api_key TEXT NOT NULL DEFAULT '',
      custom_headers TEXT NOT NULL DEFAULT ''
    );
  `);
  const ts = '2026-01-01T00:00:00.000Z';
  db.prepare(
    `INSERT INTO credentials (id, name, api_key, endpoints_json, models_json, priority, enabled, created_at, updated_at)
     VALUES (?, ?, ?, '[]', '[]', 0, 1, ?, ?)`,
  ).run('cred-old', 'Old Relay', 'sk-old-shared-1234', ts, ts);
  db.prepare(
    `INSERT INTO credentials (id, name, api_key, endpoints_json, models_json, priority, enabled, created_at, updated_at)
     VALUES (?, ?, ?, '[]', '[]', 1, 1, ?, ?)`,
  ).run('cred-user', 'User Relay', 'sk-user-1234', ts, ts);
  db.prepare(
    `INSERT INTO harnesses (id, adapter_id, name, mode, base_url, api_key, custom_headers)
     VALUES (?, 'claude-code', 'Legacy', 'sdk', 'https://opencode.ai/zen', ?, ?)`,
  ).run('h-old', 'sk-old-shared-1234', 'x-opencode-session: {{session_id}}');
  db.prepare(
    `INSERT INTO harnesses (id, adapter_id, name, mode, base_url, api_key, custom_headers)
     VALUES (?, 'claude-code', 'Legacy User', 'sdk', 'https://relay.example.com', ?, ?)`,
  ).run('h-user', 'sk-user-1234', 'X-Legacy: should-not-overwrite');
  db.prepare(`INSERT INTO app_settings (key, value) VALUES ('credentials_migration_v1', '1')`).run();

  // Migration flag is already set, yet the second-pass backfill still runs.
  const res = migrateLegacyHarnessCredentials(db);
  assert.equal(res.migrated, false);
  const columns = db.prepare('PRAGMA table_info(credentials)').all() as Array<{ name?: string }>;
  assert.ok(columns.some((c) => c.name === 'custom_headers'));

  const store = new CredentialStore(db);
  const oldCred = store.getCredentialInternal('cred-old')!;
  assert.deepEqual(oldCred.customHeaders, { 'x-opencode-session': '{{session_id}}' });
  // User-edited non-empty headers are never overwritten by the backfill.
  store.updateCredential('cred-user', { customHeaders: { 'X-User': 'keep' } });
  assert.equal(backfillCredentialCustomHeaders(db), 0);
  assert.deepEqual(store.getCredentialInternal('cred-user')!.customHeaders, { 'X-User': 'keep' });
  // Idempotent: running again makes no further changes.
  assert.equal(backfillCredentialCustomHeaders(db), 0);
  assert.deepEqual(store.getCredentialInternal('cred-old')!.customHeaders, {
    'x-opencode-session': '{{session_id}}',
  });
  db.close();
});

test('resolveCredentialCandidates orders by priority and filters protocol/model/enabled', () => {
  const credentials: Credential[] = [
    {
      id: 'cred-low',
      name: 'Low Priority',
      kind: 'api',
      baseUrl: '',
      nodeIds: [],
      subscription: null,
      apiKey: 'sk-low-000000001',
      endpoints: [{ protocol: 'anthropic', baseUrl: 'https://low.example.com/', enabled: true, lastTestedAt: null, lastTestOk: null, lastTestError: null }],
      models: [{ id: 'claude-opus-4-6', name: 'Opus', protocols: ['anthropic'], defaultPerm: 'workspace-auto', enabled: true }],
      customHeaders: {},
      fixAnthropicUsage: false,
      priority: 5,
      enabled: true,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
    {
      id: 'cred-high',
      name: 'High Priority',
      kind: 'api',
      baseUrl: '',
      nodeIds: [],
      subscription: null,
      apiKey: 'sk-high-000000002',
      endpoints: [{ protocol: 'anthropic', baseUrl: 'https://high.example.com', enabled: true, lastTestedAt: null, lastTestOk: null, lastTestError: null }],
      models: [{ id: 'claude-opus-4-6', name: 'Opus', protocols: ['anthropic'], defaultPerm: 'workspace-auto', enabled: true }],
      customHeaders: { 'x-opencode-session': '{{session_id}}' },
      fixAnthropicUsage: false,
      priority: 0,
      enabled: true,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
    {
      id: 'cred-disabled',
      name: 'Disabled Cred',
      kind: 'api',
      baseUrl: '',
      nodeIds: [],
      subscription: null,
      apiKey: 'sk-disabled-000003',
      endpoints: [{ protocol: 'anthropic', baseUrl: 'https://disabled.example.com', enabled: true, lastTestedAt: null, lastTestOk: null, lastTestError: null }],
      models: [{ id: 'claude-opus-4-6', name: 'Opus', protocols: ['anthropic'], defaultPerm: 'workspace-auto', enabled: true }],
      customHeaders: {},
      fixAnthropicUsage: false,
      priority: 0,
      enabled: false,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
    {
      id: 'cred-ep-disabled',
      name: 'Endpoint Disabled',
      kind: 'api',
      baseUrl: '',
      nodeIds: [],
      subscription: null,
      apiKey: 'sk-ep-000000004',
      endpoints: [{ protocol: 'anthropic', baseUrl: 'https://ep.example.com', enabled: false, lastTestedAt: null, lastTestOk: null, lastTestError: null }],
      models: [],
      customHeaders: {},
      fixAnthropicUsage: false,
      priority: 1,
      enabled: true,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
    {
      id: 'cred-chat-only',
      name: 'Chat Only',
      kind: 'api',
      baseUrl: '',
      nodeIds: [],
      subscription: null,
      apiKey: 'sk-chat-00000005',
      endpoints: [{ protocol: 'openai-chat', baseUrl: 'https://chat.example.com/v1', enabled: true, lastTestedAt: null, lastTestOk: null, lastTestError: null }],
      models: [{ id: 'claude-opus-4-6', name: 'Opus', protocols: ['openai-chat'], defaultPerm: 'workspace-auto', enabled: true }],
      customHeaders: {},
      fixAnthropicUsage: false,
      priority: 0,
      enabled: true,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
  ];

  const all = resolveCredentialCandidates(credentials, { protocol: 'anthropic' });
  assert.deepEqual(
    all.map((c) => c.credentialId),
    ['cred-high', 'cred-low'],
  );
  assert.equal(all[0].baseUrl, 'https://high.example.com');
  assert.equal(all[0].apiKey, 'sk-high-000000002');
  assert.equal(all[0].protocol, 'anthropic');
  assert.deepEqual(all[0].customHeaders, { 'x-opencode-session': '{{session_id}}' });
  assert.deepEqual(all[1].customHeaders, {});

  const forModel = resolveCredentialCandidates(credentials, {
    protocol: 'anthropic',
    modelId: 'claude-opus-4-6',
  });
  assert.deepEqual(
    forModel.map((c) => c.credentialId),
    ['cred-high', 'cred-low'],
  );

  // Model whose protocols do not include the requested protocol is excluded.
  const chatCandidates = resolveCredentialCandidates(credentials, {
    protocol: 'openai-chat',
    modelId: 'claude-opus-4-6',
  });
  assert.deepEqual(
    chatCandidates.map((c) => c.credentialId),
    ['cred-chat-only'],
  );
  assert.equal(chatCandidates[0].baseUrl, 'https://chat.example.com/v1');

  // Unknown model id yields no candidate.
  assert.deepEqual(
    resolveCredentialCandidates(credentials, { protocol: 'anthropic', modelId: 'nope' }),
    [],
  );
});

/* ============================================================
   Model fetching
   ============================================================ */

test('normalizeCredentialBaseUrl applies protocol rules and rejects non-http(s) URLs', () => {
  // Anthropic: drop trailing slashes and trailing /v1, keep explicit subpaths.
  for (const input of [
    'https://aigw.telecomjs.com',
    'https://aigw.telecomjs.com/',
    'https://aigw.telecomjs.com/v1',
    'https://aigw.telecomjs.com/v1/',
    'https://aigw.telecomjs.com/v1/v1/',
    '  https://aigw.telecomjs.com/v1  ',
  ]) {
    assert.equal(normalizeCredentialBaseUrl('anthropic', input), 'https://aigw.telecomjs.com');
  }
  assert.equal(
    normalizeCredentialBaseUrl('anthropic', 'https://host/api/anthropic/'),
    'https://host/api/anthropic',
  );
  assert.equal(
    normalizeCredentialBaseUrl('anthropic', 'https://host/api/anthropic/v1'),
    'https://host/api/anthropic',
  );

  // OpenAI Responses / Chat: bare roots gain /v1; custom paths are preserved.
  for (const protocol of ['openai-responses', 'openai-chat'] as const) {
    assert.equal(normalizeCredentialBaseUrl(protocol, 'https://aigw.telecomjs.com'), 'https://aigw.telecomjs.com/v1');
    assert.equal(normalizeCredentialBaseUrl(protocol, 'https://aigw.telecomjs.com/'), 'https://aigw.telecomjs.com/v1');
    assert.equal(normalizeCredentialBaseUrl(protocol, 'https://aigw.telecomjs.com/v1/'), 'https://aigw.telecomjs.com/v1');
    assert.equal(normalizeCredentialBaseUrl(protocol, 'https://aigw.telecomjs.com/v1/v1/'), 'https://aigw.telecomjs.com/v1');
    assert.equal(
      normalizeCredentialBaseUrl(protocol, 'https://open.bigmodel.cn/api/paas/v4/'),
      'https://open.bigmodel.cn/api/paas/v4',
    );
    assert.equal(
      normalizeCredentialBaseUrl(protocol, 'https://dashscope.aliyuncs.com/compatible-mode/v1'),
      'https://dashscope.aliyuncs.com/compatible-mode/v1',
    );
    assert.equal(
      normalizeCredentialBaseUrl(protocol, 'https://host/v1beta/openai/'),
      'https://host/v1beta/openai',
    );
  }
  assert.equal(
    normalizeCredentialBaseUrl('openai-audio', 'https://api.example.com'),
    'https://api.example.com/v1',
  );

  for (const bad of ['', '   ', 'ftp://example.com', 'file:///etc/passwd', 'javascript:alert(1)', 'not-a-url']) {
    assert.equal(isCredentialHttpUrl(bad), false);
    assert.equal(normalizeCredentialBaseUrl('anthropic', bad), '');
    assert.equal(normalizeCredentialBaseUrl('openai-chat', bad), '');
  }
  assert.equal(isCredentialHttpUrl('http://127.0.0.1:8080'), true);
  assert.equal(isCredentialHttpUrl('https://api.example.com/v1'), true);
});

test('buildModelListUrls handles OpenAI and Anthropic styles without duplicating /v1', () => {
  assert.deepEqual(buildModelListUrls('openai-chat', 'https://api.example.com/v1/'), [
    'https://api.example.com/v1/models',
  ]);
  assert.deepEqual(buildModelListUrls('openai-responses', 'https://api.example.com'), [
    'https://api.example.com/v1/models',
  ]);
  assert.deepEqual(buildModelListUrls('openai-chat', 'https://open.bigmodel.cn/api/paas/v4'), [
    'https://open.bigmodel.cn/api/paas/v4/models',
    'https://open.bigmodel.cn/api/paas/v4/v1/models',
  ]);
  assert.deepEqual(buildModelListUrls('anthropic', 'https://api.anthropic.com'), [
    'https://api.anthropic.com/v1/models',
    'https://api.anthropic.com/models',
  ]);
  assert.deepEqual(buildModelListUrls('anthropic', 'https://api.anthropic.com/v1'), [
    'https://api.anthropic.com/v1/models',
    'https://api.anthropic.com/models',
  ]);
});

test('fetchCredentialModels fetches OpenAI-style and Anthropic-style model lists', async () => {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
    return jsonResponse({
      data: [
        { id: 'gpt-5', display_name: 'GPT-5' },
        { id: 'gpt-5', display_name: 'dup' },
        { id: 'o4-mini' },
      ],
    });
  }) as typeof fetch;

  const openaiModels = await fetchCredentialModels({
    protocol: 'openai-chat',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-openai-key-1234',
    fetchImpl,
  });
  assert.deepEqual(openaiModels, [
    { id: 'gpt-5', name: 'GPT-5' },
    { id: 'o4-mini', name: 'o4-mini' },
  ]);
  assert.equal(calls[0].url, 'https://api.example.com/v1/models');
  assert.equal(calls[0].headers.authorization, 'Bearer sk-openai-key-1234');

  const anthropicCalls: string[] = [];
  const anthropicFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    anthropicCalls.push(url);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    assert.equal(headers['x-api-key'], 'sk-ant-key-5678');
    return jsonResponse({
      data: [{ id: 'models/claude-opus-4-6', display_name: 'Claude Opus 4.6' }],
    });
  }) as typeof fetch;

  const anthropicModels = await fetchCredentialModels({
    protocol: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    apiKey: 'sk-ant-key-5678',
    fetchImpl: anthropicFetch,
  });
  assert.deepEqual(anthropicModels, [{ id: 'claude-opus-4-6', name: 'Claude Opus 4.6' }]);
  assert.equal(anthropicCalls[0], 'https://api.anthropic.com/v1/models');
});

test('fetchCredentialModels falls back on 404 and surfaces friendly errors without leaking keys', async () => {
  const secret = 'sk-secret-leak-check-9876';
  const tried: string[] = [];
  const fallbackFetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    tried.push(url);
    if (url.endsWith('/models') && !url.endsWith('/v1/models')) {
      return new Response('not found', { status: 404 });
    }
    return jsonResponse({ data: [{ id: 'deepseek-chat', display_name: 'DeepSeek Chat' }] });
  }) as typeof fetch;

  const models = await fetchCredentialModels({
    protocol: 'openai-chat',
    baseUrl: 'https://relay.example.com/v1',
    apiKey: secret,
    fetchImpl: fallbackFetch,
  });
  assert.deepEqual(models, [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }]);
  assert.deepEqual(tried, ['https://relay.example.com/v1/models']);

  // Explicit custom paths keep the legacy `/models` -> `/v1/models` fallback.
  tried.length = 0;
  const customModels = await fetchCredentialModels({
    protocol: 'openai-chat',
    baseUrl: 'https://relay.example.com/api/paas/v4',
    apiKey: secret,
    fetchImpl: fallbackFetch,
  });
  assert.deepEqual(customModels, [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }]);
  assert.deepEqual(tried, [
    'https://relay.example.com/api/paas/v4/models',
    'https://relay.example.com/api/paas/v4/v1/models',
  ]);

  const unauthorized = (async () =>
    new Response('bad key', { status: 401 })) as typeof fetch;
  await assert.rejects(
    () =>
      fetchCredentialModels({
        protocol: 'openai-chat',
        baseUrl: 'https://relay.example.com/v1',
        apiKey: secret,
        fetchImpl: unauthorized,
      }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /鉴权失败/);
      assert.equal(err.message.includes(secret), false);
      return true;
    },
  );

  await assert.rejects(
    () =>
      fetchCredentialModels({
        protocol: 'openai-chat',
        baseUrl: 'https://relay.example.com/v1',
        apiKey: '',
        fetchImpl: unauthorized,
      }),
    /API Key/,
  );
});

test('fetch and probe forward customHeaders with session template while protecting auth headers', async () => {
  const seen: Array<Record<string, string>> = [];
  const captureFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    seen.push((init?.headers ?? {}) as Record<string, string>);
    return jsonResponse({ data: [{ id: 'gpt-5', display_name: 'GPT-5' }] });
  }) as typeof fetch;
  const customHeaders = {
    'x-opencode-session': '{{session_id}}',
    ' X-Static ': ' static ',
    Authorization: 'Bearer attacker',
    'Content-Type': 'text/plain',
  };

  await fetchCredentialModels({
    protocol: 'openai-chat',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-real-key-1234',
    customHeaders,
    fetchImpl: captureFetch,
  });
  const fetchHeaders = seen[0];
  assert.match(fetchHeaders['x-opencode-session'], /^sa-probe-\d+$/);
  assert.equal(fetchHeaders['X-Static'], 'static');
  assert.equal(fetchHeaders.authorization, 'Bearer sk-real-key-1234');
  assert.equal(fetchHeaders['content-type'], 'application/json');
  assert.equal(Object.prototype.hasOwnProperty.call(fetchHeaders, 'Authorization'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(fetchHeaders, 'Content-Type'), false);

  seen.length = 0;
  const probe = await testCredentialProtocol({
    protocol: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    apiKey: 'sk-ant-key-5678',
    modelId: 'claude-opus-4-6',
    customHeaders: { 'x-opencode-session': '{{ session_id }}', 'x-extra': 'ok' },
    fetchImpl: captureFetch,
  });
  assert.equal(probe.ok, true);
  const probeHeaders = seen[0];
  assert.match(probeHeaders['x-opencode-session'], /^sa-probe-\d+$/);
  assert.equal(probeHeaders['x-extra'], 'ok');
  assert.equal(probeHeaders['x-api-key'], 'sk-ant-key-5678');
  assert.equal(probeHeaders.authorization, 'Bearer sk-ant-key-5678');

  seen.length = 0;
  await testCredentialProtocol({
    protocol: 'openai-chat',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-real-key-1234',
    customHeaders: { 'x-opencode-session': '{{session_id}}' },
    fetchImpl: captureFetch,
  });
  assert.match(seen[0]['x-opencode-session'], /^sa-probe-\d+$/);
});

/* ============================================================
   Protocol probing
   ============================================================ */

test('testCredentialProtocol probes each protocol with the right request shape', async () => {
  const seen: Array<{ url: string; method: string; headers: Record<string, string>; body: unknown }> = [];
  const okFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    seen.push({
      url,
      method: init?.method ?? 'GET',
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body ? JSON.parse(String(init.body)) : null,
    });
    return jsonResponse({ ok: true }, 200);
  }) as typeof fetch;

  const anthropic = await testCredentialProtocol({
    protocol: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    apiKey: 'sk-ant-probe-1111',
    modelId: 'claude-opus-4-6',
    fetchImpl: okFetch,
  });
  assert.equal(anthropic.ok, true);
  assert.equal(anthropic.protocol, 'anthropic');
  assert.equal(anthropic.statusCode, 200);
  assert.ok(anthropic.latencyMs >= 0);
  assert.equal(seen[0].url, 'https://api.anthropic.com/v1/messages');
  assert.equal(seen[0].method, 'POST');
  assert.equal(seen[0].headers['x-api-key'], 'sk-ant-probe-1111');
  assert.equal((seen[0].body as { model: string }).model, 'claude-opus-4-6');

  seen.length = 0;
  const chat = await testCredentialProtocol({
    protocol: 'openai-chat',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-chat-probe-2222',
    modelId: 'gpt-5',
    fetchImpl: okFetch,
  });
  assert.equal(chat.ok, true);
  assert.equal(seen[0].url, 'https://api.example.com/v1/chat/completions');
  assert.equal(seen[0].method, 'POST');
  assert.equal(seen[0].headers.authorization, 'Bearer sk-chat-probe-2222');
  assert.equal((seen[0].body as { model: string }).model, 'gpt-5');

  seen.length = 0;
  const responses = await testCredentialProtocol({
    protocol: 'openai-responses',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-resp-probe-3333',
    modelId: 'gpt-5-codex',
    fetchImpl: okFetch,
  });
  assert.equal(responses.ok, true);
  assert.equal(seen[0].url, 'https://api.example.com/v1/responses');
  assert.equal((seen[0].body as { input: string }).input, 'ping');

  seen.length = 0;
  const audio = await testCredentialProtocol({
    protocol: 'openai-audio',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-audio-probe-4444',
    modelId: 'whisper-1',
    fetchImpl: okFetch,
  });
  assert.equal(audio.ok, true);
  assert.equal(seen[0].url, 'https://api.example.com/v1/models');
  assert.equal(seen[0].method, 'GET');
  assert.equal(seen[0].headers.authorization, 'Bearer sk-audio-probe-4444');

  // Without modelId, chat falls back to a models check.
  seen.length = 0;
  const chatNoModel = await testCredentialProtocol({
    protocol: 'openai-chat',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-chat-probe-5555',
    fetchImpl: okFetch,
  });
  assert.equal(chatNoModel.ok, true);
  assert.equal(seen[0].url, 'https://api.example.com/v1/models');
  assert.equal(seen[0].method, 'GET');
});

test('probe and model fetch normalize bare domains and preserve explicit custom paths', async () => {
  const seen: Array<{ url: string; method: string }> = [];
  const okFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    seen.push({ url, method: init?.method ?? 'GET' });
    if (url.endsWith('/models')) {
      return jsonResponse({ data: [{ id: 'gpt-5', display_name: 'GPT-5' }] });
    }
    return jsonResponse({ ok: true });
  }) as typeof fetch;

  const chatBare = await testCredentialProtocol({
    protocol: 'openai-chat',
    baseUrl: 'https://aigw.telecomjs.com',
    apiKey: 'sk-probe-1111',
    modelId: 'gpt-5',
    fetchImpl: okFetch,
  });
  assert.equal(chatBare.ok, true);
  assert.equal(seen.at(-1)?.url, 'https://aigw.telecomjs.com/v1/chat/completions');

  const responsesBare = await testCredentialProtocol({
    protocol: 'openai-responses',
    baseUrl: 'https://aigw.telecomjs.com/',
    apiKey: 'sk-probe-2222',
    modelId: 'gpt-5',
    fetchImpl: okFetch,
  });
  assert.equal(responsesBare.ok, true);
  assert.equal(seen.at(-1)?.url, 'https://aigw.telecomjs.com/v1/responses');

  await testCredentialProtocol({
    protocol: 'openai-chat',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    apiKey: 'sk-probe-3333',
    modelId: 'glm-4',
    fetchImpl: okFetch,
  });
  assert.equal(seen.at(-1)?.url, 'https://open.bigmodel.cn/api/paas/v4/chat/completions');

  await testCredentialProtocol({
    protocol: 'openai-chat',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1/',
    apiKey: 'sk-probe-4444',
    modelId: 'qwen-max',
    fetchImpl: okFetch,
  });
  assert.equal(
    seen.at(-1)?.url,
    'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
  );

  await testCredentialProtocol({
    protocol: 'anthropic',
    baseUrl: 'https://aigw.telecomjs.com/v1/',
    apiKey: 'sk-ant-probe-5555',
    modelId: 'claude-opus-4-6',
    fetchImpl: okFetch,
  });
  assert.equal(seen.at(-1)?.url, 'https://aigw.telecomjs.com/v1/messages');

  await testCredentialProtocol({
    protocol: 'anthropic',
    baseUrl: 'https://host/api/anthropic',
    apiKey: 'sk-ant-probe-6666',
    modelId: 'claude-opus-4-6',
    fetchImpl: okFetch,
  });
  assert.equal(seen.at(-1)?.url, 'https://host/api/anthropic/v1/messages');

  const models = await fetchCredentialModels({
    protocol: 'openai-chat',
    baseUrl: 'https://aigw.telecomjs.com',
    apiKey: 'sk-models-7777',
    fetchImpl: okFetch,
  });
  assert.deepEqual(models, [{ id: 'gpt-5', name: 'GPT-5' }]);
  assert.equal(seen.at(-1)?.url, 'https://aigw.telecomjs.com/v1/models');

  const invalid = await testCredentialProtocol({
    protocol: 'openai-chat',
    baseUrl: 'ftp://example.com',
    apiKey: 'sk-probe-8888',
    modelId: 'gpt-5',
    fetchImpl: okFetch,
  });
  assert.equal(invalid.ok, false);
  assert.match(invalid.error ?? '', /http\(s\)/);
});

test('testCredentialProtocol reports failures without leaking the API key', async () => {
  const secret = 'sk-very-secret-key-7777';

  const unauthorized = (async () =>
    new Response(`invalid key ${secret}`, { status: 401 })) as typeof fetch;
  const authFail = await testCredentialProtocol({
    protocol: 'openai-chat',
    baseUrl: 'https://api.example.com/v1',
    apiKey: secret,
    modelId: 'gpt-5',
    fetchImpl: unauthorized,
  });
  assert.equal(authFail.ok, false);
  assert.equal(authFail.statusCode, 401);
  assert.ok(authFail.error);
  assert.match(authFail.error!, /鉴权失败/);
  assert.equal(authFail.error!.includes(secret), false);

  const throwing = (async () => {
    throw new Error(`network blew up while sending ${secret}`);
  }) as typeof fetch;
  const netFail = await testCredentialProtocol({
    protocol: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    apiKey: secret,
    fetchImpl: throwing,
  });
  assert.equal(netFail.ok, false);
  assert.ok(netFail.error);
  assert.equal(netFail.error!.includes(secret), false);
  assert.match(netFail.error!, /网络请求失败/);

  const timeoutError = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
  const timingOut = (async () => {
    throw timeoutError;
  }) as typeof fetch;
  const timeoutFail = await testCredentialProtocol({
    protocol: 'openai-audio',
    baseUrl: 'https://api.example.com/v1',
    apiKey: secret,
    fetchImpl: timingOut,
  });
  assert.equal(timeoutFail.ok, false);
  assert.match(timeoutFail.error!, /超时/);

  const missingBase = await testCredentialProtocol({
    protocol: 'openai-chat',
    baseUrl: '',
    apiKey: secret,
  });
  assert.equal(missingBase.ok, false);
  assert.match(missingBase.error!, /Base URL/);

  const missingKey = await testCredentialProtocol({
    protocol: 'openai-chat',
    baseUrl: 'https://api.example.com/v1',
    apiKey: '',
  });
  assert.equal(missingKey.ok, false);
  assert.match(missingKey.error!, /API Key/);

  assert.equal(sanitizeCredentialError(`oops ${secret}`, secret).includes(secret), false);
});

/* ============================================================
   Strict same-protocol isolation guards
   ============================================================ */

test('anthropic-only credentials serve claude-code and never codex/feishu-asr', () => {
  const db = new DatabaseSync(':memory:');
  initCredentialsSchema(db);
  const store = new CredentialStore(db);
  const anthropicOnly = store.createCredential({
    name: 'Anthropic Only',
    apiKey: 'sk-anthropic-only-01',
    endpoints: [{ protocol: 'anthropic', baseUrl: 'https://anthropic.example.com' }],
    models: [
      { id: 'shared-model', name: 'Shared', protocols: ['anthropic'] },
      { id: 'deepseek-chat', name: 'DeepSeek Chat', protocols: ['anthropic'] },
      { id: 'gpt-5-codex', name: 'Codex', protocols: ['anthropic'] },
      { id: 'asr-model', name: 'ASR', protocols: ['anthropic'] },
    ],
    priority: 0,
  });

  // claude-code: the credential is eligible and its anthropic models derive.
  const claudeModels = deriveModelsForSdkHarness(
    db,
    { id: 'cc-1', adapterId: 'claude-code', mode: 'sdk' },
    [LEGACY_MODEL],
  );
  assert.deepEqual(
    claudeModels.map((m) => m.id),
    ['shared-model', 'deepseek-chat', 'gpt-5-codex', 'asr-model'],
  );

  // codex / feishu-asr: the credential center has credentials but
  // none covers these adapters' protocols, so the pool is empty unless the
  // engine still carries its own direct legacy API key.
  for (const adapterId of ['codex', 'feishu-asr']) {
    const derived = deriveModelsForSdkHarness(
      db,
      { id: `${adapterId}-1`, adapterId, mode: 'sdk' },
      [LEGACY_MODEL],
    );
    assert.deepEqual(derived, [], `${adapterId} must not derive anthropic models`);
    const withDirectKey = deriveModelsForSdkHarness(
      db,
      { id: `${adapterId}-1`, adapterId, mode: 'sdk', hasDirectLegacyApiKey: true },
      [LEGACY_MODEL],
    );
    assert.deepEqual(withDirectKey, [LEGACY_MODEL], `${adapterId} keeps legacy with a direct key`);
    // Candidate resolution agrees: no protocol of the adapter matches the
    // credential's only enabled endpoint.
    for (const protocol of adapterToCredentialProtocols(adapterId)) {
      const candidates = resolveCredentialCandidates(store.listCredentialsInternal(), {
        protocol,
        modelId: 'shared-model',
      });
      assert.deepEqual(
        candidates,
        [],
        `${adapterId}/${protocol} must not pick an anthropic-only credential`,
      );
    }
  }

  // The anthropic protocol itself still resolves the credential for claude-code.
  const claudeCandidates = resolveCredentialCandidates(store.listCredentialsInternal(), {
    protocol: 'anthropic',
    modelId: 'shared-model',
  });
  assert.deepEqual(claudeCandidates.map((c) => c.credentialId), [anthropicOnly.id]);
  db.close();
});

test('credentials whose enabled endpoints and model protocols never overlap are neither derived nor matched', () => {
  const db = new DatabaseSync(':memory:');
  initCredentialsSchema(db);
  const store = new CredentialStore(db);
  // Enabled `openai-chat` endpoint, model declared only under `anthropic`.
  const chatEndpointAnthropicModel = store.createCredential({
    name: 'Chat Endpoint Anthropic Model',
    apiKey: 'sk-chat-anthropic-01',
    endpoints: [{ protocol: 'openai-chat', baseUrl: 'https://chat.example.com/v1' }],
    models: [{ id: 'disjoint-model', name: 'Disjoint', protocols: ['anthropic'] }],
    priority: 0,
  });
  // Enabled `anthropic` endpoint, model declared only under `openai-chat`.
  const anthropicEndpointChatModel = store.createCredential({
    name: 'Anthropic Endpoint Chat Model',
    apiKey: 'sk-anthropic-chat-02',
    endpoints: [{ protocol: 'anthropic', baseUrl: 'https://anthropic.example.com' }],
    models: [{ id: 'disjoint-model', name: 'Disjoint', protocols: ['openai-chat'] }],
    priority: 0,
  });

  // No adapter can derive the disjoint model from either credential.
  for (const [adapterId, harnessId] of [
    ['claude-code', 'cc-1'],
    ['pi', 'pi-1'],
    ['codex', 'cx-1'],
  ] as const) {
    const derived = deriveModelsForSdkHarness(
      db,
      { id: harnessId, adapterId, mode: 'sdk' },
      [LEGACY_MODEL],
    );
    assert.equal(
      derived.some((m) => m.id === 'disjoint-model'),
      false,
      `${adapterId} must not derive a protocol-disjoint model`,
    );
  }

  // Candidate resolution also rejects the pair: the endpoint protocol is
  // enabled, but the model was never declared under it.
  assert.deepEqual(
    resolveCredentialCandidates(store.listCredentialsInternal(), {
      protocol: 'openai-chat',
      modelId: 'disjoint-model',
    }),
    [],
  );
  // Mirror direction: the anthropic endpoint credential declares the model only
  // as `openai-chat`, and the reverse pairing is rejected too.
  assert.deepEqual(
    resolveCredentialCandidates(store.listCredentialsInternal(), {
      protocol: 'anthropic',
      modelId: 'disjoint-model',
    }),
    [],
  );
  assert.equal(chatEndpointAnthropicModel.id !== anthropicEndpointChatModel.id, true);
  db.close();
});

test('CredentialStore fixAnthropicUsage defaults false and round-trips through create/update/reopen', () => {
  const db = new DatabaseSync(':memory:');
  const store = new CredentialStore(db);
  const def = store.createCredential({ name: 'Default', apiKey: 'sk-def-00000001' });
  assert.equal(def.fixAnthropicUsage, false);

  const on = store.createCredential({
    name: 'Relay',
    apiKey: 'sk-relay-0000002',
    endpoints: [{ protocol: 'anthropic', baseUrl: 'https://relay.example.com' }],
    fixAnthropicUsage: true,
  });
  assert.equal(on.fixAnthropicUsage, true);

  // Unrelated patch preserves the flag.
  const kept = store.updateCredential(on.id, { name: 'Relay Renamed' });
  assert.equal(kept?.fixAnthropicUsage, true);
  const off = store.updateCredential(on.id, { fixAnthropicUsage: false });
  assert.equal(off?.fixAnthropicUsage, false);

  const reopened = new CredentialStore(db);
  assert.equal(reopened.getCredentialInternal(on.id)?.fixAnthropicUsage, false);
  assert.equal(reopened.getCredentialInternal(def.id)?.fixAnthropicUsage, false);
  db.close();
});

test('initCredentialsSchema idempotently adds fix_anthropic_usage to legacy credentials table', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE credentials (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      api_key TEXT NOT NULL DEFAULT '',
      endpoints_json TEXT NOT NULL DEFAULT '[]',
      models_json TEXT NOT NULL DEFAULT '[]',
      custom_headers TEXT NOT NULL DEFAULT '{}',
      priority INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  db.prepare(
    `INSERT INTO credentials (id, name, api_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
  ).run('cred-old', 'Old Relay', 'sk-old-00000001', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');

  initCredentialsSchema(db);
  initCredentialsSchema(db);
  const columns = db.prepare('PRAGMA table_info(credentials)').all() as Array<{ name?: string }>;
  assert.equal(columns.filter((c) => c.name === 'fix_anthropic_usage').length, 1);

  const store = new CredentialStore(db);
  assert.equal(store.getCredentialInternal('cred-old')?.fixAnthropicUsage, false);
  const updated = store.updateCredential('cred-old', { fixAnthropicUsage: true });
  assert.equal(updated?.fixAnthropicUsage, true);
  db.close();
});
