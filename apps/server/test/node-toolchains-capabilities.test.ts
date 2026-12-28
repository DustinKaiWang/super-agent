import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { NodeMetrics, NodeSpecs } from '@super-agent/protocol';
import { SuperAgentDb } from '../src/db.ts';
import { Orchestrator } from '../src/orchestrator.ts';

const BASE_SPECS: NodeSpecs = {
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

function makeOrchestrator(db: SuperAgentDb): Orchestrator {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-node-toolchains-'));
  return new Orchestrator({
    db,
    harnessesRoot: path.join(root, 'harnesses'),
    uploadsDir: path.join(root, 'uploads'),
    worktreesRoot: path.join(root, 'worktrees'),
    apiBaseUrl: 'http://127.0.0.1:1',
    broadcast: () => {},
  });
}

test('capabilities snapshot exposes node toolchains with null fallback for legacy nodes', () => {
  const db = new SuperAgentDb(':memory:');
  db.upsertNode({
    id: 'node-toolchains',
    name: 'node-toolchains',
    status: 'online',
    specs: { ...BASE_SPECS, toolchains: { python: '3.12.3', uv: '0.6.1' } },
    metrics: METRICS,
  });
  db.upsertNode({
    id: 'node-empty-toolchains',
    name: 'node-empty-toolchains',
    status: 'online',
    specs: { ...BASE_SPECS, toolchains: {} },
    metrics: METRICS,
  });
  db.upsertNode({
    id: 'node-legacy',
    name: 'node-legacy',
    status: 'online',
    specs: BASE_SPECS,
    metrics: METRICS,
  });

  const snapshot = makeOrchestrator(db).getCapabilitiesSnapshot('proj-x') as unknown as {
    nodes: Array<{ id: string; toolchains: NodeSpecs['toolchains'] | null }>;
  };
  const nodes = new Map(snapshot.nodes.map((node) => [node.id, node]));

  assert.deepEqual(nodes.get('node-toolchains')?.toolchains, {
    python: '3.12.3',
    uv: '0.6.1',
  });
  assert.deepEqual(nodes.get('node-empty-toolchains')?.toolchains, {});
  assert.equal(nodes.get('node-legacy')?.toolchains, null);
  db.close();
});
