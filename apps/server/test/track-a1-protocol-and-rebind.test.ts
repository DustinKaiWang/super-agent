import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { SuperAgentDb, isKnownAdapterId } from '../src/db.ts';
import { Orchestrator } from '../src/orchestrator.ts';
import { normalizeCommanderFailoverConfig } from '../src/commander-resilience.ts';
import { createCredentialRoutes } from '../src/routes/credentials.ts';
import { resolveEffectiveModelProtocols } from '../src/credentials/model-protocols.ts';
import { deriveModelsForSdkHarness } from '../src/credentials/credential-store.ts';
import { resolveCredentialCandidates } from '../src/credentials/credential-probe.ts';
import type { CredentialProtocol } from '@super-agent/protocol';

/* ============================================================
   Shared helpers
   ============================================================ */

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function buildCredentialApp(db: SuperAgentDb, fetchImpl?: typeof fetch): Hono {
  const app = new Hono();
  app.route('/api/credentials', createCredentialRoutes({ store: db.getCredentialStore(), fetchImpl }));
  return app;
}

async function requestJson(
  app: Hono,
  route: string,
  method: string,
  body?: unknown,
): Promise<{ res: Response; text: string; json: Record<string, unknown> }> {
  const res = await app.request(route, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { res, text, json: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

function makeRepo(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sa-track-a1-repo-'));
}

interface CapturedTurn {
  harnessId: string;
  sessionId: string;
  model: string;
  provider?: { apiKey?: string; credentialId?: string };
}

interface OrchestratorInternals {
  harnessManager: { runTurn: (input: CapturedTurn) => string; cancelSession: () => void };
  handleHarnessEvent: (harnessId: string, event: unknown) => Promise<void>;
}

function makeOrchestrator(db: SuperAgentDb): {
  orchestrator: Orchestrator;
  turns: CapturedTurn[];
  emit: (harnessId: string, event: unknown) => Promise<void>;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-track-a1-orch-'));
  const turns: CapturedTurn[] = [];
  const orchestrator = new Orchestrator({
    db,
    harnessesRoot: path.join(root, 'harnesses'),
    uploadsDir: path.join(root, 'uploads'),
    worktreesRoot: path.join(root, 'worktrees'),
    apiBaseUrl: 'http://127.0.0.1:1',
    broadcast: () => {},
  });
  const internal = orchestrator as unknown as OrchestratorInternals;
  internal.harnessManager.runTurn = (input) => {
    turns.push(input);
    return 'stub_req';
  };
  internal.harnessManager.cancelSession = () => {};
  return {
    orchestrator,
    turns,
    emit: (harnessId, event) => internal.handleHarnessEvent(harnessId, event),
  };
}

/* ============================================================
   Task 1 — model protocol inheritance
   ============================================================ */

test('resolveEffectiveModelProtocols: empty / undefined inherits enabled upstreams, explicit list intersects', () => {
  // Empty or missing declaration → follow the credential's enabled upstreams.
  assert.deepEqual(resolveEffectiveModelProtocols([], ['anthropic', 'openai-chat']), [
    'anthropic',
    'openai-chat',
  ]);
  assert.deepEqual(resolveEffectiveModelProtocols(undefined, ['openai-responses']), [
    'openai-responses',
  ]);
  // Explicit declaration → intersection (legacy rows and deliberate overrides).
  assert.deepEqual(
    resolveEffectiveModelProtocols(['anthropic', 'openai-chat'], ['openai-chat', 'anthropic']),
    ['anthropic', 'openai-chat'],
  );
  assert.deepEqual(resolveEffectiveModelProtocols(['anthropic'], ['openai-chat']), []);
  assert.deepEqual(resolveEffectiveModelProtocols(['anthropic'], []), []);
  assert.deepEqual(resolveEffectiveModelProtocols([], []), []);
  // Pure function: inputs are never mutated.
  const model: CredentialProtocol[] = ['anthropic'];
  const enabled: CredentialProtocol[] = ['anthropic', 'openai-chat'];
  resolveEffectiveModelProtocols(model, enabled);
  assert.deepEqual(model, ['anthropic']);
  assert.deepEqual(enabled, ['anthropic', 'openai-chat']);
});

test('models with empty protocols inherit credential upstreams for derivation and candidate resolution', () => {
  const db = new SuperAgentDb(':memory:');
  const store = db.getCredentialStore();
  const cred = store.createCredential({
    name: 'Auto Pulled',
    apiKey: 'sk-auto-inherit-1234',
    endpoints: [
      { protocol: 'anthropic', baseUrl: 'https://anthropic.example.com' },
      { protocol: 'openai-chat', baseUrl: 'https://chat.example.com/v1' },
      { protocol: 'openai-responses', baseUrl: 'https://resp.example.com/v1', enabled: false },
    ],
    models: [
      { id: 'auto-model', name: 'Auto Model', protocols: [] },
      { id: 'anthropic-only', name: 'Anthropic Only', protocols: ['anthropic'] },
    ],
  });

  const derived = deriveModelsForSdkHarness(
    db.getRawDb(),
    { id: 'cc-1', adapterId: 'claude-code', mode: 'sdk' },
    [],
  );
  assert.deepEqual(
    derived.map((m) => m.id),
    ['auto-model', 'anthropic-only'],
  );
  assert.equal(derived[0].credentialId, cred.id);

  const credentials = store.listCredentialsInternal();
  for (const protocol of ['anthropic', 'openai-chat'] as const) {
    const candidates = resolveCredentialCandidates(credentials, { protocol, modelId: 'auto-model' });
    assert.deepEqual(
      candidates.map((c) => c.credentialId),
      [cred.id],
      `auto model must resolve on ${protocol}`,
    );
  }
  // A disabled endpoint is never inherited.
  assert.deepEqual(
    resolveCredentialCandidates(credentials, { protocol: 'openai-responses', modelId: 'auto-model' }),
    [],
  );
  // Explicit protocols keep the strict intersection semantics.
  assert.deepEqual(
    resolveCredentialCandidates(credentials, { protocol: 'openai-chat', modelId: 'anthropic-only' }),
    [],
  );
  db.close();
});

/* ============================================================
   Task 1 — protocol-less model pull (auto aggregation)
   ============================================================ */

test('saved fetch-models without protocol aggregates enabled endpoints, dedupes by id and saves protocols: []', async () => {
  const db = new SuperAgentDb(':memory:');
  const secret = 'sk-auto-agg-1234';
  const calls: string[] = [];
  const fakeFetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push(url);
    if (url.startsWith('https://anthropic.example.com')) {
      return jsonResponse({
        data: [
          { id: 'claude-opus-4-6', display_name: 'Opus' },
          { id: 'shared-model', display_name: 'Shared (anthropic)' },
        ],
      });
    }
    if (url.startsWith('https://chat.example.com')) {
      return jsonResponse({ data: [{ id: 'gpt-5' }, { id: 'shared-model', display_name: 'Shared (chat)' }] });
    }
    return jsonResponse({ error: 'must not be called' }, 500);
  }) as typeof fetch;
  const app = buildCredentialApp(db, fakeFetch);
  const cred = db.getCredentialStore().createCredential({
    name: 'Multi Upstream',
    apiKey: secret,
    endpoints: [
      { protocol: 'anthropic', baseUrl: 'https://anthropic.example.com' },
      { protocol: 'openai-chat', baseUrl: 'https://chat.example.com/v1' },
      // Disabled endpoint (and one without Base URL) must never be queried.
      { protocol: 'openai-responses', baseUrl: 'https://resp.example.com/v1', enabled: false },
    ],
    models: [{ id: 'existing', name: 'Existing', protocols: ['openai-chat'] }],
  });

  const pulled = await requestJson(app, `/api/credentials/${cred.id}/fetch-models`, 'POST', {});
  assert.equal(pulled.res.status, 200);
  assert.deepEqual(pulled.json.models, [
    { id: 'claude-opus-4-6', name: 'Opus' },
    { id: 'shared-model', name: 'Shared (anthropic)' },
    { id: 'gpt-5', name: 'gpt-5' },
  ]);
  assert.deepEqual(pulled.json.warnings, []);
  assert.equal(
    calls.some((url) => url.startsWith('https://resp.example.com')),
    false,
    'disabled endpoints must not be queried',
  );
  assert.equal(pulled.text.includes(secret), false);
  // Preview only: nothing persisted yet.
  assert.equal(db.getCredentialStore().getCredentialInternal(cred.id)?.models.length, 1);

  // Explicit `auto` behaves exactly like an omitted protocol.
  const auto = await requestJson(app, `/api/credentials/${cred.id}/models`, 'POST', { protocol: 'auto' });
  assert.equal(auto.res.status, 200);
  assert.deepEqual(auto.json.models, pulled.json.models);

  const saved = await requestJson(app, `/api/credentials/${cred.id}/fetch-models`, 'POST', { save: true });
  assert.equal(saved.res.status, 200);
  const stored = db.getCredentialStore().getCredentialInternal(cred.id)!;
  assert.deepEqual(
    stored.models.map((m) => m.id).sort(),
    ['claude-opus-4-6', 'existing', 'gpt-5', 'shared-model'],
  );
  for (const model of stored.models) {
    if (model.id === 'existing') {
      assert.deepEqual(model.protocols, ['openai-chat'], 'existing explicit protocols are preserved');
    } else {
      assert.deepEqual(model.protocols, [], 'auto-pulled models follow the credential');
    }
  }
  db.close();
});

test('auto aggregation degrades a failing endpoint to a warning and only errors when all endpoints fail', async () => {
  const db = new SuperAgentDb(':memory:');
  const secret = 'sk-auto-partial-5678';
  let chatHealthy = false;
  const fakeFetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith('https://anthropic.example.com')) {
      return jsonResponse({ data: [{ id: 'claude-opus-4-6' }] });
    }
    if (chatHealthy) return jsonResponse({ data: [{ id: 'gpt-5' }] });
    return jsonResponse({ error: 'upstream down' }, 500);
  }) as typeof fetch;
  const app = buildCredentialApp(db, fakeFetch);
  const cred = db.getCredentialStore().createCredential({
    name: 'Partial',
    apiKey: secret,
    endpoints: [
      { protocol: 'anthropic', baseUrl: 'https://anthropic.example.com' },
      { protocol: 'openai-chat', baseUrl: 'https://chat.example.com/v1' },
    ],
    models: [],
  });

  // One endpoint fails → 200 with the healthy models plus a failure summary.
  const partial = await requestJson(app, `/api/credentials/${cred.id}/fetch-models`, 'POST', {});
  assert.equal(partial.res.status, 200);
  assert.deepEqual(partial.json.models, [{ id: 'claude-opus-4-6', name: 'claude-opus-4-6' }]);
  assert.equal((partial.json.warnings as string[]).length, 1);
  assert.match((partial.json.warnings as string[])[0], /openai-chat/);
  assert.deepEqual(
    (partial.json.failures as Array<{ protocol: string }>).map((f) => f.protocol),
    ['openai-chat'],
  );
  assert.equal(partial.text.includes(secret), false);

  // No usable endpoint at all → aggregated error (never a silent empty list).
  const emptyCred = db.getCredentialStore().createCredential({
    name: 'No Usable Endpoint',
    apiKey: secret,
    endpoints: [{ protocol: 'anthropic', baseUrl: 'https://anthropic.example.com', enabled: false }],
    models: [],
  });
  const none = await requestJson(app, `/api/credentials/${emptyCred.id}/fetch-models`, 'POST', {});
  assert.equal(none.res.status, 400);
  assert.match(String(none.json.error), /未配置可用的协议端点/);

  // Every queried endpoint failing → aggregated error listing each protocol.
  const allFailApp = buildCredentialApp(
    db,
    (async () => jsonResponse({ error: 'down' }, 503)) as typeof fetch,
  );
  const allFailed = await requestJson(allFailApp, `/api/credentials/${cred.id}/fetch-models`, 'POST', {});
  assert.equal(allFailed.res.status, 400);
  assert.match(String(allFailed.json.error), /所有协议端点拉取模型均失败/);
  assert.match(String(allFailed.json.error), /anthropic/);
  assert.match(String(allFailed.json.error), /openai-chat/);
  assert.equal(allFailed.text.includes(secret), false);
  db.close();
});

