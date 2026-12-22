import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-avail-filter-'));
  return new Orchestrator({
    db,
    harnessesRoot: path.join(root, 'harnesses'),
    uploadsDir: path.join(root, 'uploads'),
    worktreesRoot: path.join(root, 'worktrees'),
    apiBaseUrl: 'http://127.0.0.1:1',
    broadcast: () => {},
  });
}

function stubHarness(orchestrator: Orchestrator): void {
  const internal = orchestrator as unknown as {
    harnessManager: { runTurn: () => string; cancelSession: () => void };
  };
  internal.harnessManager.runTurn = () => 'stub_req';
  internal.harnessManager.cancelSession = () => {};
}

function makeRepo(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sa-avail-filter-repo-'));
}

type SnapshotHarness = {
  id: string;
  adapterId: string;
  availability: string;
  credentialId: string | null;
  credentialName: string | null;
  models: Array<{ id: string; credentialName: string | null }>;
};

type Snapshot = {
  harnesses: SnapshotHarness[];
  recommendedRoutes: Array<{
    nodeId: string;
    harnessId: string;
    modelId: string;
    credentialId: string | null;
    credentialName: string | null;
  }>;
};

function snapshotOf(orchestrator: Orchestrator, projectId: string): Snapshot {
  return orchestrator.getCapabilitiesSnapshot(projectId) as unknown as Snapshot;
}

function setupOnlineProject(db: SuperAgentDb): {
  projectId: string;
  harnessId: string;
} {
  db.upsertNode({ id: 'node-a', name: 'node-a', status: 'online', specs: SPECS, metrics: METRICS });
  const project = db.createProject({ name: 'p', repoPath: makeRepo() });
  const harness = db.createHarness({ adapterId: 'claude-code', nodeId: 'node-a', name: 'Claude' });
  db.recordNodeHarnessProbe({ nodeId: 'node-a', harnessId: 'claude-code', version: '1', models: [] });
  return { projectId: project.id, harnessId: harness.id };
}

test('online node + enabled engine + enabled model appears in snapshot and recommendedRoutes', () => {
  const db = new SuperAgentDb(':memory:');
  const { projectId, harnessId } = setupOnlineProject(db);
  db.addCustomModel({ harnessId, id: 'glm-4.7', tier: 'balanced', enabled: true });
  const orchestrator = makeOrchestrator(db);

  const snapshot = snapshotOf(orchestrator, projectId);
  const harness = snapshot.harnesses.find((h) => h.id === harnessId);
  assert.ok(harness, 'enabled harness must be listed');
  assert.equal(harness?.availability, 'available');
  assert.ok(harness?.models.some((m) => m.id === 'glm-4.7'));
  assert.ok(
    snapshot.recommendedRoutes.some(
      (r) => r.harnessId === harnessId && r.modelId === 'glm-4.7' && r.nodeId === 'node-a',
    ),
    'route must be recommended on the online enabled node',
  );
  db.close();
});

test('offline node excludes its bound engine from recommendedRoutes and usable models', () => {
  const db = new SuperAgentDb(':memory:');
  db.upsertNode({ id: 'node-a', name: 'node-a', status: 'offline', specs: SPECS, metrics: METRICS });
  const project = db.createProject({ name: 'p', repoPath: makeRepo() });
  const harness = db.createHarness({ adapterId: 'claude-code', nodeId: 'node-a', name: 'Claude' });
  db.recordNodeHarnessProbe({ nodeId: 'node-a', harnessId: 'claude-code', version: '1', models: [] });
  db.addCustomModel({ harnessId: harness.id, id: 'glm-4.7', tier: 'balanced', enabled: true });
  const orchestrator = makeOrchestrator(db);

  const snapshot = snapshotOf(orchestrator, project.id);
  const listed = snapshot.harnesses.find((h) => h.id === harness.id);
  assert.ok(listed, 'harness stays visible for observability');
  assert.equal(listed?.availability, 'unavailable');
  assert.equal(listed?.models.length, 0, 'offline-node engine must expose no usable models');
  assert.equal(
    snapshot.recommendedRoutes.some((r) => r.harnessId === harness.id),
    false,
    'offline-node engine must never be recommended',
  );
  db.close();
});

