import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  GLOBAL_PROJECT_ID,
  type NodeMetrics,
  type NodeSpecs,
} from '@super-agent/protocol';
import { SuperAgentDb } from '../src/db.ts';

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

function makeDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeDb(): SuperAgentDb {
  return new SuperAgentDb(':memory:');
}

function createCommanderSession(
  db: SuperAgentDb,
  projectId: string,
  harnessId: string,
  modelId: string,
  nodeId = `local-${os.hostname().toLowerCase()}`,
): string {
  return db.createSession({
    projectId,
    role: 'commander',
    title: 'Commander',
    nodeId,
    harnessId,
    modelId,
    branch: 'main',
    baseBranch: 'main',
    permissionLevel: 'read-only',
  }).id;
}

test('setCommanderDefaults never rewrites existing projects or the global 鹈鹕 project', () => {
  const db = makeDb();
  try {
    const harnessA = db.createHarness({ adapterId: 'claude-code', name: 'Claude A', mode: 'cli' });
    const harnessB = db.createHarness({ adapterId: 'codex', name: 'Codex B', mode: 'cli' });
    db.addCustomModel({ harnessId: harnessA.id, id: 'model-a', name: 'A', enabled: true });
    db.addCustomModel({ harnessId: harnessB.id, id: 'model-b', name: 'B', enabled: true });

    const project = db.createProject({
      name: 'demo',
      repoPath: makeDir('sa-engine-config-repo-'),
      defaultBranch: 'main',
      commanderHarnessId: harnessA.id,
      commanderModelId: 'model-a',
    });
    const commanderId = createCommanderSession(db, project.id, harnessA.id, 'model-a');
    db.updateSession(commanderId, { providerSessionId: 'ps-a' });

    const globalProject = db.ensureGlobalProject(makeDir('sa-engine-config-global-'));
    const globalCommanderId = db.getCommanderSession(GLOBAL_PROJECT_ID)!.id;
    db.updateSession(globalCommanderId, { providerSessionId: 'ps-global' });
    assert.equal(globalProject.commanderHarnessId, harnessA.id);

    // Switching the global default engine must not fan out onto existing rows.
    db.setCommanderDefaults({ harnessId: harnessB.id, modelId: 'model-b' });

    assert.equal(db.getProject(project.id)!.commanderHarnessId, harnessA.id);
    assert.equal(db.getProject(project.id)!.commanderModelId, 'model-a');
    assert.equal(db.getProject(GLOBAL_PROJECT_ID)!.commanderHarnessId, harnessA.id);
    assert.equal(db.getProject(GLOBAL_PROJECT_ID)!.commanderModelId, 'model-a');

    const commander = db.getSession(commanderId)!;
    assert.equal(commander.harnessId, harnessA.id);
    assert.equal(commander.modelId, 'model-a');
    assert.equal(
      commander.providerSessionId,
      'ps-a',
      'conversation memory must survive a global default change',
    );
    assert.equal(db.getSession(globalCommanderId)!.providerSessionId, 'ps-global');

    assert.equal(db.getCommanderDefaults().harnessId, harnessB.id);
    assert.equal(db.getCommanderDefaults().modelId, 'model-b');

    // Only NEW projects inherit the new default pair.
    const fresh = db.createProject({
      name: 'fresh',
      repoPath: makeDir('sa-engine-config-repo-'),
      defaultBranch: 'main',
      commanderHarnessId: db.getCommanderDefaults().harnessId,
      commanderModelId: db.getCommanderDefaults().modelId,
    });
    assert.equal(fresh.commanderHarnessId, harnessB.id);
    assert.equal(fresh.commanderModelId, 'model-b');
  } finally {
    db.close();
  }
});

