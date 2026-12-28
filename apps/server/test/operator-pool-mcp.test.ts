import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { NodeMetrics, NodeSpecs, WsServerMessage } from '@super-agent/protocol';
import { SuperAgentDb } from '../src/db.js';
import { Orchestrator } from '../src/orchestrator.js';
import { buildMcpToolRequest, getToolsForMcpRole } from '../src/mcp-bridge.js';
import { syncManagedSdkHarnesses } from '../src/harness-synthesizer.js';
import {
  McpOperatorPoolRequestSchema,
  applyOperatorPoolMutation,
  applyProjectOperatorPoolMutation,
  createOperatorPoolRoutes,
} from '../src/routes/operator-pool.js';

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

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function setupDualCredEnv() {
  const db = new SuperAgentDb(':memory:');
  const nodeId = 'local-test-node';
  db.upsertNode({
    id: nodeId,
    name: 'Local Test',
    kind: 'local',
    status: 'online',
    specs: SPECS,
    metrics: METRICS,
  });
  for (const harnessId of ['claude-code', 'codex', 'pi']) {
    db.recordNodeHarnessProbe({
      nodeId,
      harnessId,
      version: '1.0.0',
      models: [],
    });
  }

  const store = db.getCredentialStore();
  // Two same-protocol API credentials exposing the EXACT SAME modelId.
  const apiA = store.createCredential({
    name: 'Provider A',
    kind: 'api',
    apiKey: 'sk-alpha-secret-111111',
    endpoints: [
      { protocol: 'anthropic', baseUrl: 'https://alpha.example.com', enabled: true },
    ],
    models: [
      { id: 'claude-sonnet-4-6', name: 'Claude Sonnet A', protocols: ['anthropic'], enabled: true },
    ],
    enabledAdapters: ['claude-code'],
    enabled: true,
  });

  const apiB = store.createCredential({
    name: 'Provider B',
    kind: 'api',
    apiKey: 'sk-beta-secret-222222',
    endpoints: [
      { protocol: 'anthropic', baseUrl: 'https://beta.example.com', enabled: true },
    ],
    models: [
      { id: 'claude-sonnet-4-6', name: 'Claude Sonnet B', protocols: ['anthropic'], enabled: true },
    ],
    enabledAdapters: ['claude-code'],
    enabled: true,
  });

  // Codex node subscription + Codex API credential exposing same modelId.
  const codexSub = store.createCredential({
    name: 'Codex Node Sub',
    kind: 'subscription',
    apiKey: '',
    endpoints: [],
    subscription: {
      nodeId,
      nodeName: 'Local Test',
      adapterId: 'codex',
      authStatus: 'ready',
      cliVersion: '1.0.0',
      detectedAt: new Date('2026-01-01T00:00:00.000Z').toISOString(),
    },
    models: [
      { id: 'gpt-5.4', name: 'GPT-5.4 Sub', protocols: ['openai-responses'], enabled: true },
    ],
    enabled: true,
  });
  const codexApi = store.createCredential({
    name: 'Codex API Cred',
    kind: 'api',
    apiKey: 'sk-codex-api-333333',
    endpoints: [
      { protocol: 'openai-responses', baseUrl: 'https://api.openai.com/v1', enabled: true },
    ],
    models: [
      { id: 'gpt-5.4', name: 'GPT-5.4 API', protocols: ['openai-responses'], enabled: true },
    ],
    enabledAdapters: ['codex'],
    enabled: true,
  });

  const tmpRoot = makeTempDir('sa-op-pool-root-');
  const repoDir = path.join(tmpRoot, 'repo');
  const harnessesRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../harnesses');
  const uploadsDir = path.join(tmpRoot, 'uploads');
  const worktreesRoot = path.join(tmpRoot, 'worktrees');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(uploadsDir, { recursive: true });
  fs.mkdirSync(worktreesRoot, { recursive: true });

  const events: WsServerMessage[] = [];
  const broadcast = (msg: WsServerMessage) => {
    events.push(msg);
  };

  const orchestrator = new Orchestrator({
    db,
    harnessesRoot,
    uploadsDir,
    worktreesRoot,
    apiBaseUrl: 'http://127.0.0.1:4310',
    broadcast,
  });
  // Stub start/spawn so dispatchOperatorFromCommander verifies routing & pool gates without spawning CLIs.
  (orchestrator as unknown as { enqueueOperatorStart: () => void }).enqueueOperatorStart = () => {};

  syncManagedSdkHarnesses({
    db,
    engines: orchestrator.listEngines(),
    listCredentials: () => store.listCredentials(),
  });

  const project = db.createProject({
    name: 'pool-test-proj',
    repoPath: repoDir,
    defaultBranch: 'main',
    commanderHarnessId: db.listHarnesses()[0]!.id,
    commanderModelId: 'claude-sonnet-4-6',
  });
  const commander = db.ensureCommanderSession(project);

  return {
    db,
    store,
    nodeId,
    apiA,
    apiB,
    codexSub,
    codexApi,
    project,
    commander,
    events,
    broadcast,
    orchestrator,
    cleanup: () => {
      orchestrator.dispose();
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    },
  };
}