test('disabled node excludes its bound engine from recommendedRoutes and usable models', () => {
  const db = new SuperAgentDb(':memory:');
  const { projectId, harnessId } = setupOnlineProject(db);
  db.addCustomModel({ harnessId, id: 'glm-4.7', tier: 'balanced', enabled: true });
  db.setNodeEnabled('node-a', false);
  const orchestrator = makeOrchestrator(db);

  const snapshot = snapshotOf(orchestrator, projectId);
  const listed = snapshot.harnesses.find((h) => h.id === harnessId);
  assert.ok(listed);
  assert.equal(listed?.availability, 'unavailable');
  assert.equal(listed?.models.length, 0);
  assert.equal(snapshot.recommendedRoutes.some((r) => r.harnessId === harnessId), false);
  db.close();
});

test('disabled engine is hidden from snapshot harnesses and never recommended', () => {
  const db = new SuperAgentDb(':memory:');
  const { projectId, harnessId } = setupOnlineProject(db);
  db.addCustomModel({ harnessId, id: 'glm-4.7', tier: 'balanced', enabled: true });
  db.updateHarness(harnessId, { enabled: false });
  const orchestrator = makeOrchestrator(db);

  const snapshot = snapshotOf(orchestrator, projectId);
  assert.equal(snapshot.harnesses.some((h) => h.id === harnessId), false);
  assert.equal(snapshot.recommendedRoutes.some((r) => r.harnessId === harnessId), false);
  db.close();
});

test('disabled model is hidden from usable models and recommendedRoutes', () => {
  const db = new SuperAgentDb(':memory:');
  const { projectId, harnessId } = setupOnlineProject(db);
  db.addCustomModel({ harnessId, id: 'model-on', tier: 'balanced', enabled: true });
  db.addCustomModel({ harnessId, id: 'model-off', tier: 'balanced', enabled: true });
  db.updateModel(harnessId, 'model-off', { enabled: false });
  const orchestrator = makeOrchestrator(db);

  const snapshot = snapshotOf(orchestrator, projectId);
  const harness = snapshot.harnesses.find((h) => h.id === harnessId);
  assert.ok(harness);
  assert.ok(harness?.models.some((m) => m.id === 'model-on'));
  assert.equal(harness?.models.some((m) => m.id === 'model-off'), false);
  assert.equal(
    snapshot.recommendedRoutes.some((r) => r.modelId === 'model-off'),
    false,
  );
  db.close();
});

test('SDK engine with non-empty credential center but no matching protocol exposes no usable models', () => {
  const db = new SuperAgentDb(':memory:');
  const { projectId, harnessId } = setupOnlineProject(db);
  db.getCredentialStore().createCredential({
    name: 'Chat Only',
    apiKey: 'sk-chat-only-0001',
    endpoints: [{ protocol: 'openai-chat', baseUrl: 'https://chat.example.com/v1' }],
    models: [{ id: 'glm-4.7', name: 'GLM 4.7', protocols: ['openai-chat'] }],
  });
  // A legacy/custom model is joined to the Operator pool, but it is not backed
  // by any enabled credential matching claude-code's `anthropic` protocol.
  db.addCustomModel({ harnessId, id: 'glm-4.7', tier: 'balanced', enabled: true });
  const orchestrator = makeOrchestrator(db);

  const snapshot = snapshotOf(orchestrator, projectId);
  const harness = snapshot.harnesses.find((h) => h.id === harnessId);
  assert.ok(harness);
  assert.equal(harness?.availability, 'available');
  assert.equal(harness?.models.length, 0);
  assert.equal(snapshot.recommendedRoutes.some((r) => r.harnessId === harnessId), false);
  db.close();
});

test('SDK engine models backed by a matching enabled credential remain usable', () => {
  const db = new SuperAgentDb(':memory:');
  const { projectId, harnessId } = setupOnlineProject(db);
  db.getCredentialStore().createCredential({
    name: 'Anthropic Relay',
    apiKey: 'sk-anthropic-0001',
    endpoints: [{ protocol: 'anthropic', baseUrl: 'https://anthropic.example.com' }],
    models: [{ id: 'claude-opus-4-6', name: 'Opus', protocols: ['anthropic'], tier: 'strong' }],
  });
  const orchestrator = makeOrchestrator(db);

  const snapshot = snapshotOf(orchestrator, projectId);
  const harness = snapshot.harnesses.find((h) => h.id === harnessId);
  assert.ok(harness);
  assert.ok(harness?.models.some((m) => m.id === 'claude-opus-4-6'));
  assert.ok(
    snapshot.recommendedRoutes.some(
      (r) => r.harnessId === harnessId && r.modelId === 'claude-opus-4-6',
    ),
  );
  db.close();
});