test('anonymous fetch-models supports omitted protocol via credentialId or draft Base URL', async () => {
  const db = new SuperAgentDb(':memory:');
  const secret = 'sk-auto-anon-9012';
  const calls: string[] = [];
  const fakeFetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push(url);
    if (url === 'https://draft.example.com/v1/models') {
      return jsonResponse({ data: [{ id: 'draft-model', display_name: 'Draft Model' }] });
    }
    if (url.startsWith('https://saved.example.com')) {
      return jsonResponse({ data: [{ id: 'saved-model', display_name: 'Saved Model' }] });
    }
    return jsonResponse({ error: 'not found' }, 404);
  }) as typeof fetch;
  const app = buildCredentialApp(db, fakeFetch);
  const cred = db.getCredentialStore().createCredential({
    name: 'Saved',
    apiKey: secret,
    endpoints: [{ protocol: 'anthropic', baseUrl: 'https://saved.example.com' }],
    models: [],
  });

  // credentialId + no protocol → aggregate the saved credential's enabled endpoints.
  const byCredential = await requestJson(app, '/api/credentials/fetch-models', 'POST', {
    credentialId: cred.id,
  });
  assert.equal(byCredential.res.status, 200);
  assert.deepEqual(byCredential.json.models, [{ id: 'saved-model', name: 'Saved Model' }]);
  assert.ok(calls.some((url) => url.startsWith('https://saved.example.com')));

  // Draft Base URL only (no credential) → both model-list shapes are probed.
  calls.length = 0;
  const draft = await requestJson(app, '/api/credentials/models', 'POST', {
    protocol: 'auto',
    baseUrl: 'https://draft.example.com',
    apiKey: secret,
  });
  assert.equal(draft.res.status, 200);
  assert.deepEqual(draft.json.models, [{ id: 'draft-model', name: 'Draft Model' }]);
  // Both shapes normalize to the same OpenAI-style model list URL; the merged
  // result must still contain the model exactly once.
  assert.ok(calls.includes('https://draft.example.com/v1/models'));
  assert.equal(calls.filter((url) => url === 'https://draft.example.com/v1/models').length, 2);

  // Explicit protocol keeps the legacy single-endpoint contract.
  const explicit = await requestJson(app, '/api/credentials/fetch-models', 'POST', {
    protocol: 'anthropic',
    baseUrl: 'https://draft.example.com',
    apiKey: secret,
  });
  assert.equal(explicit.res.status, 200);
  assert.deepEqual(explicit.json.models, [{ id: 'draft-model', name: 'Draft Model' }]);
  assert.equal(Object.prototype.hasOwnProperty.call(explicit.json, 'warnings'), false);

  // Auto without credentialId and without baseUrl is rejected with guidance.
  const missing = await requestJson(app, '/api/credentials/fetch-models', 'POST', { apiKey: secret });
  assert.equal(missing.res.status, 400);
  assert.match(String(missing.json.error), /credentialId/);
  db.close();
});

