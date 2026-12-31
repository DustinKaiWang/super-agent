import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Hono } from 'hono';
import type { NodeMetrics, NodeSpecs } from '@super-agent/protocol';
import { SuperAgentDb } from '../src/db.ts';
import {
  assertNodeMountedForProject,
  isDisallowedCommanderNodeBinding,
  isLocalOrWslNode,
  isNodeMountedForProject,
  isRemoteNodeBinding,
  REMOTE_NODE_UNSUPPORTED_ERROR,
  validateCommanderRoleTargets,
  validateCommanderProjectMount,
  validateLocalOnlyRoleTargets,
  wslProjectNotMountedError,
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

test('managed local WSL container node is allowed for Commander, still rejected for strict local-only roles, and enforces project mount guard', async () => {
  const { db } = setupDb();
  try {
    db.upsertNode({
      id: 'wsl-node',
      name: 'WSL Box',
      kind: 'remote',
      status: 'online',
      specs: { ...SPECS, runtime: 'docker', cgroupLimited: true },
      metrics: METRICS,
    });
    db.upsertWslManagedContainer({
      nodeId: 'wsl-node',
      name: 'WSL Box',
      wslDistro: 'Ubuntu',
      containerName: 'sa-wsl-box',
      containerId: 'cid-1',
      imageTag: 'super-agent-node:test',
      clis: ['claude-code'],
      mountedProjectIds: ['proj-a'],
      port: 4399,
      endpoint: 'ws://127.0.0.1:4399',
      recreateCount: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      lastRecreatedAt: null,
    });
    const wslHarness = db.createHarness({
      adapterId: 'claude-code',
      name: 'Claude WSL',
      mode: 'cli',
      nodeId: 'wsl-node',
    });

    const wslNode = db.getNode('wsl-node');
    const localNode = db.getNode('local-node');
    const remoteNode = db.getNode('remote-node');

    assert.equal(isLocalOrWslNode(localNode), true);
    assert.equal(isLocalOrWslNode(wslNode), true);
    assert.equal(isLocalOrWslNode(remoteNode), false);

    // Commander guard allows local & WSL, rejects ordinary remote
    assert.equal(isDisallowedCommanderNodeBinding(db, { harnessId: wslHarness.id }), false);
    assert.equal(isDisallowedCommanderNodeBinding(db, { nodeId: 'wsl-node' }), false);
    assert.equal(validateCommanderRoleTargets(db, [{ harnessId: wslHarness.id }]), null);
    assert.equal(isDisallowedCommanderNodeBinding(db, { nodeId: 'remote-node' }), true);
    assert.equal(
      validateCommanderRoleTargets(db, [{ nodeId: 'remote-node' }]),
      REMOTE_NODE_UNSUPPORTED_ERROR,
    );

    // Strict local-only guard (Pelican / Goal Runner) still rejects WSL
    assert.equal(isRemoteNodeBinding(db, { harnessId: wslHarness.id }), true);
    assert.equal(
      validateLocalOnlyRoleTargets(db, [{ harnessId: wslHarness.id }]),
      REMOTE_NODE_UNSUPPORTED_ERROR,
    );

    // Mount guard
    assert.equal(isNodeMountedForProject(localNode, 'any-proj'), true);
    assert.equal(isNodeMountedForProject(remoteNode, 'any-proj'), true);
    assert.equal(isNodeMountedForProject(wslNode, 'proj-a'), true);
    assert.equal(isNodeMountedForProject(wslNode, 'proj-b'), false);
    assert.equal(isNodeMountedForProject(wslNode, ''), false);
    assert.doesNotThrow(() => assertNodeMountedForProject(wslNode, 'proj-a'));
    assert.throws(
      () => assertNodeMountedForProject(wslNode, 'proj-b'),
      (err: unknown) =>
        err instanceof Error && err.message === wslProjectNotMountedError('WSL Box'),
    );

    // Commander project-mount gate: unmounted WSL target rejected, mounted target
    // and non-WSL (local/remote LAN) targets allowed.
    assert.equal(
      validateCommanderProjectMount(db, { harnessId: wslHarness.id }, 'proj-b'),
      wslProjectNotMountedError('WSL Box'),
    );
    assert.equal(
      validateCommanderProjectMount(db, { harnessId: wslHarness.id }, ''),
      wslProjectNotMountedError('WSL Box'),
    );
    assert.equal(
      validateCommanderProjectMount(db, { harnessId: wslHarness.id }, 'proj-a'),
      null,
    );
    assert.equal(
      validateCommanderProjectMount(db, { nodeId: 'local-node' }, 'proj-b'),
      null,
    );
    assert.equal(
      validateCommanderProjectMount(db, { nodeId: 'wsl-node' }, 'proj-b'),
      wslProjectNotMountedError('WSL Box'),
    );

    // PUT /api/settings/commander-failover allows WSL container harness
    const fakeOrchestrator = {
      reloadCommanderFailoverConfig() {},
    } as unknown as Orchestrator;
    const app = new Hono();
    app.route('/', createCommanderResilienceRoutes({ db, orchestrator: fakeOrchestrator }));
    const res = await app.request('/api/settings/commander-failover', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        fallbackChain: [{ harnessId: wslHarness.id, modelId: 'claude-sonnet-4-6' }],
      }),
    });
    assert.equal(res.status, 200);
  } finally {
    db.close();
  }
});
