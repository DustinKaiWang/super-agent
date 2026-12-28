import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Hono } from 'hono';
import type { HarnessEngine, NodeInfo, NodeMetrics, NodeSpecs } from '@super-agent/protocol';
import { SuperAgentDb } from '../src/db.ts';
import { syncManagedSdkHarnesses } from '../src/harness-synthesizer.ts';
import { seedRemoteNodeStatuses, updateRemoteNodeStatuses } from '../src/remote-node-sync.ts';
import { createWslContainerRoutes } from '../src/routes/wsl-containers.ts';
import type { WslContainerManager } from '../src/wsl-containers.ts';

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

const ENGINES: HarnessEngine[] = [
  {
    id: 'claude-code',
    name: 'Claude Code',
    description: 'Anthropic SDK OR local claude CLI',
    defaultMode: 'sdk',
    defaultBaseUrl: 'https://api.anthropic.com',
    supports1m: true,
    cliBinaryHint: 'claude',
    supportsCompact: true,
    compactUnsupportedReason: null,
  },
  {
    id: 'codex',
    name: 'Codex',
    description: 'OpenAI Codex SDK or CLI',
    defaultMode: 'cli',
    defaultBaseUrl: 'https://api.openai.com/v1',
    supports1m: false,
    cliBinaryHint: 'codex',
    supportsCompact: false,
    compactUnsupportedReason: null,
  },
];

function makeNode(id: string, kind: 'local' | 'remote', status: NodeInfo['status']): NodeInfo {
  return {
    id,
    name: id,
    kind,
    status,
    specs: SPECS,
    metrics: METRICS,
  };
}

function addCredential(db: SuperAgentDb): string {
  const created = db.getCredentialStore().createCredential({
    name: 'test-anthropic',
    apiKey: 'sk-test-123',
    endpoints: [{ protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', enabled: true }],
    enabled: true,
  });
  return created.id;
}

test('new online remote node triggers managed SDK harness sync immediately', () => {
  const db = new SuperAgentDb(':memory:');
  try {
    const localNode = makeNode('local', 'local', 'online');
    db.upsertNode(localNode);
    const credId = addCredential(db);

    const runSync = () =>
      syncManagedSdkHarnesses({
        db,
        engines: ENGINES,
        getHydratedHarness: (id) => db.listHarnesses().find((h) => h.id === id) ?? null,
        listCredentials: () => db.getCredentialStore().listCredentials(),
      });

    // Startup seed + initial sync.
    const knownStatuses = new Map<string, NodeInfo['status']>();
    seedRemoteNodeStatuses(knownStatuses, db.listNodes());
    runSync();
    assert.equal(knownStatuses.size, 0);

    // First broadcast with only local node does not trigger redundant sync.
    assert.equal(updateRemoteNodeStatuses(knownStatuses, [localNode]), false);

    // New online remote/WSL node appears for the first time -> triggers sync immediately.
    const remoteNode = makeNode('wsl-node-1', 'remote', 'online');
    db.upsertNode(remoteNode);
    let syncCalls = 0;
    if (updateRemoteNodeStatuses(knownStatuses, db.listNodes())) {
      syncCalls += 1;
      runSync();
    }
    assert.equal(syncCalls, 1);

    const synced = db
      .listHarnesses()
      .filter((h) => h.nodeId === 'wsl-node-1' && h.credentialId === credId);
    assert.ok(synced.length > 0, 'expected API credential harness to be synthesized on new remote node');
    assert.ok(
      synced.every((h) => h.availability === 'available'),
      'expected synthesized harnesses on online node to be available',
    );
  } finally {
    db.close();
  }
});

test('offline new node and unchanged existing nodes do not trigger sync', () => {
  const knownStatuses = new Map<string, NodeInfo['status']>();
  const existingOnline = makeNode('remote-1', 'remote', 'online');
  const existingOffline = makeNode('remote-2', 'remote', 'offline');

  seedRemoteNodeStatuses(knownStatuses, [makeNode('local', 'local', 'online'), existingOnline, existingOffline]);

  // Same statuses -> no sync.
  assert.equal(updateRemoteNodeStatuses(knownStatuses, [existingOnline, existingOffline]), false);

  // Brand new offline remote node -> no sync.
  const newOffline = makeNode('remote-3', 'remote', 'offline');
  assert.equal(updateRemoteNodeStatuses(knownStatuses, [existingOnline, existingOffline, newOffline]), false);

  // Existing offline node transitions to online -> triggers sync.
  const flippedOnline = makeNode('remote-3', 'remote', 'online');
  assert.equal(updateRemoteNodeStatuses(knownStatuses, [existingOnline, existingOffline, flippedOnline]), true);

  // Removed and re-added with same ID as online -> triggers sync.
  assert.equal(updateRemoteNodeStatuses(knownStatuses, [existingOnline, existingOffline]), false);
  assert.equal(knownStatuses.has('remote-3'), false);
  assert.equal(updateRemoteNodeStatuses(knownStatuses, [existingOnline, existingOffline, flippedOnline]), true);
});

test('WSL container lifecycle routes invoke onNodesChanged on create/start/restart/recreate', async () => {
  const calls: string[] = [];
  const fakeManager = {
    getEnvStatus: async () => ({ ok: true }),
    list: async () => [],
    create: async () => ({ container: { nodeId: 'wsl-1' }, node: { id: 'wsl-1' } }),
    start: async (nodeId: string) => ({ container: { nodeId } }),
    stop: async (nodeId: string) => ({ container: { nodeId } }),
    restart: async (nodeId: string) => ({ container: { nodeId } }),
    recreate: async (nodeId: string) => ({ container: { nodeId } }),
    remove: async () => ({ ok: true as const }),
  } as unknown as WslContainerManager;

  const app = new Hono();
  app.route(
    '/api/wsl-containers',
    createWslContainerRoutes({
      manager: fakeManager,
      onNodesChanged: () => {
        calls.push('sync');
      },
    }),
  );

  const createRes = await app.request('/api/wsl-containers', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'wsl-1', distro: 'Ubuntu' }),
  });
  assert.equal(createRes.status, 201);
  assert.equal(calls.length, 1);

  const startRes = await app.request('/api/wsl-containers/wsl-1/start', { method: 'POST' });
  assert.equal(startRes.status, 200);
  assert.equal(calls.length, 2);

  const stopRes = await app.request('/api/wsl-containers/wsl-1/stop', { method: 'POST' });
  assert.equal(stopRes.status, 200);
  assert.equal(calls.length, 2);

  const restartRes = await app.request('/api/wsl-containers/wsl-1/restart', { method: 'POST' });
  assert.equal(restartRes.status, 200);
  assert.equal(calls.length, 3);

  const recreateRes = await app.request('/api/wsl-containers/wsl-1/recreate', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(recreateRes.status, 200);
  assert.equal(calls.length, 4);

  const removeRes = await app.request('/api/wsl-containers/wsl-1', { method: 'DELETE' });
  assert.equal(removeRes.status, 200);
  assert.equal(calls.length, 4);
});