test('commander pool harness ids dedupe and clear semantics', () => {
  const db = makeDb();
  try {
    assert.equal(db.getCommanderPoolHarnessIds(), null, 'unconfigured pool means all engines');

    db.setCommanderPoolHarnessIds(['h1', ' h2 ', 'h1', '']);
    assert.deepEqual(db.getCommanderPoolHarnessIds(), ['h1', 'h2']);

    db.setCommanderPoolHarnessIds(['h2', 'h2']);
    assert.deepEqual(db.getCommanderPoolHarnessIds(), ['h2']);

    db.setCommanderPoolHarnessIds([]);
    assert.equal(db.getCommanderPoolHarnessIds(), null, 'empty array clears the row');

    db.setCommanderPoolHarnessIds(['h1']);
    db.setCommanderPoolHarnessIds(null);
    assert.equal(db.getCommanderPoolHarnessIds(), null, 'null clears the row');
    assert.equal(db.getSetting('commander_pool_harness_ids'), '');

    // Only blank entries collapse to "not configured" as well.
    db.setCommanderPoolHarnessIds(['   ']);
    assert.equal(db.getCommanderPoolHarnessIds(), null);

    // setCommanderDefaults pipes the pool through the same normalization.
    db.setCommanderDefaults({ poolHarnessIds: ['h3', 'h3'] });
    assert.deepEqual(db.getCommanderPoolHarnessIds(), ['h3']);
  } finally {
    db.close();
  }
});

test('setProjectCommanderEngine is scoped to one project and preserves memory per engine', () => {
  const db = makeDb();
  try {
    const localNodeId = `local-${os.hostname().toLowerCase()}`;
    db.upsertNode({ id: localNodeId, name: 'local', kind: 'local', status: 'online', specs: SPECS, metrics: METRICS });
    db.upsertNode({ id: 'linux-node', name: 'linux-node', kind: 'remote', status: 'online', specs: SPECS, metrics: METRICS });

    const harnessA = db.createHarness({
      adapterId: 'claude-code',
      name: 'Claude local',
      mode: 'cli',
      nodeId: localNodeId,
    });
    const harnessB = db.createHarness({
      adapterId: 'codex',
      name: 'Codex remote',
      mode: 'cli',
      nodeId: 'linux-node',
    });

    const project = db.createProject({
      name: 'target',
      repoPath: makeDir('sa-engine-scope-repo-'),
      defaultBranch: 'main',
      commanderHarnessId: harnessA.id,
      commanderModelId: 'model-a1',
    });
    const sibling = db.createProject({
      name: 'sibling',
      repoPath: makeDir('sa-engine-scope-repo-'),
      defaultBranch: 'main',
      commanderHarnessId: harnessA.id,
      commanderModelId: 'model-a1',
    });
    const commanderId = createCommanderSession(db, project.id, harnessA.id, 'model-a1', localNodeId);
    db.updateSession(commanderId, { providerSessionId: 'ps-1' });
    const siblingCommanderId = createCommanderSession(db, sibling.id, harnessA.id, 'model-a1', localNodeId);
    db.updateSession(siblingCommanderId, { providerSessionId: 'ps-sibling' });

    // Unknown project => null, no throw.
    assert.equal(db.setProjectCommanderEngine('proj-missing', harnessB.id, 'model-b'), null);

    // 1) Same engine, different model: conversation memory survives, node untouched.
    const sameEngine = db.setProjectCommanderEngine(project.id, harnessA.id, 'model-a2');
    assert.ok(sameEngine);
    assert.equal(sameEngine.harnessChanged, false);
    assert.equal(sameEngine.oldModelId, 'model-a1');
    assert.equal(db.getProject(project.id)!.commanderModelId, 'model-a2');
    const afterSame = db.getSession(commanderId)!;
    assert.equal(afterSame.modelId, 'model-a2');
    assert.equal(afterSame.harnessId, harnessA.id);
    assert.equal(afterSame.providerSessionId, 'ps-1');
    assert.equal(afterSame.nodeId, localNodeId);

    // 2) Cross engine: provider session cleared, node follows the new engine binding.
    const switched = db.setProjectCommanderEngine(project.id, harnessB.id, 'model-b1');
    assert.ok(switched);
    assert.equal(switched.harnessChanged, true);
    assert.equal(switched.oldHarnessId, harnessA.id);
    assert.equal(db.getProject(project.id)!.commanderHarnessId, harnessB.id);
    assert.equal(db.getProject(project.id)!.commanderModelId, 'model-b1');

    const afterSwitch = db.getSession(commanderId)!;
    assert.equal(afterSwitch.harnessId, harnessB.id);
    assert.equal(afterSwitch.modelId, 'model-b1');
    assert.equal(afterSwitch.providerSessionId, null, 'cross-engine switch starts fresh memory');
    assert.equal(afterSwitch.nodeId, 'linux-node', 'node_id follows the harness-bound node');

    // 3) Sibling project and global defaults stay untouched.
    const siblingProject = db.getProject(sibling.id)!;
    assert.equal(siblingProject.commanderHarnessId, harnessA.id);
    assert.equal(siblingProject.commanderModelId, 'model-a1');
    const siblingCommander = db.getSession(siblingCommanderId)!;
    assert.equal(siblingCommander.harnessId, harnessA.id);
    assert.equal(siblingCommander.modelId, 'model-a1');
    assert.equal(siblingCommander.providerSessionId, 'ps-sibling');
    assert.equal(siblingCommander.nodeId, localNodeId);
    assert.notEqual(db.getCommanderDefaults().harnessId, harnessB.id);
  } finally {
    db.close();
  }
});

