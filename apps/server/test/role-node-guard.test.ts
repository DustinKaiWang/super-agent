import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Hono } from 'hono';
import type { NodeMetrics, NodeSpecs } from '@super-agent/protocol';
import { SuperAgentDb } from '../src/db.ts';
import {
  isRemoteNodeBinding,
  REMOTE_NODE_UNSUPPORTED_ERROR,
  validateLocalOnlyRoleTargets,
} from '../src/role-node-guard.ts';
import { createCommanderResilienceRoutes } from '../src/routes/commander-resilience.ts';
import type { Orchestrator } from '../src/orchestrator.ts';

const SPECS: NodeSpecs = {
  os: 'linux',
  arch: 'x64',
  runtime: 'host',
  cpuCores: 4,
  cpuLabel: 'Test CPU',
  ramTotalGb: 8,
  diskTotalGb: 64,
  cgroupLimited: false,
};

const METRICS: NodeMetrics = {
  cpuPct: 5,
  ramUsedGb: 1,
  ramFreeGb: 7,
  diskFreeGb: 50,
  gpu: null,
  activeOperators: 0,
  sampledAt: new Date('2026-01-01T00:00:00.000Z').toISOString(),
};

function setupDb() {
  const db = new SuperAgentDb(':memory:');
  db.upsertNode({
    id: 'local-node',
    name: 'Local Host',
    kind: 'local',
    status: 'online',
    specs: SPECS,
    metrics: METRICS,
  });
  db.upsertNode({
    id: 'remote-node',
    name: 'Remote Box',
    kind: 'remote',
    status: 'online',
    specs: SPECS,
    metrics: METRICS,
  });
  const localHarness = db.createHarness({
    adapterId: 'claude-code',
    name: 'Claude Local',
    mode: 'cli',
    nodeId: 'local-node',
  });
  const remoteHarness = db.createHarness({
    adapterId: 'codex',
    name: 'Codex Remote',
    mode: 'cli',
    nodeId: 'remote-node',
  });
  const unboundHarness = db.createHarness({
    adapterId: 'pi',
    name: 'Pi Unbound',
    mode: 'sdk',
  });
  return { db, localHarness, remoteHarness, unboundHarness };
}

test('isRemoteNodeBinding and validateLocalOnlyRoleTargets reject remote bindings and allow local', () => {
  const { db, localHarness, remoteHarness, unboundHarness } = setupDb();
  try {
    assert.equal(isRemoteNodeBinding(db, { harnessId: localHarness.id }), false);
    assert.equal(isRemoteNodeBinding(db, { nodeId: 'local-node' }), false);
    assert.equal(isRemoteNodeBinding(db, { harnessId: unboundHarness.id }), false);

    assert.equal(isRemoteNodeBinding(db, { harnessId: remoteHarness.id }), true);
    assert.equal(isRemoteNodeBinding(db, { nodeId: 'remote-node' }), true);
    assert.equal(
      isRemoteNodeBinding(db, { harnessId: localHarness.id, nodeId: 'remote-node' }),
      true,
    );

    assert.equal(
      validateLocalOnlyRoleTargets(db, [{ harnessId: localHarness.id }]),
      null,
    );
    assert.equal(
      validateLocalOnlyRoleTargets(db, [
        { harnessId: localHarness.id },
        { harnessId: remoteHarness.id },
      ]),
      REMOTE_NODE_UNSUPPORTED_ERROR,
    );
  } finally {
    db.close();
  }
});

test('PUT /api/settings/commander-failover rejects remote nodes with 400 and allows local nodes', async () => {
  const { db, localHarness, remoteHarness } = setupDb();
  try {
    const fakeOrchestrator = {
      reloadCommanderFailoverConfig() {},
    } as unknown as Orchestrator;
    const app = new Hono();
    app.route('/', createCommanderResilienceRoutes({ db, orchestrator: fakeOrchestrator }));

    // Reject remote harness
    const badHarness = await app.request('/api/settings/commander-failover', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        fallbackChain: [{ harnessId: remoteHarness.id, modelId: 'gpt-5-codex' }],
      }),
    });
    assert.equal(badHarness.status, 400);
    const badHarnessJson = (await badHarness.json()) as { error: string };
    assert.equal(badHarnessJson.error, REMOTE_NODE_UNSUPPORTED_ERROR);

    // Reject explicit remote nodeId
    const badNode = await app.request('/api/settings/commander-failover', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        fallbackChain: [{ harnessId: localHarness.id, nodeId: 'remote-node' }],
      }),
    });
    assert.equal(badNode.status, 400);

    // Allow local harness
    const okRes = await app.request('/api/settings/commander-failover', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        fallbackChain: [{ harnessId: localHarness.id, modelId: 'claude-sonnet-4-6' }],
      }),
    });
    assert.equal(okRes.status, 200);
  } finally {
    db.close();
  }
});
