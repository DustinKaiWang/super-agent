import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { HarnessEngine, NodeMetrics, NodeSpecs, RemoteModelOption } from '@super-agent/protocol';
import { SuperAgentDb } from '../src/db.ts';
import {
  createEngineRoutes,
  type EngineProbeCliRequest,
  type EngineProbeCliResult,
} from '../src/engine-routes.ts';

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
    id: 'antigravity',
    name: 'Antigravity',
    description: 'CLI-only engine',
    defaultMode: 'cli',
    supportedModes: ['cli'],
    defaultBaseUrl: 'https://generativelanguage.googleapis.com',
    supports1m: false,
    cliBinaryHint: 'agy',
    supportsCompact: false,
    compactUnsupportedReason: null,
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    description: 'DeepSeek SDK-only engine',
    defaultMode: 'sdk',
    supportedModes: ['sdk'],
    defaultBaseUrl: 'https://api.deepseek.com',
    supports1m: false,
    cliBinaryHint: '',
    supportsCompact: false,
    compactUnsupportedReason: null,
  },
];

function addNode(db: SuperAgentDb, id: string, kind: 'local' | 'remote' = 'local'): void {
  db.upsertNode({ id, name: id, kind, status: 'online', specs: SPECS, metrics: METRICS });
}

const DEFAULT_MODELS: RemoteModelOption[] = [{ id: 'm1', name: 'Model 1', owner: 'claude-code' }];

function defaultProbeResult(input: EngineProbeCliRequest): EngineProbeCliResult {
  return {
    ok: true,
    available: true,
    cliPath: input.cliPath || '/usr/bin/claude',
    version: '1.2.3',
    models: input.discoverModels ? DEFAULT_MODELS.map((m) => ({ ...m, owner: input.adapterId })) : [],
    error: null,
  };
}

function makeApp(
  db: SuperAgentDb,
  opts: {
    probeCli?: (input: EngineProbeCliRequest) => Promise<EngineProbeCliResult>;
    onMutated?: () => void;
    engines?: HarnessEngine[];
  } = {},
) {
  const calls: EngineProbeCliRequest[] = [];
  const impl = opts.probeCli ?? (async (input) => defaultProbeResult(input));
  const app = createEngineRoutes({
    db,
    engines: opts.engines ?? ENGINES,
    getHydratedHarness: (id) => db.listHarnesses().find((h) => h.id === id) ?? null,
    listCredentials: () => db.getCredentialStore().listCredentials(),
    onMutated: opts.onMutated,
    probeCli: async (input) => {
      calls.push(input);
      return impl(input);
    },
  });
  return { app, calls };
}