test('SDK credential resolution never falls back to stale static baseUrl/apiKey when an enabled credential exists', () => {
  const db = new SuperAgentDb(':memory:');
  db.getCredentialStore().createCredential({
    name: 'Relay',
    apiKey: 'sk-relay-0001',
    endpoints: [{ protocol: 'anthropic', baseUrl: 'https://relay.example.com' }],
    models: [{ id: 'claude-opus-4-6', name: 'Opus', protocols: ['anthropic'] }],
  });
  const orchestrator = makeOrchestrator(db);
  const stale = {
    mode: 'sdk' as const,
    baseUrl: 'https://stale.example.com',
    apiKey: 'sk-stale-key',
    customHeaders: 'X-Old: 1',
  };

  const candidates = orchestrator.resolveProviderCandidatesForHarness(
    'claude-code',
    'unmatched-model',
    stale,
  );
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].mode, 'sdk');
  assert.equal(candidates[0].baseUrl, '');
  assert.equal(candidates[0].apiKey, '');
  assert.equal(candidates[0].customHeaders, '');
  assert.equal(candidates[0].credentialId, undefined);
  db.close();
});

test('static direct provider is allowed only with an empty credential center and non-empty static apiKey', () => {
  const db = new SuperAgentDb(':memory:');
  const orchestrator = makeOrchestrator(db);
  const withKey = {
    mode: 'sdk' as const,
    baseUrl: 'https://static.example.com',
    apiKey: 'sk-static-key',
  };
  assert.deepEqual(
    orchestrator.resolveProviderCandidatesForHarness('claude-code', 'claude-opus-4-6', withKey),
    [withKey],
  );

  // A disabled credential does not count as an enabled credential center entry.
  db.getCredentialStore().createCredential({
    name: 'Disabled',
    apiKey: 'sk-disabled-0001',
    endpoints: [{ protocol: 'anthropic', baseUrl: 'https://disabled.example.com' }],
    models: [{ id: 'claude-opus-4-6', name: 'Opus', protocols: ['anthropic'] }],
    enabled: false,
  });
  assert.deepEqual(
    orchestrator.resolveProviderCandidatesForHarness('claude-code', 'claude-opus-4-6', withKey),
    [withKey],
  );

  const noKey = { mode: 'sdk' as const, baseUrl: 'https://static.example.com', apiKey: '' };
  const blocked = orchestrator.resolveProviderCandidatesForHarness(
    'claude-code',
    'claude-opus-4-6',
    noKey,
  );
  assert.equal(blocked.length, 1);
  assert.equal(blocked[0].baseUrl, '');
  assert.equal(blocked[0].apiKey, '');
  assert.equal(blocked[0].customHeaders, '');
  db.close();
});

test('CLI-mode provider resolution bypasses unified credentials and the static fallback guard', () => {
  const db = new SuperAgentDb(':memory:');
  db.getCredentialStore().createCredential({
    name: 'Relay',
    apiKey: 'sk-relay-0002',
    endpoints: [{ protocol: 'anthropic', baseUrl: 'https://relay.example.com' }],
    models: [{ id: 'claude-opus-4-6', name: 'Opus', protocols: ['anthropic'] }],
  });
  const orchestrator = makeOrchestrator(db);
  const cli = {
    mode: 'cli' as const,
    cliPath: '/usr/bin/claude',
    baseUrl: 'https://legacy-cli.example.com',
    apiKey: 'sk-legacy-cli',
  };
  assert.deepEqual(
    orchestrator.resolveProviderCandidatesForHarness('claude-code', 'claude-opus-4-6', cli),
    [cli],
  );
  db.close();
});

/* ============================================================
   dispatchOperatorFromCommander hard gates (same 口径 as capabilities)
   ============================================================ */

