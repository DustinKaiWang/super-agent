import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { SuperAgentDb } from './db.js';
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
