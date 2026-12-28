import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { engineCompactCapability } from '@super-agent/protocol';
import type { HarnessEngine, NodeMetrics, NodeSpecs } from '@super-agent/protocol';
import {
  CLI_ONLY_ADAPTERS,
  KNOWN_ADAPTER_IDS,
  normalizeHarnessMode,
  SuperAgentDb,
} from '../src/db.ts';
import {
  resolveOrEnsureHarness,
  synthesizeHarnesses,
  type HarnessSynthesizerDeps,
} from '../src/harness-synthesizer.ts';
import { Orchestrator } from '../src/orchestrator.ts';

const SPECS: NodeSpecs = {
  os: 'linux',
  arch: 'x64',
  runtime: 'host',
  cpuCores: 8,
  cpuLabel: 'Test CPU',
  ramTotalGb: 16,
  diskTotalGb: 128,
  cgroupLimited: false,
};

const METRICS: NodeMetrics = {
  cpuPct: 5,
  ramUsedGb: 2,
  ramFreeGb: 14,
  diskFreeGb: 100,
  gpu: null,
  activeOperators: 0,
  sampledAt: new Date('2026-01-01T00:00:00.000Z').toISOString(),
};

const GROK_ENGINE: HarnessEngine = {
  id: 'grok-build',
  name: 'Grok Build',
  description: 'Grok Build CLI',
  defaultMode: 'cli',
  supportedModes: ['cli'],
  defaultBaseUrl: 'https://api.x.ai/v1',
  supports1m: false,
  cliBinaryHint: 'grok',
  ...engineCompactCapability('grok-build', 'cli'),
};

function makeOrchestratorWithGrokManifest(db: SuperAgentDb): {
  orchestrator: Orchestrator;
  root: string;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-grok-orch-'));
  const grokDir = path.join(root, 'harnesses', 'grok-build');
  fs.mkdirSync(grokDir, { recursive: true });
  fs.writeFileSync(
    path.join(grokDir, 'manifest.json'),
    JSON.stringify({
      id: 'grok-build',
      name: 'Grok Build',
      version: '0.1.0',
      protocol: 'stdio · Node (CLI)',
      command: ['node', 'adapter.mjs'],
    }),
    'utf8',
  );
  fs.writeFileSync(path.join(grokDir, 'adapter.mjs'), '', 'utf8');

  const orchestrator = new Orchestrator({
    db,
    harnessesRoot: path.join(root, 'harnesses'),
    uploadsDir: path.join(root, 'uploads'),
    worktreesRoot: path.join(root, 'worktrees'),
    apiBaseUrl: 'http://127.0.0.1:1',
    broadcast: () => {},
  });
  return { orchestrator, root };
}

function addNode(db: SuperAgentDb, id: string, kind: 'local' | 'remote' = 'local'): void {
  db.upsertNode({ id, name: id, kind, status: 'online', specs: SPECS, metrics: METRICS });
}

test('grok-build is registered as known and CLI-only across db helpers', () => {
  assert.ok(KNOWN_ADAPTER_IDS.includes('grok-build'));
  assert.ok(CLI_ONLY_ADAPTERS.has('grok-build'));
  assert.equal(normalizeHarnessMode('grok-build', 'sdk'), 'cli');
  assert.equal(normalizeHarnessMode('grok-build', 'cli'), 'cli');
  assert.equal(normalizeHarnessMode('grok-build', undefined), 'cli');

  const db = new SuperAgentDb(':memory:');
  const created = db.createHarness({ adapterId: 'grok-build', name: 'Grok Build', mode: 'sdk' });
  assert.equal(created.mode, 'cli');
  db.updateHarness(created.id, { mode: 'sdk' });
  const reloaded = db.listHarnesses().find((h) => h.id === created.id)!;
  assert.equal(reloaded.mode, 'cli');
  assert.equal(db.resolveProviderConfig(created.id).mode, 'cli');
  db.close();
});

test('legacy db rows with grok-build + sdk are migrated to cli on open', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-grok-legacy-'));
  const dbPath = path.join(dir, 'legacy.db');
  const raw = new DatabaseSync(dbPath);
  raw.exec(`
    CREATE TABLE harnesses (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      protocol TEXT NOT NULL DEFAULT 'stdio',
      enabled INTEGER NOT NULL DEFAULT 1,
      note TEXT NOT NULL DEFAULT '',
      base_url TEXT NOT NULL DEFAULT '',
      api_key TEXT NOT NULL DEFAULT '',
      last_synced_at TEXT,
      adapter_id TEXT NOT NULL DEFAULT '',
      node_id TEXT NOT NULL DEFAULT '',
      custom_headers TEXT NOT NULL DEFAULT '',
      mode TEXT NOT NULL DEFAULT 'sdk',
      cli_path TEXT NOT NULL DEFAULT ''
    );
  `);
  raw
    .prepare(
      `INSERT INTO harnesses (id, adapter_id, name, mode, base_url) VALUES ('grok-legacy', 'grok-build', 'Grok Build', 'sdk', 'https://api.x.ai/v1')`,
    )
    .run();
  raw.close();

  const db = new SuperAgentDb(dbPath);
  const legacy = db.listHarnesses().find((h) => h.id === 'grok-legacy')!;
  assert.equal(legacy.adapterId, 'grok-build');
  assert.equal(legacy.mode, 'cli');
  db.close();

  fs.rmSync(dir, { recursive: true, force: true });
});