test('setProjectCommanderEngine works for the lazily created 鹈鹕 project', () => {
  const db = makeDb();
  try {
    // Fresh DB: no global project row yet.
    assert.equal(db.getProject(GLOBAL_PROJECT_ID), null);

    const harnessA = db.createHarness({ adapterId: 'claude-code', name: 'Claude', mode: 'cli' });
    const harnessB = db.createHarness({ adapterId: 'codex', name: 'Codex', mode: 'cli' });

    const result = db.setProjectCommanderEngine(GLOBAL_PROJECT_ID, harnessB.id, 'model-b');
    assert.ok(result, 'global project is materialized on demand instead of 404-ing');
    assert.equal(result.project.id, GLOBAL_PROJECT_ID);
    assert.equal(result.project.commanderHarnessId, harnessB.id);
    assert.equal(result.project.commanderModelId, 'model-b');
    assert.equal(db.getCommanderSession(GLOBAL_PROJECT_ID)!.harnessId, harnessB.id);
    assert.notEqual(harnessA.id, harnessB.id);
  } finally {
    db.close();
  }
});

test('commander pool is a list of exact (harnessId, modelId) entries', () => {
  const db = makeDb();
  try {
    const harnessA = db.createHarness({ adapterId: 'claude-code', name: 'Antigravity', mode: 'cli' });
    const harnessB = db.createHarness({ adapterId: 'codex', name: 'Codex', mode: 'cli' });
    db.addCustomModel({ harnessId: harnessA.id, id: 'gemini-4-neon-high', name: 'Gemini', enabled: true });
    db.addCustomModel({ harnessId: harnessA.id, id: 'claude-opus-4-6', name: 'Opus', enabled: true });
    db.addCustomModel({ harnessId: harnessB.id, id: 'gpt-5-codex', name: 'GPT', enabled: true });

    // 1) Nothing persisted yet: the current global default pair seeds entry #1.
    db.setCommanderDefaults({ harnessId: harnessA.id, modelId: 'gemini-4-neon-high' });
    const defaults = db.getCommanderDefaults();
    assert.equal(db.getSetting('commander_pool'), '', 'no row written for an unconfigured pool');
    assert.deepEqual(db.getCommanderPool(), [
      { harnessId: defaults.harnessId, modelId: defaults.modelId },
    ]);

    // 2) setCommanderPool: trims, drops blanks, dedupes by harnessId::modelId,
    //    preserves order and allows several models of the same harness.
    db.setCommanderPool([
      { harnessId: harnessA.id, modelId: 'gemini-4-neon-high' },
      { harnessId: ` ${harnessA.id} `, modelId: ' claude-opus-4-6 ' },
      { harnessId: harnessB.id, modelId: 'gpt-5-codex' },
      { harnessId: harnessA.id, modelId: 'gemini-4-neon-high' },
      { harnessId: '', modelId: 'ghost' },
      { harnessId: harnessA.id, modelId: '   ' },
    ]);
    assert.deepEqual(db.getCommanderPool(), [
      { harnessId: harnessA.id, modelId: 'gemini-4-neon-high' },
      { harnessId: harnessA.id, modelId: 'claude-opus-4-6' },
      { harnessId: harnessB.id, modelId: 'gpt-5-codex' },
    ]);

    // The legacy harness-only view stays readable and untouched.
    assert.equal(db.getCommanderPoolHarnessIds(), null);

    // 3) Empty / blank-only input clears the row; the getter falls back to the default again.
    assert.deepEqual(db.setCommanderPool([{ harnessId: '  ', modelId: '  ' }]), []);
    assert.equal(db.getSetting('commander_pool'), '');
    assert.deepEqual(db.getCommanderPool(), [
      { harnessId: defaults.harnessId, modelId: defaults.modelId },
    ]);
  } finally {
    db.close();
  }
});

