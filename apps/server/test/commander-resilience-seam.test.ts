import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Hono } from 'hono';
import type { WsServerMessage } from '@super-agent/protocol';
import { SuperAgentDb } from '../src/db.ts';
import { Orchestrator } from '../src/orchestrator.ts';
import { createCommanderResilienceRoutes } from '../src/routes/commander-resilience.ts';

interface CapturedTurn {
  harnessId: string;
  sessionId: string;
  model: string;
  prompt: string;
  provider?: { apiKey?: string; credentialId?: string; baseUrl?: string };
}

interface HarnessInternals {
  harnessManager: {
    runTurn: (input: CapturedTurn) => string;
    cancelSession: () => void;
  };
  handleHarnessEvent: (harnessId: string, event: unknown) => Promise<void>;
}

function makeRepo(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sa-commander-resilience-repo-'));
}

function makeOrchestrator(db: SuperAgentDb): {
  orchestrator: Orchestrator;
  broadcasts: WsServerMessage[];
  turns: CapturedTurn[];
  emit: (harnessId: string, event: unknown) => Promise<void>;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-commander-resilience-'));
  const broadcasts: WsServerMessage[] = [];
  const turns: CapturedTurn[] = [];
  const orchestrator = new Orchestrator({
    db,
    harnessesRoot: path.join(root, 'harnesses'),
    uploadsDir: path.join(root, 'uploads'),
    worktreesRoot: path.join(root, 'worktrees'),
    apiBaseUrl: 'http://127.0.0.1:1',
    broadcast: (msg) => broadcasts.push(msg),
  });
  const internal = orchestrator as unknown as HarnessInternals;
  internal.harnessManager.runTurn = (input) => {
    turns.push(input);
    return 'stub_req';
  };
  internal.harnessManager.cancelSession = () => {};
  return {
    orchestrator,
    broadcasts,
    turns,
    emit: (harnessId, event) => internal.handleHarnessEvent(harnessId, event),
  };
}

function buildApp(db: SuperAgentDb, orchestrator: Orchestrator): Hono {
  const app = new Hono();
  app.route('/', createCommanderResilienceRoutes({ db, orchestrator }));
  return app;
}

