import assert from 'node:assert/strict';
import fs from 'node:fs';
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

function addNode(
  db: SuperAgentDb,
  id: string,
  overrides: { status?: 'online' | 'offline'; maxConcurrency?: number } = {},
): void {
  db.upsertNode({
    id,
    name: id,
    status: overrides.status ?? 'online',
    specs: SPECS,
    metrics: METRICS,
    defaultMaxConcurrency: overrides.maxConcurrency ?? 3,
  });
}

function makeOrchestrator(db: SuperAgentDb): Orchestrator {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-orch-'));
  return new Orchestrator({
    db,
    harnessesRoot: path.join(root, 'harnesses'),
    uploadsDir: path.join(root, 'uploads'),
    worktreesRoot: path.join(root, 'worktrees'),
    apiBaseUrl: 'http://127.0.0.1:1',
    broadcast: () => {},
  });
}

test('bound node offline disables engine, coming online restores it', () => {
  const db = new SuperAgentDb(':memory:');
  addNode(db, 'node-a');
  const harness = db.createHarness({ adapterId: 'claude-code', nodeId: 'node-a', name: 'Claude' });

  db.setNodeStatus('node-a', 'offline');
  let cfg = db.listHarnesses().find((h) => h.id === harness.id)!;
  assert.equal(cfg.availability, 'unavailable');
  assert.equal(cfg.unavailableReason, '绑定节点离线');
  assert.deepEqual(cfg.availableNodes, []);
  assert.deepEqual(cfg.nodes, ['node-a']);

  db.setNodeStatus('node-a', 'online');
  cfg = db.listHarnesses().find((h) => h.id === harness.id)!;
  assert.equal(cfg.availability, 'available');
  assert.deepEqual(cfg.availableNodes, ['node-a']);
});

test('disabled node makes bound engine unavailable', () => {
  const db = new SuperAgentDb(':memory:');
  addNode(db, 'node-a');
  const harness = db.createHarness({ adapterId: 'claude-code', nodeId: 'node-a', name: 'Claude' });

  db.setNodeEnabled('node-a', false);
  const cfg = db.listHarnesses().find((h) => h.id === harness.id)!;
  assert.equal(cfg.availability, 'unavailable');
  assert.equal(cfg.unavailableReason, '绑定节点已停用');
  assert.deepEqual(cfg.availableNodes, []);
});

test('multi-node engine ignores offline nodes and stays available', () => {
  const db = new SuperAgentDb(':memory:');
  addNode(db, 'node-a');
  addNode(db, 'node-b', { status: 'offline' });
  const harness = db.createHarness({ adapterId: 'claude-code', name: 'Claude' });
  // Unbound harness derives candidates from probed node_harnesses rows.
  db.recordNodeHarnessProbe({ nodeId: 'node-a', harnessId: 'claude-code', version: '1', models: [] });
  db.recordNodeHarnessProbe({ nodeId: 'node-b', harnessId: 'claude-code', version: '1', models: [] });

  const cfg = db.listHarnesses().find((h) => h.id === harness.id)!;
  assert.equal(cfg.availability, 'available');
  assert.deepEqual(cfg.availableNodes, ['node-a']);
  assert.deepEqual(cfg.nodes.sort(), ['node-a', 'node-b']);
});

test('busy node does not cap availability (no per-node slot limit)', () => {
  const db = new SuperAgentDb(':memory:');
  addNode(db, 'node-a', { maxConcurrency: 1 });
  const harness = db.createHarness({ adapterId: 'claude-code', nodeId: 'node-a', name: 'Claude' });
  const project = db.createProject({ name: 'p', repoPath: '/tmp/p' });
  db.createSession({
    projectId: project.id,
    role: 'operator',
    title: 'busy',
    nodeId: 'node-a',
    harnessId: harness.id,
    modelId: 'claude-sonnet-4-6',
    branch: 'main',
    baseBranch: 'main',
    permissionLevel: 'workspace-auto',
    status: 'running',
  });

  const cfg = db.listHarnesses().find((h) => h.id === harness.id)!;
  assert.equal(cfg.availability, 'available');
  assert.equal(cfg.unavailableReason, undefined);
  assert.deepEqual(cfg.availableNodes, ['node-a']);
});

