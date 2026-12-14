import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  HarnessCommandSchema,
  ReasoningEffortSchema,
  type NodeMetrics,
  type NodeSpecs,
} from '@super-agent/protocol';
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

function makeRepo(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sa-effort-repo-'));
}

function makeOrchestrator(db: SuperAgentDb): Orchestrator {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-effort-'));
  return new Orchestrator({
    db,
    harnessesRoot: path.join(root, 'harnesses'),
    uploadsDir: path.join(root, 'uploads'),
    worktreesRoot: path.join(root, 'worktrees'),
    apiBaseUrl: 'http://127.0.0.1:1',
    broadcast: () => {},
  });
}

function captureRunTurn(orchestrator: Orchestrator): Array<Record<string, unknown>> {
  const captured: Array<Record<string, unknown>> = [];
  const internal = orchestrator as unknown as {
    harnessManager: { runTurn: (params: Record<string, unknown>) => string };
  };
  internal.harnessManager.runTurn = (params) => {
    captured.push(params);
    return 'stub_req';
  };
  return captured;
}

test('ReasoningEffortSchema accepts the unified enum and rejects unknown values', () => {
  for (const value of ['auto', 'low', 'medium', 'high', 'max']) {
    assert.equal(ReasoningEffortSchema.parse(value), value);
  }
  assert.equal(ReasoningEffortSchema.safeParse('turbo').success, false);
});

test('run_turn command carries an optional reasoningEffort', () => {
  const withEffort = HarnessCommandSchema.parse({
    type: 'run_turn',
    reqId: 'r1',
    sessionId: 's1',
    model: 'm',
    cwd: '/tmp',
    permissionLevel: 'workspace-auto',
    reasoningEffort: 'high',
    prompt: 'hi',
  });
  assert.equal(withEffort.type, 'run_turn');
  if (withEffort.type === 'run_turn') assert.equal(withEffort.reasoningEffort, 'high');

  const withoutEffort = HarnessCommandSchema.parse({
    type: 'run_turn',
    reqId: 'r2',
    sessionId: 's2',
    model: 'm',
    cwd: '/tmp',
    permissionLevel: 'workspace-auto',
    prompt: 'hi',
  });
  if (withoutEffort.type === 'run_turn') assert.equal(withoutEffort.reasoningEffort, undefined);
});

test('new sessions default reasoningEffort to auto and explicit values persist', () => {
  const db = new SuperAgentDb(':memory:');
  const project = db.createProject({ name: 'p', repoPath: makeRepo() });

  const base = {
    projectId: project.id,
    role: 'operator' as const,
    title: 'op',
    nodeId: 'node-a',
    harnessId: 'h',
    modelId: 'm',
    branch: 'sa/work',
    baseBranch: 'main',
    permissionLevel: 'workspace-auto' as const,
  };

  const auto = db.createSession({ ...base, title: 'auto' });
  assert.equal(auto.reasoningEffort, 'auto');

  const high = db.createSession({ ...base, title: 'high', reasoningEffort: 'high' });
  assert.equal(db.getSession(high.id)!.reasoningEffort, 'high');
  assert.equal(db.listProjectSessions(project.id).find((s) => s.id === high.id)!.reasoningEffort, 'high');

  const low = db.createSession({ ...base, title: 'low', reasoningEffort: 'low' });
  assert.equal(low.reasoningEffort, 'low');
  db.close();
});

test('updateSession persists a changed reasoningEffort', () => {
  const db = new SuperAgentDb(':memory:');
  const project = db.createProject({ name: 'p', repoPath: makeRepo() });
  const session = db.createSession({
    projectId: project.id,
    role: 'commander',
    title: 'cmd',
    nodeId: 'node-a',
    harnessId: 'h',
    modelId: 'm',
    branch: 'main',
    baseBranch: 'main',
    permissionLevel: 'workspace-auto',
  });
  assert.equal(session.reasoningEffort, 'auto');

  const updated = db.updateSession(session.id, { reasoningEffort: 'medium' })!;
  assert.equal(updated.reasoningEffort, 'medium');
  assert.equal(db.getSession(session.id)!.reasoningEffort, 'medium');
  db.close();
});

test('existing SQLite db migrates the reasoning_effort column with auto default', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-effort-migrate-'));
  const dbPath = path.join(dir, 'test.db');

  const db1 = new SuperAgentDb(dbPath);
  const project = db1.createProject({ name: 'p', repoPath: dir });
  const session = db1.createSession({
    projectId: project.id,
    role: 'operator',
    title: 'op',
    nodeId: 'node-a',
    harnessId: 'h',
    modelId: 'm',
    branch: 'sa/work',
    baseBranch: 'main',
    permissionLevel: 'workspace-auto',
  });
  db1.close();

  // Simulate a legacy database that predates the column.
  const raw = new DatabaseSync(dbPath);
  raw.exec('ALTER TABLE sessions DROP COLUMN reasoning_effort');
  const dropped = raw.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>;
  assert.equal(dropped.some((c) => c.name === 'reasoning_effort'), false);
  raw.close();

  // Re-opening runs the idempotent ALTER and restores the column.
  const db2 = new SuperAgentDb(dbPath);
  assert.equal(db2.getSession(session.id)!.reasoningEffort, 'auto');
  db2.close();

  const verify = new DatabaseSync(dbPath);
  const cols = verify.prepare('PRAGMA table_info(sessions)').all() as Array<{
    name: string;
    dflt_value: string | null;
  }>;
  const col = cols.find((c) => c.name === 'reasoning_effort');
  assert.ok(col, 'reasoning_effort column must exist after migration');
  assert.equal(col!.dflt_value, "'auto'");
  verify.close();
});

test('local run_turn forwards the session reasoningEffort to the harness', async () => {
  const db = new SuperAgentDb(':memory:');
  db.createHarness({ adapterId: 'claude-code', name: 'Claude' });
  const orchestrator = makeOrchestrator(db);
  const project = await orchestrator.createProject({ name: 'demo', repoPath: makeRepo() });
  const captured = captureRunTurn(orchestrator);

  const session = orchestrator.createCommanderSession(project.id);
  db.updateSession(session.id, { reasoningEffort: 'high' });

  await orchestrator.sendUserMessage(session.id, 'hello');
  assert.equal(captured.length, 1);
  assert.equal(captured[0].reasoningEffort, 'high');
  db.close();
});

test('dispatchOperatorFromCommander threads reasoningEffort onto the Operator', async () => {
  const db = new SuperAgentDb(':memory:');
  db.upsertNode({ id: 'node-a', name: 'node-a', status: 'online', specs: SPECS, metrics: METRICS });
  const harness = db.createHarness({ adapterId: 'claude-code', nodeId: 'node-a', name: 'Claude' });
  db.recordNodeHarnessProbe({ nodeId: 'node-a', harnessId: 'claude-code', version: '1', models: [] });
  db.addCustomModel({ harnessId: harness.id, id: 'glm-4.7', tier: 'balanced', enabled: true });

  const project = db.createProject({ name: 'p', repoPath: makeRepo() });
  const orchestrator = makeOrchestrator(db);
  const captured = captureRunTurn(orchestrator);

  const op = await orchestrator.dispatchOperatorFromCommander({
    projectId: project.id,
    commanderSessionId: '',
    title: 'complex refactor',
    prompt: 'do it',
    reasoningEffort: 'max',
  });

  assert.equal(op.reasoningEffort, 'max');
  assert.equal(db.getSession(op.id)!.reasoningEffort, 'max');
  assert.equal(captured.length, 1);
  assert.equal(captured[0].reasoningEffort, 'max');
  db.close();
});