/* ============================================================
   Task 2 — fallback engine auto-switch is off by default and hard-gated at runtime
   ============================================================ */

test('failover default is off and the runtime never auto-switches to the fallback harness', async () => {
  assert.equal(normalizeCommanderFailoverConfig(undefined).enabled, false);
  assert.equal(normalizeCommanderFailoverConfig({}).enabled, false);
  assert.equal(normalizeCommanderFailoverConfig({ enabled: 'yes' }).enabled, false);
  // DB field / API stay backward compatible: an explicit `true` is preserved.
  assert.equal(normalizeCommanderFailoverConfig({ enabled: true }).enabled, true);

  const db = new SuperAgentDb(':memory:');
  const harnessA = db.createHarness({ adapterId: 'claude-code', name: 'Claude A', mode: 'sdk' });
  const harnessB = db.createHarness({ adapterId: 'codex', name: 'Codex B', mode: 'sdk' });
  const store = db.getCredentialStore();
  store.createCredential({
    name: 'Key A',
    apiKey: 'sk-key-aaaaaaaa1111',
    priority: 0,
    endpoints: [{ protocol: 'anthropic', baseUrl: 'https://a.example' }],
    models: [
      {
        id: 'claude-opus-4-6',
        name: 'Opus',
        protocols: ['anthropic'],
        defaultPerm: 'workspace-auto',
        enabled: true,
      },
    ],
  });
  store.createCredential({
    name: 'Key C',
    apiKey: 'sk-key-cccccccc3333',
    priority: 0,
    endpoints: [{ protocol: 'openai-responses', baseUrl: 'https://c.example' }],
    models: [
      {
        id: 'gpt-5-codex',
        name: 'GPT-5 Codex',
        protocols: ['openai-responses'],
        defaultPerm: 'workspace-auto',
        enabled: true,
      },
    ],
  });

  const { orchestrator, turns, emit } = makeOrchestrator(db);
  const project = await orchestrator.createProject({ name: 'failover-gate', repoPath: makeRepo() });
  const commander = db.getCommanderSession(project.id)!;
  assert.equal(commander.harnessId, harnessA.id);

  // Legacy DB shape: explicitly enabled + a leftover fallback chain.
  const persisted = db.saveCommanderFailoverConfig({
    enabled: true,
    fallbackChain: [{ harnessId: harnessB.id, modelId: 'gpt-5-codex' }],
  });
  assert.equal(persisted.enabled, true);
  orchestrator.reloadCommanderFailoverConfig();

  await orchestrator.sendUserMessage(commander.id, '请检查构建');
  assert.equal(turns.length, 1);
  assert.equal(turns[0].harnessId, 'claude-code');

  await emit('claude-code', {
    type: 'error',
    sessionId: commander.id,
    code: 'HTTP_429',
    message: '429 Too Many Requests',
  });

  assert.equal(turns.length, 1, 'fallback harness must never be dispatched automatically');
  const after = db.getSession(commander.id)!;
  assert.equal(after.harnessId, harnessA.id);
  assert.equal(after.modelId, 'claude-opus-4-6');
  assert.equal(after.status, 'failed');
  assert.equal(orchestrator.getCommanderFailoverStatus(commander.id).stickyActive, false);
  assert.ok(
    db.listSessionEvents(commander.id).some((ev) => ev.type === 'error'),
    'the original error must reach the timeline',
  );
  orchestrator.dispose();
  db.close();
});