test('capabilities filter offline nodes and only expose enabled online nodes', () => {
  const db = new SuperAgentDb(':memory:');
  addNode(db, 'node-online');
  addNode(db, 'node-offline', { status: 'offline' });
  addNode(db, 'node-disabled');
  db.setNodeEnabled('node-disabled', false);

  const onlineHarness = db.createHarness({ adapterId: 'claude-code', nodeId: 'node-online', name: 'Online' });
  const offlineHarness = db.createHarness({ adapterId: 'codex', nodeId: 'node-offline', name: 'Offline' });
  const orchestrator = makeOrchestrator(db);

  const snapshot = orchestrator.getCapabilitiesSnapshot('proj-x', { includeOffline: false }) as {
    nodes: Array<{ id: string; enabled: boolean; status: string }>;
    harnesses: Array<{
      id: string;
      availability: string;
      unavailableReason: string | null;
      availableOnNodes: string[];
    }>;
  };

  const nodeIds = snapshot.nodes.map((n) => n.id);
  assert.ok(!nodeIds.includes('node-offline'), 'offline node must be filtered out');
  assert.ok(nodeIds.includes('node-online'));
  const disabled = snapshot.nodes.find((n) => n.id === 'node-disabled');
  assert.ok(disabled, 'disabled but online node is still listed');
  assert.equal(disabled?.enabled, false);

  const onlineCfg = snapshot.harnesses.find((h) => h.id === onlineHarness.id)!;
  assert.equal(onlineCfg.availability, 'available');
  assert.deepEqual(onlineCfg.availableOnNodes, ['node-online']);

  const offlineCfg = snapshot.harnesses.find((h) => h.id === offlineHarness.id)!;
  assert.equal(offlineCfg.availability, 'unavailable');
  assert.equal(offlineCfg.unavailableReason, '绑定节点离线');
  assert.deepEqual(offlineCfg.availableOnNodes, []);

  const withOffline = orchestrator.getCapabilitiesSnapshot('proj-x', { includeOffline: true }) as {
    nodes: Array<{ id: string }>;
  };
  assert.ok(withOffline.nodes.map((n) => n.id).includes('node-offline'));
});

test('upsertNode writes empty default note and capabilities snapshot omits node note', () => {
  const db = new SuperAgentDb(':memory:');
  // No defaultNote supplied: node note column is retained for legacy DB/API
  // compatibility but must not be pre-filled with hardcoded copy.
  addNode(db, 'node-default-note');
  assert.equal(db.getNode('node-default-note')?.note, '');

  // Even a legacy row that still carries a note must not surface it in the
  // MCP capabilities snapshot (Commander cannot edit it any more).
  addNode(db, 'node-legacy-note');
  db.updateNodeConfig('node-legacy-note', { note: 'legacy routing note' });
  assert.equal(db.getNode('node-legacy-note')?.note, 'legacy routing note');

  const harness = db.createHarness({ adapterId: 'claude-code', nodeId: 'node-default-note', name: 'Claude' });
  const orchestrator = makeOrchestrator(db);
  const snapshot = orchestrator.getCapabilitiesSnapshot('proj-x') as unknown as {
    nodes: Array<Record<string, unknown>>;
    harnesses: Array<Record<string, unknown>>;
  };
  const ids = snapshot.nodes.map((n) => String(n.id));
  assert.ok(ids.includes('node-default-note'));
  assert.ok(ids.includes('node-legacy-note'));
  for (const node of snapshot.nodes) {
    assert.equal('note' in node, false, `nodes[].note must not be exposed (${String(node.id)})`);
  }
  // Harness note is retired the same way as node note: the column stays in
  // SQLite for legacy DBs, newly created harnesses default to '', and legacy
  // values never surface in the MCP capabilities snapshot.
  assert.equal(db.listHarnesses().find((h) => h.id === harness.id)?.note, '');

  db.updateHarness(harness.id, { note: 'legacy harness note' });
  assert.equal(db.listHarnesses().find((h) => h.id === harness.id)?.note, 'legacy harness note');

  const snapshotWithHarnessNote = orchestrator.getCapabilitiesSnapshot('proj-x') as unknown as {
    harnesses: Array<Record<string, unknown>>;
  };
  const harnessRow = snapshotWithHarnessNote.harnesses.find((h) => h.id === harness.id);
  assert.ok(harnessRow, 'harness must be listed');
  assert.equal('note' in harnessRow, false, 'harnesses[].note must not be exposed');
});