test('dispatch is rejected when the target engine is disabled or bound to an unavailable node', async () => {
  const db = new SuperAgentDb(':memory:');
  const { projectId, harnessId } = setupOnlineProject(db);
  db.addCustomModel({ harnessId, id: 'glm-4.7', tier: 'balanced', enabled: true });

  const offlineDb = db;
  const orchestrator = makeOrchestrator(db);
  stubHarness(orchestrator);

  // Node goes offline -> engine becomes unavailable -> dispatch must be refused.
  offlineDb.upsertNode({ id: 'node-a', name: 'node-a', status: 'offline', specs: SPECS, metrics: METRICS });
  await assert.rejects(
    orchestrator.dispatchOperatorFromCommander({
      projectId,
      commanderSessionId: '',
      title: 'offline engine',
      harnessId,
      modelId: 'glm-4.7',
      prompt: 'do something',
    }),
    /不可用|离线/,
  );

  // Node back online but engine disabled -> dispatch must be refused.
  offlineDb.upsertNode({ id: 'node-a', name: 'node-a', status: 'online', specs: SPECS, metrics: METRICS });
  offlineDb.updateHarness(harnessId, { enabled: false });
  await assert.rejects(
    orchestrator.dispatchOperatorFromCommander({
      projectId,
      commanderSessionId: '',
      title: 'disabled engine',
      harnessId,
      modelId: 'glm-4.7',
      prompt: 'do something',
    }),
    /已停用/,
  );

  assert.equal(
    db.listProjectSessions(projectId).filter((s) => s.role === 'operator').length,
    0,
    'no Operator session may be created when the gate rejects',
  );
  db.close();
});

test('dispatch is rejected when an SDK engine model has no credential backing', async () => {
  const db = new SuperAgentDb(':memory:');
  const { projectId, harnessId } = setupOnlineProject(db);
  db.getCredentialStore().createCredential({
    name: 'Chat Only',
    apiKey: 'sk-chat-only-0001',
    endpoints: [{ protocol: 'openai-chat', baseUrl: 'https://chat.example.com/v1' }],
    models: [{ id: 'glm-4.7', name: 'GLM 4.7', protocols: ['openai-chat'] }],
  });
  db.addCustomModel({ harnessId, id: 'glm-4.7', tier: 'balanced', enabled: true });
  const orchestrator = makeOrchestrator(db);
  stubHarness(orchestrator);

  await assert.rejects(
    orchestrator.dispatchOperatorFromCommander({
      projectId,
      commanderSessionId: '',
      title: 'unbacked model',
      harnessId,
      modelId: 'glm-4.7',
      prompt: 'do something',
    }),
    /凭据/,
  );
  assert.equal(
    db.listProjectSessions(projectId).filter((s) => s.role === 'operator').length,
    0,
  );

  // A credential matching the engine protocol but holding no API key must not
  // unblock dispatch either.
  db.getCredentialStore().createCredential({
    name: 'Keyless Anthropic',
    apiKey: '',
    endpoints: [{ protocol: 'anthropic', baseUrl: 'https://anthropic.example.com' }],
    models: [{ id: 'glm-4.7', name: 'GLM 4.7', protocols: ['anthropic'] }],
  });
  await assert.rejects(
    orchestrator.dispatchOperatorFromCommander({
      projectId,
      commanderSessionId: '',
      title: 'keyless credential',
      harnessId,
      modelId: 'glm-4.7',
      prompt: 'do something',
    }),
    /凭据/,
  );
  db.close();
});

test('dispatch succeeds for an SDK engine model backed by an enabled matching credential', async () => {
  const db = new SuperAgentDb(':memory:');
  const { projectId, harnessId } = setupOnlineProject(db);
  db.getCredentialStore().createCredential({
    name: 'Anthropic Relay',
    apiKey: 'sk-anthropic-0001',
    endpoints: [{ protocol: 'anthropic', baseUrl: 'https://anthropic.example.com' }],
    models: [{ id: 'claude-opus-4-6', name: 'Opus', protocols: ['anthropic'], tier: 'strong' }],
  });
  const orchestrator = makeOrchestrator(db);
  stubHarness(orchestrator);

  const op = await orchestrator.dispatchOperatorFromCommander({
    projectId,
    commanderSessionId: '',
    title: 'backed model',
    harnessId,
    modelId: 'claude-opus-4-6',
    prompt: 'do something',
  });
  assert.equal(op.harnessId, harnessId);
  assert.equal(op.modelId, 'claude-opus-4-6');
  assert.equal(op.nodeId, 'node-a');
  db.close();
});