/* ============================================================
   Task 3 — retired / disabled engine self-heal + runtime guard
   ============================================================ */

function seedRetiredEngineDb(dbPath: string): void {
  // First open creates the schema; the raw rows below emulate a legacy database
  // whose project / sessions / settings are still bound to the removed
  // `deepseek` adapter (`deepseek-gzmxkb`, already disabled).
  const bootstrap = new SuperAgentDb(dbPath);
  bootstrap.close();
  const raw = new DatabaseSync(dbPath);
  const now = '2026-01-01T00:00:00.000Z';
  raw.exec(`
    INSERT INTO harnesses (id, adapter_id, name, enabled, mode) VALUES
      ('claude-main', 'claude-code', 'Claude', 1, 'sdk'),
      ('deepseek-gzmxkb', 'deepseek', 'DeepSeek (retired)', 0, 'sdk');
    INSERT INTO models (harness_id, id, name) VALUES
      ('claude-main', 'claude-opus-4-6', 'Claude Opus'),
      ('deepseek-gzmxkb', 'deepseek-chat', 'DeepSeek Chat');
    INSERT INTO projects (id, name, repo_path, default_branch, commander_harness_id, commander_model_id, created_at) VALUES
      ('p-old', 'Old Project', '/tmp/p-old', 'main', 'deepseek-gzmxkb', 'deepseek-chat', '${now}');
    INSERT INTO sessions (id, project_id, role, title, status, node_id, harness_id, model_id, provider_session_id, branch, base_branch, worktree_path, permission_level, created_at, updated_at) VALUES
      ('s-cmd', 'p-old', 'commander', 'Commander', 'idle', 'local-legacy', 'deepseek-gzmxkb', 'deepseek-chat', 'ps_old', 'main', 'main', '/tmp/p-old', 'workspace-auto', '${now}', '${now}'),
      ('s-pelican', 'p-old', 'pelican', 'Pelican', 'idle', 'local-legacy', 'deepseek-gzmxkb', 'deepseek-chat', 'ps_old_2', 'main', 'main', '/tmp/p-old', 'workspace-auto', '${now}', '${now}');
    INSERT INTO app_settings (key, value) VALUES
      ('commander_default_harness', 'deepseek-gzmxkb'),
      ('commander_default_model', 'deepseek-chat'),
      ('commander_default_credential_id', 'cred-retired'),
      ('pelican_model_config', '{"credentialId":"cred-retired","harnessId":"deepseek-gzmxkb","modelId":"deepseek-chat"}');
  `);
  raw.close();
}

