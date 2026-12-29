import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { NodeMetrics, NodeSpecs, RoleRouteConfig } from '@super-agent/protocol';
import WebSocket from 'ws';
import { SuperAgentDb } from '../src/db.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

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

function seedDb(db: SuperAgentDb): {
  harnessA: string;
  harnessB: string;
  remoteHarness: string;
} {
  db.upsertNode({
    id: 'local-node',
    name: 'Local Node',
    kind: 'local',
    status: 'online',
    specs: SPECS,
    metrics: METRICS,
  });
  db.upsertNode({
    id: 'remote-node',
    name: 'Remote Node',
    kind: 'remote',
    status: 'online',
    specs: SPECS,
    metrics: METRICS,
  });
  const harnessA = db.createHarness({
    adapterId: 'claude-code',
    nodeId: 'local-node',
    name: 'Claude Local',
    mode: 'cli',
  }).id;
  const harnessB = db.createHarness({
    adapterId: 'codex',
    nodeId: 'local-node',
    name: 'Codex Local',
    mode: 'cli',
  }).id;
  const remoteHarness = db.createHarness({
    adapterId: 'pi',
    nodeId: 'remote-node',
    name: 'Pi Remote',
    mode: 'sdk',
  }).id;
  db.addCustomModel({ harnessId: harnessA, id: 'model-a', name: 'Model A', enabled: true });
  db.addCustomModel({ harnessId: harnessB, id: 'model-b', name: 'Model B', enabled: true });
  db.addCustomModel({ harnessId: remoteHarness, id: 'model-r', name: 'Model R', enabled: true });
  return { harnessA, harnessB, remoteHarness };
}

test('getCommanderDefaults derives allowedRoutes from defaultRoute and persists explicit pools', () => {
  const db = new SuperAgentDb(':memory:');
  try {
    const { harnessA, harnessB } = seedDb(db);
    const initial = db.getCommanderDefaults();
    assert.equal(initial.defaultRoute.harnessId, harnessA);
    assert.equal(initial.defaultRoute.modelId, 'model-a');
    // Unset key -> derived single-entry pool.
    assert.deepEqual(initial.allowedRoutes, [initial.defaultRoute]);

    const routeA: RoleRouteConfig = {
      credentialId: null,
      harnessId: harnessA,
      modelId: 'model-a',
    };
    const routeB: RoleRouteConfig = {
      credentialId: null,
      harnessId: harnessB,
      modelId: 'model-b',
    };

    // Explicit pool is deduped on save.
    const saved = db.setCommanderDefaults({
      defaultRoute: routeA,
      allowedRoutes: [routeA, routeB, { ...routeB, credentialId: null }],
    });
    assert.deepEqual(saved.allowedRoutes, [routeA, routeB]);
    assert.deepEqual(
      JSON.parse(db.getSetting('commander_allowed_routes')) as RoleRouteConfig[],
      [routeA, routeB],
    );

    // Updating only defaultRoute keeps it inside an existing non-empty pool.
    const moved = db.setCommanderDefaults({ defaultRoute: routeB });
    assert.deepEqual(moved.defaultRoute, routeB);
    assert.equal(
      moved.allowedRoutes.some((r) => r.harnessId === harnessB && r.modelId === 'model-b'),
      true,
    );
    // Adding a third default via harnessId/modelId also lands in the pool.
    const third = db.setCommanderDefaults({ harnessId: harnessA, modelId: 'model-a' });
    assert.equal(third.defaultRoute.harnessId, harnessA);
    assert.equal(third.allowedRoutes.length, 2);
  } finally {
    db.close();
  }
});

test('removing the active defaultRoute from allowedRoutes shifts default; explicit [] stays empty', () => {
  const db = new SuperAgentDb(':memory:');
  try {
    const { harnessA, harnessB } = seedDb(db);
    const routeA: RoleRouteConfig = {
      credentialId: null,
      harnessId: harnessA,
      modelId: 'model-a',
    };
    const routeB: RoleRouteConfig = {
      credentialId: null,
      harnessId: harnessB,
      modelId: 'model-b',
    };
    db.setCommanderDefaults({ defaultRoute: routeA, allowedRoutes: [routeA, routeB] });

    // Removing the active default without submitting a new default shifts to the first entry.
    const shifted = db.setCommanderDefaults({ allowedRoutes: [routeB] });
    assert.deepEqual(shifted.allowedRoutes, [routeB]);
    assert.deepEqual(shifted.defaultRoute, routeB);
    assert.equal(db.getSetting('commander_default_harness'), harnessB);
    assert.equal(db.getSetting('commander_default_model'), 'model-b');

    // An explicitly submitted default not present in the pool is kept in the pool.
    const combined = db.setCommanderDefaults({
      defaultRoute: routeA,
      allowedRoutes: [routeB],
    });
    assert.deepEqual(combined.defaultRoute, routeA);
    assert.deepEqual(combined.allowedRoutes, [routeB, routeA]);

    // Explicit empty pool persists as [] (no implicit default injected).
    const cleared = db.setCommanderDefaults({ allowedRoutes: [] });
    assert.deepEqual(cleared.allowedRoutes, []);
    assert.equal(db.getSetting('commander_allowed_routes'), '[]');
    // Moving the default afterwards must not resurrect a cleared pool.
    db.setCommanderDefaults({ defaultRoute: routeB });
    assert.deepEqual(db.getCommanderDefaults().allowedRoutes, []);
  } finally {
    db.close();
  }
});

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = address && typeof address === 'object' ? address.port : 0;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  await new Promise<void>((resolve) => {
    const force = setTimeout(() => child.kill('SIGKILL'), 3_000);
    child.once('exit', () => {
      clearTimeout(force);
      resolve();
    });
    child.kill('SIGTERM');
  });
}