test('dispatch still allows legacy SDK engine models while the credential center is empty', async () => {
  const db = new SuperAgentDb(':memory:');
  const { projectId, harnessId } = setupOnlineProject(db);
  db.addCustomModel({ harnessId, id: 'glm-4.7', tier: 'balanced', enabled: true });
  const orchestrator = makeOrchestrator(db);
  stubHarness(orchestrator);

  const op = await orchestrator.dispatchOperatorFromCommander({
    projectId,
    commanderSessionId: '',
    title: 'legacy direct',
    harnessId,
    modelId: 'glm-4.7',
    prompt: 'do something',
  });
  assert.equal(op.modelId, 'glm-4.7');
  db.close();
});

test('dispatch keeps rejecting an unpooled (disabled) model on an otherwise usable engine', async () => {
  const db = new SuperAgentDb(':memory:');
  const { projectId, harnessId } = setupOnlineProject(db);
  db.addCustomModel({ harnessId, id: 'glm-4.7', tier: 'balanced' });
  const orchestrator = makeOrchestrator(db);
  stubHarness(orchestrator);

  await assert.rejects(
    orchestrator.dispatchOperatorFromCommander({
      projectId,
      commanderSessionId: '',
      title: 'unpooled model',
      harnessId,
      modelId: 'glm-4.7',
      prompt: 'do something',
    }),
    /尚未加入 Operator 可派发模型池/,
  );
  db.close();
});

test('capabilities snapshot exposes the effective credential name per harness, model and route', () => {
  const db = new SuperAgentDb(':memory:');
  const { projectId, harnessId } = setupOnlineProject(db);
  db.getCredentialStore().createCredential({
    name: '凭证-郭雪华',
    apiKey: 'sk-guo-xuehua-secret-0001',
    endpoints: [{ protocol: 'anthropic', baseUrl: 'https://anthropic.example.com' }],
    models: [
      { id: 'claude-opus-4-6', name: 'Opus', protocols: ['anthropic'], tier: 'strong' },
      { id: 'claude-haiku-4-5', name: 'Haiku', protocols: ['anthropic'], tier: 'fast' },
    ],
    customHeaders: { 'X-Relay-Token': 'relay-secret-header-value' },
  });
  const orchestrator = makeOrchestrator(db);

  const snapshot = snapshotOf(orchestrator, projectId);
  const harness = snapshot.harnesses.find((h) => h.id === harnessId);
  assert.ok(harness);
  const credential = db.getCredentialStore().listCredentials()[0];
  assert.equal(harness?.credentialId, credential.id);
  assert.equal(harness?.credentialName, '凭证-郭雪华');
  for (const model of harness?.models ?? []) {
    assert.equal(model.credentialName, '凭证-郭雪华');
  }
  const routes = snapshot.recommendedRoutes.filter((r) => r.harnessId === harnessId);
  assert.ok(routes.length > 0);
  for (const route of routes) {
    assert.equal(route.credentialId, credential.id);
    assert.equal(route.credentialName, '凭证-郭雪华');
  }
  db.close();
});

test('capabilities snapshot names credentials per model when models are spread across credentials', () => {
  const db = new SuperAgentDb(':memory:');
  const { projectId, harnessId } = setupOnlineProject(db);
  db.getCredentialStore().createCredential({
    name: '凭证-甲',
    apiKey: 'sk-cred-a-0001',
    endpoints: [{ protocol: 'anthropic', baseUrl: 'https://a.example.com' }],
    models: [{ id: 'claude-opus-4-6', name: 'Opus', protocols: ['anthropic'], tier: 'strong' }],
  });
  db.getCredentialStore().createCredential({
    name: '凭证-乙',
    apiKey: 'sk-cred-b-0001',
    endpoints: [{ protocol: 'anthropic', baseUrl: 'https://b.example.com' }],
    models: [{ id: 'claude-haiku-4-5', name: 'Haiku', protocols: ['anthropic'], tier: 'fast' }],
  });
  const orchestrator = makeOrchestrator(db);

  const snapshot = snapshotOf(orchestrator, projectId);
  const harness = snapshot.harnesses.find((h) => h.id === harnessId);
  assert.ok(harness);
  const modelName = (id: string) => harness?.models.find((m) => m.id === id)?.credentialName;
  assert.equal(modelName('claude-opus-4-6'), '凭证-甲');
  assert.equal(modelName('claude-haiku-4-5'), '凭证-乙');
  const routeName = (modelId: string) =>
    snapshot.recommendedRoutes.find((r) => r.harnessId === harnessId && r.modelId === modelId)
      ?.credentialName;
  assert.equal(routeName('claude-opus-4-6'), '凭证-甲');
  assert.equal(routeName('claude-haiku-4-5'), '凭证-乙');
  db.close();
});