test('operator_pool REST + MCP co-management, disambiguation, persistence & broadcast', async () => {
  const env = setupDualCredEnv();
  try {
    const app = createOperatorPoolRoutes({ db: env.db, broadcast: env.broadcast });

    // Default unconfigured state is backward-compatible (all enabled catalog routes allowed).
    const initialRes = await app.request('/api/operator-pool');
    assert.equal(initialRes.status, 200);
    const initial = (await initialRes.json()) as {
      configured: boolean;
      entries: unknown[];
      routes: Array<{ credentialId: string; harnessId: string; modelId: string; enabled: boolean }>;
    };
    assert.equal(initial.configured, false);
    const sonnetRoutes = initial.routes.filter((r) => r.modelId === 'claude-sonnet-4-6');
    assert.equal(sonnetRoutes.length, 2, 'must list both credentials for same-name model');
    assert.ok(sonnetRoutes.every((r) => r.enabled), 'unconfigured pool defaults all routes enabled');

    // Ambiguity check: passing only modelId without credentialId/harnessId must be rejected.
    const ambigRes = await app.request('/api/operator-pool/entries', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ modelId: 'claude-sonnet-4-6', enabled: false }),
    });
    assert.equal(ambigRes.status, 400);
    const ambigJson = (await ambigRes.json()) as { error: string };
    assert.match(ambigJson.error, /credentialId|harnessId/);
    assert.equal(env.db.getOperatorPoolConfig().configured, false, 'rejected mutation must not persist');

    // Disable Provider A's claude-sonnet-4-6 via REST (updatedBy: 'user').
    const disableRes = await app.request('/api/operator-pool/entries', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        credentialId: env.apiA.id,
        modelId: 'claude-sonnet-4-6',
        enabled: false,
      }),
    });
    assert.equal(disableRes.status, 200);
    const afterDisable = (await disableRes.json()) as {
      configured: boolean;
      updatedBy: string;
      routes: Array<{ credentialId: string; modelId: string; enabled: boolean }>;
    };
    assert.equal(afterDisable.configured, true);
    assert.equal(afterDisable.updatedBy, 'user');
    assert.equal(
      afterDisable.routes.find((r) => r.credentialId === env.apiA.id && r.modelId === 'claude-sonnet-4-6')?.enabled,
      false,
    );
    assert.equal(
      afterDisable.routes.find((r) => r.credentialId === env.apiB.id && r.modelId === 'claude-sonnet-4-6')?.enabled,
      true,
      'disabling Provider A must not affect Provider B',
    );
    assert.ok(env.events.some((e) => e.type === 'operator_pool.updated'));

    // Re-enable Provider A via Commander MCP mutation helper (updatedBy: 'commander').
    const eventsBefore = env.events.length;
    const mcpEnable = applyOperatorPoolMutation(
      env.db,
      env.broadcast,
      { action: 'enable', credentialId: env.apiA.id, modelId: 'claude-sonnet-4-6' },
      'commander',
    );
    assert.equal(mcpEnable.updatedBy, 'commander');
    assert.equal(
      mcpEnable.routes.find((r) => r.credentialId === env.apiA.id && r.modelId === 'claude-sonnet-4-6')?.enabled,
      true,
    );
    assert.equal(env.events.length, eventsBefore + 1);
    assert.equal(env.events.at(-1)?.type, 'operator_pool.updated');

    // Remove Provider B via MCP remove.
    const mcpRemove = applyOperatorPoolMutation(
      env.db,
      env.broadcast,
      { action: 'remove', credentialId: env.apiB.id, modelId: 'claude-sonnet-4-6' },
      'commander',
    );
    assert.equal(
      mcpRemove.routes.find((r) => r.credentialId === env.apiB.id && r.modelId === 'claude-sonnet-4-6')?.enabled,
      false,
    );

    // Batch PUT /api/operator-pool replaces entries cleanly.
    const putRes = await app.request('/api/operator-pool', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        entries: [
          { credentialId: env.apiB.id, modelId: 'claude-sonnet-4-6', enabled: true },
          { credentialId: env.codexApi.id, modelId: 'gpt-5.4', enabled: true },
        ],
      }),
    });
    assert.equal(putRes.status, 200);
    const afterPut = (await putRes.json()) as {
      entries: Array<{ credentialId: string; modelId: string; enabled: boolean }>;
    };
    assert.equal(afterPut.entries.length, 2);
  } finally {
    env.cleanup();
  }
});