test('startup self-heal rebinds retired deepseek engine in settings, projects and Commander / Pelican sessions', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-track-a1-rebind-'));
  const dbPath = path.join(dir, 'legacy.db');
  seedRetiredEngineDb(dbPath);

  const db = new SuperAgentDb(dbPath);

  // Retired adapter is no longer a known engine (bootstrap filters such ghost rows).
  assert.equal(isKnownAdapterId('deepseek'), false);
  assert.equal(isKnownAdapterId('claude-code'), true);

  // Global default + independent Pelican route.
  assert.equal(db.getSetting('commander_default_harness'), 'claude-main');
  assert.equal(db.getSetting('commander_default_model'), 'claude-opus-4-6');
  assert.equal(db.getSetting('commander_default_credential_id'), '');
  assert.deepEqual(db.getPelicanModelConfig(), {
    credentialId: null,
    harnessId: 'claude-main',
    modelId: 'claude-opus-4-6',
  });

  // Project binding.
  const project = db.getProject('p-old')!;
  assert.equal(project.commanderHarnessId, 'claude-main');
  assert.equal(project.commanderModelId, 'claude-opus-4-6');

  // Active Commander / Pelican sessions: rebound, provider session cleared.
  for (const sessionId of ['s-cmd', 's-pelican']) {
    const session = db.getSession(sessionId)!;
    assert.equal(session.harnessId, 'claude-main', `${sessionId} must leave the retired engine`);
    assert.equal(session.modelId, 'claude-opus-4-6');
    assert.equal(session.providerSessionId, null, 'cross-engine rebind must not resume the old engine');
  }

  // The retired row itself stays (history integrity) but disabled.
  const retired = db.listHarnesses().find((h) => h.id === 'deepseek-gzmxkb');
  assert.ok(retired);
  assert.equal(retired?.enabled, false);
  db.close();

  // Idempotent: reopening rewrites nothing.
  const reopened = new SuperAgentDb(dbPath);
  assert.equal(reopened.getProject('p-old')?.commanderHarnessId, 'claude-main');
  assert.equal(reopened.getSession('s-cmd')?.harnessId, 'claude-main');
  assert.equal(reopened.getSetting('commander_default_harness'), 'claude-main');
  reopened.close();

  fs.rmSync(dir, { recursive: true, force: true });
});

