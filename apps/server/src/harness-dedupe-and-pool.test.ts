import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { SuperAgentDb } from './db.js';
import {
  CredentialStore,
  migrateLegacyCliHarnessesToSubscriptions,
} from './credentials/credential-store.js';
import { synthesizeHarnesses } from './harness-synthesizer.js';
import { resolveOperatorPoolRoutes } from './routes/operator-pool.js';
import { createCredentialRoutes, mergeSubscriptionModels } from './routes/credentials.js';

function createTempDb(): { db: SuperAgentDb; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-dedupe-test-'));
  const dbPath = path.join(dir, 'test.db');
  const db = new SuperAgentDb(dbPath);
  return {
    db,
    cleanup: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('deduplicateHarnesses merges legacy ghost duplicate harnesses and migrates all refs idempotently', () => {
  const { db, cleanup } = createTempDb();
  try {
    const raw = db.getRawDb();
    raw.prepare(
      `INSERT INTO nodes (id, name, status, enabled, max_concurrency, note, specs_json, metrics_json, last_heartbeat_at)
       VALUES (?, ?, 'online', 1, 3, '', '{}', '{}', ?)`,
    ).run('node-local', 'Local Node', new Date().toISOString());

    const cred = db.getCredentialStore().createCredential({
      name: 'opencdoe-40',
      kind: 'api',
      apiKey: 'sk-test-123',
      baseUrl: 'https://example.com/v1',
      endpoints: [{ protocol: 'openai-chat', baseUrl: 'https://example.com/v1', enabled: true }],
      models: [
        { id: 'gpt-5', name: 'GPT-5', protocols: ['openai-chat'], defaultPerm: 'workspace-auto', enabled: true },
        { id: 'gpt-5-mini', name: 'GPT-5 Mini', protocols: ['openai-chat'], defaultPerm: 'workspace-auto', enabled: false },
      ],
      enabled: true,
      enabledAdapters: ['pi'],
      nodeIds: ['node-local'],
    });

    // Simulate legacy ghost duplicate harnesses sharing (cred.id, 'pi', 'node-local')
    raw.prepare(
      `INSERT INTO harnesses (id, adapter_id, node_id, name, protocol, mode, cli_path, enabled, note, base_url, api_key, custom_headers, preferred_credential_id)
       VALUES (?, 'pi', 'node-local', 'old pi', 'stdio', 'sdk', '', 1, '', '', '', '', ?)`,
    ).run('pi-p89ylg', cred.id);
    raw.prepare(
      `INSERT INTO harnesses (id, adapter_id, node_id, name, protocol, mode, cli_path, enabled, note, base_url, api_key, custom_headers, preferred_credential_id)
       VALUES (?, 'pi', 'node-local', 'new pi', 'stdio', 'sdk', '', 1, '', '', '', '', ?)`,
    ).run('pi-i0o26e', cred.id);

    // Legacy stale disabled model on old harness + orphan model row
    raw.prepare(
      `INSERT INTO models (harness_id, id, name, source, enabled, default_perm, note)
       VALUES ('pi-p89ylg', 'legacy-old-model', 'Old', 'detected', 0, 'workspace-auto', '')`,
    ).run();
    raw.prepare(
      `INSERT INTO models (harness_id, id, name, source, enabled, default_perm, note)
       VALUES ('non-existent-harness', 'orphan-m', 'Orphan', 'detected', 1, 'workspace-auto', '')`,
    ).run();

    // Create project & references pointing at old ghost id `pi-p89ylg`
    raw.prepare(
      `INSERT INTO projects (id, name, repo_path, default_branch, commander_harness_id, commander_model_id, auto_merge, pinned, created_at)
       VALUES ('proj-1', 'P1', '/tmp/p1', 'main', 'pi-p89ylg', 'gpt-5', 0, 0, ?)`,
    ).run(new Date().toISOString());
    db.setSetting('commander_default_harness', 'pi-p89ylg');
    db.setSetting(
      'pelican_model_config',
      JSON.stringify({ credentialId: cred.id, harnessId: 'pi-p89ylg', modelId: 'gpt-5' }),
    );
    db.setSetting(
      'commander_fallback_routes',
      JSON.stringify([
        { credentialId: cred.id, harnessId: 'pi-p89ylg', modelId: 'gpt-5' },
        { credentialId: cred.id, harnessId: 'pi-i0o26e', modelId: 'gpt-5' },
      ]),
    );
    db.setSetting(
      'operator_pool',
      JSON.stringify({
        configured: true,
        entries: [
          {
            credentialId: cred.id,
            harnessId: 'pi-p89ylg',
            modelId: 'gpt-5',
            enabled: true,
            weight: 80,
            updatedBy: 'user',
            updatedAt: new Date().toISOString(),
          },
        ],
        updatedAt: new Date().toISOString(),
        updatedBy: 'user',
      }),
    );

    const first = db.deduplicateHarnesses();
    assert.deepEqual(first.removedIds, ['pi-p89ylg']);
    assert.equal(first.removedOrphanModels >= 1, true);

    const piHarnesses = db.listHarnesses().filter((h) => h.preferredCredentialId === cred.id && h.adapterId === 'pi');
    assert.equal(piHarnesses.length, 1);
    assert.equal(piHarnesses[0]!.id, 'pi-i0o26e');

    // Verify all references migrated cleanly to `pi-i0o26e`
    const proj = db.getProject('proj-1');
    assert.equal(proj?.commanderHarnessId, 'pi-i0o26e');
    assert.equal(db.getSetting('commander_default_harness'), 'pi-i0o26e');
    assert.equal(db.getPelicanModelConfig()?.harnessId, 'pi-i0o26e');

    const fallbacks = JSON.parse(db.getSetting('commander_fallback_routes')) as Array<{ harnessId: string }>;
    assert.equal(fallbacks.length, 1);
    assert.equal(fallbacks[0]!.harnessId, 'pi-i0o26e');

    const pool = db.getOperatorPoolConfig();
    assert.equal(pool.entries.length, 1);
    assert.equal(pool.entries[0]!.harnessId, 'pi-i0o26e');
    assert.equal(pool.entries[0]!.weight, 80);

    // Second run must be 100% idempotent
    const second = db.deduplicateHarnesses();
    assert.deepEqual(second.removedIds, []);
    assert.equal(second.removedOrphanModels, 0);

    // Synthesizer run must keep single row
    const synthRes = synthesizeHarnesses({
      db,
      engines: [
        {
          id: 'pi',
          name: 'Pi',
          description: '',
          defaultMode: 'sdk',
          defaultBaseUrl: '',
          supports1m: false,
          cliBinaryHint: '',
          supportsCompact: false,
          supportedModes: ['sdk'],
        },
      ],
      listCredentials: () => db.getCredentialStore().listCredentials(),
    });
    assert.equal(synthRes.createdIds.length, 0);
    assert.equal(
      db.listHarnesses().filter((h) => h.preferredCredentialId === cred.id && h.adapterId === 'pi').length,
      1,
    );
  } finally {
    cleanup();
  }
});

test('resolveOperatorPoolRoutes strictly excludes disabled subscription models even with legacy models row', () => {
  const { db, cleanup } = createTempDb();
  try {
    const raw = db.getRawDb();
    raw.prepare(
      `INSERT INTO nodes (id, name, status, enabled, max_concurrency, note, specs_json, metrics_json, last_heartbeat_at)
       VALUES (?, ?, 'online', 1, 3, '', '{}', '{}', ?)`,
    ).run('node-local', 'Local Node', new Date().toISOString());

    const sub = db.getCredentialStore().createCredential({
      name: 'Antigravity · Local',
      kind: 'subscription',
      apiKey: '',
      baseUrl: '',
      endpoints: [],
      models: [
        { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', protocols: [], defaultPerm: 'workspace-auto', enabled: true },
        { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', protocols: [], defaultPerm: 'workspace-auto', enabled: true },
        { id: 'disabled-1', name: 'Disabled 1', protocols: [], defaultPerm: 'workspace-auto', enabled: false },
        { id: 'disabled-2', name: 'Disabled 2', protocols: [], defaultPerm: 'workspace-auto', enabled: false },
      ],
      enabled: true,
      nodeIds: ['node-local'],
      subscription: {
        adapterId: 'antigravity',
        nodeId: 'node-local',
        nodeName: 'Local Node',
        authStatus: 'ready',
        cliVersion: null,
        detectedAt: new Date().toISOString(),
      },
    });

    const harness = db.createHarness({
      adapterId: 'antigravity',
      nodeId: 'node-local',
      name: 'Antigravity · Local',
      mode: 'cli',
      enabled: true,
      preferredCredentialId: sub.id,
    });

    // Insert a legacy stale enabled=1 row for a model disabled in the subscription
    raw.prepare(
      `INSERT INTO models (harness_id, id, name, source, enabled, default_perm, note)
       VALUES (?, 'disabled-1', 'Disabled 1', 'detected', 1, 'workspace-auto', '')`,
    ).run(harness.id);

    const routes = resolveOperatorPoolRoutes(db);
    assert.deepEqual(
      routes.map((r) => r.modelId).sort(),
      ['gemini-2.5-flash', 'gemini-2.5-pro'],
    );
  } finally {
    cleanup();
  }
});

test('subscription refresh-models merges incrementally and preserves existing toggles', async () => {
  const { db, cleanup } = createTempDb();
  try {
    const store = db.getCredentialStore();
    const sub = store.createCredential({
      name: 'Codex · Local',
      kind: 'subscription',
      apiKey: '',
      baseUrl: '',
      endpoints: [],
      models: [
        { id: 'o3', name: 'o3', protocols: [], defaultPerm: 'workspace-auto', enabled: true },
        { id: 'o4-mini', name: 'o4-mini', protocols: [], defaultPerm: 'workspace-auto', enabled: false },
      ],
      enabled: true,
      nodeIds: ['node-local'],
      subscription: {
        adapterId: 'codex',
        nodeId: 'node-local',
        nodeName: 'Local Node',
        authStatus: 'ready',
        cliVersion: null,
        detectedAt: new Date().toISOString(),
      },
    });

    const app = createCredentialRoutes({
      store,
      discoverSubscriptionModels: async () => ({
        ok: true,
        models: [
          { id: 'o3', name: 'o3' },
          { id: 'o4-mini', name: 'o4-mini' },
          { id: 'gpt-5-codex', name: 'GPT-5 Codex' },
        ],
        error: null,
      }),
    });

    const res = await app.request(`/${sub.id}/refresh-models`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ save: true }),
    });
    assert.equal(res.status, 200);
    const data = (await res.json()) as {
      ok: boolean;
      added: number;
      mergedModels: Array<{ id: string; enabled: boolean }>;
    };
    assert.equal(data.ok, true);
    assert.equal(data.added, 1);

    const byId = new Map(data.mergedModels.map((m) => [m.id, m.enabled]));
    assert.equal(byId.get('o3'), true);
    assert.equal(byId.get('o4-mini'), false);
    assert.equal(byId.get('gpt-5-codex'), false);

    // Pure helper check
    const merged = mergeSubscriptionModels(
      [{ id: 'm1', name: 'M1', protocols: [], defaultPerm: 'workspace-auto', enabled: true }],
      [{ id: 'm1', name: 'M1' }, { id: 'm2', name: 'M2' }],
    );
    assert.equal(merged.added, 1);
    assert.equal(merged.models[0]!.enabled, true);
    assert.equal(merged.models[1]!.enabled, false);
  } finally {
    cleanup();
  }
});

test('deleting remote/offline subscription credential does not resurrect on restart and cleans operator pool', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-cred-del-restart-'));
  const dbPath = path.join(dir, 'test.db');
  const engines = [
    {
      id: 'codex',
      name: 'Codex',
      description: '',
      defaultMode: 'cli' as const,
      defaultBaseUrl: '',
      supports1m: false,
      cliBinaryHint: 'codex',
      supportsCompact: false,
      supportedModes: ['cli' as const],
    },
  ];
  let db: SuperAgentDb | null = new SuperAgentDb(dbPath);
  try {
    const raw = db.getRawDb();
    raw.prepare(
      `INSERT INTO nodes (id, name, status, enabled, max_concurrency, note, specs_json, metrics_json, last_heartbeat_at)
       VALUES (?, ?, 'offline', 1, 2, '', '{}', '{}', ?)`,
    ).run('node-remote', 'Remote Offline Node', '2026-01-01T00:00:00.000Z');

    const sub = db.getCredentialStore().createCredential({
      name: 'Codex · Remote',
      kind: 'subscription',
      apiKey: '',
      baseUrl: '',
      endpoints: [],
      models: [
        { id: 'gpt-5-codex', name: 'GPT-5 Codex', protocols: [], defaultPerm: 'workspace-auto', enabled: true },
      ],
      enabled: true,
      nodeIds: ['node-remote'],
      subscription: {
        adapterId: 'codex',
        nodeId: 'node-remote',
        nodeName: 'Remote Offline Node',
        authStatus: 'offline',
        cliVersion: null,
        detectedAt: '2026-01-01T00:00:00.000Z',
      },
    });

    const harness = db.createHarness({
      adapterId: 'codex',
      nodeId: 'node-remote',
      name: 'Codex · Remote',
      mode: 'cli',
      enabled: true,
      preferredCredentialId: sub.id,
    });
    raw.prepare(
      `INSERT INTO models (harness_id, id, name, source, enabled, default_perm, note)
       VALUES (?, 'gpt-5-codex', 'GPT-5 Codex', 'detected', 1, 'workspace-auto', '')`,
    ).run(harness.id);

    // Seed operator_pool referencing the remote subscription credential
    db.setOperatorPoolConfig({
      configured: true,
      entries: [
        {
          credentialId: sub.id,
          harnessId: harness.id,
          modelId: 'gpt-5-codex',
          enabled: true,
          weight: 100,
          updatedBy: 'user',
          updatedAt: new Date().toISOString(),
        },
      ],
      updatedAt: new Date().toISOString(),
      updatedBy: 'user',
    });

    // User deletes all credentials
    assert.equal(db.getCredentialStore().deleteCredential(sub.id), true);
    assert.equal(db.getCredentialStore().listCredentials().length, 0);

    // Harness is disabled and dangling preferred_credential_id is cleared
    const detached = db.getRawDb()
      .prepare('SELECT enabled, preferred_credential_id FROM harnesses WHERE id = ?')
      .get(harness.id) as { enabled: number; preferred_credential_id: string | null };
    assert.equal(detached.enabled, 0);
    assert.equal(detached.preferred_credential_id, null);

    // operator_pool entries and resolved routes contain no deleted/ghost entries
    assert.equal(db.getOperatorPoolConfig().entries.length, 0);
    assert.deepEqual(resolveOperatorPoolRoutes(db), []);

    // Simulate full server restart + harness sync
    db.close();
    db = new SuperAgentDb(dbPath);
    const reopenedStore = new CredentialStore(db.getRawDb());
    assert.equal(reopenedStore.listCredentials().length, 0);
    assert.equal(reopenedStore.listCredentialsWithNodeStatuses().length, 0);

    synthesizeHarnesses({
      db,
      engines,
      listCredentials: () => db!.getCredentialStore().listCredentials(),
    });
    assert.equal(db.getCredentialStore().listCredentials().length, 0);
    assert.deepEqual(resolveOperatorPoolRoutes(db), []);
  } finally {
    db?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('synthesizeHarnesses clears dangling preferred_credential_id even when harness is already disabled', () => {
  const { db, cleanup } = createTempDb();
  try {
    const raw = db.getRawDb();
    raw.prepare(
      `INSERT INTO nodes (id, name, status, enabled, max_concurrency, note, specs_json, metrics_json, last_heartbeat_at)
       VALUES (?, ?, 'offline', 1, 2, '', '{}', '{}', ?)`,
    ).run('node-remote-2', 'Remote 2', '2026-01-01T00:00:00.000Z');
    raw.prepare(
      `INSERT INTO harnesses (id, adapter_id, node_id, name, protocol, mode, cli_path, enabled, note, base_url, api_key, custom_headers, preferred_credential_id)
       VALUES ('h-dangling', 'codex', 'node-remote-2', 'Old Codex', 'stdio', 'cli', '', 0, '', '', '', '', 'cred_sub_deleted')`,
    ).run();
    raw.prepare(
      `INSERT INTO models (harness_id, id, name, source, enabled, default_perm, note)
       VALUES ('h-dangling', 'gpt-5-codex', 'GPT-5 Codex', 'detected', 1, 'workspace-auto', '')`,
    ).run();

    // Even before synthesizeHarnesses runs, operator-pool must not surface dangling credential
    assert.deepEqual(resolveOperatorPoolRoutes(db), []);

    synthesizeHarnesses({
      db,
      engines: [
        {
          id: 'codex',
          name: 'Codex',
          description: '',
          defaultMode: 'cli',
          defaultBaseUrl: '',
          supports1m: false,
          cliBinaryHint: 'codex',
          supportsCompact: false,
          supportedModes: ['cli'],
        },
      ],
      listCredentials: () => db.getCredentialStore().listCredentials(),
    });

    const row = raw
      .prepare('SELECT enabled, preferred_credential_id FROM harnesses WHERE id = ?')
      .get('h-dangling') as { enabled: number; preferred_credential_id: string | null };
    assert.equal(row.enabled, 0);
    assert.equal(row.preferred_credential_id, null);
    assert.deepEqual(resolveOperatorPoolRoutes(db), []);
  } finally {
    cleanup();
  }
});

test('migrateLegacyCliHarnessesToSubscriptions runs only once, skips disabled and dangling harnesses', () => {
  const { db, cleanup } = createTempDb();
  try {
    const raw = db.getRawDb();
    // Simulate legacy pre-migration DB by clearing the one-time flag
    raw.prepare(`DELETE FROM app_settings WHERE key = 'cli_subscription_migration_v1'`).run();

    raw.prepare(
      `INSERT INTO nodes (id, name, status, enabled, max_concurrency, note, specs_json, metrics_json, last_heartbeat_at)
       VALUES ('node-local', 'Local', 'online', 1, 2, '', '{}', '{}', ?)`,
    ).run(new Date().toISOString());

    // 1. Enabled legacy CLI harness with no preferred_credential_id -> MUST migrate once
    raw.prepare(
      `INSERT INTO harnesses (id, adapter_id, node_id, name, protocol, mode, cli_path, enabled, note, base_url, api_key, custom_headers, preferred_credential_id)
       VALUES ('h-legacy-on', 'codex', 'node-local', 'Legacy Codex On', 'stdio', 'cli', '', 1, '', '', '', '', NULL)`,
    ).run();
    // 2. Disabled legacy CLI harness -> MUST be skipped
    raw.prepare(
      `INSERT INTO harnesses (id, adapter_id, node_id, name, protocol, mode, cli_path, enabled, note, base_url, api_key, custom_headers, preferred_credential_id)
       VALUES ('h-legacy-off', 'antigravity', 'node-local', 'Legacy AGY Off', 'stdio', 'cli', '', 0, '', '', '', '', NULL)`,
    ).run();
    // 3. Enabled CLI harness with dangling preferred_credential_id -> MUST be skipped
    raw.prepare(
      `INSERT INTO harnesses (id, adapter_id, node_id, name, protocol, mode, cli_path, enabled, note, base_url, api_key, custom_headers, preferred_credential_id)
       VALUES ('h-dangling-on', 'claude-code', 'node-local', 'Dangling Claude', 'stdio', 'cli', '', 1, '', '', '', '', 'cred_sub_gone')`,
    ).run();

    const first = migrateLegacyCliHarnessesToSubscriptions(raw);
    assert.equal(first.created, 1);
    assert.equal(first.linked, 1);

    const flagRow = raw
      .prepare(`SELECT value FROM app_settings WHERE key = 'cli_subscription_migration_v1'`)
      .get() as { value?: string } | undefined;
    assert.equal(flagRow?.value, '1');

    // Delete the migrated credential, then run migration again (simulating restart)
    const migratedId = first.credentialIds[0]!;
    assert.equal(db.getCredentialStore().deleteCredential(migratedId), true);
    assert.equal(db.getCredentialStore().listCredentials().length, 0);

    // Re-insert an enabled legacy CLI harness to prove the flag prevents re-running
    raw.prepare(
      `INSERT INTO harnesses (id, adapter_id, node_id, name, protocol, mode, cli_path, enabled, note, base_url, api_key, custom_headers, preferred_credential_id)
       VALUES ('h-legacy-late', 'codex', 'node-local', 'Late Codex', 'stdio', 'cli', '', 1, '', '', '', '', NULL)`,
    ).run();
    const second = migrateLegacyCliHarnessesToSubscriptions(raw);
    assert.equal(second.created, 0);
    assert.equal(second.linked, 0);
    assert.equal(db.getCredentialStore().listCredentials().length, 0);
  } finally {
    cleanup();
  }
});

test('deduplicateHarnesses merges legacy unbound harness rows into the synthesized credential row and migrates commander_allowed_routes', () => {
  const { db, cleanup } = createTempDb();
  try {
    const raw = db.getRawDb();
    raw.prepare(
      `INSERT INTO nodes (id, name, status, enabled, max_concurrency, note, specs_json, metrics_json, last_heartbeat_at)
       VALUES (?, ?, 'online', 1, 3, '', '{}', '{}', ?)`,
    ).run('node-local', 'Local Node', new Date().toISOString());

    const cred = db.getCredentialStore().createCredential({
      name: 'opencdoe-40',
      kind: 'api',
      apiKey: 'sk-test-123',
      baseUrl: 'https://example.com/v1',
      endpoints: [{ protocol: 'openai-chat', baseUrl: 'https://example.com/v1', enabled: true }],
      models: [{ id: 'gpt-5', name: 'GPT-5', protocols: ['openai-chat'], defaultPerm: 'workspace-auto', enabled: true }],
      enabled: true,
      enabledAdapters: ['pi'],
      nodeIds: ['node-local'],
    });

    // Old unbound `Pi · SDK` card (enabled=1) with a stale model.
    raw.prepare(
      `INSERT INTO harnesses (id, adapter_id, node_id, name, protocol, mode, cli_path, enabled, note, base_url, api_key, custom_headers, preferred_credential_id)
       VALUES (?, 'pi', 'node-local', 'Pi · SDK', 'stdio', 'sdk', '', 1, '', '', '', '', NULL)`,
    ).run('pi-legacy-sdk');
    raw.prepare(
      `INSERT INTO models (harness_id, id, name, source, enabled, default_perm, note)
       VALUES ('pi-legacy-sdk', 'stale-model', 'Stale', 'detected', 1, 'workspace-auto', '')`,
    ).run();

    // New synthesized `opencdoe-40 · Pi` row (enabled=0).
    raw.prepare(
      `INSERT INTO harnesses (id, adapter_id, node_id, name, protocol, mode, cli_path, enabled, note, base_url, api_key, custom_headers, preferred_credential_id)
       VALUES (?, 'pi', 'node-local', 'opencdoe-40 · Pi', 'stdio', 'sdk', '', 0, '', '', '', '', ?)`,
    ).run('pi-synth-bound', cred.id);
    raw.prepare(
      `INSERT INTO models (harness_id, id, name, source, enabled, default_perm, note)
       VALUES ('pi-synth-bound', 'gpt-5', 'GPT-5', 'detected', 1, 'workspace-auto', '')`,
    ).run();

    // Reverse enabled combo: legacy unbound disabled=0 + bound enabled=1.
    raw.prepare(
      `INSERT INTO harnesses (id, adapter_id, node_id, name, protocol, mode, cli_path, enabled, note, base_url, api_key, custom_headers, preferred_credential_id)
       VALUES ('codex-legacy-0', 'codex', 'node-local', 'Codex · CLI', 'stdio', 'cli', '', 0, '', '', '', '', NULL)`,
    ).run();
    raw.prepare(
      `INSERT INTO harnesses (id, adapter_id, node_id, name, protocol, mode, cli_path, enabled, note, base_url, api_key, custom_headers, preferred_credential_id)
       VALUES ('codex-bound-1', 'codex', 'node-local', 'opencdoe-40 · Codex', 'stdio', 'cli', '', 1, '', '', '', '', ?)`,
    ).run(cred.id);
    raw.prepare(
      `INSERT INTO models (harness_id, id, name, source, enabled, default_perm, note)
       VALUES ('codex-bound-1', 'codex-m', 'Codex M', 'detected', 1, 'workspace-auto', '')`,
    ).run();

    db.setSetting(
      'commander_allowed_routes',
      JSON.stringify([
        { credentialId: null, harnessId: 'pi-legacy-sdk', modelId: 'stale-model' },
        { credentialId: cred.id, harnessId: 'pi-synth-bound', modelId: 'gpt-5' },
        { credentialId: null, harnessId: 'pi-legacy-sdk', modelId: 'stale-model' },
        { credentialId: null, harnessId: 'codex-legacy-0', modelId: 'codex-m' },
        { credentialId: cred.id, harnessId: 'codex-bound-1', modelId: 'codex-m' },
      ]),
    );

    const result = db.deduplicateHarnesses();
    assert.equal(result.removedIds.length, 2);

    const piRows = raw
      .prepare(`SELECT id, preferred_credential_id, node_id, enabled FROM harnesses WHERE adapter_id = 'pi'`)
      .all() as Array<{ id: string; preferred_credential_id: string | null; node_id: string; enabled: number }>;
    assert.equal(piRows.length, 1);
    // Enabled legacy row wins but inherits credential + node binding.
    assert.equal(piRows[0]!.preferred_credential_id, cred.id);
    assert.equal(piRows[0]!.node_id, 'node-local');
    assert.equal(piRows[0]!.enabled, 1);

    const codexRows = raw
      .prepare(`SELECT id, preferred_credential_id, enabled FROM harnesses WHERE adapter_id = 'codex' AND node_id = 'node-local'`)
      .all() as Array<{ id: string; preferred_credential_id: string | null; enabled: number }>;
    assert.equal(codexRows.length, 1);
    assert.equal(codexRows[0]!.id, 'codex-bound-1');
    assert.equal(codexRows[0]!.preferred_credential_id, cred.id);

    const allowed = JSON.parse(db.getSetting('commander_allowed_routes')) as Array<{
      credentialId: string | null;
      harnessId: string;
      modelId: string;
    }>;
    // Duplicate legacy entries collapse; distinct models survive.
    assert.equal(allowed.length, 3);
    assert.equal(allowed.some((r) => r.harnessId === 'pi-synth-bound'), false);
    assert.equal(
      allowed.filter((r) => r.harnessId === piRows[0]!.id && r.modelId === 'stale-model').length,
      1,
    );
    assert.equal(
      allowed.filter((r) => r.harnessId === piRows[0]!.id && r.modelId === 'gpt-5' && r.credentialId === cred.id)
        .length,
      1,
    );
    assert.equal(allowed.some((r) => r.harnessId === 'codex-legacy-0'), false);
    assert.equal(
      allowed.filter((r) => r.harnessId === 'codex-bound-1' && r.credentialId === cred.id).length,
      1,
    );

    // Idempotent second run.
    const second = db.deduplicateHarnesses();
    assert.deepEqual(second.removedIds, []);
  } finally {
    cleanup();
  }
});
