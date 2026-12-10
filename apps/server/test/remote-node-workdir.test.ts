import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { NodeMetrics, NodeSpecs } from '@super-agent/protocol';
import { SuperAgentDb } from '../src/db.ts';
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

function makeOrchestrator(db: SuperAgentDb): Orchestrator {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-remote-workdir-'));
  return new Orchestrator({
    db,
    harnessesRoot: path.join(root, 'harnesses'),
    uploadsDir: path.join(root, 'uploads'),
    worktreesRoot: path.join(root, 'worktrees'),
    apiBaseUrl: 'http://127.0.0.1:1',
    broadcast: () => {},
  });
}

async function startInfoServer(info: Record<string, unknown>): Promise<{
  server: http.Server;
  endpoint: string;
  authHeaders: Array<string | undefined>;
}> {
  const authHeaders: Array<string | undefined> = [];
  const server = http.createServer((req, res) => {
    authHeaders.push(req.headers.authorization);
    if (req.url === '/api/info') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(info));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('测试服务器未能监听端口');
  }
  return { server, endpoint: `http://127.0.0.1:${address.port}`, authHeaders };
}

test('免 Token 添加远程节点：无 Authorization 头并可持久化 workDir', async () => {
  const db = new SuperAgentDb(':memory:');
  const orchestrator = makeOrchestrator(db);
  const remoteWorkDir = 'C:\\Temp\\super-agent-node\\proj_demo';
  const info = {
    nodeId: 'remote-1',
    name: 'Remote One',
    workDir: remoteWorkDir,
    specs: SPECS,
    metrics: METRICS,
    harnesses: ['claude-code'],
    activeTasks: 0,
  };
  const { server, endpoint, authHeaders } = await startInfoServer(info);
  try {
    const node = await orchestrator.addRemoteNode({ endpoint, name: '自定义节点' });
    assert.equal(node.id, 'remote-1');
    assert.equal(node.kind, 'remote');
    assert.equal(node.name, '自定义节点');
    assert.equal((node as { workDir?: string | null }).workDir, remoteWorkDir);

    // Tokenless request must not carry an Authorization header.
    assert.ok(authHeaders.length >= 1);
    assert.ok(authHeaders.every((h) => h === undefined));

    const listed = db.listNodes().find((n) => n.id === 'remote-1');
    assert.ok(listed);
    assert.equal((listed as { workDir?: string | null }).workDir, remoteWorkDir);
    assert.equal(db.getNodeConnection('remote-1')?.authToken, '');
  } finally {
    orchestrator.dispose();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('旧库自动补 work_dir 列，心跳未上报时保留已持久化的 workDir', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-legacy-db-'));
  const dbPath = path.join(dir, 'legacy.db');

  // Simulate a database created before the work_dir column existed.
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    CREATE TABLE nodes (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'online',
      enabled INTEGER NOT NULL DEFAULT 1,
      max_concurrency INTEGER NOT NULL DEFAULT 3,
      note TEXT NOT NULL DEFAULT '',
      specs_json TEXT NOT NULL,
      metrics_json TEXT NOT NULL,
      last_heartbeat_at TEXT NOT NULL
    );
  `);
  legacy.close();

  const db = new SuperAgentDb(dbPath);
  db.upsertNode({ id: 'n1', name: 'n1', status: 'online', specs: SPECS, metrics: METRICS });
  assert.equal(db.getNode('n1')?.workDir, null);

  db.upsertNode({
    id: 'n1',
    name: 'n1',
    status: 'online',
    specs: SPECS,
    metrics: METRICS,
    workDir: '/srv/super-agent-node/n1',
  });
  assert.equal(db.getNode('n1')?.workDir, '/srv/super-agent-node/n1');

  // A heartbeat that omits workDir must not wipe the previously reported path.
  db.upsertNode({ id: 'n1', name: 'n1', status: 'online', specs: SPECS, metrics: METRICS });
  assert.equal(db.getNode('n1')?.workDir, '/srv/super-agent-node/n1');
});