test('commander pool survives via setCommanderDefaults and always contains the global default', () => {
  const db = makeDb();
  try {
    const harnessA = db.createHarness({ adapterId: 'claude-code', name: 'Antigravity', mode: 'cli' });
    const harnessB = db.createHarness({ adapterId: 'codex', name: 'Codex', mode: 'cli' });
    db.addCustomModel({ harnessId: harnessA.id, id: 'gemini-4-neon-high', name: 'Gemini', enabled: true });
    db.addCustomModel({ harnessId: harnessA.id, id: 'claude-opus-4-6', name: 'Opus', enabled: true });
    db.addCustomModel({ harnessId: harnessB.id, id: 'gpt-5-codex', name: 'GPT', enabled: true });

    const project = db.createProject({
      name: 'demo',
      repoPath: makeDir('sa-pool-repo-'),
      defaultBranch: 'main',
      commanderHarnessId: harnessA.id,
      commanderModelId: 'gemini-4-neon-high',
    });
    const commanderId = createCommanderSession(db, project.id, harnessA.id, 'gemini-4-neon-high');
    db.updateSession(commanderId, { providerSessionId: 'ps-pool' });

    db.ensureGlobalProject(makeDir('sa-pool-global-'));
    // Pin the 鹈鹕 global chat to a specific pool entry before touching the pool.
    db.setProjectCommanderEngine(GLOBAL_PROJECT_ID, harnessA.id, 'gemini-4-neon-high');
    const globalCommanderId = db.getCommanderSession(GLOBAL_PROJECT_ID)!.id;
    db.updateSession(globalCommanderId, { providerSessionId: 'ps-pool-global' });

    // Explicit pool payload is normalized and persisted as-is (no default injected).
    db.setCommanderDefaults({
      pool: [
        { harnessId: harnessA.id, modelId: 'gemini-4-neon-high' },
        { harnessId: harnessA.id, modelId: 'claude-opus-4-6' },
        { harnessId: harnessA.id, modelId: 'claude-opus-4-6' },
      ],
    });
    assert.deepEqual(db.getCommanderPool(), [
      { harnessId: harnessA.id, modelId: 'gemini-4-neon-high' },
      { harnessId: harnessA.id, modelId: 'claude-opus-4-6' },
    ]);

    // A new global default pair is appended to the pool, never overwriting it.
    db.setCommanderDefaults({ harnessId: harnessB.id, modelId: 'gpt-5-codex' });
    assert.deepEqual(db.getCommanderPool(), [
      { harnessId: harnessA.id, modelId: 'gemini-4-neon-high' },
      { harnessId: harnessA.id, modelId: 'claude-opus-4-6' },
      { harnessId: harnessB.id, modelId: 'gpt-5-codex' },
    ]);

    // Re-saving the same default pair does not duplicate the entry.
    db.setCommanderDefaults({ harnessId: harnessB.id, modelId: 'gpt-5-codex' });
    assert.equal(db.getCommanderPool().length, 3);

    // A default already in the pool is not appended again.
    db.setCommanderDefaults({ harnessId: harnessA.id, modelId: 'claude-opus-4-6' });
    assert.deepEqual(db.getCommanderPool(), [
      { harnessId: harnessA.id, modelId: 'gemini-4-neon-high' },
      { harnessId: harnessA.id, modelId: 'claude-opus-4-6' },
      { harnessId: harnessB.id, modelId: 'gpt-5-codex' },
    ]);

    // Pool edits never fan out onto existing projects / the 鹈鹕 global chat.
    assert.equal(db.getProject(project.id)!.commanderHarnessId, harnessA.id);
    assert.equal(db.getProject(project.id)!.commanderModelId, 'gemini-4-neon-high');
    assert.equal(db.getProject(GLOBAL_PROJECT_ID)!.commanderHarnessId, harnessA.id);
    assert.equal(db.getProject(GLOBAL_PROJECT_ID)!.commanderModelId, 'gemini-4-neon-high');
    const commander = db.getSession(commanderId)!;
    assert.equal(commander.harnessId, harnessA.id);
    assert.equal(commander.modelId, 'gemini-4-neon-high');
    assert.equal(commander.providerSessionId, 'ps-pool');
    assert.equal(db.getSession(globalCommanderId)!.providerSessionId, 'ps-pool-global');
  } finally {
    db.close();
  }
});
