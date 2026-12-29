import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Hono } from 'hono';
import type { CredentialPublic } from '@super-agent/protocol';
import type { CredentialProbeResult } from '../src/credentials/credential-probe.ts';
import { SuperAgentDb } from '../src/db.ts';
import { Orchestrator } from '../src/orchestrator.ts';
import { createCredentialRoutes } from '../src/routes/credentials.ts';
import { setCredentialVault } from '../src/credentials/credential-store.ts';
import { createSecretVault } from '../src/security/secret-vault.ts';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function buildApp(
  db: SuperAgentDb,
  fetchImpl?: typeof fetch,
  onCredentialsChanged?: () => void,
): Hono {
  const app = new Hono();
  app.route(
    '/api/credentials',
    createCredentialRoutes({ store: db.getCredentialStore(), fetchImpl, onCredentialsChanged }),
  );
  return app;
}

async function requestJson(
  app: Hono,
  route: string,
  method: string,
  body?: unknown,
): Promise<{ res: Response; text: string; json: Record<string, unknown> }> {
  const res = await app.request(route, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { res, text, json: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

/* ============================================================
   Startup migration (via SuperAgentDb initialization)
   ============================================================ */

function seedLegacyDbFile(filePath: string): void {
  const db = new DatabaseSync(filePath);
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
  const secret = 'sk-legacy-shared-5678';
  const insertHarness = db.prepare(
    `INSERT INTO harnesses (id, adapter_id, node_id, name, mode, enabled, base_url, api_key)
     VALUES (?, ?, 'node-a', ?, 'sdk', 1, ?, ?)`,
  );
  insertHarness.run('cc-1', 'claude-code', 'Claude Code', 'https://opencode.ai/zen', secret);
  insertHarness.run('codex-1', 'codex', 'Codex', 'https://opencode.ai/v1', secret);
  insertHarness.run('agy-1', 'antigravity', 'Antigravity CLI', '', '');

  const insertModel = db.prepare(
    `INSERT INTO models (harness_id, id, name, enabled, default_perm, tier)
     VALUES (?, ?, ?, 1, 'workspace-auto', ?)`,
  );
  insertModel.run('cc-1', 'claude-opus-4-6', 'Claude Opus 4.6', 'strong');
  insertModel.run('codex-1', 'gpt-5-codex', 'GPT-5 Codex', 'strong');
  db.close();
}

test('SuperAgentDb startup migrates legacy SDK keys once and keeps legacy tables intact', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-cred-migrate-'));
  const dbPath = path.join(dir, 'super-agent.db');
  seedLegacyDbFile(dbPath);

  const db = new SuperAgentDb(dbPath);
  const credentials = db.getCredentialStore().listCredentials();
  const apiCreds = credentials.filter((c) => c.kind === 'api');
  const subCreds = credentials.filter((c) => c.kind === 'subscription');
  assert.equal(apiCreds.length, 1);
  assert.equal(subCreds.length, 1);
  assert.equal(subCreds[0].subscription?.adapterId, 'antigravity');
  assert.equal(apiCreds[0].hasApiKey, true);
  assert.equal(apiCreds[0].apiKeyMasked, 'sk-••••5678');

  const internal = db.getCredentialStore().getCredentialInternal(apiCreds[0].id)!;
  assert.equal(internal.apiKey, 'sk-legacy-shared-5678');
  // claude-code contributes `anthropic`, codex contributes `openai-responses`
  // only (no `openai-chat`: the codex harness pins `wire_api = "responses"`).
  assert.deepEqual(
    internal.endpoints.map((e) => e.protocol).sort(),
    ['anthropic', 'openai-responses'],
  );
  assert.deepEqual(internal.models.map((m) => m.id).sort(), ['claude-opus-4-6', 'gpt-5-codex']);
  const migratedCodexModel = internal.models.find((m) => m.id === 'gpt-5-codex')!;
  assert.deepEqual(migratedCodexModel.protocols, ['openai-responses']);

  // Legacy tables remain readable with all original rows untouched.
  const harnesses = db.listHarnesses();
  assert.equal(harnesses.filter((h) => h.id === 'cc-1' || h.id === 'codex-1' || h.id === 'agy-1').length, 3);
  assert.equal(harnesses.find((h) => h.id === 'agy-1')?.preferredCredentialId, subCreds[0].id);
  db.close();

  // Re-opening the same DB is idempotent: no duplicate credentials.
  const reopened = new SuperAgentDb(dbPath);
  assert.equal(reopened.getCredentialStore().listCredentials().length, 2);
  assert.equal(reopened.listHarnesses().length, 3);
  reopened.close();
});

test('startup migration tolerates a single undecryptable credential row and keeps healthy ones readable', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-cred-corrupt-'));
  const dbPath = path.join(dir, 'super-agent.db');
  const vaultDir = path.join(dir, 'vault');
  const badCiphertext = 'enc:v1:AAAA:BBBB:CCCC';
  const vault = createSecretVault({ dataDir: vaultDir });
  try {
    setCredentialVault(vault);
    const initial = new SuperAgentDb(dbPath);
    const healthy = initial.getCredentialStore().createCredential({
      name: 'Healthy Relay',
      apiKey: 'sk-healthy-secret-9999',
      endpoints: [{ protocol: 'anthropic', baseUrl: 'https://opencode.ai/zen' }],
    });
    initial.close();

    // Inject a corrupted ciphertext row (wrong/invalid key material) directly,
    // plus a legacy harness row carrying custom headers so the startup header
    // backfill actually scans the credentials table.
    const raw = new DatabaseSync(dbPath);
    raw
      .prepare(
        `INSERT INTO credentials (id, name, api_key, endpoints_json, models_json, custom_headers, priority, enabled, created_at, updated_at)
         VALUES ('cred-bad', 'Broken Relay', ?, '[]', '[]', '{}', 99, 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      )
      .run(badCiphertext);
    raw
      .prepare(
        `INSERT INTO harnesses (id, adapter_id, name, api_key, custom_headers)
         VALUES ('legacy-h', 'claude-code', 'Legacy Harness', ?, ?)`,
      )
      .run('sk-healthy-secret-9999', JSON.stringify({ 'X-Test': '1' }));
    raw.close();

    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map((a) => String(a)).join(' '));
    };
    let reopened: SuperAgentDb;
    try {
      reopened = new SuperAgentDb(dbPath);
    } finally {
      console.warn = originalWarn;
    }

    const healthyStored = reopened
      .getCredentialStore()
      .getCredentialInternal(healthy.id);
    assert.equal(healthyStored?.apiKey, 'sk-healthy-secret-9999');
    assert.ok(
      warnings.some((line) => line.includes('cred-bad') && line.includes('skipped')),
      `expected a warning about cred-bad, got: ${warnings.join(' | ')}`,
    );
    assert.equal(
      warnings.some((line) => line.includes(badCiphertext)),
      false,
      'warning must not leak ciphertext',
    );
    reopened.close();
  } finally {
    setCredentialVault(null);
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup (Windows may keep handles briefly).
    }
  }
});

test('startup cleanup strips only legacy pure credential notes and preserves handwritten notes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-cred-note-cleanup-'));
  const dbPath = path.join(dir, 'super-agent.db');
  try {
    const initial = new SuperAgentDb(dbPath);
    const harness = initial.createHarness({
      adapterId: 'claude-code',
      nodeId: 'node-a',
      name: 'Claude Legacy',
      mode: 'cli',
    });
    initial.addCustomModel({ harnessId: harness.id, id: 'legacy-cred-note', enabled: true });
    initial.addCustomModel({ harnessId: harness.id, id: 'legacy-cred-note-colon', enabled: true });
    initial.addCustomModel({ harnessId: harness.id, id: 'handwritten-with-prefix', enabled: true });
    initial.addCustomModel({ harnessId: harness.id, id: 'handwritten-plain', enabled: true });
    initial.close();

    const raw = new DatabaseSync(dbPath);
    const setNote = raw.prepare('UPDATE models SET note = ? WHERE harness_id = ? AND id = ?');
    setNote.run('凭据：RelayKey', harness.id, 'legacy-cred-note');
    setNote.run('凭据: relay-key', harness.id, 'legacy-cred-note-colon');
    setNote.run('凭据：RelayKey 仅用于调研', harness.id, 'handwritten-with-prefix');
    setNote.run('主力写代码 / 仅只读调研', harness.id, 'handwritten-plain');
    raw.close();

    const db = new SuperAgentDb(dbPath);
    const models = db.listHarnesses().find((h) => h.id === harness.id)!.models;
    const byId = (id: string) => models.find((m) => m.id === id)!;
    assert.equal(byId('legacy-cred-note').note, '');
    assert.equal(byId('legacy-cred-note-colon').note, '');
    assert.equal(byId('handwritten-with-prefix').note, '凭据：RelayKey 仅用于调研');
    assert.equal(byId('handwritten-plain').note, '主力写代码 / 仅只读调研');
    db.close();

    const verify = new DatabaseSync(dbPath);
    const rows = verify
      .prepare('SELECT id, note FROM models WHERE harness_id = ?')
      .all(harness.id) as Array<{ id: string; note: string }>;
    const byRawId = (id: string) => rows.find((m) => m.id === id)!;
    assert.equal(byRawId('legacy-cred-note').note, '');
    assert.equal(byRawId('legacy-cred-note-colon').note, '');
    assert.equal(byRawId('handwritten-with-prefix').note, '凭据：RelayKey 仅用于调研');
    assert.equal(byRawId('handwritten-plain').note, '主力写代码 / 仅只读调研');
    verify.close();
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup (Windows may keep handles briefly).
    }
  }
});

test('list_nodes_and_capabilities omits legacy credential notes and keeps routing notes', async () => {
  const db = new SuperAgentDb(':memory:');
  db.upsertNode({
    id: 'node-a',
    name: 'node-a',
    status: 'online',
    specs: {
      os: 'linux',
      arch: 'x64',
      runtime: 'host',
      cpuCores: 8,
      cpuLabel: 'Test CPU',
      ramTotalGb: 16,
      diskTotalGb: 128,
      cgroupLimited: false,
    },
    metrics: {
      cpuPct: 5,
      ramUsedGb: 2,
      ramFreeGb: 14,
      diskFreeGb: 100,
      gpu: null,
      activeOperators: 0,
      sampledAt: '2026-01-01T00:00:00.000Z',
    },
  });
  const harness = db.createHarness({
    adapterId: 'claude-code',
    nodeId: 'node-a',
    name: 'Claude',
    mode: 'cli',
  });
  db.addCustomModel({
    harnessId: harness.id,
    id: 'legacy-model',
    enabled: true,
    note: '凭据：Relay',
  });
  db.addCustomModel({
    harnessId: harness.id,
    id: 'routing-model',
    enabled: true,
    note: '主力写代码，复杂任务优先',
  });
  const orchestrator = makeOrchestrator(db);
  const snapshot = orchestrator.getCapabilitiesSnapshot('proj-x') as unknown as {
    harnesses: Array<{ id: string; models: Array<{ id: string; note?: string }> }>;
  };
  const models = snapshot.harnesses.find((h) => h.id === harness.id)!.models;
  const legacy = models.find((m) => m.id === 'legacy-model')!;
  const routing = models.find((m) => m.id === 'routing-model')!;
  assert.equal('note' in legacy, false);
  assert.equal(routing.note, '主力写代码，复杂任务优先');
  db.close();
});

/* ============================================================
   REST CRUD, masking, reorder
   ============================================================ */

test('credentials CRUD keeps plaintext keys server-side and preserves key on empty update', async () => {
  const db = new SuperAgentDb(':memory:');
  const app = buildApp(db);
  const secret = 'sk-super-secret-1234';

  const createdA = await requestJson(app, '/api/credentials', 'POST', {
    name: 'Relay A',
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
  assert.equal(createdA.res.status, 201);
  assert.equal(createdA.text.includes(secret), false);
  const credA = createdA.json.credential as CredentialPublic;
  assert.equal(credA.hasApiKey, true);
  assert.equal(credA.apiKeyMasked, 'sk-••••1234');
  assert.equal(Object.prototype.hasOwnProperty.call(credA, 'apiKey'), false);
  assert.equal(credA.priority, 2);
  assert.equal(credA.endpoints.length, 2);

  const createdB = await requestJson(app, '/api/credentials', 'POST', {
    name: 'Relay B',
    apiKey: 'sk-second-secret-9999',
    priority: 0,
  });
  assert.equal(createdB.res.status, 201);
  const credB = createdB.json.credential as CredentialPublic;

  const listed = await requestJson(app, '/api/credentials', 'GET');
  assert.equal(listed.res.status, 200);
  assert.equal(listed.text.includes(secret), false);
  assert.equal(listed.text.includes('sk-second-secret-9999'), false);
  const list = listed.json.credentials as CredentialPublic[];
  assert.deepEqual(
    list.map((c) => c.name),
    ['Relay B', 'Relay A'],
  );
  assert.deepEqual(
    list.map((c) => c.priority),
    [0, 2],
  );

  // Empty apiKey on update must preserve the stored secret.
  const renamed = await requestJson(app, `/api/credentials/${credA.id}`, 'PUT', {
    name: 'Renamed A',
    apiKey: '',
  });
  assert.equal(renamed.res.status, 200);
  assert.equal(renamed.text.includes(secret), false);
  const renamedCred = renamed.json.credential as CredentialPublic;
  assert.equal(renamedCred.name, 'Renamed A');
  assert.equal(renamedCred.hasApiKey, true);
  assert.equal(renamedCred.apiKeyMasked, 'sk-••••1234');
  assert.equal(db.getCredentialStore().getCredentialInternal(credA.id)?.apiKey, secret);

  // Omitting apiKey entirely also preserves it.
  const disabled = await requestJson(app, `/api/credentials/${credA.id}`, 'PUT', {
    enabled: false,
  });
  assert.equal(disabled.res.status, 200);
  assert.equal((disabled.json.credential as CredentialPublic).enabled, false);
  assert.equal(db.getCredentialStore().getCredentialInternal(credA.id)?.apiKey, secret);

  // Non-empty apiKey rotates the secret.
  const rotated = await requestJson(app, `/api/credentials/${credA.id}`, 'PUT', {
    apiKey: 'sk-rotated-key-7777',
  });
  assert.equal(rotated.res.status, 200);
  assert.equal(rotated.text.includes('sk-rotated-key-7777'), false);
  assert.equal((rotated.json.credential as CredentialPublic).apiKeyMasked, 'sk-••••7777');
  assert.equal(
    db.getCredentialStore().getCredentialInternal(credA.id)?.apiKey,
    'sk-rotated-key-7777',
  );

  // Invalid base URLs are rejected and never echo the submitted key.
  const badSecret = 'sk-bad-url-secret-3333';
  for (const baseUrl of ['', 'ftp://example.com', 'not-a-url']) {
    const bad = await requestJson(app, '/api/credentials', 'POST', {
      name: 'Bad',
      apiKey: badSecret,
      endpoints: [{ protocol: 'anthropic', baseUrl }],
    });
    assert.equal(bad.res.status, 400);
    assert.equal(bad.text.includes(badSecret), false);
  }

  const deleted = await requestJson(app, `/api/credentials/${credB.id}`, 'DELETE');
  assert.equal(deleted.res.status, 200);
  assert.deepEqual(deleted.json, { ok: true });
  const afterDelete = await requestJson(app, '/api/credentials', 'GET');
  assert.equal((afterDelete.json.credentials as CredentialPublic[]).length, 1);
  const missing = await requestJson(app, `/api/credentials/${credB.id}`, 'DELETE');
  assert.equal(missing.res.status, 404);

  db.close();
});

test('PUT /api/credentials/reorder updates priorities without being captured by /:id', async () => {
  const db = new SuperAgentDb(':memory:');
  const app = buildApp(db);
  const a = (
    await requestJson(app, '/api/credentials', 'POST', { name: 'A', apiKey: 'sk-aaaaaaaa-1111' })
  ).json.credential as CredentialPublic;
  const b = (
    await requestJson(app, '/api/credentials', 'POST', { name: 'B', apiKey: 'sk-bbbbbbbb-2222' })
  ).json.credential as CredentialPublic;
  const c = (
    await requestJson(app, '/api/credentials', 'POST', { name: 'C', apiKey: 'sk-cccccccc-3333' })
  ).json.credential as CredentialPublic;

  const reordered = await requestJson(app, '/api/credentials/reorder', 'PUT', {
    orderedIds: [c.id, a.id, b.id],
  });
  assert.equal(reordered.res.status, 200);
  const credentials = reordered.json.credentials as CredentialPublic[];
  assert.deepEqual(
    credentials.map((x) => x.name),
    ['C', 'A', 'B'],
  );
  assert.deepEqual(
    credentials.map((x) => x.priority),
    [0, 1, 2],
  );
  db.close();
});

test('credential routes persist USD/CNY pricing, preserve it on updates, and clear with null', async () => {
  const db = new SuperAgentDb(':memory:');
  const app = buildApp(db);

  const created = await requestJson(app, '/api/credentials', 'POST', {
    name: 'Priced Relay',
    apiKey: 'sk-priced-1234',
    endpoints: [{ protocol: 'anthropic', baseUrl: 'https://pricing.example.com' }],
    models: [
      {
        id: 'claude-opus-4-6',
        name: 'Claude Opus',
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
        name: 'DeepSeek Chat',
        protocols: ['openai-chat'],
        pricing: { currency: 'CNY', inputPerMillion: 2, outputPerMillion: 8 },
      },
      {
        id: 'empty-pricing',
        name: 'Empty Pricing',
        protocols: ['openai-chat'],
        pricing: {},
      },
    ],
  });
  assert.equal(created.res.status, 201);
  const cred = created.json.credential as CredentialPublic;
  const usdPricing = {
    currency: 'USD',
    inputPerMillion: 5,
    outputPerMillion: 25,
    cacheReadPerMillion: 0.5,
    cacheCreationPerMillion: 6.25,
  };
  const cnyPricing = { currency: 'CNY', inputPerMillion: 2, outputPerMillion: 8 };
  assert.deepEqual(cred.models.find((m) => m.id === 'claude-opus-4-6')?.pricing, usdPricing);
  assert.deepEqual(cred.models.find((m) => m.id === 'deepseek-chat')?.pricing, cnyPricing);
  const emptyPricingModel = cred.models.find((m) => m.id === 'empty-pricing')!;
  assert.equal(Object.prototype.hasOwnProperty.call(emptyPricingModel, 'pricing'), false);

  const listed = await requestJson(app, '/api/credentials', 'GET');
  assert.equal(listed.res.status, 200);
  const listedCred = (listed.json.credentials as CredentialPublic[]).find((c) => c.id === cred.id)!;
  assert.deepEqual(listedCred.models.find((m) => m.id === 'claude-opus-4-6')?.pricing, usdPricing);

  // Updating another field preserves saved pricing.
  const renamed = await requestJson(app, `/api/credentials/${cred.id}`, 'PUT', {
    name: 'Priced Relay Renamed',
  });
  assert.equal(renamed.res.status, 200);
  assert.deepEqual(
    (renamed.json.credential as CredentialPublic).models.find(
      (m) => m.id === 'claude-opus-4-6',
    )?.pricing,
    usdPricing,
  );

  // Saving models without pricing preserves stored pricing for existing ids.
  const preserved = await requestJson(app, `/api/credentials/${cred.id}`, 'PUT', {
    models: [
      { id: 'claude-opus-4-6', name: 'Claude Opus', protocols: ['anthropic'] },
      { id: 'deepseek-chat', name: 'DeepSeek Chat', protocols: ['openai-chat'] },
    ],
  });
  assert.equal(preserved.res.status, 200);
  const preservedCred = preserved.json.credential as CredentialPublic;
  assert.deepEqual(
    preservedCred.models.find((m) => m.id === 'claude-opus-4-6')?.pricing,
    usdPricing,
  );
  assert.deepEqual(
    preservedCred.models.find((m) => m.id === 'deepseek-chat')?.pricing,
    cnyPricing,
  );

  // Explicit pricing replaces; pricing: null clears without an empty object.
  const clearedAndUpdated = await requestJson(app, `/api/credentials/${cred.id}`, 'PUT', {
    models: [
      {
        id: 'claude-opus-4-6',
        name: 'Claude Opus',
        protocols: ['anthropic'],
        pricing: { currency: 'CNY', inputPerMillion: 10, outputPerMillion: 40 },
      },
      {
        id: 'deepseek-chat',
        name: 'DeepSeek Chat',
        protocols: ['openai-chat'],
        pricing: null,
      },
    ],
  });
  assert.equal(clearedAndUpdated.res.status, 200);
  const finalCred = clearedAndUpdated.json.credential as CredentialPublic;
  assert.deepEqual(finalCred.models.find((m) => m.id === 'claude-opus-4-6')?.pricing, {
    currency: 'CNY',
    inputPerMillion: 10,
    outputPerMillion: 40,
  });
  const clearedModel = finalCred.models.find((m) => m.id === 'deepseek-chat')!;
  assert.equal(Object.prototype.hasOwnProperty.call(clearedModel, 'pricing'), false);

  const internalAfter = db.getCredentialStore().getCredentialInternal(cred.id)!;
  assert.deepEqual(
    internalAfter.models.find((m) => m.id === 'claude-opus-4-6')?.pricing,
    { currency: 'CNY', inputPerMillion: 10, outputPerMillion: 40 },
  );
  assert.equal(
    Object.prototype.hasOwnProperty.call(
      internalAfter.models.find((m) => m.id === 'deepseek-chat'),
      'pricing',
    ),
    false,
  );
  db.close();
});

test('credential routes reject negative model pricing with 400', async () => {
  const db = new SuperAgentDb(':memory:');
  const app = buildApp(db);

  for (const pricing of [
    { inputPerMillion: -1 },
    { outputPerMillion: -0.01 },
    { cacheReadPerMillion: -2 },
    { cacheCreationPerMillion: -0.5 },
  ]) {
    const created = await requestJson(app, '/api/credentials', 'POST', {
      name: 'Invalid Pricing',
      models: [{ id: 'bad-model', name: 'Bad Model', protocols: ['anthropic'], pricing }],
    });
    assert.equal(created.res.status, 400);
  }
  assert.equal(db.getCredentialStore().listCredentials().length, 0);

  const created = await requestJson(app, '/api/credentials', 'POST', {
    name: 'Valid Relay',
    models: [
      {
        id: 'valid-model',
        name: 'Valid Model',
        protocols: ['anthropic'],
        pricing: { currency: 'USD', inputPerMillion: 3, outputPerMillion: 9 },
      },
    ],
  });
  assert.equal(created.res.status, 201);
  const cred = created.json.credential as CredentialPublic;

  const rejectedPut = await requestJson(app, `/api/credentials/${cred.id}`, 'PUT', {
    models: [
      {
        id: 'valid-model',
        name: 'Valid Model',
        protocols: ['anthropic'],
        pricing: { currency: 'USD', inputPerMillion: -1, outputPerMillion: 9 },
      },
    ],
  });
  assert.equal(rejectedPut.res.status, 400);
  const stored = db.getCredentialStore().getCredentialInternal(cred.id)!;
  assert.deepEqual(stored.models[0].pricing, {
    currency: 'USD',
    inputPerMillion: 3,
    outputPerMillion: 9,
  });
  db.close();
});

/* ============================================================
   Probe / fetch-models with injected fake fetch
   ============================================================ */

test('anonymous probe and fetch-models use injected fetch and sanitize failures', async () => {
  const db = new SuperAgentDb(':memory:');
  const secret = 'sk-probe-secret-1234';
  const calls: Array<{ url: string; method: string; authorization?: string }> = [];
  const okFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url, method: init?.method ?? 'GET', authorization: headers.authorization });
    if (url.endsWith('/models')) {
      return jsonResponse({
        data: [
          { id: 'gpt-5', display_name: 'GPT-5' },
          { id: 'o4-mini' },
        ],
      });
    }
    return jsonResponse({ ok: true });
  }) as typeof fetch;

  const app = buildApp(db, okFetch);

  const probe = await requestJson(app, '/api/credentials/probe', 'POST', {
    protocol: 'openai-chat',
    baseUrl: 'https://api.example.com/v1',
    apiKey: secret,
    modelId: 'gpt-5',
  });
  assert.equal(probe.res.status, 200);
  const probeResult = probe.json as unknown as CredentialProbeResult;
  assert.equal(probeResult.ok, true);
  assert.equal(probeResult.protocol, 'openai-chat');
  assert.equal(calls[0].url, 'https://api.example.com/v1/chat/completions');
  assert.equal(calls[0].method, 'POST');
  assert.equal(probe.text.includes(secret), false);

  const fetched = await requestJson(app, '/api/credentials/fetch-models', 'POST', {
    protocol: 'openai-chat',
    baseUrl: 'https://api.example.com/v1',
    apiKey: secret,
  });
  assert.equal(fetched.res.status, 200);
  assert.deepEqual(fetched.json.models, [
    { id: 'gpt-5', name: 'GPT-5' },
    { id: 'o4-mini', name: 'o4-mini' },
  ]);
  const modelCall = calls.find((c) => c.url.endsWith('/models'))!;
  assert.equal(modelCall.authorization, `Bearer ${secret}`);
  assert.equal(fetched.text.includes(secret), false);

  // Invalid protocol URL is rejected before any network call.
  const badProbe = await requestJson(app, '/api/credentials/probe', 'POST', {
    protocol: 'openai-chat',
    baseUrl: 'file:///etc/passwd',
    apiKey: secret,
  });
  assert.equal(badProbe.res.status, 400);
  assert.equal(badProbe.text.includes(secret), false);

  // Network failure messages are sanitized: the plaintext key never leaks.
  const leakSecret = 'sk-network-leak-5678';
  const leakyFetch = (async () => {
    throw new Error(`connection failed while using ${leakSecret}`);
  }) as typeof fetch;
  const leakApp = buildApp(db, leakyFetch);

  const failedProbe = await requestJson(leakApp, '/api/credentials/probe', 'POST', {
    protocol: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    apiKey: leakSecret,
  });
  assert.equal(failedProbe.res.status, 200);
  const failedResult = failedProbe.json as unknown as CredentialProbeResult;
  assert.equal(failedResult.ok, false);
  assert.equal(failedProbe.text.includes(leakSecret), false);
  assert.match(failedResult.error ?? '', /网络请求失败/);

  const failedFetch = await requestJson(leakApp, '/api/credentials/fetch-models', 'POST', {
    protocol: 'openai-chat',
    baseUrl: 'https://api.example.com/v1',
    apiKey: leakSecret,
  });
  assert.equal(failedFetch.res.status, 400);
  assert.equal(failedFetch.text.includes(leakSecret), false);

  const unauthorizedFetch = (async () => new Response('bad key', { status: 401 })) as typeof fetch;
  const unauthApp = buildApp(db, unauthorizedFetch);
  const unauthorized = await requestJson(unauthApp, '/api/credentials/fetch-models', 'POST', {
    protocol: 'openai-chat',
    baseUrl: 'https://api.example.com/v1',
    apiKey: leakSecret,
  });
  assert.equal(unauthorized.res.status, 400);
  assert.match(String(unauthorized.json.error ?? ''), /鉴权失败/);
  assert.equal(unauthorized.text.includes(leakSecret), false);

  db.close();
});

test('credential routes normalize endpoint URLs on save, probe and model fetch', async () => {
  const db = new SuperAgentDb(':memory:');
  const calls: Array<{ url: string; method: string }> = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, method: init?.method ?? 'GET' });
    if (url.endsWith('/models')) {
      return jsonResponse({ data: [{ id: 'gpt-5', display_name: 'GPT-5' }] });
    }
    return jsonResponse({ ok: true });
  }) as typeof fetch;
  const app = buildApp(db, fakeFetch);
  const secret = 'sk-normalize-1234';

  const created = await requestJson(app, '/api/credentials', 'POST', {
    name: 'Normalized Relay',
    apiKey: secret,
    endpoints: [
      { protocol: 'anthropic', baseUrl: 'https://aigw.telecomjs.com/v1/' },
      { protocol: 'openai-responses', baseUrl: 'https://aigw.telecomjs.com' },
      { protocol: 'openai-chat', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1/' },
    ],
  });
  assert.equal(created.res.status, 201);
  const cred = created.json.credential as CredentialPublic;
  const endpointUrl = (protocol: string) =>
    cred.endpoints.find((ep) => ep.protocol === protocol)?.baseUrl;
  assert.equal(endpointUrl('anthropic'), 'https://aigw.telecomjs.com');
  assert.equal(endpointUrl('openai-responses'), 'https://aigw.telecomjs.com/v1');
  assert.equal(
    endpointUrl('openai-chat'),
    'https://dashscope.aliyuncs.com/compatible-mode/v1',
  );

  // Bare domains passed directly to probe / fetch-models are normalized too.
  const probe = await requestJson(app, '/api/credentials/probe', 'POST', {
    protocol: 'openai-responses',
    baseUrl: 'https://api.example.com',
    apiKey: secret,
    modelId: 'gpt-5',
  });
  assert.equal(probe.res.status, 200);
  assert.equal((probe.json as unknown as CredentialProbeResult).ok, true);
  assert.equal(calls.at(-1)?.url, 'https://api.example.com/v1/responses');

  const fetched = await requestJson(app, '/api/credentials/fetch-models', 'POST', {
    protocol: 'openai-chat',
    baseUrl: 'https://api.example.com/',
    apiKey: secret,
  });
  assert.equal(fetched.res.status, 200);
  assert.deepEqual(fetched.json.models, [{ id: 'gpt-5', name: 'GPT-5' }]);
  assert.equal(calls.at(-1)?.url, 'https://api.example.com/v1/models');

  // Provider-specific non-root paths are preserved (no forced `/v1`).
  const zhipu = await requestJson(app, '/api/credentials/probe', 'POST', {
    protocol: 'openai-chat',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4/',
    apiKey: secret,
    modelId: 'glm-4',
  });
  assert.equal(zhipu.res.status, 200);
  assert.equal(
    calls.at(-1)?.url,
    'https://open.bigmodel.cn/api/paas/v4/chat/completions',
  );

  const anthropic = await requestJson(app, '/api/credentials/probe', 'POST', {
    protocol: 'anthropic',
    baseUrl: 'https://aigw.telecomjs.com/v1',
    apiKey: secret,
    modelId: 'claude-opus-4-6',
  });
  assert.equal(anthropic.res.status, 200);
  assert.equal(calls.at(-1)?.url, 'https://aigw.telecomjs.com/v1/messages');

  // PUT /api/credentials/:id also stores canonical endpoint URLs.
  const updated = await requestJson(app, `/api/credentials/${cred.id}`, 'PUT', {
    endpoints: [
      { protocol: 'anthropic', baseUrl: 'https://host/v1' },
      { protocol: 'openai-responses', baseUrl: 'https://host/v1/v1/' },
      { protocol: 'openai-chat', baseUrl: 'https://open.bigmodel.cn/api/paas/v4/' },
    ],
  });
  assert.equal(updated.res.status, 200);
  const updatedCred = updated.json.credential as CredentialPublic;
  assert.equal(
    updatedCred.endpoints.find((ep) => ep.protocol === 'anthropic')?.baseUrl,
    'https://host',
  );
  assert.equal(
    updatedCred.endpoints.find((ep) => ep.protocol === 'openai-responses')?.baseUrl,
    'https://host/v1',
  );
  assert.equal(
    updatedCred.endpoints.find((ep) => ep.protocol === 'openai-chat')?.baseUrl,
    'https://open.bigmodel.cn/api/paas/v4',
  );

  // Non-http(s) URLs stay rejected before any probe/fetch network call.
  const callCount = calls.length;
  for (const baseUrl of ['ftp://example.com', 'file:///etc/passwd', 'javascript:alert(1)']) {
    for (const route of ['/api/credentials/probe', '/api/credentials/fetch-models']) {
      const bad = await requestJson(app, route, 'POST', {
        protocol: 'openai-chat',
        baseUrl,
        apiKey: secret,
      });
      assert.equal(bad.res.status, 400);
    }
  }
  assert.equal(calls.length, callCount);
  assert.equal(created.text.includes(secret), false);
  db.close();
});

test('saved credential test/fetch-models endpoints persist status and merge models on save', async () => {
  const db = new SuperAgentDb(':memory:');
  const secret = 'sk-saved-secret-4242';
  let modelsBody: unknown[] = [
    { id: 'gpt-5', display_name: 'GPT-5' },
    { id: 'existing', display_name: 'Existing Remote' },
  ];
  const okFetch = (async () => jsonResponse({ data: modelsBody })) as typeof fetch;
  const app = buildApp(db, okFetch);

  const created = db.getCredentialStore().createCredential({
    name: 'Saved Relay',
    apiKey: secret,
    endpoints: [
      { protocol: 'openai-chat', baseUrl: 'https://api.example.com/v1' },
      { protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', enabled: false },
    ],
    models: [
      {
        id: 'existing',
        name: 'Existing Local',
        protocols: ['openai-chat'],
        pricing: { currency: 'CNY', inputPerMillion: 1, outputPerMillion: 2 },
      },
    ],
  });

  const testOne = await requestJson(app, `/api/credentials/${created.id}/test`, 'POST', {
    protocol: 'openai-chat',
  });
  assert.equal(testOne.res.status, 200);
  const testOneResults = testOne.json.results as CredentialProbeResult[];
  assert.equal(testOneResults.length, 1);
  assert.equal(testOneResults[0].ok, true);
  assert.equal(testOne.text.includes(secret), false);
  const stored = db.getCredentialStore().getCredentialInternal(created.id)!;
  assert.equal(
    stored.endpoints.find((e) => e.protocol === 'openai-chat')?.lastTestOk,
    true,
  );

  // Omitting protocol tests all enabled endpoints only (anthropic is disabled).
  const testAll = await requestJson(app, `/api/credentials/${created.id}/test`, 'POST', {});
  assert.equal(testAll.res.status, 200);
  assert.equal((testAll.json.results as CredentialProbeResult[]).length, 1);

  const missingProto = await requestJson(app, `/api/credentials/${created.id}/test`, 'POST', {
    protocol: 'openai-responses',
  });
  assert.equal(missingProto.res.status, 400);

  const fetchedOnly = await requestJson(
    app,
    `/api/credentials/${created.id}/fetch-models`,
    'POST',
    { protocol: 'openai-chat' },
  );
  assert.equal(fetchedOnly.res.status, 200);
  assert.equal((fetchedOnly.json.models as unknown[]).length, 2);
  assert.equal(Object.prototype.hasOwnProperty.call(fetchedOnly.json, 'credential'), false);
  assert.equal(
    db.getCredentialStore().getCredentialInternal(created.id)?.models.length,
    1,
  );

  const saved = await requestJson(
    app,
    `/api/credentials/${created.id}/fetch-models`,
    'POST',
    { protocol: 'openai-chat', save: true },
  );
  assert.equal(saved.res.status, 200);
  const savedCred = saved.json.credential as CredentialPublic;
  assert.equal(savedCred.models.length, 2);
  assert.deepEqual(
    savedCred.models.map((m) => m.id).sort(),
    ['existing', 'gpt-5'],
  );
  const existing = savedCred.models.find((m) => m.id === 'existing')!;
  assert.equal(existing.name, 'Existing Local');
  assert.deepEqual(existing.pricing, { currency: 'CNY', inputPerMillion: 1, outputPerMillion: 2 });
  const added = savedCred.models.find((m) => m.id === 'gpt-5')!;
  assert.deepEqual(added.protocols, ['openai-chat']);
  assert.equal(Object.prototype.hasOwnProperty.call(added, 'pricing'), false);
  db.close();
});

test('credential routes persist customHeaders and forward body-or-saved headers', async () => {
  const db = new SuperAgentDb(':memory:');
  const calls: Array<Record<string, string>> = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push((init?.headers ?? {}) as Record<string, string>);
    if (url.endsWith('/models')) {
      return jsonResponse({ data: [{ id: 'gpt-5', display_name: 'GPT-5' }] });
    }
    return jsonResponse({ ok: true });
  }) as typeof fetch;
  const app = buildApp(db, fakeFetch);

  const created = await requestJson(app, '/api/credentials', 'POST', {
    name: 'Headers Relay',
    apiKey: 'sk-headers-9999',
    endpoints: [{ protocol: 'openai-chat', baseUrl: 'https://api.example.com/v1' }],
    customHeaders: { ' x-opencode-session ': ' {{session_id}} ', '': 'dropped' },
  });
  assert.equal(created.res.status, 201);
  const cred = created.json.credential as CredentialPublic;
  assert.deepEqual(cred.customHeaders, { 'x-opencode-session': '{{session_id}}' });

  const updated = await requestJson(app, `/api/credentials/${cred.id}`, 'PUT', {
    customHeaders: { 'x-opencode-session': 'session-2' },
  });
  assert.equal(updated.res.status, 200);
  assert.deepEqual((updated.json.credential as CredentialPublic).customHeaders, {
    'x-opencode-session': 'session-2',
  });

  // Updating unrelated fields preserves customHeaders.
  const renamed = await requestJson(app, `/api/credentials/${cred.id}`, 'PUT', {
    name: 'Renamed Headers Relay',
  });
  assert.deepEqual((renamed.json.credential as CredentialPublic).customHeaders, {
    'x-opencode-session': 'session-2',
  });

  // Unsaved body headers win and expand the session template.
  const probe = await requestJson(app, '/api/credentials/probe', 'POST', {
    protocol: 'openai-chat',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-probe-1111',
    modelId: 'gpt-5',
    customHeaders: { 'x-opencode-session': '{{session_id}}', 'X-Custom': 'abc' },
  });
  assert.equal(probe.res.status, 200);
  assert.match(calls[0]['x-opencode-session'], /^sa-probe-\d+$/);
  assert.equal(calls[0]['X-Custom'], 'abc');

  // No body headers + credentialId => fall back to the saved credential.
  calls.length = 0;
  await requestJson(app, '/api/credentials/probe', 'POST', {
    protocol: 'openai-chat',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-probe-1111',
    modelId: 'gpt-5',
    credentialId: cred.id,
  });
  assert.equal(calls[0]['x-opencode-session'], 'session-2');

  // Explicit body headers override the credentialId fallback.
  calls.length = 0;
  await requestJson(app, '/api/credentials/probe', 'POST', {
    protocol: 'openai-chat',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-probe-1111',
    modelId: 'gpt-5',
    credentialId: cred.id,
    customHeaders: { 'x-opencode-session': 'body-wins' },
  });
  assert.equal(calls[0]['x-opencode-session'], 'body-wins');

  // `models` alias + `credentialId` fallback.
  calls.length = 0;
  const fetched = await requestJson(app, '/api/credentials/models', 'POST', {
    protocol: 'openai-chat',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-probe-1111',
    credentialId: cred.id,
  });
  assert.equal(fetched.res.status, 200);
  assert.equal(calls[0]['x-opencode-session'], 'session-2');

  // Saved credential test/probe use saved headers unless the body overrides.
  calls.length = 0;
  const savedTest = await requestJson(app, `/api/credentials/${cred.id}/test`, 'POST', {
    protocol: 'openai-chat',
    modelId: 'gpt-5',
  });
  assert.equal(savedTest.res.status, 200);
  assert.equal(calls[0]['x-opencode-session'], 'session-2');

  calls.length = 0;
  await requestJson(app, `/api/credentials/${cred.id}/probe`, 'POST', {
    protocol: 'openai-chat',
    modelId: 'gpt-5',
    customHeaders: { 'x-opencode-session': '{{session_id}}' },
  });
  assert.match(calls[0]['x-opencode-session'], /^sa-probe-\d+$/);

  // Saved models/fetch-models endpoints forward saved headers too.
  calls.length = 0;
  const savedModels = await requestJson(app, `/api/credentials/${cred.id}/models`, 'POST', {
    protocol: 'openai-chat',
  });
  assert.equal(savedModels.res.status, 200);
  assert.equal(calls[0]['x-opencode-session'], 'session-2');
  db.close();
});

test('saved credential test accepts draft baseUrl/protocol/modelId with stored key and no DB writes', async () => {
  const db = new SuperAgentDb(':memory:');
  const secret = 'sk-draft-secret-5151';
  const calls: Array<{
    url: string;
    method: string;
    headers: Record<string, string>;
    body: unknown;
  }> = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    let body: unknown;
    if (typeof init?.body === 'string') {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    calls.push({
      url,
      method: init?.method ?? 'GET',
      headers: (init?.headers ?? {}) as Record<string, string>,
      body,
    });
    return jsonResponse({ id: 'resp', choices: [] });
  }) as typeof fetch;
  const app = buildApp(db, fakeFetch);

  const created = db.getCredentialStore().createCredential({
    name: 'Draft Edit Relay',
    apiKey: secret,
    endpoints: [
      { protocol: 'openai-chat', baseUrl: 'https://saved.example.com/v1' },
      { protocol: 'anthropic', baseUrl: 'https://saved-anthropic.example.com', enabled: false },
    ],
    models: [
      {
        id: 'deepseek-chat',
        name: 'DeepSeek Chat',
        protocols: ['openai-chat'],
        enabled: true,
      },
    ],
  });

  // Draft `baseUrl` + unsaved `openai-chat` state + `modelId` reuses the stored key.
  const draftChat = await requestJson(app, `/api/credentials/${created.id}/test`, 'POST', {
    protocol: 'openai-chat',
    baseUrl: 'https://draft.example.com',
    modelId: 'deepseek-chat',
    customHeaders: { 'x-opencode-session': '{{session_id}}' },
  });
  assert.equal(draftChat.res.status, 200);
  assert.equal(draftChat.text.includes(secret), false);
  const chatResults = draftChat.json.results as CredentialProbeResult[];
  assert.equal(chatResults.length, 1);
  assert.equal(chatResults[0].ok, true);
  assert.equal(chatResults[0].protocol, 'openai-chat');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://draft.example.com/v1/chat/completions');
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].headers.authorization, `Bearer ${secret}`);
  assert.equal(calls[0].headers['user-agent'], 'OpenAI/JS 4.86.0');
  assert.equal(calls[0].headers['content-type'], 'application/json');
  assert.equal(calls[0].headers.accept, 'application/json');
  assert.match(calls[0].headers['x-opencode-session'], /^sa-probe-\d+$/);
  assert.deepEqual(calls[0].body, {
    model: 'deepseek-chat',
    max_tokens: 1,
    messages: [{ role: 'user', content: 'ping' }],
  });

  // An unsaved `openai-responses` draft probes `/v1/responses`.
  calls.length = 0;
  const draftResponses = await requestJson(app, `/api/credentials/${created.id}/test`, 'POST', {
    protocol: 'openai-responses',
    baseUrl: 'https://draft.example.com',
    modelId: 'gpt-5',
  });
  assert.equal(draftResponses.res.status, 200);
  assert.equal((draftResponses.json.results as CredentialProbeResult[])[0].ok, true);
  assert.equal(calls[0].url, 'https://draft.example.com/v1/responses');
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].headers.authorization, `Bearer ${secret}`);
  assert.deepEqual(calls[0].body, {
    model: 'gpt-5',
    input: 'ping',
    max_output_tokens: 16,
  });

  // Non-http(s) draft Base URL is rejected before any fetch.
  const callsBeforeInvalid = calls.length;
  for (const baseUrl of ['ftp://example.com', 'file:///etc/passwd', 'javascript:alert(1)']) {
    const bad = await requestJson(app, `/api/credentials/${created.id}/test`, 'POST', {
      protocol: 'openai-chat',
      baseUrl,
      modelId: 'deepseek-chat',
    });
    assert.equal(bad.res.status, 400);
  }
  // Draft `baseUrl` without a protocol is rejected.
  const missingProtocol = await requestJson(app, `/api/credentials/${created.id}/test`, 'POST', {
    baseUrl: 'https://draft.example.com',
  });
  assert.equal(missingProtocol.res.status, 400);
  assert.equal(calls.length, callsBeforeInvalid);

  // Draft probes never mutate stored endpoints or test status.
  const stored = db.getCredentialStore().getCredentialInternal(created.id)!;
  assert.equal(stored.endpoints.length, 2);
  const chatEndpoint = stored.endpoints.find((ep) => ep.protocol === 'openai-chat')!;
  assert.equal(chatEndpoint.baseUrl, 'https://saved.example.com/v1');
  assert.notEqual(chatEndpoint.lastTestOk, true);
  assert.equal(
    stored.endpoints.some((ep) => ep.protocol === 'openai-responses'),
    false,
  );
  db.close();
});

/* ============================================================
   Runtime provider candidate resolution
   ============================================================ */

function makeOrchestrator(db: SuperAgentDb): Orchestrator {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-cred-orch-'));
  return new Orchestrator({
    db,
    harnessesRoot: path.join(root, 'harnesses'),
    uploadsDir: path.join(root, 'uploads'),
    worktreesRoot: path.join(root, 'worktrees'),
    apiBaseUrl: 'http://127.0.0.1:1',
    broadcast: () => {},
  });
}

test('resolveProviderCandidatesForHarness orders by priority, filters protocol, and falls back to legacy', () => {
  const db = new SuperAgentDb(':memory:');
  const store = db.getCredentialStore();
  const legacy = {
    mode: 'sdk' as const,
    baseUrl: 'https://legacy.example.com',
    apiKey: 'sk-legacy-0000',
    customHeaders: 'X-Test: 1',
  };

  const high = store.createCredential({
    name: 'High',
    apiKey: 'sk-high-00000001',
    endpoints: [{ protocol: 'anthropic', baseUrl: 'https://high.example.com' }],
    models: [{ id: 'claude-opus-4-6', name: 'Opus', protocols: ['anthropic'] }],
    priority: 0,
  });
  const low = store.createCredential({
    name: 'Low',
    apiKey: 'sk-low-000000002',
    endpoints: [{ protocol: 'anthropic', baseUrl: 'https://low.example.com' }],
    models: [{ id: 'claude-opus-4-6', name: 'Opus', protocols: ['anthropic'] }],
    priority: 5,
  });
  store.createCredential({
    name: 'Disabled',
    apiKey: 'sk-disabled-00003',
    endpoints: [{ protocol: 'anthropic', baseUrl: 'https://disabled.example.com' }],
    models: [{ id: 'claude-opus-4-6', name: 'Opus', protocols: ['anthropic'] }],
    priority: 0,
    enabled: false,
  });
  const codexCred = store.createCredential({
    name: 'Codex Relay',
    apiKey: 'sk-codex-00000004',
    endpoints: [{ protocol: 'openai-responses', baseUrl: 'https://resp.example.com/v1' }],
    models: [{ id: 'gpt-5-codex', name: 'GPT-5 Codex', protocols: ['openai-responses'] }],
    priority: 1,
  });
  // Highest priority overall, but it only speaks `/v1/chat/completions`, so the
  // codex engine (which pins `wire_api = "responses"`) must not pick it up.
  const chatOnlyCred = store.createCredential({
    name: 'Chat Only Relay',
    apiKey: 'sk-chat-00000005',
    endpoints: [{ protocol: 'openai-chat', baseUrl: 'https://chat.example.com/v1' }],
    models: [
      { id: 'gpt-5-codex', name: 'GPT-5 Codex', protocols: ['openai-chat'] },
      { id: 'gpt-5-chat', name: 'GPT-5 Chat', protocols: ['openai-chat'] },
    ],
    priority: 0,
  });

  const orchestrator = makeOrchestrator(db);

  const candidates = orchestrator.resolveProviderCandidatesForHarness(
    'claude-code',
    'claude-opus-4-6',
    legacy,
  );
  assert.equal(candidates.length, 2);
  assert.equal(candidates[0].credentialId, high.id);
  assert.equal(candidates[0].baseUrl, 'https://high.example.com');
  assert.equal(candidates[0].apiKey, 'sk-high-00000001');
  assert.equal(candidates[0].protocol, 'anthropic');
  assert.equal(candidates[0].mode, 'sdk');
  assert.equal(candidates[0].customHeaders, 'X-Test: 1');
  assert.equal(candidates[1].credentialId, low.id);
  assert.equal(candidates[1].apiKey, 'sk-low-000000002');

  // Unknown model has no matching unified credential, while the credential
  // center holds enabled credentials -> stale static direct fallback is blocked.
  const fallback = orchestrator.resolveProviderCandidatesForHarness(
    'claude-code',
    'unknown-model',
    legacy,
  );
  assert.equal(fallback.length, 1);
  assert.equal(fallback[0].mode, 'sdk');
  assert.equal(fallback[0].baseUrl, '');
  assert.equal(fallback[0].apiKey, '');
  assert.equal(fallback[0].customHeaders, '');
  assert.equal(fallback[0].credentialId, undefined);

  // Codex resolves through openai-responses.
  const codex = orchestrator.resolveProviderCandidatesForHarness('codex', 'gpt-5-codex', {
    mode: 'sdk',
    baseUrl: 'https://legacy-codex.example.com',
    apiKey: 'sk-legacy-codex',
  });
  assert.equal(codex.length, 1);
  assert.equal(codex[0].credentialId, codexCred.id);
  assert.equal(codex[0].protocol, 'openai-responses');
  assert.equal(codex[0].baseUrl, 'https://resp.example.com/v1');
  // An `openai-chat`-only credential (even at higher priority) never serves codex.
  assert.equal(codex.some((c) => c.credentialId === chatOnlyCred.id), false);
  assert.equal(codex.some((c) => c.protocol === 'openai-chat'), false);

  // Same model id declared only under `openai-chat` still resolves for codex
  // through the `openai-responses` credential and nothing else.
  const codexByModel = orchestrator.resolveProviderCandidatesForHarness('codex', 'gpt-5-codex', {
    mode: 'sdk',
    baseUrl: 'https://legacy-codex.example.com',
    apiKey: 'sk-legacy-codex',
  });
  assert.deepEqual(codexByModel.map((c) => c.credentialId), [codexCred.id]);
  assert.deepEqual(codexByModel.map((c) => c.protocol), ['openai-responses']);

  // A model that exists only on the chat-only credential never matches
  // `openai-chat` for codex; with enabled credentials present, stale static
  // direct fallback is blocked and no endpoint/key leaks through.
  const codexChatOnlyModel = orchestrator.resolveProviderCandidatesForHarness(
    'codex',
    'gpt-5-chat',
    { mode: 'sdk', baseUrl: 'https://legacy-codex.example.com', apiKey: 'sk-legacy-codex' },
  );
  assert.equal(codexChatOnlyModel.length, 1);
  assert.equal(codexChatOnlyModel[0].mode, 'sdk');
  assert.equal(codexChatOnlyModel[0].baseUrl, '');
  assert.equal(codexChatOnlyModel[0].apiKey, '');
  assert.equal(codexChatOnlyModel[0].customHeaders, '');
  assert.equal(codexChatOnlyModel[0].credentialId, undefined);

  // pi matches `openai-chat` (alongside anthropic and openai-responses).
  const piChat = orchestrator.resolveProviderCandidatesForHarness('pi', 'gpt-5-chat', {
    mode: 'sdk',
    baseUrl: 'https://legacy-pi.example.com',
    apiKey: 'sk-legacy-pi',
  });
  assert.deepEqual(piChat.map((c) => c.credentialId), [chatOnlyCred.id]);
  assert.deepEqual(piChat.map((c) => c.protocol), ['openai-chat']);

  // CLI mode is never overridden by unified credentials.
  const cliLegacy = {
    mode: 'cli' as const,
    cliPath: '/usr/bin/claude',
    baseUrl: 'https://legacy-cli.example.com',
    apiKey: 'sk-legacy-cli',
  };
  assert.deepEqual(
    orchestrator.resolveProviderCandidatesForHarness('claude-code', 'claude-opus-4-6', cliLegacy),
    [cliLegacy],
  );
  assert.deepEqual(
    orchestrator.resolveProviderCandidatesForHarness('antigravity', 'claude-opus-4-6', cliLegacy),
    [cliLegacy],
  );

  // No unified credentials at all -> legacy fallback for SDK engines too.
  const emptyDb = new SuperAgentDb(':memory:');
  const emptyOrchestrator = makeOrchestrator(emptyDb);
  assert.deepEqual(
    emptyOrchestrator.resolveProviderCandidatesForHarness(
      'pi',
      'gpt-5-chat',
      { mode: 'sdk', baseUrl: 'https://legacy.example.com', apiKey: 'sk-legacy-pi' },
    ),
    [{ mode: 'sdk', baseUrl: 'https://legacy.example.com', apiKey: 'sk-legacy-pi' }],
  );
  emptyDb.close();

  // SDK harnesses merge enabled unified-credential models deduped by model id.
  db.createHarness({ adapterId: 'claude-code', name: 'Claude Card' });
  db.createHarness({ adapterId: 'codex', name: 'Codex Card' });
  const harnesses = db.listHarnesses();
  const claude = harnesses.find((h) => h.adapterId === 'claude-code')!;
  const codexCard = harnesses.find((h) => h.adapterId === 'codex')!;
  assert.equal(claude.models.filter((m) => m.id === 'claude-opus-4-6').length, 1);
  assert.equal(claude.models.some((m) => m.id === 'gpt-5-codex'), false);
  assert.equal(codexCard.models.filter((m) => m.id === 'gpt-5-codex').length, 1);
  assert.equal(codexCard.models.some((m) => m.id === 'claude-opus-4-6'), false);
  // `openai-chat`-only catalog entries are never inherited by the codex card.
  assert.equal(codexCard.models.some((m) => m.id === 'gpt-5-chat'), false);

  db.close();
});

test('resolveProviderCandidatesForHarness passes credential customHeaders with legacy fallback', () => {
  const db = new SuperAgentDb(':memory:');
  const store = db.getCredentialStore();
  store.createCredential({
    name: 'Headers Cred',
    apiKey: 'sk-headers-00001',
    endpoints: [{ protocol: 'anthropic', baseUrl: 'https://headers.example.com' }],
    models: [{ id: 'headers-model', name: 'Headers', protocols: ['anthropic'] }],
    customHeaders: { 'x-opencode-session': '{{session_id}}', 'X-Test': 'cred' },
    priority: 0,
  });
  store.createCredential({
    name: 'Plain Cred',
    apiKey: 'sk-plain-000002',
    endpoints: [{ protocol: 'anthropic', baseUrl: 'https://plain.example.com' }],
    models: [{ id: 'plain-model', name: 'Plain', protocols: ['anthropic'] }],
    priority: 0,
  });
  const orchestrator = makeOrchestrator(db);
  const legacy = {
    mode: 'sdk' as const,
    baseUrl: 'https://legacy.example.com',
    apiKey: 'sk-legacy-0000',
    customHeaders: 'X-Test: legacy\nX-Legacy: keep',
  };

  const withHeaders = orchestrator.resolveProviderCandidatesForHarness(
    'claude-code',
    'headers-model',
    legacy,
  );
  assert.equal(withHeaders.length, 1);
  const merged = withHeaders[0].customHeaders ?? '';
  assert.match(merged, /x-opencode-session: \{\{session_id\}\}/);
  assert.match(merged, /X-Legacy: keep/);
  assert.match(merged, /X-Test: cred/);
  assert.equal(merged.includes('X-Test: legacy'), false);

  // Credential without headers keeps the legacy customHeaders untouched.
  const plain = orchestrator.resolveProviderCandidatesForHarness('claude-code', 'plain-model', legacy);
  assert.equal(plain.length, 1);
  assert.equal(plain[0].customHeaders, 'X-Test: legacy\nX-Legacy: keep');

  // No credential headers and no legacy headers => remains undefined.
  const bare = orchestrator.resolveProviderCandidatesForHarness('claude-code', 'plain-model', {
    mode: 'sdk',
    baseUrl: 'https://legacy-bare.example.com',
    apiKey: 'sk-legacy-bare',
  });
  assert.equal(bare[0].customHeaders, undefined);
  db.close();
});

test('credential routes persist context1m and bootstrap-derived SDK models drive runtime 1m', async () => {
  const db = new SuperAgentDb(':memory:');
  const app = buildApp(db);
  // Mirror the real `/api/bootstrap` data source (db.listHarnesses()).
  app.get('/api/bootstrap', (c) => c.json({ harnesses: db.listHarnesses(), engines: [] }));

  const created = await requestJson(app, '/api/credentials', 'POST', {
    name: 'Claude Relay',
    apiKey: 'sk-route-1m-1234',
    endpoints: [{ protocol: 'anthropic', baseUrl: 'https://anthropic.example.com' }],
    models: [
      {
        id: 'claude-opus-4-6',
        name: 'Opus',
        protocols: ['anthropic'],
        context1m: true,
        tier: 'strong',
      },
    ],
  });
  assert.equal(created.res.status, 201);
  const cred = created.json.credential as CredentialPublic;
  assert.equal(cred.models[0].context1m, true);

  const harness = db.createHarness({ adapterId: 'claude-code', name: 'Claude SDK' });
  type BootstrapHarness = {
    id: string;
    adapterId: string;
    models: Array<{
      id: string;
      harnessId: string;
      context1m: boolean;
      note: string;
      source: string;
      enabled: boolean;
      tier?: string;
    }>;
  };
  const boot = await requestJson(app, '/api/bootstrap', 'GET');
  assert.equal(boot.res.status, 200);
  const claude = (boot.json.harnesses as BootstrapHarness[]).find(
    (h) => h.adapterId === 'claude-code',
  )!;
  assert.equal(claude.id, harness.id);
  assert.equal(claude.models.length, 1);
  assert.equal(claude.models[0].id, 'claude-opus-4-6');
  assert.equal(claude.models[0].harnessId, harness.id);
  assert.equal(claude.models[0].context1m, true);
  assert.equal(claude.models[0].source, 'custom');
  assert.equal(claude.models[0].enabled, true);
  assert.equal(claude.models[0].tier, 'strong');
  assert.equal(claude.models[0].note, '');

  // Runtime invocation reflects the same derived 1M view surfaced to the UI.
  assert.equal(
    db.resolveModelInvocation(harness.id, 'claude-opus-4-6').effectiveModel,
    'claude-opus-4-6[1m]',
  );

  const updated = await requestJson(app, `/api/credentials/${cred.id}`, 'PUT', {
    models: [
      {
        id: 'claude-opus-4-6',
        name: 'Opus',
        protocols: ['anthropic'],
        context1m: false,
        tier: 'strong',
      },
    ],
  });
  assert.equal(updated.res.status, 200);
  assert.equal((updated.json.credential as CredentialPublic).models[0].context1m, false);
  assert.equal(
    db.resolveModelInvocation(harness.id, 'claude-opus-4-6').effectiveModel,
    'claude-opus-4-6',
  );

  const bootAfter = await requestJson(app, '/api/bootstrap', 'GET');
  const claudeAfter = (bootAfter.json.harnesses as BootstrapHarness[]).find(
    (h) => h.adapterId === 'claude-code',
  )!;
  assert.equal(claudeAfter.models[0].context1m, false);
  db.close();
});

test('startup backfills context1m once and reopening preserves user override', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-cred-1m-'));
  const dbPath = path.join(dir, 'super-agent.db');
  seedLegacyDbFile(dbPath);

  const raw = new DatabaseSync(dbPath);
  raw
    .prepare(`UPDATE models SET context_1m = 1 WHERE harness_id = 'cc-1' AND id = 'claude-opus-4-6'`)
    .run();
  raw.close();

  const db = new SuperAgentDb(dbPath);
  const store = db.getCredentialStore();
  const cred = store.getCredentialInternal(store.listCredentials()[0].id)!;
  const opus = cred.models.find((m) => m.id === 'claude-opus-4-6')!;
  assert.equal(opus.context1m, true);

  // User manually turns 1M off; reopening must not turn it back on.
  store.updateCredential(cred.id, {
    models: cred.models.map((m) =>
      m.id === 'claude-opus-4-6' ? { ...m, context1m: false } : m,
    ),
  });
  db.close();

  const reopened = new SuperAgentDb(dbPath);
  const reopenedStore = reopened.getCredentialStore();
  const reopenedCred = reopenedStore.getCredentialInternal(cred.id)!;
  assert.equal(reopenedCred.models.find((m) => m.id === 'claude-opus-4-6')?.context1m, false);
  reopened.close();
});

test('harness preferredCredentialId persists through create/update and clears to null', () => {
  const db = new SuperAgentDb(':memory:');
  const store = db.getCredentialStore();
  const high = store.createCredential({
    name: 'High',
    apiKey: 'sk-pref-high-0001',
    endpoints: [{ protocol: 'anthropic', baseUrl: 'https://high.example.com' }],
    models: [{ id: 'pref-high-model', name: 'Pref High', protocols: ['anthropic'] }],
    priority: 0,
  });
  const low = store.createCredential({
    name: 'Low',
    apiKey: 'sk-pref-low-00002',
    endpoints: [{ protocol: 'anthropic', baseUrl: 'https://low.example.com' }],
    models: [{ id: 'pref-low-model', name: 'Pref Low', protocols: ['anthropic'] }],
    priority: 5,
  });

  const created = db.createHarness({
    adapterId: 'claude-code',
    name: 'Preferred Card',
    preferredCredentialId: low.id,
  });
  assert.equal(created.preferredCredentialId, low.id);
  assert.equal(db.getHarnessPreferredCredentialId(created.id), low.id);
  assert.equal(
    db.listHarnesses().find((h) => h.id === created.id)?.preferredCredentialId,
    low.id,
  );
  // Pinned harness isolates strictly to its preferredCredentialId's models.
  assert.deepEqual(
    created.models.filter((m) => m.id.startsWith('pref-')).map((m) => m.id),
    ['pref-low-model'],
  );

  db.updateHarness(created.id, { preferredCredentialId: high.id });
  assert.equal(db.getHarnessPreferredCredentialId(created.id), high.id);
  const afterHigh = db.listHarnesses().find((h) => h.id === created.id)!;
  assert.equal(afterHigh.preferredCredentialId, high.id);
  assert.deepEqual(
    afterHigh.models.filter((m) => m.id.startsWith('pref-')).map((m) => m.id),
    ['pref-high-model'],
  );

  db.updateHarness(created.id, { preferredCredentialId: null });
  assert.equal(db.getHarnessPreferredCredentialId(created.id), null);
  assert.equal(
    db.listHarnesses().find((h) => h.id === created.id)?.preferredCredentialId,
    null,
  );

  // Empty string also clears the preference.
  db.updateHarness(created.id, { preferredCredentialId: low.id });
  db.updateHarness(created.id, { preferredCredentialId: '' });
  assert.equal(db.getHarnessPreferredCredentialId(created.id), null);
  assert.equal(
    db.listHarnesses().find((h) => h.id === created.id)?.preferredCredentialId,
    null,
  );

  // Updating a missing harness is a safe no-op.
  db.updateHarness('missing-harness', { preferredCredentialId: low.id });

  db.close();
});

test('resolveProviderCandidatesForHarness pins preferredCredentialId first and keeps L1 fallback order', () => {
  const db = new SuperAgentDb(':memory:');
  const store = db.getCredentialStore();
  const legacy = {
    mode: 'sdk' as const,
    baseUrl: 'https://legacy.example.com',
    apiKey: 'sk-legacy-0000',
  };
  const high = store.createCredential({
    name: 'High',
    apiKey: 'sk-high-00000001',
    endpoints: [{ protocol: 'anthropic', baseUrl: 'https://high.example.com' }],
    models: [{ id: 'claude-opus-4-6', name: 'Opus', protocols: ['anthropic'] }],
    priority: 0,
  });
  const low = store.createCredential({
    name: 'Low',
    apiKey: 'sk-low-000000002',
    endpoints: [{ protocol: 'anthropic', baseUrl: 'https://low.example.com' }],
    models: [{ id: 'claude-opus-4-6', name: 'Opus', protocols: ['anthropic'] }],
    priority: 5,
  });
  const disabled = store.createCredential({
    name: 'Disabled',
    apiKey: 'sk-disabled-00003',
    endpoints: [{ protocol: 'anthropic', baseUrl: 'https://disabled.example.com' }],
    models: [{ id: 'claude-opus-4-6', name: 'Opus', protocols: ['anthropic'] }],
    priority: 0,
    enabled: false,
  });
  const incompatible = store.createCredential({
    name: 'Responses Only',
    apiKey: 'sk-responses-0004',
    endpoints: [{ protocol: 'openai-responses', baseUrl: 'https://resp.example.com/v1' }],
    models: [
      { id: 'claude-opus-4-6', name: 'Opus', protocols: ['openai-responses'] },
    ],
    priority: 0,
  });

  const orchestrator = makeOrchestrator(db);

  const auto = orchestrator.resolveProviderCandidatesForHarness(
    'claude-code',
    'claude-opus-4-6',
    legacy,
  );
  assert.deepEqual(auto.map((c) => c.credentialId), [high.id, low.id]);

  // Preferred credential is promoted to slot 1; the other compatible credential
  // remains behind it for L1 failover.
  const pinned = orchestrator.resolveProviderCandidatesForHarness(
    'claude-code',
    'claude-opus-4-6',
    legacy,
    low.id,
  );
  assert.deepEqual(pinned.map((c) => c.credentialId), [low.id, high.id]);
  assert.equal(pinned[0].baseUrl, 'https://low.example.com');
  assert.equal(pinned[0].apiKey, 'sk-low-000000002');
  assert.equal(pinned.length, 2);

  // Missing/deleted, disabled, or protocol-incompatible preferences safely
  // fall back to the original global priority order without throwing.
  for (const preferred of ['cred-deleted', disabled.id, incompatible.id]) {
    const fallback = orchestrator.resolveProviderCandidatesForHarness(
      'claude-code',
      'claude-opus-4-6',
      legacy,
      preferred,
    );
    assert.deepEqual(fallback.map((c) => c.credentialId), [high.id, low.id]);
  }

  // CLI mode still ignores unified credentials and preferences entirely.
  const cliLegacy = { mode: 'cli' as const, cliPath: '/usr/bin/claude', baseUrl: '', apiKey: '' };
  assert.deepEqual(
    orchestrator.resolveProviderCandidatesForHarness(
      'claude-code',
      'claude-opus-4-6',
      cliLegacy,
      low.id,
    ),
    [cliLegacy],
  );

  db.close();
});

test('credentials REST persists fixAnthropicUsage on create and update', async () => {
  const db = new SuperAgentDb(':memory:');
  const app = buildApp(db);

  const created = await requestJson(app, '/api/credentials', 'POST', {
    name: 'Relay',
    apiKey: 'sk-relay-route-01',
    endpoints: [{ protocol: 'anthropic', baseUrl: 'https://relay.example.com' }],
    fixAnthropicUsage: true,
  });
  assert.equal(created.res.status, 201);
  const cred = created.json.credential as CredentialPublic;
  assert.equal(cred.fixAnthropicUsage, true);

  const listed = await requestJson(app, '/api/credentials', 'GET');
  const first = (listed.json.credentials as CredentialPublic[])[0];
  assert.equal(first.fixAnthropicUsage, true);

  const patched = await requestJson(app, `/api/credentials/${cred.id}`, 'PUT', {
    fixAnthropicUsage: false,
  });
  assert.equal(patched.res.status, 200);
  assert.equal((patched.json.credential as CredentialPublic).fixAnthropicUsage, false);
  db.close();
});

test('resolveProviderCandidatesForHarness forwards fixAnthropicUsage only for anthropic credentials with flag on', () => {
  const db = new SuperAgentDb(':memory:');
  const store = db.getCredentialStore();
  const legacy = { mode: 'sdk' as const, baseUrl: '', apiKey: '', customHeaders: '' };

  const fixOn = store.createCredential({
    name: 'Anthropic Fix',
    apiKey: 'sk-anth-fix-00001',
    endpoints: [{ protocol: 'anthropic', baseUrl: 'https://fix.example.com' }],
    models: [{ id: 'claude-opus-4-6', name: 'Opus', protocols: ['anthropic'] }],
    priority: 0,
    fixAnthropicUsage: true,
  });
  store.createCredential({
    name: 'Anthropic Plain',
    apiKey: 'sk-anth-plain-002',
    endpoints: [{ protocol: 'anthropic', baseUrl: 'https://plain.example.com' }],
    models: [{ id: 'claude-opus-4-6', name: 'Opus', protocols: ['anthropic'] }],
    priority: 1,
  });
  // Non-anthropic credential with the flag on must not leak it to codex.
  store.createCredential({
    name: 'Responses Flagged',
    apiKey: 'sk-resp-flag-0003',
    endpoints: [{ protocol: 'openai-responses', baseUrl: 'https://resp.example.com/v1' }],
    models: [{ id: 'gpt-5-codex', name: 'GPT-5 Codex', protocols: ['openai-responses'] }],
    priority: 0,
    fixAnthropicUsage: true,
  });

  const orchestrator = makeOrchestrator(db);
  const anthropicCandidates = orchestrator.resolveProviderCandidatesForHarness(
    'claude-code',
    'claude-opus-4-6',
    legacy,
  );
  assert.equal(anthropicCandidates[0].credentialId, fixOn.id);
  assert.equal(anthropicCandidates[0].fixAnthropicUsage, true);
  assert.equal(anthropicCandidates[1].fixAnthropicUsage, undefined);

  const codexCandidates = orchestrator.resolveProviderCandidatesForHarness(
    'codex',
    'gpt-5-codex',
    legacy,
  );
  assert.equal(codexCandidates[0].fixAnthropicUsage, undefined);
  db.close();
});

test('credential mutations notify onCredentialsChanged, no-op responses do not', async () => {
  const db = new SuperAgentDb(':memory:');
  let calls = 0;
  const app = buildApp(db, undefined, () => {
    calls += 1;
  });

  const created = await requestJson(app, '/api/credentials', 'POST', {
    name: 'Notify Relay',
    apiKey: 'sk-notify-0001',
    endpoints: [{ protocol: 'anthropic', baseUrl: 'https://notify.example.com' }],
    models: [{ id: 'claude-opus-4-6', name: 'Opus', protocols: ['anthropic'] }],
  });
  assert.equal(created.res.status, 201);
  assert.equal(calls, 1, 'POST / must notify');
  const cred = created.json.credential as CredentialPublic;

  // Invalid create must not notify.
  const bad = await requestJson(app, '/api/credentials', 'POST', {
    name: '',
    apiKey: 'sk-bad-0002',
  });
  assert.equal(bad.res.status, 400);
  assert.equal(calls, 1, 'rejected POST must not notify');

  const updated = await requestJson(app, `/api/credentials/${cred.id}`, 'PUT', {
    enabled: false,
  });
  assert.equal(updated.res.status, 200);
  assert.equal(calls, 2, 'PUT /:id must notify');

  const missingUpdate = await requestJson(app, '/api/credentials/does-not-exist', 'PUT', {
    enabled: true,
  });
  assert.equal(missingUpdate.res.status, 404);
  assert.equal(calls, 2, '404 PUT must not notify');

  const reordered = await requestJson(app, '/api/credentials/reorder', 'PUT', {
    orderedIds: [cred.id],
  });
  assert.equal(reordered.res.status, 200);
  assert.equal(calls, 3, 'PUT /reorder must notify');

  const deleted = await requestJson(app, `/api/credentials/${cred.id}`, 'DELETE');
  assert.equal(deleted.res.status, 200);
  assert.equal(calls, 4, 'DELETE /:id must notify');

  const missingDelete = await requestJson(app, `/api/credentials/${cred.id}`, 'DELETE');
  assert.equal(missingDelete.res.status, 404);
  assert.equal(calls, 4, '404 DELETE must not notify');

  // Saved model fetch (save=true) also changes the derived SDK catalog.
  const saving = buildApp(
    db,
    (async () =>
      jsonResponse({ data: [{ id: 'claude-opus-4-6', name: 'Opus' }] })) as unknown as typeof fetch,
    () => {
      calls += 1;
    },
  );
  const cred2 = (
    await requestJson(saving, '/api/credentials', 'POST', {
      name: 'Fetch Relay',
      apiKey: 'sk-fetch-0003',
      endpoints: [{ protocol: 'anthropic', baseUrl: 'https://fetch.example.com' }],
    })
  ).json.credential as CredentialPublic;
  assert.equal(calls, 5, 'POST / on second app must notify');
  const fetched = await requestJson(
    saving,
    `/api/credentials/${cred2.id}/fetch-models`,
    'POST',
    { protocol: 'anthropic', save: true },
  );
  assert.equal(fetched.res.status, 200);
  assert.equal(calls, 6, 'saved fetch-models must notify');

  db.close();
});

/* ============================================================
   Phase 1 REST API, failover isolation, and migration checks
   ============================================================ */

test('phase1 REST: single baseUrl derives protocol URLs and preserves advanced per-protocol overrides', async () => {
  const db = new SuperAgentDb(':memory:');
  const app = buildApp(db);

  const created = await requestJson(app, '/api/credentials', 'POST', {
    name: 'Unified Relay',
    kind: 'api',
    apiKey: 'sk-unified-1234',
    baseUrl: 'https://relay.example.com',
    enabledAdapters: ['claude-code', 'codex'],
    endpoints: [
      { protocol: 'anthropic', enabled: true },
      { protocol: 'openai-responses', baseUrl: 'https://custom-resp.example.com/v1', enabled: true },
    ],
    models: [
      { id: 'claude-sonnet', name: 'Sonnet', protocols: ['anthropic'], enabled: true },
      { id: 'gpt-5.4', name: 'GPT-5.4', protocols: ['openai-responses'], enabled: true },
    ],
  });
  assert.equal(created.res.status, 201);
  const cred = created.json.credential as CredentialPublic;
  assert.equal(cred.kind, 'api');
  assert.equal(cred.baseUrl, 'https://relay.example.com');
  assert.deepEqual(cred.enabledAdapters, ['claude-code', 'codex']);
  const ant = cred.endpoints.find((e) => e.protocol === 'anthropic')!;
  const resp = cred.endpoints.find((e) => e.protocol === 'openai-responses')!;
  assert.equal(ant.baseUrl, 'https://relay.example.com');
  assert.equal(resp.baseUrl, 'https://custom-resp.example.com/v1');
  db.close();
});

test('phase1 REST: node-capabilities, subscription CRUD, and DELETE offline node binding', async () => {
  const db = new SuperAgentDb(':memory:');
  db.upsertNode({
    id: 'node-online',
    name: 'Online Node',
    kind: 'local',
    status: 'online',
    specs: {
      os: 'linux', arch: 'x64', runtime: 'host',
      cpuCores: 4, cpuLabel: 'CPU', ramTotalGb: 8, diskTotalGb: 64, cgroupLimited: false,
    },
    metrics: {
      cpuPct: 10, ramUsedGb: 2, ramFreeGb: 6, diskFreeGb: 40,
      gpu: null, activeOperators: 0, sampledAt: '2026-01-01T00:00:00.000Z',
    },
  });
  db.upsertNode({
    id: 'node-offline',
    name: 'Offline Node',
    kind: 'remote',
    status: 'offline',
    specs: {
      os: 'linux', arch: 'x64', runtime: 'host',
      cpuCores: 4, cpuLabel: 'CPU', ramTotalGb: 8, diskTotalGb: 64, cgroupLimited: false,
    },
    metrics: {
      cpuPct: 0, ramUsedGb: 0, ramFreeGb: 8, diskFreeGb: 40,
      gpu: null, activeOperators: 0, sampledAt: '2026-01-01T00:00:00.000Z',
    },
  });
  const app = buildApp(db);

  // Node capabilities includes both online and offline nodes.
  const capsRes = await requestJson(app, '/api/credentials/node-capabilities', 'GET');
  assert.equal(capsRes.res.status, 200);
  const nodes = capsRes.json.nodes as Array<{ nodeId: string; status: string }>;
  assert.equal(nodes.find((n) => n.nodeId === 'node-online')?.status, 'online');
  assert.equal(nodes.find((n) => n.nodeId === 'node-offline')?.status, 'offline');

  // Create API credential bound to both nodes, then remove the offline node binding.
  const apiRes = await requestJson(app, '/api/credentials', 'POST', {
    name: 'Dual Node API',
    kind: 'api',
    apiKey: 'sk-dual-node-1234',
    baseUrl: 'https://dual.example.com',
    endpoints: [{ protocol: 'anthropic', baseUrl: 'https://dual.example.com', enabled: true }],
    nodeIds: ['node-online', 'node-offline'],
  });
  assert.equal(apiRes.res.status, 201);
  const apiCred = apiRes.json.credential as CredentialPublic;
  assert.deepEqual(apiCred.nodeIds, ['node-online', 'node-offline']);

  const rmNodeRes = await requestJson(
    app,
    `/api/credentials/${apiCred.id}/nodes/node-offline`,
    'DELETE',
  );
  assert.equal(rmNodeRes.res.status, 200);
  assert.deepEqual((rmNodeRes.json.credential as CredentialPublic).nodeIds, ['node-online']);

  // Create offline subscription credential via shortcut route, inspect offline status, then delete it.
  const subRes = await requestJson(app, '/api/credentials/subscriptions', 'POST', {
    name: 'Offline Codex Sub',
    adapterId: 'codex',
    nodeId: 'node-offline',
    models: [{ id: 'gpt-5.4', name: 'GPT-5.4', protocols: ['openai-responses'], enabled: true }],
  });
  assert.equal(subRes.res.status, 201);
  const subCred = subRes.json.credential as CredentialPublic;
  assert.equal(subCred.kind, 'subscription');
  assert.equal(subCred.subscription?.authStatus, 'offline');
  assert.equal(subCred.nodeStatuses?.[0]?.status, 'offline');

  const delSubRes = await requestJson(app, `/api/credentials/${subCred.id}`, 'DELETE');
  assert.equal(delSubRes.res.status, 200);
  db.close();
});

test('phase1 failover: API failover follows priority and never crosses into subscription credentials', async () => {
  const { resolveCredentialCandidates } = await import('../src/credentials/credential-probe.ts');
  const db = new SuperAgentDb(':memory:');
  const store = db.getCredentialStore();

  const subCred = store.createCredential({
    name: 'Codex Sub',
    kind: 'subscription',
    priority: 0,
    nodeIds: ['node-a'],
    subscription: {
      adapterId: 'codex',
      nodeId: 'node-a',
      nodeName: 'node-a',
      cliVersion: '0.1.0',
      authStatus: 'ready',
      lastDetectedAt: '2026-01-01T00:00:00.000Z',
    },
    models: [{ id: 'gpt-5.4', name: 'GPT-5.4', protocols: ['openai-responses'], enabled: true }],
  });
  const apiLow = store.createCredential({
    name: 'API Priority 2',
    kind: 'api',
    apiKey: 'sk-api-low-2222',
    priority: 2,
    endpoints: [{ protocol: 'openai-responses', baseUrl: 'https://low.example.com/v1', enabled: true }],
    models: [{ id: 'gpt-5.4', name: 'GPT-5.4', protocols: ['openai-responses'], enabled: true }],
  });
  const apiHigh = store.createCredential({
    name: 'API Priority 1',
    kind: 'api',
    apiKey: 'sk-api-high-1111',
    priority: 1,
    endpoints: [{ protocol: 'openai-responses', baseUrl: 'https://high.example.com/v1', enabled: true }],
    models: [{ id: 'gpt-5.4', name: 'GPT-5.4', protocols: ['openai-responses'], enabled: true }],
  });

  const allInternal = store.listCredentialsInternal();
  // Without preference: only API candidates, ordered by ascending priority.
  const general = resolveCredentialCandidates(allInternal, {
    protocol: 'openai-responses',
    modelId: 'gpt-5.4',
    nodeId: 'node-a',
  });
  assert.deepEqual(
    general.map((c) => [c.credentialId, c.credentialKind]),
    [
      [apiHigh.id, 'api'],
      [apiLow.id, 'api'],
    ],
  );
  // With preferredCredentialId = apiLow: promoted first, apiHigh follows as failover, subscription excluded.
  const pinnedApi = resolveCredentialCandidates(allInternal, {
    protocol: 'openai-responses',
    modelId: 'gpt-5.4',
    nodeId: 'node-a',
    preferredCredentialId: apiLow.id,
  });
  assert.deepEqual(
    pinnedApi.map((c) => c.credentialId),
    [apiLow.id, apiHigh.id],
  );
  // With preferredCredentialId = subscription: returns empty API candidates (strict isolation).
  const pinnedSub = resolveCredentialCandidates(allInternal, {
    protocol: 'openai-responses',
    modelId: 'gpt-5.4',
    nodeId: 'node-a',
    preferredCredentialId: subCred.id,
  });
  assert.deepEqual(pinnedSub, []);
  db.close();
});

test('phase1 migration: legacy API base_url backfill preserves per-endpoint overrides and CLI migration is idempotent', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-phase1-migrate-'));
  const dbPath = path.join(dir, 'super-agent.db');
  try {
    const db1 = new SuperAgentDb(dbPath);
    const legacyApi = db1.getCredentialStore().createCredential({
      name: 'Legacy Override API',
      apiKey: 'sk-legacy-api-0001',
      endpoints: [
        { protocol: 'anthropic', baseUrl: 'https://ant-override.example.com', enabled: true },
        { protocol: 'openai-responses', baseUrl: 'https://resp-override.example.com/v1', enabled: true },
      ],
      models: [{ id: 'claude-sonnet', name: 'Sonnet', protocols: ['anthropic'], enabled: true }],
    });
    const cliHarness = db1.createHarness({
      adapterId: 'codex',
      nodeId: 'node-a',
      name: 'Legacy Codex CLI',
      mode: 'cli',
    });
    db1.addCustomModel({
      harnessId: cliHarness.id,
      id: 'gpt-5.4',
      name: 'GPT-5.4',
      enabled: true,
    });
    db1.close();

    // Simulate pre-Phase-1 DB row with empty base_url and unlinked CLI harness.
    const raw = new DatabaseSync(dbPath);
    raw.prepare('UPDATE credentials SET base_url = ? WHERE id = ?').run('', legacyApi.id);
    raw.prepare('UPDATE harnesses SET preferred_credential_id = NULL WHERE id = ?').run(cliHarness.id);
    raw.prepare(`DELETE FROM credentials WHERE kind = 'subscription'`).run();
    raw.prepare(`DELETE FROM app_settings WHERE key = 'cli_subscription_migration_v1'`).run();
    raw.close();

    const db2 = new SuperAgentDb(dbPath);
    const store2 = db2.getCredentialStore();
    const migratedApi = store2.getCredentialInternal(legacyApi.id)!;
    assert.equal(migratedApi.kind, 'api');
    assert.ok(migratedApi.baseUrl.length > 0);
    assert.equal(
      migratedApi.endpoints.find((e) => e.protocol === 'anthropic')?.baseUrl,
      'https://ant-override.example.com',
    );
    assert.equal(
      migratedApi.endpoints.find((e) => e.protocol === 'openai-responses')?.baseUrl,
      'https://resp-override.example.com/v1',
    );

    const subs = store2.listCredentials().filter((c) => c.kind === 'subscription');
    assert.equal(subs.length, 1);
    assert.equal(subs[0].subscription?.adapterId, 'codex');
    assert.deepEqual(
      subs[0].models.map((m) => m.id),
      ['gpt-5.4'],
    );
    assert.equal(db2.getHarnessPreferredCredentialId(cliHarness.id), subs[0].id);
    db2.close();

    // Reopen again: idempotent, no duplicate subscription credentials.
    const db3 = new SuperAgentDb(dbPath);
    assert.equal(
      db3.getCredentialStore().listCredentials().filter((c) => c.kind === 'subscription').length,
      1,
    );
    assert.equal(db3.getHarnessPreferredCredentialId(cliHarness.id), subs[0].id);
    db3.close();
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup on Windows.
    }
  }
});