test('dispatch is rejected for disabled and offline nodes', async () => {
  const db = new SuperAgentDb(':memory:');
  addNode(db, 'node-disabled');
  addNode(db, 'node-offline', { status: 'offline' });
  const disabledHarness = db.createHarness({ adapterId: 'claude-code', nodeId: 'node-disabled', name: 'Disabled' });
  const offlineHarness = db.createHarness({ adapterId: 'claude-code', nodeId: 'node-offline', name: 'Offline' });
  db.setNodeEnabled('node-disabled', false);
  const project = db.createProject({ name: 'p', repoPath: '/tmp/p' });
  const orchestrator = makeOrchestrator(db);

  await assert.rejects(
    orchestrator.dispatchOperatorFromCommander({
      projectId: project.id,
      commanderSessionId: '',
      title: 't',
      harnessId: disabledHarness.id,
      modelId: 'claude-sonnet-4-6',
      prompt: 'do something',
    }),
    /已停用/,
  );

  await assert.rejects(
    orchestrator.dispatchOperatorFromCommander({
      projectId: project.id,
      commanderSessionId: '',
      title: 't',
      harnessId: offlineHarness.id,
      modelId: 'claude-sonnet-4-6',
      prompt: 'do something',
    }),
    /离线/,
  );

  assert.equal(db.listProjectSessions(project.id).filter((s) => s.role === 'operator').length, 0);
});