test('listEngines exposes grok-build metadata and compact capability when discovered', () => {
  const db = new SuperAgentDb(':memory:');
  const { orchestrator, root } = makeOrchestratorWithGrokManifest(db);
  try {
    const engines = orchestrator.listEngines();
    const grok = engines.find((e) => e.id === 'grok-build');
    assert.ok(grok, 'grok-build should be exposed in listEngines when manifest exists');
    assert.equal(grok.name, 'Grok Build');
    assert.equal(grok.defaultMode, 'cli');
    assert.deepEqual(grok.supportedModes, ['cli']);
    assert.equal(grok.cliBinaryHint, 'grok');
    assert.equal(grok.defaultBaseUrl, 'https://api.x.ai/v1');
    const expectedCap = engineCompactCapability('grok-build', 'cli');
    assert.equal(grok.supportsCompact, expectedCap.supportsCompact);
    assert.equal(grok.compactUnsupportedReason, expectedCap.compactUnsupportedReason);
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('resolveProviderCandidatesForHarness resolves API credentials for grok-build and isolates subscription creds', () => {
  const db = new SuperAgentDb(':memory:');
  const { orchestrator, root } = makeOrchestratorWithGrokManifest(db);
  try {
    addNode(db, 'node-local', 'local');
    const store = db.getCredentialStore();
    const chatCred = store.createCredential({
      name: 'xAI Chat',
      providerType: 'custom',
      enabled: true,
      priority: 10,
      baseUrl: 'https://api.x.ai/v1',
      apiKey: 'xai-chat-secret',
      endpoints: [
        { protocol: 'openai-chat', baseUrl: 'https://api.x.ai/v1', enabled: true },
      ],
      models: [{ id: 'grok-build-1', name: 'Grok Build 1' }],
      enabledAdapters: ['grok-build'],
    });
    const respCred = store.createCredential({
      name: 'xAI Responses',
      providerType: 'custom',
      enabled: true,
      priority: 20,
      baseUrl: 'https://resp.x.ai/v1',
      apiKey: 'xai-resp-secret',
      endpoints: [
        { protocol: 'openai-responses', baseUrl: 'https://resp.x.ai/v1', enabled: true },
      ],
      models: [{ id: 'grok-build-resp', name: 'Grok Build Resp' }],
      enabledAdapters: ['grok-build'],
    });
    const subCred = store.createCredential({
      name: 'Grok Sub',
      providerType: 'custom',
      kind: 'subscription',
      enabled: true,
      subscription: {
        adapterId: 'grok-build',
        nodeId: 'node-local',
        authStatus: 'ready',
      },
      models: [{ id: 'grok-sub-model', name: 'Grok Sub Model' }],
    });

    const cliFallback = {
      mode: 'cli' as const,
      cliPath: '/usr/local/bin/grok',
      baseUrl: '',
      apiKey: '',
    };

    const chatCandidates = orchestrator.resolveProviderCandidatesForHarness(
      'grok-build',
      'grok-build-1',
      cliFallback,
      chatCred.id,
    );
    assert.equal(chatCandidates.length, 1);
    assert.equal(chatCandidates[0].mode, 'cli');
    assert.equal(chatCandidates[0].credentialId, chatCred.id);
    assert.equal(chatCandidates[0].protocol, 'openai-chat');
    assert.equal(chatCandidates[0].baseUrl, 'https://api.x.ai/v1');
    assert.equal(chatCandidates[0].apiKey, 'xai-chat-secret');

    const respCandidates = orchestrator.resolveProviderCandidatesForHarness(
      'grok-build',
      'grok-build-resp',
      cliFallback,
      respCred.id,
    );
    assert.equal(respCandidates.length, 1);
    assert.equal(respCandidates[0].mode, 'cli');
    assert.equal(respCandidates[0].credentialId, respCred.id);
    assert.equal(respCandidates[0].protocol, 'openai-responses');
    assert.equal(respCandidates[0].baseUrl, 'https://resp.x.ai/v1');
    assert.equal(respCandidates[0].apiKey, 'xai-resp-secret');

    // Subscription-bound grok-build harness must never be hijacked by API credentials.
    const subCandidates = orchestrator.resolveProviderCandidatesForHarness(
      'grok-build',
      'grok-sub-model',
      cliFallback,
      subCred.id,
    );
    assert.deepEqual(subCandidates, [cliFallback]);
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('synthesizeHarnesses creates isolated cli harnesses for grok-build API and subscription credentials', () => {
  const db = new SuperAgentDb(':memory:');
  addNode(db, 'node-local', 'local');
  const store = db.getCredentialStore();

  const apiCred = store.createCredential({
    name: 'xAI API',
    providerType: 'custom',
    enabled: true,
    baseUrl: 'https://api.x.ai/v1',
    apiKey: 'xai-api-key',
    endpoints: [{ protocol: 'openai-chat', baseUrl: 'https://api.x.ai/v1', enabled: true }],
    models: [{ id: 'grok-code', name: 'Grok Code' }],
    enabledAdapters: ['grok-build'],
  });
  const subCred = store.createCredential({
    name: 'xAI Subscription',
    providerType: 'custom',
    kind: 'subscription',
    enabled: true,
    subscription: {
      adapterId: 'grok-build',
      nodeId: 'node-local',
      authStatus: 'ready',
    },
    models: [{ id: 'grok-sub', name: 'Grok Sub' }],
  });

  const deps: HarnessSynthesizerDeps = {
    db,
    engines: [GROK_ENGINE],
    listCredentials: () => store.listCredentials(),
  };

  const result = synthesizeHarnesses(deps);
  assert.equal(result.createdIds.length, 2);

  const harnesses = db.listHarnesses().filter((h) => h.adapterId === 'grok-build');
  assert.equal(harnesses.length, 2);
  const apiHarness = harnesses.find((h) => h.preferredCredentialId === apiCred.id);
  const subHarness = harnesses.find((h) => h.preferredCredentialId === subCred.id);
  assert.ok(apiHarness);
  assert.ok(subHarness);
  assert.equal(apiHarness.mode, 'cli');
  assert.equal(apiHarness.enabled, true);
  assert.equal(subHarness.mode, 'cli');
  assert.equal(subHarness.enabled, true);

  const ensured = resolveOrEnsureHarness(deps, {
    adapterId: 'grok-build',
    mode: 'cli',
    nodeId: 'node-local',
    credentialId: subCred.id,
  });
  assert.equal(ensured.created, false);
  assert.equal(ensured.harnessId, subHarness.id);

  db.close();
});

test('API credential with openai-chat endpoint and protocols: [] mounts models onto synthesized grok-build cli harness', () => {
  const db = new SuperAgentDb(':memory:');
  addNode(db, 'node-local', 'local');
  const store = db.getCredentialStore();

  const apiCred = store.createCredential({
    name: 'xAI OpenAI API',
    providerType: 'custom',
    kind: 'api',
    enabled: true,
    baseUrl: 'https://api.x.ai/v1',
    apiKey: 'xai-api-secret',
    endpoints: [{ protocol: 'openai-chat', baseUrl: 'https://api.x.ai/v1', enabled: true }],
    models: [
      { id: 'grok-4', name: 'Grok 4', protocols: [], enabled: true },
      { id: 'grok-code-fast-1', name: 'Grok Code Fast 1', protocols: [], enabled: true },
    ],
    enabledAdapters: ['grok-build'],
  });
  const subCred = store.createCredential({
    name: 'Grok Sub Isolated',
    providerType: 'custom',
    kind: 'subscription',
    enabled: true,
    subscription: {
      adapterId: 'grok-build',
      nodeId: 'node-local',
      authStatus: 'ready',
    },
    models: [{ id: 'grok-sub-only', name: 'Grok Sub Only', enabled: true }],
  });

  const deps: HarnessSynthesizerDeps = {
    db,
    engines: [GROK_ENGINE],
    listCredentials: () => store.listCredentials(),
  };
  synthesizeHarnesses(deps);

  const harnesses = db.listHarnesses().filter((h) => h.adapterId === 'grok-build');
  const apiHarness = harnesses.find((h) => h.preferredCredentialId === apiCred.id);
  const subHarness = harnesses.find((h) => h.preferredCredentialId === subCred.id);
  assert.ok(apiHarness, 'synthesized API grok-build harness should exist');
  assert.ok(subHarness, 'synthesized subscription grok-build harness should exist');
  assert.equal(apiHarness.mode, 'cli');
  assert.deepEqual(
    apiHarness.models.map((m) => m.id),
    ['grok-4', 'grok-code-fast-1'],
  );
  for (const model of apiHarness.models) {
    assert.equal(model.enabled, true);
    assert.equal(model.credentialId, apiCred.id);
    assert.equal(model.credentialName, 'xAI OpenAI API');
    assert.equal(model.credentialKind, 'api');
  }
  assert.deepEqual(
    subHarness.models.map((m) => m.id),
    ['grok-sub-only'],
  );
  assert.equal(subHarness.models[0].credentialKind, 'subscription');

  const dispatch = db.resolveModelInvocation(apiHarness.id, 'grok-code-fast-1');
  assert.equal(dispatch.adapterId, 'grok-build');
  assert.equal(dispatch.effectiveModel, 'grok-code-fast-1');
  assert.equal(dispatch.provider.mode, 'cli');

  db.close();
});