test('MCP operator_pool enforces strict commander-only role & schema isolation', () => {
  const env = setupDualCredEnv();
  try {
    // 1) Role exposure check.
    assert.ok(
      getToolsForMcpRole('commander').some((t) => t.name === 'operator_pool'),
      'commander role must expose operator_pool',
    );
    assert.ok(
      !getToolsForMcpRole('global').some((t) => t.name === 'operator_pool'),
      'global/pelican role must NOT expose operator_pool',
    );
    assert.ok(
      !getToolsForMcpRole('goal_runner').some((t) => t.name === 'operator_pool'),
      'goal_runner role must NOT expose operator_pool',
    );
    assert.throws(() =>
      buildMcpToolRequest(
        'global',
        'operator_pool',
        { action: 'list' },
        { baseUrl: 'http://127.0.0.1:4310', projectId: env.project.id, commanderSessionId: env.commander.id, role: 'global' },
      ),
    );

    // Snapshot sensitive DB state before rejected calls.
    const credsBefore = JSON.stringify(env.store.listCredentialsInternal());
    const cmdBefore = JSON.stringify(env.db.getCommanderDefaults());
    const pelicanBefore = JSON.stringify(env.db.getPelicanModelConfig());

    // 2) Strict schema rejects forbidden fields and actions.
    const forbiddenPayloads = [
      { action: 'update_credential', credentialId: env.apiA.id, apiKey: 'hacked' },
      { action: 'add', credentialId: env.apiA.id, modelId: 'claude-sonnet-4-6', apiKey: 'sk-evil' },
      { action: 'add', credentialId: env.apiA.id, modelId: 'claude-sonnet-4-6', credential: {} },
      { action: 'add', credentialId: env.apiA.id, modelId: 'claude-sonnet-4-6', commanderModelId: 'x' },
      { action: 'add', credentialId: env.apiA.id, modelId: 'claude-sonnet-4-6', commanderHarnessId: 'x' },
      { action: 'add', credentialId: env.apiA.id, modelId: 'claude-sonnet-4-6', pelicanModelId: 'x' },
      { action: 'add', credentialId: env.apiA.id, modelId: 'claude-sonnet-4-6', pelicanHarnessId: 'x' },
      { action: 'set', entries: [{ credentialId: env.apiA.id, modelId: 'claude-sonnet-4-6', apiKey: 'nope' }] },
    ];
    for (const bad of forbiddenPayloads) {
      const parsed = McpOperatorPoolRequestSchema.safeParse(bad);
      assert.equal(parsed.success, false, `must reject forbidden payload: ${JSON.stringify(bad)}`);
    }

    // 3) Valid operator_pool mutation leaves credentials, commander, and pelican byte-identical.
    applyOperatorPoolMutation(
      env.db,
      env.broadcast,
      { action: 'add', credentialId: env.apiA.id, modelId: 'claude-sonnet-4-6' },
      'commander',
    );
    assert.equal(JSON.stringify(env.store.listCredentialsInternal()), credsBefore);
    assert.equal(JSON.stringify(env.db.getCommanderDefaults()), cmdBefore);
    assert.equal(JSON.stringify(env.db.getPelicanModelConfig()), pelicanBefore);
  } finally {
    env.cleanup();
  }
});