async function requestJson(
  app: Hono,
  route: string,
  method: string,
  body?: unknown,
): Promise<{ res: Response; json: Record<string, unknown> }> {
  const res = await app.request(route, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { res, json: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const USAGE = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: null };

function turnCompleted(sessionId: string, text: string) {
  return {
    type: 'turn_completed' as const,
    sessionId,
    providerSessionId: 'ps_after',
    text,
    summary: text,
    usage: USAGE,
  };
}

function failoverStatusMessages(broadcasts: WsServerMessage[]) {
  return broadcasts.filter(
    (msg): msg is Extract<WsServerMessage, { type: 'commander_failover_status' }> =>
      msg.type === 'commander_failover_status',
  );
}

/* ============================================================
   REST settings: persistence + normalization
   ============================================================ */

test('GET/PUT /api/settings/commander-failover persists normalized config', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-commander-failover-settings-'));
  const dbPath = path.join(dir, 'super-agent.db');
  const db = new SuperAgentDb(dbPath);
  const { orchestrator } = makeOrchestrator(db);
  const app = buildApp(db, orchestrator);

  const initial = await requestJson(app, '/api/settings/commander-failover', 'GET');
  assert.equal(initial.res.status, 200);
  const initialConfig = initial.json.config as Record<string, unknown>;
  assert.equal(initialConfig.enabled, true);
  assert.equal(initialConfig.autoHandoverOnSwitch, true);
  assert.equal(initialConfig.handoverTimeoutMs, 9_000);
  assert.deepEqual(initialConfig.fallbackChain, []);
  assert.equal(initialConfig.summarizerCredentialId, null);
  assert.equal(initialConfig.summarizerModelId, null);
  assert.equal(typeof initialConfig.stickyCooldownMs, 'number');

  const updated = await requestJson(app, '/api/settings/commander-failover', 'PUT', {
    enabled: false,
    autoHandoverOnSwitch: false,
    handoverTimeoutMs: 999_999,
    stickyCooldownMs: -5,
    fallbackChain: [
      { harnessId: ' codex-1 ', modelId: ' gpt-5-codex ' },
      { harnessId: 'codex-1', modelId: 'ignored-duplicate' },
      { harnessId: '   ' },
      { harnessId: 'claude-2' },
    ],
    summarizerCredentialId: '   ',
    summarizerModelId: ' claude-haiku-4-5 ',
  });
  assert.equal(updated.res.status, 200);
  const config = updated.json.config as Record<string, unknown>;
  assert.equal(config.enabled, false);
  assert.equal(config.autoHandoverOnSwitch, false);
  assert.equal(config.handoverTimeoutMs, 30_000);
  assert.equal(config.stickyCooldownMs, 0);
  assert.deepEqual(config.fallbackChain, [
    { harnessId: 'codex-1', modelId: 'gpt-5-codex' },
    { harnessId: 'claude-2' },
  ]);
  assert.equal(config.summarizerCredentialId, null);
  assert.equal(config.summarizerModelId, 'claude-haiku-4-5');
  // Flattened convenience keys mirror the canonical config.
  assert.equal(updated.json.enabled, false);
  assert.equal((updated.json.commanderFailover as Record<string, unknown>).enabled, false);

  // Partial patch keeps previously persisted fields.
  const partial = await requestJson(app, '/api/settings/commander-failover', 'PUT', {
    enabled: true,
    handoverTimeoutMs: 1,
  });
  assert.equal(partial.res.status, 200);
  const partialConfig = partial.json.config as Record<string, unknown>;
  assert.equal(partialConfig.enabled, true);
  assert.equal(partialConfig.handoverTimeoutMs, 2_000);
  assert.deepEqual(partialConfig.fallbackChain, [
    { harnessId: 'codex-1', modelId: 'gpt-5-codex' },
    { harnessId: 'claude-2' },
  ]);

  // Persisted across DB reopen.
  db.close();
  const reopened = new SuperAgentDb(dbPath);
  const persisted = reopened.getCommanderFailoverConfig();
  assert.equal(persisted.enabled, true);
  assert.equal(persisted.handoverTimeoutMs, 2_000);
  assert.deepEqual(persisted.fallbackChain, [
    { harnessId: 'codex-1', modelId: 'gpt-5-codex' },
    { harnessId: 'claude-2' },
  ]);
  reopened.close();
});

/* ============================================================
   Manual switch: non-blocking handover + one-shot brief injection
   ============================================================ */

test('switching Commander harness triggers non-blocking handover, WS status, divider, and one-shot brief', async () => {
  const db = new SuperAgentDb(':memory:');
  const harnessA = db.createHarness({ adapterId: 'claude-code', name: 'Claude A', mode: 'sdk' });
  const harnessB = db.createHarness({ adapterId: 'antigravity', name: 'Antigravity B', mode: 'cli' });
  const { orchestrator, broadcasts, turns, emit } = makeOrchestrator(db);
  const project = await orchestrator.createProject({ name: 'handover-demo', repoPath: makeRepo() });
  const commander = db.getCommanderSession(project.id)!;
  assert.equal(commander.harnessId, harnessA.id);

  // Engine switch is project-scoped; global defaults must not rewrite existing rows.
  db.setProjectCommanderEngine(project.id, harnessB.id, db.getProject(project.id)!.commanderModelId);
  orchestrator.switchCommanderEngineReset(project.id, harnessA.id, harnessB.id);

  // Non-blocking: the `running` status is emitted before the switch call returns.
  assert.ok(
    broadcasts.some(
      (msg) => msg.type === 'commander_handover_status' && msg.state === 'running',
    ),
    'running status must be broadcast immediately',
  );

  await waitFor(() =>
    broadcasts.some(
      (msg) =>
        msg.type === 'commander_handover_status' &&
        (msg.state === 'ready' || msg.state === 'degraded' || msg.state === 'failed'),
    ),
  );
  const terminal = broadcasts.find(
    (msg): msg is Extract<WsServerMessage, { type: 'commander_handover_status' }> =>
      msg.type === 'commander_handover_status' &&
      (msg.state === 'ready' || msg.state === 'degraded' || msg.state === 'failed'),
  )!;
  assert.equal(terminal.state, 'degraded');
  assert.equal(terminal.usedFallback, true);
  assert.equal(terminal.fromHarnessId, harnessA.id);
  assert.equal(terminal.toHarnessId, harnessB.id);
  assert.equal(terminal.reason, 'manual_switch');

  // Collapsible timeline divider persisted with all metadata.
  const divider = db
    .listSessionEvents(commander.id)
    .find((ev) => ev.type === 'divider' && ev.dividerKind === 'commander_handover');
  assert.ok(divider, 'commander_handover divider must be persisted');
  assert.equal(divider!.payload.kind, 'commander_handover');
  assert.equal(divider!.payload.fromHarnessId, harnessA.id);
  assert.equal(divider!.payload.toHarnessId, harnessB.id);
  assert.equal(divider!.payload.reason, 'manual_switch');
  assert.equal(divider!.payload.degraded, true);
  assert.equal(typeof divider!.payload.elapsedMs, 'number');
  assert.match(String(divider!.payload.briefMarkdown), /## 跨引擎自动交接上下文/);
  assert.equal(divider!.commanderHandover?.fromHarnessId, harnessA.id);
  assert.equal(divider!.commanderHandover?.toHarnessId, harnessB.id);

  // First turn on the new harness receives the handoff brief exactly once.
  await orchestrator.sendUserMessage(commander.id, '第一轮问题');
  assert.equal(turns.length, 1);
  assert.match(turns[0].prompt, /## 跨引擎自动交接上下文/);
  assert.match(turns[0].prompt, /第一轮问题/);
  const firstUserEvent = db
    .listSessionEvents(commander.id)
    .find((ev) => ev.type === 'user_msg');
  assert.equal(firstUserEvent?.payload.text, '第一轮问题', 'timeline bubble stays clean');

  await emit('harness-b', turnCompleted(commander.id, '收到'));
  await new Promise((resolve) => setTimeout(resolve, 5));
  await orchestrator.sendUserMessage(commander.id, '第二轮问题');
  assert.equal(turns.length, 2);
  assert.doesNotMatch(turns[1].prompt, /## 跨引擎自动交接上下文/);
  assert.match(turns[1].prompt, /第二轮问题/);
});

/* ============================================================
   Handover summarizer: tier ① reuses the patrol referee model
   ============================================================ */

test('handover summary reuses the patrol referee model (refereeHarnessId + refereeModelId)', async () => {
  const db = new SuperAgentDb(':memory:');
  // No unified credentials on purpose: tier ② (explicit summarizerCredentialId)
  // and tier ③ (auto-picked fast credential) both stay empty, so only tier ①
  // can produce a non-degraded brief — a clean probe for the referee path.
  const harnessA = db.createHarness({ adapterId: 'claude-code', name: 'Claude A', mode: 'sdk' });
  const harnessB = db.createHarness({ adapterId: 'antigravity', name: 'Antigravity B', mode: 'cli' });
  const refereeHarness = db.createHarness({
    adapterId: 'claude-code',
    name: 'Referee',
    mode: 'sdk',
    baseUrl: 'https://patrol-referee.example',
    apiKey: 'sk-referee-key',
  });
  db.addCustomModel({
    harnessId: refereeHarness.id,
    id: 'referee-fast-model',
    name: 'Referee Fast',
    requestModel: 'referee-fast-model',
    tier: 'fast',
    enabled: true,
  });

  const { orchestrator, broadcasts } = makeOrchestrator(db);
  orchestrator.savePatrolSettings({
    refereeHarnessId: refereeHarness.id,
    refereeModelId: 'referee-fast-model',
  });

  const project = await orchestrator.createProject({ name: 'referee-handover', repoPath: makeRepo() });
  const commander = db.getCommanderSession(project.id)!;
  assert.equal(commander.harnessId, harnessA.id);

  interface CapturedCall {
    url: string;
    body: unknown;
  }
  const calls: CapturedCall[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: { body?: unknown }) => {
    const url = typeof input === 'string' ? input : String((input as { url?: string })?.url ?? input);
    let parsedBody: unknown = undefined;
    try {
      parsedBody = typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body;
    } catch {
      parsedBody = init?.body;
    }
    calls.push({ url, body: parsedBody });
    if (url.startsWith('https://patrol-referee.example')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          content: [{ type: 'text', text: '巡查官摘要：已压缩当前进度与待办。' }],
        }),
      } as unknown as Response;
    }
    return realFetch(input as RequestInfo, init as RequestInit);
  }) as typeof globalThis.fetch;

  try {
    // Manual cross-harness switch triggers the non-blocking handover.
    db.setProjectCommanderEngine(project.id, harnessB.id, db.getProject(project.id)!.commanderModelId);
    orchestrator.switchCommanderEngineReset(project.id, harnessA.id, harnessB.id);

    await waitFor(() =>
      broadcasts.some(
        (msg) =>
          msg.type === 'commander_handover_status' &&
          (msg.state === 'ready' || msg.state === 'degraded' || msg.state === 'failed'),
      ),
    );
    const terminal = broadcasts.find(
      (msg): msg is Extract<WsServerMessage, { type: 'commander_handover_status' }> =>
        msg.type === 'commander_handover_status' &&
        (msg.state === 'ready' || msg.state === 'degraded' || msg.state === 'failed'),
    )!;

    // The referee model answered → the brief is LLM-authored, not the skeleton fallback.
    assert.equal(terminal.state, 'ready', `unexpected handover state: ${JSON.stringify(terminal)}`);
    assert.equal(terminal.usedFallback, false);

    const refereeCalls = calls.filter((call) => call.url.startsWith('https://patrol-referee.example'));
    assert.equal(refereeCalls.length, 1, 'exactly one referee summary request');
    assert.match(refereeCalls[0].url, /\/v1\/messages$/, 'claude-code harness ⇒ anthropic protocol');
    assert.equal(
      (refereeCalls[0].body as { model?: string }).model,
      'referee-fast-model',
      'the referee model id must be sent, not the primary harness model',
    );

    const divider = db
      .listSessionEvents(commander.id)
      .find((ev) => ev.type === 'divider' && ev.dividerKind === 'commander_handover');
    assert.match(String(divider!.payload.briefMarkdown), /巡查官摘要/);
    assert.equal(divider!.payload.degraded, false);
  } finally {
    globalThis.fetch = realFetch;
  }
});