test('capabilities snapshot keeps credential fields null for CLI engines and unbound credentials', () => {
  const db = new SuperAgentDb(':memory:');
  const { projectId, harnessId } = setupOnlineProject(db);
  const cliHarness = db.createHarness({ adapterId: 'antigravity', nodeId: 'node-a', name: 'AG' });
  db.recordNodeHarnessProbe({
    nodeId: 'node-a',
    harnessId: cliHarness.id,
    version: '1',
    models: [],
  });
  db.addCustomModel({ harnessId, id: 'glm-4.7', tier: 'balanced', enabled: true });
  const orchestrator = makeOrchestrator(db);

  // Credential center still empty → nothing is bound, every label stays null.
  const snapshot = snapshotOf(orchestrator, projectId);
  const sdkHarness = snapshot.harnesses.find((h) => h.id === harnessId);
  const cliEntry = snapshot.harnesses.find((h) => h.id === cliHarness.id);
  assert.ok(sdkHarness);
  assert.ok(cliEntry);
  assert.equal(sdkHarness?.credentialId, null);
  assert.equal(sdkHarness?.credentialName, null);
  assert.equal(sdkHarness?.models.every((m) => m.credentialName === null), true);
  assert.equal(cliEntry?.credentialId, null);
  assert.equal(cliEntry?.credentialName, null);
  for (const route of snapshot.recommendedRoutes) {
    assert.equal(route.credentialId, null);
    assert.equal(route.credentialName, null);
  }

  // Credential center populated with a non-matching protocol → still null.
  db.getCredentialStore().createCredential({
    name: 'Chat Only',
    apiKey: 'sk-chat-only-0002',
    endpoints: [{ protocol: 'openai-chat', baseUrl: 'https://chat.example.com/v1' }],
    models: [{ id: 'glm-4.7', name: 'GLM 4.7', protocols: ['openai-chat'] }],
  });
  const afterBind = snapshotOf(makeOrchestrator(db), projectId);
  const sdkAfter = afterBind.harnesses.find((h) => h.id === harnessId);
  const cliAfter = afterBind.harnesses.find((h) => h.id === cliHarness.id);
  assert.equal(sdkAfter?.credentialId, null);
  assert.equal(sdkAfter?.credentialName, null);
  assert.equal(cliAfter?.credentialName, null);
  db.close();
});

test('capabilities snapshot never leaks credential secrets, apiKey or customHeaders', () => {
  const db = new SuperAgentDb(':memory:');
  const { projectId, harnessId } = setupOnlineProject(db);
  db.getCredentialStore().createCredential({
    name: '凭证-郭雪华',
    apiKey: 'sk-leak-canary-secret-9999',
    endpoints: [{ protocol: 'anthropic', baseUrl: 'https://leaky.example.com' }],
    models: [{ id: 'claude-opus-4-6', name: 'Opus', protocols: ['anthropic'], tier: 'strong' }],
    customHeaders: { 'X-Leak': 'canary-header-value-9999' },
  });
  const orchestrator = makeOrchestrator(db);

  const snapshot = snapshotOf(orchestrator, projectId);
  const serialized = JSON.stringify(snapshot);
  assert.equal(serialized.includes('sk-leak-canary-secret-9999'), false);
  assert.equal(serialized.includes('canary-header-value-9999'), false);
  assert.equal(serialized.includes('leaky.example.com'), false);
  assert.equal(/\bapiKey\b/.test(serialized), false);
  assert.equal(/\bcustomHeaders\b/.test(serialized), false);
  const harness = snapshot.harnesses.find((h) => h.id === harnessId);
  assert.equal(harness?.credentialName, '凭证-郭雪华');
  db.close();
});