test('list_nodes_and_capabilities and dispatch_operator disambiguate same-name models by credentialId', async () => {
  const env = setupDualCredEnv();
  try {
    const snap = env.orchestrator.getCapabilitiesSnapshot(env.project.id);
    const sonnetHarnesses = snap.harnesses.filter((h) =>
      h.models.some((m) => m.id === 'claude-sonnet-4-6'),
    );
    assert.equal(sonnetHarnesses.length, 2);

    const hA = sonnetHarnesses.find((h) => h.credentialId === env.apiA.id);
    const hB = sonnetHarnesses.find((h) => h.credentialId === env.apiB.id);
    assert.ok(hA && hB, 'both API credentials must appear distinctly');
    assert.equal(hA.credentialName, 'Provider A');
    assert.equal(hA.credentialKind, 'api');
    assert.equal(hB.credentialName, 'Provider B');
    assert.equal(hB.credentialKind, 'api');
    assert.equal(hA.models[0]?.credentialId, env.apiA.id);
    assert.equal(hA.models[0]?.credentialName, 'Provider A');
    assert.equal(hB.models[0]?.credentialId, env.apiB.id);
    assert.equal(hB.models[0]?.credentialName, 'Provider B');

    // Codex subscription vs Codex API credential.
    const gptHarnesses = snap.harnesses.filter((h) => h.models.some((m) => m.id === 'gpt-5.4'));
    assert.equal(gptHarnesses.length, 2);
    const hCodexSub = gptHarnesses.find((h) => h.credentialId === env.codexSub.id);
    const hCodexApi = gptHarnesses.find((h) => h.credentialId === env.codexApi.id);
    assert.ok(hCodexSub && hCodexApi, 'Codex subscription and API must appear distinctly');
    assert.equal(hCodexSub.credentialKind, 'subscription');
    assert.equal(hCodexApi.credentialKind, 'api');

    // Dispatch explicitly to Provider B via credentialId + modelId.
    const opB = await env.orchestrator.dispatchOperatorFromCommander({
      projectId: env.project.id,
      commanderSessionId: env.commander.id,
      title: 'Test dispatch B',
      credentialId: env.apiB.id,
      modelId: 'claude-sonnet-4-6',
      writeAccess: 'readonly',
      prompt: 'noop',
    });
    assert.equal(opB.harnessId, hB.id, 'must dispatch to Provider B synthesized harness');

    // Dispatch explicitly to Codex subscription via credentialId + modelId.
    const opSub = await env.orchestrator.dispatchOperatorFromCommander({
      projectId: env.project.id,
      commanderSessionId: env.commander.id,
      title: 'Test dispatch Codex sub',
      credentialId: env.codexSub.id,
      modelId: 'gpt-5.4',
      writeAccess: 'readonly',
      prompt: 'noop',
    });
    assert.equal(opSub.harnessId, hCodexSub.id, 'must dispatch to Codex subscription harness');

    // Configure operator pool to disable Provider A and Codex API.
    applyOperatorPoolMutation(
      env.db,
      env.broadcast,
      { action: 'disable', credentialId: env.apiA.id, modelId: 'claude-sonnet-4-6' },
      'commander',
    );
    const filteredSnap = env.orchestrator.getCapabilitiesSnapshot(env.project.id);
    assert.equal(filteredSnap.operatorPoolSummary.configured, true);
    const remainingSonnet = filteredSnap.recommendedRoutes.filter(
      (r) => r.modelId === 'claude-sonnet-4-6',
    );
    assert.ok(
      remainingSonnet.every((r) => r.credentialId !== env.apiA.id),
      'disabled route must be excluded from recommendedRoutes',
    );

    // Dispatching to disabled Provider A must be rejected clearly.
    await assert.rejects(
      () =>
        env.orchestrator.dispatchOperatorFromCommander({
          projectId: env.project.id,
          commanderSessionId: env.commander.id,
          title: 'Should fail',
          credentialId: env.apiA.id,
          modelId: 'claude-sonnet-4-6',
          writeAccess: 'readonly',
          prompt: 'noop',
        }),
      /Operator 派发池|禁用/,
    );
  } finally {
    env.cleanup();
  }
});