test('runtime guard rebinds a disabled / retired engine before a turn and clears the provider session', async () => {
  const db = new SuperAgentDb(':memory:');
  const good = db.createHarness({ adapterId: 'claude-code', name: 'Claude', mode: 'sdk' });
  db.addCustomModel({
    harnessId: good.id,
    id: 'claude-opus-4-6',
    name: 'Opus',
    requestModel: 'claude-opus-4-6',
    enabled: true,
  });
  const disabled = db.createHarness({ adapterId: 'claude-code', name: 'Disabled', mode: 'sdk' });
  db.updateHarness(disabled.id, { enabled: false });
  // A retired adapter row as left behind by legacy databases.
  db.getRawDb()
    .prepare(
      `INSERT INTO harnesses (id, adapter_id, name, enabled, mode) VALUES ('deepseek-gzmxkb', 'deepseek', 'DeepSeek', 0, 'sdk')`,
    )
    .run();

  const { orchestrator, turns } = makeOrchestrator(db);
  const project = await orchestrator.createProject({ name: 'rebind', repoPath: makeRepo() });
  const commander = db.getCommanderSession(project.id)!;

  // Session dead-bound to the disabled engine with a stale provider session id.
  db.updateSession(commander.id, {
    harnessId: disabled.id,
    modelId: 'claude-opus-4-6',
    providerSessionId: 'ps_stale',
  });
  await orchestrator.sendUserMessage(commander.id, '你好');
  let healed = db.getSession(commander.id)!;
  assert.equal(healed.harnessId, good.id);
  assert.equal(healed.providerSessionId, null);
  assert.equal(turns.length, 1);

  // Same for a fully retired adapter.
  db.updateSession(commander.id, {
    harnessId: 'deepseek-gzmxkb',
    modelId: 'deepseek-chat',
    providerSessionId: 'ps_stale',
    status: 'idle',
  });
  await orchestrator.sendUserMessage(commander.id, '再来一次');
  healed = db.getSession(commander.id)!;
  assert.equal(healed.harnessId, good.id);
  assert.equal(healed.modelId, 'claude-opus-4-6');
  assert.equal(healed.providerSessionId, null);
  assert.equal(turns.length, 2);
  assert.equal(turns[1].harnessId, 'claude-code');
  orchestrator.dispose();
  db.close();
});

