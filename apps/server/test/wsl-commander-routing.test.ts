import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  getWslContainerProjectMountPath,
  type NodeMetrics,
  type NodeSpecs,
} from '@super-agent/protocol';
import { SuperAgentDb } from '../src/db.ts';
import { Orchestrator } from '../src/orchestrator.ts';
import { scoreRoutes } from '../src/router.ts';
import { wslProjectNotMountedError } from '../src/role-node-guard.ts';
import { resolveOperatorPoolRoutes } from '../src/routes/operator-pool.ts';

const SPECS: NodeSpecs = {
  os: 'linux',
  arch: 'x64',
  runtime: 'docker',
  cpuCores: 4,
  cpuLabel: 'Test CPU',
  ramTotalGb: 8,
  diskTotalGb: 64,
  cgroupLimited: true,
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

function setupFixture(opts: { mountedProjectIds: string[]; dynamicControlUrl?: string | null }) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-wsl-p2-'));
  const repoDir = path.join(tmpDir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });

  const db = new SuperAgentDb(':memory:');
  const project = db.createProject({
    name: 'WSL Project',
    repoPath: repoDir,
    defaultBranch: 'main',
  });

  db.upsertNode({
    id: 'local-host',
    name: 'Local Host',
    kind: 'local',
    status: 'online',
    specs: { ...SPECS, runtime: 'host', cgroupLimited: false },
    metrics: METRICS,
  });
  db.upsertNode({
    id: 'wsl-node',
    name: 'WSL Dev',
    kind: 'remote',
    status: 'online',
    specs: SPECS,
    metrics: METRICS,
    endpoint: 'ws://127.0.0.1:4399',
  });
  db.upsertWslManagedContainer({
    nodeId: 'wsl-node',
    name: 'WSL Dev',
    wslDistro: 'Ubuntu',
    containerName: 'sa-wsl-dev',
    containerId: 'cid-1',
    imageTag: 'super-agent-node:test',
    clis: ['claude-code'],
    mountedProjectIds: opts.mountedProjectIds,
    port: 4399,
    endpoint: 'ws://127.0.0.1:4399',
    recreateCount: 0,
    createdAt: new Date('2026-01-01T00:00:00.000Z').toISOString(),
    updatedAt: new Date('2026-01-01T00:00:00.000Z').toISOString(),
    lastRecreatedAt: null,
  });

  const localHarness = db.createHarness({
    adapterId: 'claude-code',
    name: 'Claude Local',
    mode: 'cli',
    nodeId: 'local-host',
  });
  const wslHarness = db.createHarness({
    adapterId: 'claude-code',
    name: 'Claude WSL',
    mode: 'cli',
    nodeId: 'wsl-node',
  });
  const probedModels = [
    { id: 'claude-sonnet-4-6', name: 'Sonnet 4.6', source: 'manual' as const },
  ];
  db.recordNodeHarnessProbe({
    nodeId: 'local-host',
    harnessId: 'claude-code',
    version: '1.0.0',
    models: probedModels,
  });
  db.recordNodeHarnessProbe({
    nodeId: 'wsl-node',
    harnessId: 'claude-code',
    version: '1.0.0',
    models: probedModels,
  });
  db.recordNodeHarnessProbe({
    nodeId: 'local-host',
    harnessId: localHarness.id,
    version: '1.0.0',
    models: probedModels,
  });
  db.recordNodeHarnessProbe({
    nodeId: 'wsl-node',
    harnessId: wslHarness.id,
    version: '1.0.0',
    models: probedModels,
  });

  const orchestrator = new Orchestrator({
    db,
    harnessesRoot: path.join(tmpDir, 'harnesses'),
    uploadsDir: path.join(tmpDir, 'uploads'),
    worktreesRoot: path.join(tmpDir, 'worktrees'),
    apiBaseUrl: 'http://127.0.0.1:4311',
    broadcast: () => {},
    resolveRemoteControlUrl: async () => opts.dynamicControlUrl ?? null,
  });

  return {
    tmpDir,
    repoDir,
    db,
    project,
    localHarness,
    wslHarness,
    orchestrator,
    cleanup() {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

test('scoreRoutes filters unmounted WSL nodes and keeps mounted ones', () => {
  const routesUnmounted = scoreRoutes(
    [
      {
        id: 'wsl-1',
        enabled: true,
        status: 'online',
        availableHarnesses: ['claude-code'],
        isLocalWsl: true,
        mountedProjectIds: ['proj-other'],
      },
      {
        id: 'local-1',
        enabled: true,
        status: 'online',
        availableHarnesses: ['claude-code'],
      },
    ],
    [
      {
        id: 'h-wsl',
        adapterId: 'claude-code',
        boundNodeId: 'wsl-1',
        models: [{ id: 'm1', enabled: true }],
      },
      {
        id: 'h-local',
        adapterId: 'claude-code',
        boundNodeId: 'local-1',
        models: [{ id: 'm1', enabled: true }],
      },
    ],
    {},
    null,
    { projectId: 'proj-target' },
  );
  assert.deepEqual(routesUnmounted.map((r) => r.nodeId), ['local-1']);

  // Missing projectId also filters out WSL nodes
  const routesNoProject = scoreRoutes(
    [
      {
        id: 'wsl-1',
        enabled: true,
        status: 'online',
        availableHarnesses: ['claude-code'],
        isLocalWsl: true,
        mountedProjectIds: ['proj-target'],
      },
    ],
    [
      {
        id: 'h-wsl',
        adapterId: 'claude-code',
        boundNodeId: 'wsl-1',
        models: [{ id: 'm1', enabled: true }],
      },
    ],
    {},
  );
  assert.equal(routesNoProject.length, 0);

  // Mounted project includes the WSL node
  const routesMounted = scoreRoutes(
    [
      {
        id: 'wsl-1',
        enabled: true,
        status: 'online',
        availableHarnesses: ['claude-code'],
        isLocalWsl: true,
        mountedProjectIds: ['proj-target'],
      },
    ],
    [
      {
        id: 'h-wsl',
        adapterId: 'claude-code',
        boundNodeId: 'wsl-1',
        models: [{ id: 'm1', enabled: true }],
      },
    ],
    {},
    null,
    { projectId: 'proj-target' },
  );
  assert.deepEqual(routesMounted.map((r) => r.nodeId), ['wsl-1']);
});

test('unmounted WSL node is hidden from capabilities/router and rejected by dispatch/manual operator/Commander', async () => {
  const fx = setupFixture({ mountedProjectIds: ['other-proj'] });
  try {
    const snap = fx.orchestrator.getCapabilitiesSnapshot(fx.project.id);
    assert.equal(snap.nodes.some((n) => n.id === 'wsl-node'), false);
    assert.equal(snap.harnesses.some((h) => h.id === fx.wslHarness.id), false);
    assert.equal(
      snap.harnesses.some((h) => h.availableOnNodes.includes('wsl-node')),
      false,
    );
    assert.equal(snap.recommendedRoutes.some((r) => r.nodeId === 'wsl-node'), false);

    // Operator pool routes expose WSL mount metadata for frontend filtering
    const poolRoutes = resolveOperatorPoolRoutes(fx.db);
    const wslPoolRoute = poolRoutes.find((r) => r.harnessId === fx.wslHarness.id);
    assert.equal(wslPoolRoute?.isLocalWsl, true);
    assert.deepEqual(wslPoolRoute?.mountedProjectIds, ['other-proj']);

    // Manual operator creation rejected
    await assert.rejects(
      () =>
        fx.orchestrator.createManualOperator({
          projectId: fx.project.id,
          nodeId: 'wsl-node',
          harnessId: fx.wslHarness.id,
          modelId: 'claude-sonnet-4-6',
        }),
      (err: unknown) =>
        err instanceof Error && err.message === wslProjectNotMountedError('WSL Dev'),
    );

    // Commander dispatch_operator rejected (explicit nodeId and bound harnessId)
    await assert.rejects(
      () =>
        fx.orchestrator.dispatchOperatorFromCommander({
          projectId: fx.project.id,
          commanderSessionId: 'cmd-test',
          title: 'Test',
          prompt: 'hi',
          nodeId: 'wsl-node',
          harnessId: fx.wslHarness.id,
          modelId: 'claude-sonnet-4-6',
        }),
      (err: unknown) =>
        err instanceof Error && err.message === wslProjectNotMountedError('WSL Dev'),
    );

    // Commander bound to unmounted WSL harness: createCommanderSession & sendUserMessage throw
    fx.db.setProjectCommanderEngine(
      fx.project.id,
      fx.wslHarness.id,
      'claude-sonnet-4-6',
    );
    assert.throws(
      () => fx.orchestrator.createCommanderSession(fx.project.id),
      (err: unknown) =>
        err instanceof Error && err.message === wslProjectNotMountedError('WSL Dev'),
    );

    const existingCmd = fx.db.createSession({
      projectId: fx.project.id,
      role: 'commander',
      title: 'Existing',
      nodeId: 'wsl-node',
      harnessId: fx.wslHarness.id,
      modelId: 'claude-sonnet-4-6',
      branch: 'main',
      baseBranch: 'main',
      worktreePath: fx.repoDir,
      permissionLevel: 'workspace-auto',
      status: 'idle',
    });
    await assert.rejects(
      () => fx.orchestrator.sendUserMessage(existingCmd.id, 'hello'),
      (err: unknown) =>
        err instanceof Error && err.message === wslProjectNotMountedError('WSL Dev'),
    );
  } finally {
    fx.cleanup();
  }
});

test('mounted WSL Commander skips workspace sync, uses /projects/<safeId>, and rewrites MCP controlUrl + NO_PROXY', async () => {
  const dynamicUrl = 'http://172.21.144.1:4311';
  const fx = setupFixture({ mountedProjectIds: [], dynamicControlUrl: dynamicUrl });
  try {
    // Mount this project onto the WSL node
    fx.db.upsertWslManagedContainer({
      nodeId: 'wsl-node',
      name: 'WSL Dev',
      wslDistro: 'Ubuntu',
      containerName: 'sa-wsl-dev',
      containerId: 'cid-1',
      imageTag: 'super-agent-node:test',
      clis: ['claude-code'],
      mountedProjectIds: [fx.project.id],
      port: 4399,
      endpoint: 'ws://127.0.0.1:4399',
      recreateCount: 0,
      createdAt: new Date('2026-01-01T00:00:00.000Z').toISOString(),
      updatedAt: new Date('2026-01-01T00:00:00.000Z').toISOString(),
      lastRecreatedAt: null,
    });

    // Capabilities snapshot now includes the mounted WSL node
    const snap = fx.orchestrator.getCapabilitiesSnapshot(fx.project.id);
    assert.equal(snap.nodes.some((n) => n.id === 'wsl-node'), true);
    assert.equal(snap.recommendedRoutes.some((r) => r.nodeId === 'wsl-node'), true);

    fx.db.setProjectCommanderEngine(
      fx.project.id,
      fx.wslHarness.id,
      'claude-sonnet-4-6',
    );
    const cmd = fx.orchestrator.createCommanderSession(fx.project.id);

    // Capture sendRunTurn payload and assert fetch (syncWorkspaceToRemote) is never called
    let sentPayload: Record<string, unknown> | null = null;
    const remoteNodes = (fx.orchestrator as unknown as {
      remoteNodes: { sendRunTurn: (nodeId: string, payload: Record<string, unknown>) => void };
    }).remoteNodes;
    remoteNodes.sendRunTurn = (_nodeId, payload) => {
      sentPayload = payload;
    };

    const originalFetch = globalThis.fetch;
    let fetchCalled = false;
    globalThis.fetch = async () => {
      fetchCalled = true;
      throw new Error('syncWorkspaceToRemote should not be called for mounted WSL Commander');
    };

    try {
      await fx.orchestrator.sendUserMessage(cmd.id, 'inspect project');
    } finally {
      globalThis.fetch = originalFetch;
    }

    assert.equal(fetchCalled, false);
    assert.ok(sentPayload);
    const expectedMountPath = getWslContainerProjectMountPath(fx.project.id);
    assert.equal(sentPayload!.cwd, expectedMountPath);
    assert.equal(sentPayload!.controlUrl, dynamicUrl);
    const mcpServers = sentPayload!.mcpServers as Record<
      string,
      { env?: Record<string, string> }
    >;
    assert.equal(mcpServers.super_agent?.env?.SUPER_AGENT_API_URL, dynamicUrl);
    assert.ok(mcpServers.super_agent?.env?.NO_PROXY?.includes('172.21.144.1'));
    assert.ok(mcpServers.super_agent?.env?.no_proxy?.includes('172.21.144.1'));
  } finally {
    fx.cleanup();
  }
});
