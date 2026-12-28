import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { GLOBAL_PROJECT_ID } from '@super-agent/protocol';
import { SuperAgentDb } from '../src/db.js';
import { normalizeCommanderFailoverConfig } from '../src/commander-resilience.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('Commander global config, project Commander, Pelican config, and Operator pool are completely decoupled', () => {
  const db = new SuperAgentDb(':memory:');
  const globalDir = makeTempDir('sa-decouple-global-');
  const projDir = makeTempDir('sa-decouple-proj-');
  try {
    const hA = db.createHarness({ adapterId: 'claude-code', name: 'Claude A', mode: 'cli' });
    const hB = db.createHarness({ adapterId: 'codex', name: 'Codex B', mode: 'cli' });
    const hC = db.createHarness({ adapterId: 'pi', name: 'Pi C', mode: 'sdk' });
    db.addCustomModel({ harnessId: hA.id, id: 'model-a', name: 'Model A', enabled: true });
    db.addCustomModel({ harnessId: hB.id, id: 'model-b', name: 'Model B', enabled: true });
    db.addCustomModel({ harnessId: hC.id, id: 'model-c', name: 'Model C', enabled: true });

    // Seed global project and a normal project.
    db.ensureGlobalProject(globalDir);
    const project = db.createProject({
      name: 'normal-proj',
      repoPath: projDir,
      defaultBranch: 'main',
      commanderHarnessId: hA.id,
      commanderModelId: 'model-a',
    });
    db.ensureCommanderSession(project);

    // Explicitly configure independent Pelican route WITHOUT touching commander_pool.
    const pelicanSet = db.setPelicanModelConfig({
      credentialId: 'cred-pelican',
      harnessId: hC.id,
      modelId: 'model-c',
    });
    assert.deepEqual(pelicanSet, {
      credentialId: 'cred-pelican',
      harnessId: hC.id,
      modelId: 'model-c',
    });
    assert.deepEqual(db.resolvePelicanEffectiveRoute(), pelicanSet);

    // Record Operator pool before Commander changes.
    const opPoolBefore = JSON.stringify(db.getOperatorPoolConfig());
    const cmdBefore = db.getCommanderDefaults();

    // Update Commander global defaultRoute + fallbackRoutes directly (no manual commander_pool needed).
    const updatedCmd = db.setCommanderDefaults({
      defaultRoute: { credentialId: 'cred-cmd-main', harnessId: hB.id, modelId: 'model-b' },
      fallbackRoutes: [
        { credentialId: 'cred-cmd-fb', harnessId: hA.id, modelId: 'model-a' },
      ],
    });
    assert.deepEqual(updatedCmd.defaultRoute, {
      credentialId: 'cred-cmd-main',
      harnessId: hB.id,
      modelId: 'model-b',
    });
    assert.deepEqual(updatedCmd.fallbackRoutes, [
      { credentialId: 'cred-cmd-fb', harnessId: hA.id, modelId: 'model-a' },
    ]);
    assert.equal(updatedCmd.harnessId, hB.id);
    assert.equal(updatedCmd.modelId, 'model-b');

    // Pelican config MUST remain completely untouched.
    assert.deepEqual(db.getPelicanModelConfig(), pelicanSet);
    assert.deepEqual(db.resolvePelicanEffectiveRoute(), pelicanSet);
    assert.equal(db.getProject(GLOBAL_PROJECT_ID)!.commanderHarnessId, hC.id);
    assert.equal(db.getProject(GLOBAL_PROJECT_ID)!.commanderModelId, 'model-c');

    // Switching normal project's Commander MUST NOT change Pelican or Commander global defaults.
    db.setProjectCommanderEngine(project.id, hA.id, 'model-a');
    assert.deepEqual(db.getPelicanModelConfig(), pelicanSet);
    assert.deepEqual(db.getCommanderDefaults().defaultRoute, updatedCmd.defaultRoute);

    // Updating Pelican route MUST NOT change Commander global defaults, normal project, or Operator pool.
    const newPelican = db.setPelicanModelConfig({
      credentialId: 'cred-pelican-2',
      harnessId: hA.id,
      modelId: 'model-a',
    });
    assert.deepEqual(db.getPelicanModelConfig(), newPelican);
    assert.deepEqual(db.getCommanderDefaults().defaultRoute, updatedCmd.defaultRoute);
    assert.equal(db.getProject(project.id)!.commanderHarnessId, hA.id);
    assert.equal(JSON.stringify(db.getOperatorPoolConfig()), opPoolBefore);
    assert.notEqual(cmdBefore.harnessId, '');
  } finally {
    db.close();
    fs.rmSync(globalDir, { recursive: true, force: true });
    fs.rmSync(projDir, { recursive: true, force: true });
  }
});

test('Pelican falls back to __global__ project row only when pelican_model_config is null', () => {
  const db = new SuperAgentDb(':memory:');
  const globalDir = makeTempDir('sa-pelican-fallback-');
  try {
    const hA = db.createHarness({ adapterId: 'claude-code', name: 'Claude A', mode: 'cli' });
    const hB = db.createHarness({ adapterId: 'codex', name: 'Codex B', mode: 'cli' });
    db.addCustomModel({ harnessId: hA.id, id: 'model-a', name: 'Model A', enabled: true });
    db.addCustomModel({ harnessId: hB.id, id: 'model-b', name: 'Model B', enabled: true });

    db.ensureGlobalProject(globalDir);
    assert.equal(db.getPelicanModelConfig(), null);
    assert.equal(db.resolvePelicanEffectiveRoute().harnessId, hA.id);

    // Changing global Commander default after __global__ exists does NOT move Pelican.
    db.setCommanderDefaults({ harnessId: hB.id, modelId: 'model-b' });
    assert.equal(db.resolvePelicanEffectiveRoute().harnessId, hA.id);
  } finally {
    db.close();
    fs.rmSync(globalDir, { recursive: true, force: true });
  }
});

test('commander failover chain normalization preserves credentialId', () => {
  const cfg = normalizeCommanderFailoverConfig({
    enabled: true,
    fallbackChain: [
      { harnessId: 'pi-cred-a', modelId: 'claude-sonnet-4-6', credentialId: 'cred-a' },
      { harnessId: 'pi-cred-b', modelId: 'claude-sonnet-4-6', credentialId: 'cred-b' },
    ],
  });
  assert.equal(cfg.chain.length, 2);
  assert.equal(cfg.chain[0]?.credentialId, 'cred-a');
  assert.equal(cfg.chain[1]?.credentialId, 'cred-b');
});