test('operator pool weight: legacy fallback to 50, PATCH/MCP update preserves other routes, recommendedRoutes reflects score delta and weight', async () => {
  const env = setupDualCredEnv();
  try {
    // 1. Legacy JSON without `weight` defaults to 50 on read.
    env.db.setSetting(
      'operator_pool',
      JSON.stringify({
        configured: false,
        entries: [
          {
            credentialId: env.apiA.id,
            harnessId: 'claude-code-legacy',
            modelId: 'claude-sonnet-4-6',
            enabled: true,
          },
        ],
        updatedAt: new Date('2026-01-01T00:00:00.000Z').toISOString(),
        updatedBy: 'system',
      }),
    );
    const legacyCfg = env.db.getOperatorPoolConfig();
    assert.equal(legacyCfg.entries[0]?.weight, 50);

    // 2. MCP tool schema exposes optional integer weight 0-100.
    const poolTool = getToolsForMcpRole('commander').find((t) => t.name === 'operator_pool');
    assert.ok(poolTool, 'operator_pool tool must exist for commander');
    const props = poolTool!.inputSchema.properties as Record<string, Record<string, unknown>>;
    assert.equal(props.weight?.type, 'integer');
    assert.equal(props.weight?.minimum, 0);
    assert.equal(props.weight?.maximum, 100);
    const entriesSchema = props.entries as { items: { properties: Record<string, Record<string, unknown>> } };
    assert.equal(entriesSchema.items.properties.weight?.type, 'integer');

    // Reset to unconfigured so we verify first PATCH seeds all other enabled routes.
    env.db.resetOperatorPool('user');
    assert.equal(env.db.getOperatorPoolConfig().configured, false);

    // 3. REST PATCH updating only weight on Provider A (when configured === false)
    // must keep Provider B and Codex routes enabled.
    const app = createOperatorPoolRoutes({ db: env.db, broadcast: env.broadcast });
    const patchRes = await app.request('/api/operator-pool/entries', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        credentialId: env.apiA.id,
        modelId: 'claude-sonnet-4-6',
        weight: 80,
      }),
    });
    assert.equal(patchRes.status, 200);
    const patchJson = (await patchRes.json()) as {
      configured: boolean;
      routes: Array<{ credentialId: string; modelId: string; enabled: boolean; weight: number }>;
    };
    assert.equal(patchJson.configured, true);
    const routeA = patchJson.routes.find(
      (r) => r.credentialId === env.apiA.id && r.modelId === 'claude-sonnet-4-6',
    );
    const routeB = patchJson.routes.find(
      (r) => r.credentialId === env.apiB.id && r.modelId === 'claude-sonnet-4-6',
    );
    assert.ok(routeA && routeB);
    assert.equal(routeA!.enabled, true);
    assert.equal(routeA!.weight, 80);
    assert.equal(routeB!.enabled, true, 'other routes must stay enabled on weight-only PATCH');
    assert.equal(routeB!.weight, 50);

    // 4. MCP mutation lowers Provider B weight to 20 without disabling anything.
    const mcpParsed = McpOperatorPoolRequestSchema.parse({
      action: 'enable',
      credentialId: env.apiB.id,
      modelId: 'claude-sonnet-4-6',
      weight: 20,
    });
    applyOperatorPoolMutation(env.db, env.broadcast, mcpParsed, 'commander');

    // 5. getCapabilitiesSnapshot reflects weight and +36 score delta in recommendedRoutes.
    const snap = env.orchestrator.getCapabilitiesSnapshot(env.project.id);
    const recA = snap.recommendedRoutes.find(
      (r) => r.credentialId === env.apiA.id && r.modelId === 'claude-sonnet-4-6',
    );
    const recB = snap.recommendedRoutes.find(
      (r) => r.credentialId === env.apiB.id && r.modelId === 'claude-sonnet-4-6',
    );
    assert.ok(recA && recB, 'both Provider A and B must appear in recommendedRoutes');
    assert.equal(recA!.weight, 80);
    assert.equal(recB!.weight, 20);
    assert.ok(
      Math.abs((recA!.score - recB!.score) - 36) < 0.2,
      `expected ~36 score delta, got ${recA!.score} - ${recB!.score}`,
    );
    assert.ok(
      snap.recommendedRoutes.indexOf(recA!) < snap.recommendedRoutes.indexOf(recB!),
      'higher-weight Provider A must rank before lower-weight Provider B',
    );
    assert.ok(recA!.reasons.some((r) => r.includes('配额权重 +18 (80)')));
    assert.ok(recB!.reasons.some((r) => r.includes('配额权重 -18 (20)')));
  } finally {
    env.cleanup();
  }
});

