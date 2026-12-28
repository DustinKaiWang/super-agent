import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { SuperAgentDb } from '../src/db.ts';
import { Orchestrator, resolveEffectiveReasoningEffort } from '../src/orchestrator.ts';
import {
  CredentialStore,
  deriveModelsForSdkHarness,
  initCredentialsSchema,
} from '../src/credentials/credential-store.ts';

function makeOrchestrator(db: SuperAgentDb): Orchestrator {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-orch-'));
  return new Orchestrator({
    db,
    harnessesRoot: path.join(root, 'harnesses'),
    uploadsDir: path.join(root, 'uploads'),
    worktreesRoot: path.join(root, 'worktrees'),
    apiBaseUrl: 'http://127.0.0.1:1',
    broadcast: () => {},
  });
}

test('resolveEffectiveReasoningEffort follows strict four-level precedence', () => {
  // 1. Explicit non-auto value wins over everything.
  assert.equal(
    resolveEffectiveReasoningEffort('low', { defaultReasoningEffort: 'max' }, { defaultReasoningEffort: 'high' }),
    'low',
  );
  // 2. Explicit 'auto' (or absent) falls back to the harness model default.
  assert.equal(
    resolveEffectiveReasoningEffort('auto', { defaultReasoningEffort: 'high' }, { defaultReasoningEffort: 'medium' }),
    'high',
  );
  assert.equal(
    resolveEffectiveReasoningEffort(undefined, { defaultReasoningEffort: 'medium' }, { defaultReasoningEffort: 'medium' }),
    'medium',
  );
  // 3. Harness model 'auto'/absent falls back to the backing credential model.
  assert.equal(
    resolveEffectiveReasoningEffort('auto', { defaultReasoningEffort: 'auto' }, { defaultReasoningEffort: 'medium' }),
    'medium',
  );
  assert.equal(
    resolveEffectiveReasoningEffort(undefined, undefined, { defaultReasoningEffort: 'max' }),
    'max',
  );
  // 4. Nothing set => 'auto'.
  assert.equal(resolveEffectiveReasoningEffort('auto', undefined, undefined), 'auto');
  assert.equal(
    resolveEffectiveReasoningEffort(undefined, { defaultReasoningEffort: 'auto' }, { defaultReasoningEffort: 'auto' }),
    'auto',
  );
});

test('model defaultReasoningEffort persists, resets to auto, and survives unrelated updates', () => {
  const db = new SuperAgentDb(':memory:');
  const harness = db.createHarness({ adapterId: 'claude-code', name: 'Claude', nodeId: 'node-1' });
  db.addCustomModel({
    harnessId: harness.id,
    id: 'm1',
    name: 'Model 1',
    enabled: true,
    defaultReasoningEffort: 'high',
  });
  const read = () => db.listHarnesses().find((h) => h.id === harness.id)!.models.find((m) => m.id === 'm1')!;
  assert.equal(read().defaultReasoningEffort, 'high');

  // An unrelated patch must not wipe the stored effort.
  db.updateModel(harness.id, 'm1', { name: 'Model 1 renamed' });
  assert.equal(read().defaultReasoningEffort, 'high');

  // Explicit 'auto' clears the override (persisted as '').
  db.updateModel(harness.id, 'm1', { defaultReasoningEffort: 'auto' });
  assert.equal(read().defaultReasoningEffort, undefined);
  assert.equal('defaultReasoningEffort' in read(), false);

  // Explicit value can be set again.
  db.updateModel(harness.id, 'm1', { defaultReasoningEffort: 'max' });
  assert.equal(read().defaultReasoningEffort, 'max');

  // Legacy rows (no column value) expose no key at all — keeps ModelConfig deep-equals stable.
  db.addCustomModel({ harnessId: harness.id, id: 'm2', name: 'Model 2', enabled: true });
  assert.equal('defaultReasoningEffort' in db.listHarnesses().find((h) => h.id === harness.id)!.models.find((m) => m.id === 'm2')!, false);
  db.close();
});

test('capabilities snapshot exposes defaultReasoningEffort with auto fallback', () => {
  const db = new SuperAgentDb(':memory:');
  db.upsertNode({
    id: 'node-1',
    name: 'node-1',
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
  const harness = db.createHarness({ adapterId: 'claude-code', nodeId: 'node-1', name: 'Claude', mode: 'cli' });
  db.addCustomModel({
    harnessId: harness.id,
    id: 'with-effort',
    name: 'With Effort',
    enabled: true,
    defaultReasoningEffort: 'medium',
  });
  db.addCustomModel({ harnessId: harness.id, id: 'plain', name: 'Plain', enabled: true });

  const orchestrator = makeOrchestrator(db);
  const snapshot = orchestrator.getCapabilitiesSnapshot('proj-x') as unknown as {
    harnesses: Array<{ id: string; models: Array<{ id: string; defaultReasoningEffort?: string }> }>;
  };
  const models = snapshot.harnesses.find((h) => h.id === harness.id)!.models;
  assert.equal(models.find((m) => m.id === 'with-effort')!.defaultReasoningEffort, 'medium');
  assert.equal(models.find((m) => m.id === 'plain')!.defaultReasoningEffort, 'auto');
  db.close();
});

test('credential-center models carry defaultReasoningEffort into derived SDK models', () => {
  const db = new DatabaseSync(':memory:');
  initCredentialsSchema(db);
  const store = new CredentialStore(db);
  const cred = store.createCredential({
    name: 'Relay',
    apiKey: 'sk-test-1234',
    endpoints: [{ protocol: 'anthropic', baseUrl: 'https://relay.example.com' }],
    models: [
      { id: 'claude-opus-4-6', name: 'Opus', protocols: ['anthropic'], defaultReasoningEffort: 'high' },
      { id: 'claude-sonnet-4-6', name: 'Sonnet', protocols: ['anthropic'] },
    ],
  });
  const derived = deriveModelsForSdkHarness(
    db,
    { id: 'cc-1', adapterId: 'claude-code', mode: 'sdk', preferredCredentialId: cred.id },
    [],
  );
  assert.equal(derived.find((m) => m.id === 'claude-opus-4-6')?.defaultReasoningEffort, 'high');
  const sonnet = derived.find((m) => m.id === 'claude-sonnet-4-6')!;
  assert.equal('defaultReasoningEffort' in sonnet, false);
  db.close();
});