/* ============================================================
   Failover seam: L1 → L2 → circuit breaker + interrupted bubble
   ============================================================ */

test('Commander turn failure skips L1 by default and goes straight to L2 failover with bounded circuit breaker', async () => {
  const db = new SuperAgentDb(':memory:');
  const harnessA = db.createHarness({ adapterId: 'claude-code', name: 'Claude A', mode: 'sdk' });
  const harnessB = db.createHarness({ adapterId: 'codex', name: 'Codex B', mode: 'sdk' });
  const store = db.getCredentialStore();
  const credA = store.createCredential({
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
  const credB = store.createCredential({
    name: 'Key B',
    apiKey: 'sk-key-bbbbbbbb2222',
    priority: 1,
    endpoints: [{ protocol: 'anthropic', baseUrl: 'https://b.example' }],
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
  const credC = store.createCredential({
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

  const { orchestrator, broadcasts, turns, emit } = makeOrchestrator(db);
  const project = await orchestrator.createProject({ name: 'failover-demo', repoPath: makeRepo() });
  const commander = db.getCommanderSession(project.id)!;
  assert.equal(commander.harnessId, harnessA.id);

  db.saveCommanderFailoverConfig({
    fallbackChain: [{ harnessId: harnessB.id, modelId: 'gpt-5-codex' }],
  });
  orchestrator.reloadCommanderFailoverConfig();

  await orchestrator.sendUserMessage(commander.id, '请检查构建');
  assert.equal(turns.length, 1);
  assert.equal(turns[0].harnessId, 'claude-code');
  assert.equal(turns[0].provider?.apiKey, 'sk-key-aaaaaaaa1111');
  assert.equal(turns[0].provider?.credentialId, credA.id);

  // Partial answer then a retryable error: L1 credential switching is disabled by
  // default, so the very first failure goes straight to the L2 fallback harness.
  await emit('claude-code', { type: 'assistant_delta', sessionId: commander.id, text: '半截回答' });
  await emit('claude-code', {
    type: 'error',
    sessionId: commander.id,
    code: 'HTTP_429',
    message: '429 Too Many Requests',
  });

  assert.equal(turns.length, 2, 'L2 should retry on the fallback harness without an L1 hop');
  assert.equal(
    turns.some((turn) => turn.provider?.credentialId === credB.id),
    false,
    'the second credential on the primary harness must never be used by default',
  );
  assert.equal(turns[1].harnessId, 'codex');
  assert.equal(turns[1].model, 'gpt-5-codex');
  assert.equal(turns[1].provider?.apiKey, 'sk-key-cccccccc3333');
  assert.equal(turns[1].provider?.credentialId, credC.id);
  assert.match(turns[1].prompt, /## 跨引擎自动交接上下文/);

  const interrupted = db
    .listSessionEvents(commander.id)
    .find((ev) => ev.type === 'assistant_msg' && ev.payload.text === '半截回答');
  assert.ok(interrupted, 'partial output bubble must be preserved');
  assert.equal(interrupted!.interrupted, true);
  assert.equal(interrupted!.payload.interrupted, true);

  const switched = db.getSession(commander.id)!;
  assert.equal(switched.harnessId, harnessB.id);
  assert.equal(switched.modelId, 'gpt-5-codex');
  assert.equal(switched.status, 'running');

  const failoverDivider = db
    .listSessionEvents(commander.id)
    .find((ev) => ev.type === 'divider' && ev.dividerKind === 'commander_handover');
  assert.ok(failoverDivider, 'L2 failover must persist a handover divider');
  assert.equal(failoverDivider!.payload.reason, 'failover');
  assert.equal(failoverDivider!.payload.fromHarnessId, harnessA.id);
  assert.equal(failoverDivider!.payload.toHarnessId, harnessB.id);

  const stickyEvent = failoverStatusMessages(broadcasts).find((msg) => msg.stickyActive === true);
  assert.ok(stickyEvent, 'sticky failover status must be broadcast');
  assert.equal(stickyEvent!.primaryHarnessId, harnessA.id);
  assert.equal(stickyEvent!.activeHarnessId, harnessB.id);
  const status = orchestrator.getCommanderFailoverStatus(commander.id);
  assert.equal(status.stickyActive, true);
  assert.equal(status.primaryHarnessId, harnessA.id);
  assert.equal(status.activeHarnessId, harnessB.id);

  // Second failure hits the per-turn circuit breaker (default budget: 0 L1 + 1 L2).
  await emit('codex', {
    type: 'error',
    sessionId: commander.id,
    code: 'HTTP_503',
    message: '503 Service Unavailable',
  });
  assert.equal(turns.length, 2, 'no further automatic retry after circuit breaker');
  const failedSession = db.getSession(commander.id)!;
  assert.equal(failedSession.status, 'failed');
  assert.ok(
    db.listSessionEvents(commander.id).some((ev) => ev.type === 'error'),
    'terminal error event must be surfaced to timeline',
  );
});

/* ============================================================
   Side-effect guardrail
   ============================================================ */

test('Commander failover is blocked once an irreversible side effect has landed', async () => {
  const db = new SuperAgentDb(':memory:');
  const harnessA = db.createHarness({ adapterId: 'claude-code', name: 'Claude A', mode: 'sdk' });
  const harnessB = db.createHarness({ adapterId: 'codex', name: 'Codex B', mode: 'sdk' });
  const store = db.getCredentialStore();
  store.createCredential({
    name: 'Key A',
    apiKey: 'sk-key-aaaaaaaa4444',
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
    name: 'Key B',
    apiKey: 'sk-key-bbbbbbbb5555',
    priority: 1,
    endpoints: [{ protocol: 'anthropic', baseUrl: 'https://b.example' }],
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

  const { orchestrator, broadcasts, turns, emit } = makeOrchestrator(db);
  const project = await orchestrator.createProject({ name: 'guard-demo', repoPath: makeRepo() });
  const commander = db.getCommanderSession(project.id)!;
  db.saveCommanderFailoverConfig({
    fallbackChain: [{ harnessId: harnessB.id, modelId: 'gpt-5-codex' }],
  });
  orchestrator.reloadCommanderFailoverConfig();

  await orchestrator.sendUserMessage(commander.id, '派单并合并');
  assert.equal(turns.length, 1);

  await emit('claude-code', {
    type: 'tool_call',
    sessionId: commander.id,
    callId: 'call_1',
    tool: 'dispatch_operator',
    input: JSON.stringify({ operatorId: 'op-01', title: '实现功能' }),
  });
  await emit('claude-code', {
    type: 'error',
    sessionId: commander.id,
    code: 'HTTP_429',
    message: '429 Too Many Requests',
  });

  assert.equal(turns.length, 1, 'side effects must block automatic retry/failover');
  assert.equal(db.getSession(commander.id)?.status, 'failed');
  assert.equal(orchestrator.getCommanderFailoverStatus(commander.id).stickyActive, false);
  assert.equal(failoverStatusMessages(broadcasts).length, 0);
  assert.ok(
    db.listSessionEvents(commander.id).some((ev) => ev.type === 'error'),
    'original error must be surfaced to the user',
  );
  // Unused harness var kept for clarity of the configured chain.
  assert.ok(harnessA.id);
});

/* ============================================================
   failover-status / failover-switch-back routes
   ============================================================ */

test('failover-status and failover-switch-back routes handle sticky and invalid sessions safely', async () => {
  const db = new SuperAgentDb(':memory:');
  const harnessA = db.createHarness({ adapterId: 'claude-code', name: 'Claude A', mode: 'sdk' });
  const harnessB = db.createHarness({ adapterId: 'codex', name: 'Codex B', mode: 'sdk' });
  const store = db.getCredentialStore();
  store.createCredential({
    name: 'Key A',
    apiKey: 'sk-key-aaaaaaaa6666',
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
    apiKey: 'sk-key-cccccccc7777',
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

  const { orchestrator } = makeOrchestrator(db);
  const project = await orchestrator.createProject({ name: 'routes-demo', repoPath: makeRepo() });
  const commander = db.getCommanderSession(project.id)!;
  const app = buildApp(db, orchestrator);

  // Missing session → 404; non-sticky Commander → 409; operator → 400.
  assert.equal((await requestJson(app, '/api/sessions/missing/failover-status', 'GET')).res.status, 404);
  const nonSticky = await requestJson(app, '/api/sessions/' + commander.id + '/failover-status', 'GET');
  assert.equal(nonSticky.res.status, 200);
  assert.equal(nonSticky.json.stickyActive, false);
  const nonStickySwitch = await requestJson(
    app,
    '/api/sessions/' + commander.id + '/failover-switch-back',
    'POST',
  );
  assert.equal(nonStickySwitch.res.status, 409);
  assert.equal(nonStickySwitch.json.ok, false);

  const operator = db.createSession({
    projectId: project.id,
    role: 'operator',
    title: 'op',
    nodeId: 'local-test',
    harnessId: harnessA.id,
    modelId: 'claude-opus-4-6',
    branch: 'main',
    baseBranch: 'main',
    permissionLevel: 'workspace-auto',
    status: 'idle',
  });
  const opSwitch = await requestJson(
    app,
    '/api/sessions/' + operator.id + '/failover-switch-back',
    'POST',
  );
  assert.equal(opSwitch.res.status, 400);

  // Drive the session into sticky failover (L2) directly through the runtime seam.
  db.saveCommanderFailoverConfig({
    fallbackChain: [{ harnessId: harnessB.id, modelId: 'gpt-5-codex' }],
  });
  orchestrator.reloadCommanderFailoverConfig();
  const internal = orchestrator as unknown as HarnessInternals;
  internal.harnessManager.runTurn = () => 'stub_req';
  await orchestrator.sendUserMessage(commander.id, '触发转移');
  await internal.handleHarnessEvent('claude-code', {
    type: 'error',
    sessionId: commander.id,
    code: 'HTTP_503',
    message: '503 Service Unavailable',
  });
  // With a single credential configured for harness A, the first error jumps straight to L2.
  assert.equal(db.getSession(commander.id)?.harnessId, harnessB.id);
  const sticky = await requestJson(app, '/api/sessions/' + commander.id + '/failover-status', 'GET');
  assert.equal(sticky.res.status, 200);
  assert.equal(sticky.json.stickyActive, true);
  assert.equal(sticky.json.primaryHarnessId, harnessA.id);
  assert.equal(sticky.json.activeHarnessId, harnessB.id);

  const switchedBack = await requestJson(
    app,
    '/api/sessions/' + commander.id + '/failover-switch-back',
    'POST',
  );
  assert.equal(switchedBack.res.status, 200);
  assert.equal(switchedBack.json.ok, true);
  assert.equal(switchedBack.json.stickyActive, false);
  assert.equal(db.getSession(commander.id)?.harnessId, harnessA.id);
  assert.equal(orchestrator.getCommanderFailoverStatus(commander.id).stickyActive, false);
});