test('operator_pool MCP scope=project supports get/enable/disable/set/reset with cross-project isolation', () => {
  const env = setupDualCredEnv();
  try {
    // 1. Verify MCP tool schema exposes scope/projectId and get/reset actions.
    const tools = getToolsForMcpRole('commander');
    const poolTool = tools.find((t) => t.name === 'operator_pool');
    assert.ok(poolTool, 'operator_pool tool must exist for commander');
    const props = poolTool!.inputSchema.properties as Record<string, Record<string, unknown>>;
    assert.deepEqual(props.scope?.enum, ['global', 'project']);
    assert.equal(props.projectId?.type, 'string');
    const actions = props.action?.enum as string[];
    assert.ok(actions.includes('get'));
    assert.ok(actions.includes('reset'));

    // 2. Create a second project B to verify strict cross-project isolation.
    const projB = env.db.createProject({
      name: 'pool-test-proj-b',
      repoPath: env.project.repoPath,
      defaultBranch: 'main',
      commanderHarnessId: env.db.listHarnesses()[0]!.id,
      commanderModelId: 'claude-sonnet-4-6',
    });

    // 3. Initial project get returns credential -> model groups.
    const getReq = McpOperatorPoolRequestSchema.parse({
      scope: 'project',
      action: 'get',
      commanderSessionId: env.commander.id,
    });
    const initial = applyProjectOperatorPoolMutation(env.db, env.broadcast, getReq);
    assert.equal(initial.scope, 'project');
    assert.equal(initial.projectId, env.project.id);
    assert.equal(initial.overrides.length, 0);
    const groupA = initial.groups.find((g) => g.credentialId === env.apiA.id);
    assert.ok(groupA && groupA.models.length > 0);
    assert.equal(groupA!.models[0]!.modelId, 'claude-sonnet-4-6');
    assert.equal(groupA!.models[0]!.enabled, true);

    // 4. Disable by credentialId + modelId only affects Project A and broadcasts harnesses.updated.
    const eventsBefore = env.events.length;
    const afterDisable = applyProjectOperatorPoolMutation(
      env.db,
      env.broadcast,
      McpOperatorPoolRequestSchema.parse({
        scope: 'project',
        action: 'disable',
        credentialId: env.apiA.id,
        modelId: 'claude-sonnet-4-6',
        commanderSessionId: env.commander.id,
      }),
    );
    const disabledModelA = afterDisable.groups
      .find((g) => g.credentialId === env.apiA.id)
      ?.models.find((m) => m.modelId === 'claude-sonnet-4-6');
    assert.equal(disabledModelA?.enabled, false);
    const modelB = afterDisable.groups
      .find((g) => g.credentialId === env.apiB.id)
      ?.models.find((m) => m.modelId === 'claude-sonnet-4-6');
    assert.equal(modelB?.enabled, true, 'disabling Provider A must not affect Provider B');
    assert.ok(
      env.events.slice(eventsBefore).some((e) => e.type === 'harnesses.updated'),
      'project whitelist mutation must broadcast harnesses.updated',
    );
    assert.equal(env.db.listProjectModelOverrides(projB.id).length, 0, 'Project B must remain untouched');

    // 5. Cross-project isolation: Commander A passing Project B's id must throw.
    assert.throws(
      () =>
        applyProjectOperatorPoolMutation(
          env.db,
          env.broadcast,
          McpOperatorPoolRequestSchema.parse({
            scope: 'project',
            projectId: projB.id,
            action: 'disable',
            credentialId: env.apiB.id,
            modelId: 'claude-sonnet-4-6',
            commanderSessionId: env.commander.id,
          }),
        ),
      /禁止越项目/,
    );
    assert.equal(env.db.listProjectModelOverrides(projB.id).length, 0);

    // 6. Re-enable and then reset clears all project overrides.
    const afterEnable = applyProjectOperatorPoolMutation(
      env.db,
      env.broadcast,
      McpOperatorPoolRequestSchema.parse({
        scope: 'project',
        action: 'enable',
        credentialId: env.apiA.id,
        modelId: 'claude-sonnet-4-6',
        commanderSessionId: env.commander.id,
      }),
    );
    assert.equal(
      afterEnable.groups
        .find((g) => g.credentialId === env.apiA.id)
        ?.models.find((m) => m.modelId === 'claude-sonnet-4-6')?.enabled,
      true,
    );

    const afterReset = applyProjectOperatorPoolMutation(
      env.db,
      env.broadcast,
      McpOperatorPoolRequestSchema.parse({
        scope: 'project',
        action: 'reset',
        commanderSessionId: env.commander.id,
      }),
    );
    assert.equal(afterReset.overrides.length, 0);
  } finally {
    env.cleanup();
  }
});