function postJson(app: ReturnType<typeof createEngineRoutes>, path: string, body: unknown) {
  return app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('POST /api/engines/ensure creates an SDK harness once, reuses it, and notifies on mutation', async () => {
  const db = new SuperAgentDb(':memory:');
  addNode(db, 'node-a');
  let mutated = 0;
  const { app } = makeApp(db, { onMutated: () => { mutated += 1; } });

  const firstRes = await postJson(app, '/api/engines/ensure', {
    adapterId: 'claude-code',
    mode: 'sdk',
  });
  assert.equal(firstRes.status, 200);
  const first = (await firstRes.json()) as {
    harnessId: string;
    harness: { id: string; adapterId: string; mode: string; nodeId: string };
    created: boolean;
  };
  assert.equal(first.created, true);
  assert.equal(first.harnessId, first.harness.id);
  assert.equal(first.harness.adapterId, 'claude-code');
  assert.equal(first.harness.mode, 'sdk');
  assert.equal(first.harness.nodeId, 'node-a');
  assert.equal(mutated, 1);

  const secondRes = await postJson(app, '/api/engines/ensure', {
    adapterId: 'claude-code',
    mode: 'sdk',
  });
  assert.equal(secondRes.status, 200);
  const second = (await secondRes.json()) as { harnessId: string; created: boolean };
  assert.equal(second.created, false);
  assert.equal(second.harnessId, first.harnessId);
  assert.equal(mutated, 1);
  assert.equal(db.listHarnesses().length, 1);
  db.close();
});

test('POST /api/engines/ensure creates a CLI harness and updates cliPath in place', async () => {
  const db = new SuperAgentDb(':memory:');
  addNode(db, 'node-a');
  let mutated = 0;
  const { app } = makeApp(db, { onMutated: () => { mutated += 1; } });

  const firstRes = await postJson(app, '/api/engines/ensure', {
    adapterId: 'antigravity',
    mode: 'cli',
    cliPath: '/usr/local/bin/agy',
  });
  assert.equal(firstRes.status, 200);
  const first = (await firstRes.json()) as {
    harnessId: string;
    harness: { mode: string; cliPath: string | null; nodeId: string };
    created: boolean;
  };
  assert.equal(first.created, true);
  assert.equal(first.harness.mode, 'cli');
  assert.equal(first.harness.cliPath, '/usr/local/bin/agy');
  assert.equal(first.harness.nodeId, 'node-a');
  assert.equal(mutated, 1);

  const secondRes = await postJson(app, '/api/engines/ensure', {
    adapterId: 'antigravity',
    mode: 'cli',
    cliPath: '/opt/agy/bin/agy',
  });
  assert.equal(secondRes.status, 200);
  const second = (await secondRes.json()) as {
    harnessId: string;
    harness: { cliPath: string | null };
    created: boolean;
  };
  assert.equal(second.created, false);
  assert.equal(second.harnessId, first.harnessId);
  assert.equal(second.harness.cliPath, '/opt/agy/bin/agy');
  assert.equal(mutated, 1);
  assert.equal(db.listHarnesses().length, 1);
  db.close();
});

test('POST /api/engines/ensure rejects unsupported modes, unknown nodes, unknown adapters, and invalid bodies', async () => {
  const db = new SuperAgentDb(':memory:');
  addNode(db, 'node-a');
  const { app } = makeApp(db);

  const unsupportedRes = await postJson(app, '/api/engines/ensure', {
    adapterId: 'deepseek',
    mode: 'cli',
  });
  assert.equal(unsupportedRes.status, 400);
  const unsupported = (await unsupportedRes.json()) as { error: string; code: string };
  assert.equal(unsupported.code, 'unsupported_mode');
  assert.equal(typeof unsupported.error, 'string');

  const missingNodeRes = await postJson(app, '/api/engines/ensure', {
    adapterId: 'claude-code',
    mode: 'sdk',
    nodeId: 'missing-node',
  });
  assert.equal(missingNodeRes.status, 404);
  const missingNode = (await missingNodeRes.json()) as { error: string; code: string };
  assert.equal(missingNode.code, 'node_not_found');

  const unknownAdapterRes = await postJson(app, '/api/engines/ensure', {
    adapterId: 'no-such-engine',
    mode: 'sdk',
  });
  assert.equal(unknownAdapterRes.status, 400);
  const unknownAdapter = (await unknownAdapterRes.json()) as { error: string; code: string };
  assert.equal(unknownAdapter.code, 'unknown_adapter');

  const invalidRes = await postJson(app, '/api/engines/ensure', {
    adapterId: 'claude-code',
    mode: 'bogus',
  });
  assert.equal(invalidRes.status, 400);
  const invalid = (await invalidRes.json()) as { error: string };
  assert.equal(typeof invalid.error, 'string');
  db.close();
});

test('POST /api/engines/probe-cli rejects SDK-only adapters without invoking the probe', async () => {
  const db = new SuperAgentDb(':memory:');
  addNode(db, 'local-1');
  const { app, calls } = makeApp(db);

  const res = await postJson(app, '/api/engines/probe-cli', { adapterId: 'deepseek' });
  assert.equal(res.status, 400);
  const body = (await res.json()) as { error: string; code: string };
  assert.equal(body.code, 'unsupported_mode');
  assert.equal(typeof body.error, 'string');
  assert.equal(calls.length, 0);
  db.close();
});

test('POST /api/engines/probe-cli defaults to the local node, trims cliPath, and returns the unified shape', async () => {
  const db = new SuperAgentDb(':memory:');
  addNode(db, 'remote-1', 'remote');
  addNode(db, 'local-1', 'local');
  const { app, calls } = makeApp(db);

  const res = await postJson(app, '/api/engines/probe-cli', {
    adapterId: 'claude-code',
    cliPath: '  /opt/claude  ',
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    ok: boolean;
    adapterId: string;
    nodeId: string;
    available: boolean;
    cliPath: string;
    version: string | null;
    models: RemoteModelOption[];
    error: string | null;
  };
  assert.deepEqual(body, {
    ok: true,
    adapterId: 'claude-code',
    nodeId: 'local-1',
    available: true,
    cliPath: '/opt/claude',
    version: '1.2.3',
    models: [{ id: 'm1', name: 'Model 1', owner: 'claude-code' }],
    error: null,
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    adapterId: 'claude-code',
    nodeId: 'local-1',
    cliPath: '/opt/claude',
    discoverModels: true,
  });
  db.close();
});

test('POST /api/engines/probe-cli honors explicit nodeId and discoverModels=false', async () => {
  const db = new SuperAgentDb(':memory:');
  addNode(db, 'local-1', 'local');
  addNode(db, 'remote-1', 'remote');
  const { app, calls } = makeApp(db);

  const res = await postJson(app, '/api/engines/probe-cli', {
    adapterId: 'antigravity',
    nodeId: 'remote-1',
    discoverModels: false,
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    ok: boolean;
    adapterId: string;
    nodeId: string;
    available: boolean;
    cliPath: string;
    version: string | null;
    models: RemoteModelOption[];
    error: string | null;
  };
  assert.deepEqual(body, {
    ok: true,
    adapterId: 'antigravity',
    nodeId: 'remote-1',
    available: true,
    cliPath: '/usr/bin/claude',
    version: '1.2.3',
    models: [],
    error: null,
  });
  assert.deepEqual(calls[0], {
    adapterId: 'antigravity',
    nodeId: 'remote-1',
    cliPath: '',
    discoverModels: false,
  });
  db.close();
});

test('POST /api/engines/probe-cli returns 404 for an unknown explicit nodeId', async () => {
  const db = new SuperAgentDb(':memory:');
  addNode(db, 'local-1', 'local');
  const { app, calls } = makeApp(db);

  const res = await postJson(app, '/api/engines/probe-cli', {
    adapterId: 'claude-code',
    nodeId: 'missing-node',
  });
  assert.equal(res.status, 404);
  const body = (await res.json()) as { error: string; code: string };
  assert.equal(body.code, 'node_not_found');
  assert.equal(calls.length, 0);
  db.close();
});

test('POST /api/engines/probe-cli returns a unified failure payload when the probe fails or throws', async () => {
  const db = new SuperAgentDb(':memory:');
  addNode(db, 'local-1', 'local');
  const unavailableApp = makeApp(db, {
    probeCli: async () => ({
      ok: false,
      available: false,
      cliPath: '/missing/bin',
      version: null,
      models: [],
      error: 'CLI not found',
    }),
  }).app;

  const unavailableRes = await postJson(unavailableApp, '/api/engines/probe-cli', {
    adapterId: 'claude-code',
    cliPath: '/missing/bin',
  });
  assert.equal(unavailableRes.status, 200);
  assert.deepEqual(await unavailableRes.json(), {
    ok: false,
    adapterId: 'claude-code',
    nodeId: 'local-1',
    available: false,
    cliPath: '/missing/bin',
    version: null,
    models: [],
    error: 'CLI not found',
  });

  const throwingApp = makeApp(db, {
    probeCli: async () => {
      throw new Error('probe boom');
    },
  }).app;
  const throwingRes = await postJson(throwingApp, '/api/engines/probe-cli', {
    adapterId: 'claude-code',
  });
  assert.equal(throwingRes.status, 200);
  assert.deepEqual(await throwingRes.json(), {
    ok: false,
    adapterId: 'claude-code',
    nodeId: 'local-1',
    available: false,
    cliPath: '',
    version: null,
    models: [],
    error: 'probe boom',
  });
  db.close();
});