test('runtime guard writes an explicit error event when no valid route exists (no silent hang)', async () => {
  const db = new SuperAgentDb(':memory:');
  const only = db.createHarness({ adapterId: 'claude-code', name: 'Only', mode: 'sdk' });
  db.updateHarness(only.id, { enabled: false });
  db.getRawDb()
    .prepare(
      `INSERT INTO harnesses (id, adapter_id, name, enabled, mode) VALUES ('deepseek-gzmxkb', 'deepseek', 'DeepSeek', 0, 'sdk')`,
    )
    .run();

  const { orchestrator, turns } = makeOrchestrator(db);
  const project = await orchestrator.createProject({ name: 'no-route', repoPath: makeRepo() });
  const commander = db.getCommanderSession(project.id)!;
  db.updateSession(commander.id, { harnessId: 'deepseek-gzmxkb', modelId: 'deepseek-chat' });

  const result = await orchestrator.sendUserMessage(commander.id, '在吗');
  assert.equal(turns.length, 0, 'no engine may be dispatched');
  assert.equal(result.session.status, 'failed');
  assert.equal(db.getSession(commander.id)?.status, 'failed');

  const events = db.listSessionEvents(commander.id);
  const errorEvent = events.find((ev) => ev.type === 'error');
  assert.ok(errorEvent, 'an explicit error event must be written before returning');
  assert.equal(errorEvent?.payload.code, 'ENGINE_UNAVAILABLE');
  assert.match(String(errorEvent?.payload.message), /deepseek-gzmxkb/);
  assert.match(String(errorEvent?.payload.message), /引擎配置/);
  orchestrator.dispose();
  db.close();
});
