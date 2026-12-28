import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { NodeMetrics, NodeSpecs } from '@super-agent/protocol';
import { SuperAgentDb } from '../src/db.ts';
import { Orchestrator } from '../src/orchestrator.ts';

const SPECS: NodeSpecs = {
  os: 'linux',
  arch: 'x64',
  runtime: 'docker',
  cpuCores: 8,
  cpuLabel: 'Test CPU',
  ramTotalGb: 16,
  diskTotalGb: 128,
  cgroupLimited: true,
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

/** Heartbeat refresh: remote node reports its container NODE_NAME. */
function heartbeatReportedName(db: SuperAgentDb, nodeId: string, reportedName: string): void {
  db.upsertNode({
    id: nodeId,
    name: reportedName,
    kind: 'remote',
    status: 'online',
    specs: SPECS,
    metrics: METRICS,
  });
}

test('自定义节点名称在远端心跳上报旧名称后仍保持不变', () => {
  const db = new SuperAgentDb(':memory:');
  db.upsertNode({
    id: 'remote-custom',
    name: '我的远程节点',
    nameCustom: true,
    kind: 'remote',
    endpoint: 'http://192.168.1.50:28731',
    status: 'online',
    specs: SPECS,
    metrics: METRICS,
  });
  assert.equal(db.getNode('remote-custom')?.name, '我的远程节点');

  // Heartbeats keep reporting the remote default name; several refreshes must
  // not overwrite the user's custom name.
  heartbeatReportedName(db, 'remote-custom', 'linux-docker-node');
  assert.equal(db.getNode('remote-custom')?.name, '我的远程节点');
  heartbeatReportedName(db, 'remote-custom', 'linux-docker-node');
  assert.equal(db.getNode('remote-custom')?.name, '我的远程节点');

  // Editing only the note / toggle must not clear the custom name either.
  db.updateNodeConfig('remote-custom', { note: '局域网 GPU 机', enabled: false });
  heartbeatReportedName(db, 'remote-custom', 'linux-docker-node');
  assert.equal(db.getNode('remote-custom')?.name, '我的远程节点');
  assert.equal(db.getNode('remote-custom')?.note, '局域网 GPU 机');
});

test('编辑保存新名称后心跳上报旧名称不会还原', () => {
  const db = new SuperAgentDb(':memory:');
  db.upsertNode({
    id: 'remote-edit',
    name: 'linux-docker-node',
    kind: 'remote',
    endpoint: 'http://192.168.1.51:28731',
    status: 'online',
    specs: SPECS,
    metrics: METRICS,
  });
  assert.equal(db.getNode('remote-edit')?.name, 'linux-docker-node');

  const updated = db.updateNodeConfig('remote-edit', { name: 'Dev Box' });
  assert.equal(updated?.name, 'Dev Box');

  heartbeatReportedName(db, 'remote-edit', 'linux-docker-node');
  assert.equal(db.getNode('remote-edit')?.name, 'Dev Box');
});

test('清空自定义名称后重新采用远端上报的默认名称', () => {
  const db = new SuperAgentDb(':memory:');
  db.upsertNode({
    id: 'remote-clear',
    name: '自定义名称',
    nameCustom: true,
    kind: 'remote',
    endpoint: 'http://192.168.1.52:28731',
    status: 'online',
    specs: SPECS,
    metrics: METRICS,
  });

  db.updateNodeConfig('remote-clear', { name: '' });
  heartbeatReportedName(db, 'remote-clear', 'linux-docker-node');
  assert.equal(db.getNode('remote-clear')?.name, 'linux-docker-node');

  // After clearing, a later heartbeat with a new remote default name is adopted.
  heartbeatReportedName(db, 'remote-clear', 'renamed-container-node');
  assert.equal(db.getNode('remote-clear')?.name, 'renamed-container-node');
});

async function startInfoServer(info: Record<string, unknown>): Promise<{
  server: http.Server;
  endpoint: string;
}> {
  const server = http.createServer((req, res) => {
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
  return { server, endpoint: `http://127.0.0.1:${address.port}` };
}

test('接入远端节点时填写的自定义名称在后续心跳中保持生效', async () => {
  const db = new SuperAgentDb(':memory:');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-remote-rename-'));
  const orchestrator = new Orchestrator({
    db,
    harnessesRoot: path.join(root, 'harnesses'),
    uploadsDir: path.join(root, 'uploads'),
    worktreesRoot: path.join(root, 'worktrees'),
    apiBaseUrl: 'http://127.0.0.1:1',
    broadcast: () => {},
  });
  const info = {
    nodeId: 'remote-add',
    name: 'linux-docker-node',
    specs: SPECS,
    metrics: METRICS,
    harnesses: ['claude-code'],
    activeTasks: 0,
  };
  const { server, endpoint } = await startInfoServer(info);
  try {
    const added = await orchestrator.addRemoteNode({ endpoint, name: '自建 Linux 节点' });
    assert.equal(added.name, '自建 Linux 节点');

    heartbeatReportedName(db, 'remote-add', 'linux-docker-node');
    assert.equal(db.getNode('remote-add')?.name, '自建 Linux 节点');
  } finally {
    orchestrator.dispose();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