test('migration adds enabled column to legacy databases', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-legacy-'));
  const dbPath = path.join(dir, 'legacy.db');
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    CREATE TABLE nodes (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'online',
      max_concurrency INTEGER NOT NULL DEFAULT 3,
      note TEXT NOT NULL DEFAULT '',
      specs_json TEXT NOT NULL,
      metrics_json TEXT NOT NULL,
      last_heartbeat_at TEXT NOT NULL
    );
    INSERT INTO nodes (id, name, status, specs_json, metrics_json, last_heartbeat_at)
    VALUES ('legacy', 'legacy', 'online', '${JSON.stringify(SPECS)}', '${JSON.stringify(METRICS)}', '2026-01-01');
  `);
  legacy.close();

  const db = new SuperAgentDb(dbPath);
  const node = db.getNode('legacy');
  assert.ok(node);
  assert.equal(node?.enabled, true);

  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows may keep the sqlite handle open; temp dir cleanup is best-effort.
  }
});

function seedSdkOperatorModels(db: SuperAgentDb, nodeId: string) {
  addNode(db, nodeId);
  db.getCredentialStore().createCredential({
    name: 'DeepSeek',
    apiKey: 'sk-ds-secret-0001',
    endpoints: [{ protocol: 'openai-chat', baseUrl: 'https://deepseek.example.com', enabled: true }],
    models: [
      { id: 'deepseek-v4.1-flash', name: 'Flash', protocols: ['openai-chat'] },
      { id: 'deepseek-v4.1-flash-new', name: 'Flash New', protocols: ['openai-chat'] },
    ],
  });
  return db.createHarness({ adapterId: 'deepseek', nodeId, name: 'DeepSeek' });
}

test('project model overrides apply to SDK-derived models without touching siblings', () => {
  const db = new SuperAgentDb(':memory:');
  const harness = seedSdkOperatorModels(db, 'node-sdk');
  const project = db.createProject({ name: 'p', repoPath: '/tmp/p' });

  db.setProjectModelOverride({
    projectId: project.id,
    harnessId: harness.id,
    modelId: 'deepseek-v4.1-flash',
    enabled: false,
  });

  const models = db.listHarnesses(project.id).find((h) => h.id === harness.id)!.models;
  assert.deepEqual(models.map((m) => m.id).sort(), ['deepseek-v4.1-flash', 'deepseek-v4.1-flash-new']);
  assert.equal(models.find((m) => m.id === 'deepseek-v4.1-flash')?.enabled, false);
  assert.equal(models.find((m) => m.id === 'deepseek-v4.1-flash-new')?.enabled, true);

  // Re-checking restores the derived default (enabled).
  db.setProjectModelOverride({
    projectId: project.id,
    harnessId: harness.id,
    modelId: 'deepseek-v4.1-flash',
    enabled: true,
  });
  assert.equal(
    db
      .listHarnesses(project.id)
      .find((h) => h.id === harness.id)!
      .models.find((m) => m.id === 'deepseek-v4.1-flash')?.enabled,
    true,
  );
});

test('project model overrides are isolated per project', () => {
  const db = new SuperAgentDb(':memory:');
  const harness = seedSdkOperatorModels(db, 'node-sdk');
  const projectA = db.createProject({ name: 'a', repoPath: '/tmp/a' });
  const projectB = db.createProject({ name: 'b', repoPath: '/tmp/b' });
  db.setProjectModelOverride({
    projectId: projectA.id,
    harnessId: harness.id,
    modelId: 'deepseek-v4.1-flash',
    enabled: false,
  });
  const enabledFor = (projectId?: string) =>
    db
      .listHarnesses(projectId)
      .find((h) => h.id === harness.id)!
      .models.find((m) => m.id === 'deepseek-v4.1-flash')!.enabled;
  assert.equal(enabledFor(projectA.id), false);
  assert.equal(enabledFor(projectB.id), true);
  assert.equal(enabledFor(), true);
});

test('note overrides surface on SDK-derived models and auto credential notes stay stripped', () => {
  const db = new SuperAgentDb(':memory:');
  const harness = seedSdkOperatorModels(db, 'node-sdk');
  const project = db.createProject({ name: 'p', repoPath: '/tmp/p' });
  db.setProjectModelOverride({
    projectId: project.id,
    harnessId: harness.id,
    modelId: 'deepseek-v4.1-flash',
    enabled: false,
  });
  const setNote = (note: string | null) =>
    db
      .getRawDb()
      .prepare(
        'UPDATE project_model_overrides SET note_override = ? WHERE project_id = ? AND harness_id = ? AND model_id = ?',
      )
      .run(note, project.id, harness.id, 'deepseek-v4.1-flash');
  const noteFor = () =>
    db
      .listHarnesses(project.id)
      .find((h) => h.id === harness.id)!
      .models.find((m) => m.id === 'deepseek-v4.1-flash')!.note;
  setNote('项目专用路由');
  assert.equal(noteFor(), '项目专用路由');
  setNote('凭据：DeepSeek');
  assert.equal(noteFor(), '');
});

test('capabilities exclude SDK models disabled by the current project', () => {
  const db = new SuperAgentDb(':memory:');
  const harness = seedSdkOperatorModels(db, 'node-sdk');
  const project = db.createProject({ name: 'p', repoPath: '/tmp/p' });
  const orchestrator = makeOrchestrator(db);
  const capabilityModelIds = () =>
    (
      orchestrator.getCapabilitiesSnapshot(project.id) as unknown as {
        harnesses: Array<{ id: string; models: Array<{ id: string }> }>;
      }
    ).harnesses
      .find((h) => h.id === harness.id)!
      .models.map((m) => m.id);
  assert.deepEqual(capabilityModelIds().sort(), ['deepseek-v4.1-flash', 'deepseek-v4.1-flash-new']);
  db.setProjectModelOverride({
    projectId: project.id,
    harnessId: harness.id,
    modelId: 'deepseek-v4.1-flash',
    enabled: false,
  });
  assert.deepEqual(capabilityModelIds(), ['deepseek-v4.1-flash-new']);
});
