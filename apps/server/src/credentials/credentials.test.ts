import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  adapterToCredentialProtocols,
  type Credential,
} from '@super-agent/protocol';
import {
  CredentialStore,
  backfillCredentialCustomHeaders,
  initCredentialsSchema,
  maskApiKey,
  migrateLegacyHarnessCredentials,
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
   Protocol mapping & masking
   ============================================================ */

test('adapterToCredentialProtocols maps known adapters and tolerates unknown ids', () => {
  assert.deepEqual(adapterToCredentialProtocols('claude-code'), ['anthropic']);
  // codex pins `wire_api = "responses"`, so `openai-chat` must never match it.
  assert.deepEqual(adapterToCredentialProtocols('codex'), ['openai-responses']);
  assert.deepEqual(adapterToCredentialProtocols('deepseek'), ['openai-chat', 'anthropic']);
  assert.deepEqual(adapterToCredentialProtocols('feishu-asr'), ['openai-audio']);
  assert.deepEqual(adapterToCredentialProtocols('something-else'), []);
});

test('codex credentials resolution never falls through to openai-chat-only wallets', () => {
  const credentials: Credential[] = [
    {
      id: 'cred-chat-only',
      name: 'Chat Only',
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
      priority: 0,
      enabled: true,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
    {
      id: 'cred-responses',
      name: 'Responses',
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
      adapterId: 'deepseek',
      nodeId: 'local-asus',
      baseUrl: 'https://opencode.ai',
      models: [
        { id: 'deepseek-chat', name: 'DeepSeek Chat', tier: 'balanced' },
        { id: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
      ],
    },
    {
      id: 'ds-linux',
      adapterId: 'deepseek',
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

  // Protocols merged across claude-code (anthropic), codex (responses only), deepseek (chat+anthropic).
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
  assert.deepEqual([...opus.protocols].sort(), ['anthropic', 'openai-chat']);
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
      apiKey: 'sk-low-000000001',
      endpoints: [{ protocol: 'anthropic', baseUrl: 'https://low.example.com/', enabled: true, lastTestedAt: null, lastTestOk: null, lastTestError: null }],
      models: [{ id: 'claude-opus-4-6', name: 'Opus', protocols: ['anthropic'], defaultPerm: 'workspace-auto', enabled: true }],
      customHeaders: {},
      priority: 5,
      enabled: true,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
    {
      id: 'cred-high',
      name: 'High Priority',
      apiKey: 'sk-high-000000002',
      endpoints: [{ protocol: 'anthropic', baseUrl: 'https://high.example.com', enabled: true, lastTestedAt: null, lastTestOk: null, lastTestError: null }],
      models: [{ id: 'claude-opus-4-6', name: 'Opus', protocols: ['anthropic'], defaultPerm: 'workspace-auto', enabled: true }],
      customHeaders: { 'x-opencode-session': '{{session_id}}' },
      priority: 0,
      enabled: true,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
    {
      id: 'cred-disabled',
      name: 'Disabled Cred',
      apiKey: 'sk-disabled-000003',
      endpoints: [{ protocol: 'anthropic', baseUrl: 'https://disabled.example.com', enabled: true, lastTestedAt: null, lastTestOk: null, lastTestError: null }],
      models: [{ id: 'claude-opus-4-6', name: 'Opus', protocols: ['anthropic'], defaultPerm: 'workspace-auto', enabled: true }],
      customHeaders: {},
      priority: 0,
      enabled: false,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
    {
      id: 'cred-ep-disabled',
      name: 'Endpoint Disabled',
      apiKey: 'sk-ep-000000004',
      endpoints: [{ protocol: 'anthropic', baseUrl: 'https://ep.example.com', enabled: false, lastTestedAt: null, lastTestOk: null, lastTestError: null }],
      models: [],
      customHeaders: {},
      priority: 1,
      enabled: true,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
    {
      id: 'cred-chat-only',
      name: 'Chat Only',
      apiKey: 'sk-chat-00000005',
      endpoints: [{ protocol: 'openai-chat', baseUrl: 'https://chat.example.com/v1', enabled: true, lastTestedAt: null, lastTestOk: null, lastTestError: null }],
      models: [{ id: 'claude-opus-4-6', name: 'Opus', protocols: ['openai-chat'], defaultPerm: 'workspace-auto', enabled: true }],
      customHeaders: {},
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

test('buildModelListUrls handles OpenAI and Anthropic styles without duplicating /v1', () => {
  assert.deepEqual(buildModelListUrls('openai-chat', 'https://api.example.com/v1/'), [
    'https://api.example.com/v1/models',
  ]);
  assert.deepEqual(buildModelListUrls('openai-responses', 'https://api.example.com'), [
    'https://api.example.com/models',
    'https://api.example.com/v1/models',
  ]);
  assert.deepEqual(buildModelListUrls('anthropic', 'https://api.anthropic.com'), [
    'https://api.anthropic.com/v1/models',
    'https://api.anthropic.com/models',
  ]);
  assert.deepEqual(buildModelListUrls('anthropic', 'https://api.anthropic.com/v1'), [
    'https://api.anthropic.com/v1/models',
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
    baseUrl: 'https://relay.example.com',
    apiKey: secret,
    fetchImpl: fallbackFetch,
  });
  assert.deepEqual(models, [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }]);
  assert.deepEqual(tried, [
    'https://relay.example.com/models',
    'https://relay.example.com/v1/models',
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