async function waitForHealth(
  baseUrl: string,
  child: ChildProcess,
  getLogs: () => string,
): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (true) {
    if (child.exitCode !== null) {
      throw new Error(`server exited before becoming ready (${child.exitCode}):\n${getLogs()}`);
    }
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return;
    } catch {
      // Retry until listener is ready.
    }
    if (Date.now() >= deadline) throw new Error(`server did not become ready in time:\n${getLogs()}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function connectWs(
  baseUrl: string,
): Promise<{ ws: WebSocket; messages: Array<Record<string, unknown>> }> {
  const url = `${baseUrl.replace(/^http/, 'ws')}/ws`;
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const messages: Array<Record<string, unknown>> = [];
    ws.on('message', (data) => {
      try {
        messages.push(JSON.parse(String(data)) as Record<string, unknown>);
      } catch {
        // Ignore malformed frames.
      }
    });
    ws.once('open', () => resolve({ ws, messages }));
    ws.once('error', reject);
  });
}

async function waitForMessage(
  messages: Array<Record<string, unknown>>,
  predicate: (msg: Record<string, unknown>) => boolean,
  timeoutMs = 5_000,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = messages.find(predicate);
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error(`timed out waiting for WS message; got: ${JSON.stringify(messages)}`);
}

test('commander-config REST exposes allowedRoutes, rejects remote targets and broadcasts updates', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-allowed-routes-'));
  const dbPath = path.join(tempRoot, 'test.db');
  const seed = new SuperAgentDb(dbPath);
  const { harnessA, harnessB, remoteHarness } = seedDb(seed);
  seed.close();

  let child: ChildProcess | null = null;
  try {
    const port = await getFreePort();
    const serverDataDir = path.join(tempRoot, 'server-data');
    child = spawn(
      process.execPath,
      ['--import', 'tsx', path.join(REPO_ROOT, 'apps/server/src/index.ts')],
      {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          PORT: String(port),
          SUPER_AGENT_ENV: 'prod',
          SUPER_AGENT_DATA_DIR: serverDataDir,
          SUPER_AGENT_DB: dbPath,
          SUPER_AGENT_WORKTREES: path.join(serverDataDir, 'worktrees'),
          SUPER_AGENT_HARNESSES: path.join(REPO_ROOT, 'harnesses'),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let logs = '';
    child.stdout?.on('data', (chunk) => {
      logs += String(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      logs += String(chunk);
    });
    const baseUrl = `http://127.0.0.1:${port}`;
    await waitForHealth(baseUrl, child, () => logs);

    const getRes = await fetch(`${baseUrl}/api/commander-config`);
    assert.equal(getRes.status, 200);
    const getBody = (await getRes.json()) as {
      defaultRoute: RoleRouteConfig;
      allowedRoutes: RoleRouteConfig[];
    };
    assert.deepEqual(getBody.allowedRoutes, [getBody.defaultRoute]);

    const { ws, messages } = await connectWs(baseUrl);
    try {
      const routeA: RoleRouteConfig = {
        credentialId: null,
        harnessId: harnessA,
        modelId: 'model-a',
      };
      const routeB: RoleRouteConfig = {
        credentialId: null,
        harnessId: harnessB,
        modelId: 'model-b',
      };

      // Remote node harness in allowedRoutes -> 400 and nothing persisted.
      const remoteRes = await fetch(`${baseUrl}/api/commander-config`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          defaultRoute: routeA,
          allowedRoutes: [
            routeA,
            { credentialId: null, harnessId: remoteHarness, modelId: 'model-r' },
          ],
        }),
      });
      assert.equal(remoteRes.status, 400);

      // Local-only update persists and broadcasts commander_config.updated.
      const okRes = await fetch(`${baseUrl}/api/commander-config`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ defaultRoute: routeA, allowedRoutes: [routeA, routeB] }),
      });
      assert.equal(okRes.status, 200);
      const okBody = (await okRes.json()) as {
        defaultRoute: RoleRouteConfig;
        allowedRoutes: RoleRouteConfig[];
      };
      assert.deepEqual(okBody.defaultRoute, routeA);
      assert.deepEqual(okBody.allowedRoutes, [routeA, routeB]);

      await waitForMessage(messages, (m) => m.type === 'commander_config.updated');

      // GET reflects the persisted pool.
      const getAgain = await fetch(`${baseUrl}/api/commander-config`);
      const againBody = (await getAgain.json()) as { allowedRoutes: RoleRouteConfig[] };
      assert.deepEqual(againBody.allowedRoutes, [routeA, routeB]);
    } finally {
      ws.close();
    }
  } finally {
    if (child) await stopChild(child);
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
