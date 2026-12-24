import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  GLOBAL_PROJECT_ID,
  type HarnessEvent,
  type NodeMetrics,
  type NodeSpecs,
} from '@super-agent/protocol';
import { SuperAgentDb } from '../db.js';
import { Orchestrator } from '../orchestrator.js';
import {
  UsageLedger,
  escapeCsvCell,
  localDayString,
} from './usage-ledger.js';

const NODE_SPECS: NodeSpecs = {
  os: 'linux',
  arch: 'x64',
  runtime: 'host',
  cpuCores: 8,
  cpuLabel: 'Test CPU',
  ramTotalGb: 16,
  diskTotalGb: 128,
  cgroupLimited: false,
};

const NODE_METRICS: NodeMetrics = {
  cpuPct: 5,
  ramUsedGb: 2,
  ramFreeGb: 14,
  diskFreeGb: 100,
  gpu: null,
  activeOperators: 0,
  sampledAt: new Date('2026-01-01T00:00:00.000Z').toISOString(),
};

function localIso(year: number, month: number, day: number, hour = 10): string {
  return new Date(year, month - 1, day, hour, 0, 0).toISOString();
}

function setup(options?: { now?: () => Date }) {
  const db = new SuperAgentDb(':memory:');
  const ledger = new UsageLedger(db, options);
  return { db, ledger };
}

function makeProject(db: SuperAgentDb, name = 'Demo') {
  return db.createProject({
    name,
    repoPath: fs.mkdtempSync(path.join(os.tmpdir(), 'sa-usage-proj-')),
    defaultBranch: 'main',
  });
}

function makeSession(
  db: SuperAgentDb,
  input: {
    id?: string;
    projectId: string;
    role?: 'commander' | 'operator';
    parentSessionId?: string | null;
    harnessId: string;
    modelId?: string;
    title?: string;
  },
) {
  return db.createSession({
    id: input.id,
    projectId: input.projectId,
    role: input.role ?? 'commander',
    parentSessionId: input.parentSessionId ?? null,
    title: input.title ?? 'Session',
    nodeId: 'node-1',
    harnessId: input.harnessId,
    modelId: input.modelId ?? 'claude-sonnet-4-6',
    branch: 'main',
    baseBranch: 'main',
    permissionLevel: 'workspace-auto',
    status: 'idle',
  });
}

/* ============================================================
   Schema & normalization
   ============================================================ */

test('creates schema and records Anthropic non-overlapping quad', () => {
  const now = new Date(2026, 4, 10, 10, 0, 0);
  const { db, ledger } = setup({ now: () => now });
  const project = makeProject(db);
  const harness = db.createHarness({ adapterId: 'claude-code', name: 'Claude Code' });

  ledger.recordTurn({
    createdAt: localIso(2026, 5, 10),
    sessionId: 's-claude',
    projectId: project.id,
    role: 'commander',
    channel: 'web',
    nodeId: 'node-1',
    harnessId: harness.id,
    adapterId: 'claude-code',
    credentialId: null,
    modelId: 'claude-sonnet-4-6',
    usage: {
      inputTokens: 1000,
      outputTokens: 300,
      cacheReadTokens: 200,
      cacheCreationTokens: 100,
      reasoningTokens: 50,
    },
    reportedCostUsd: 0.25,
    contextTokens: 1200,
  });

  const summary = ledger.getSummary({ range: 'today' });
  assert.equal(summary.totals.uncachedInputTokens, 1000);
  assert.equal(summary.totals.cacheReadTokens, 200);
  assert.equal(summary.totals.cacheCreationTokens, 100);
  assert.equal(summary.totals.outputTokens, 300);
  assert.equal(summary.totals.reasoningTokens, 50);
  assert.equal(summary.totals.totalTokens, 1600);
  assert.equal(summary.totals.totalInputTokens, 1300);
  assert.equal(summary.totals.cacheHitRate, 200 / 1300);
  assert.equal(summary.totals.turnCount, 1);
  assert.equal(summary.roleSplit.commanderTokens, 1600);
  assert.equal(summary.roleSplit.strongTokens, 1600);
  assert.equal(summary.roleSplit.weakTokens, 0);
  assert.equal(summary.roleSplit.weakRatio, 0);
  assert.equal(summary.costs.reportedCostUsd, 0.25);
  assert.deepEqual(summary.costs.estimatedByCurrency, { USD: 0, CNY: 0 });
  assert.equal(summary.trend.length, 1);
  assert.equal(summary.trend[0]?.date, localDayString(now));

  const row = db
    .getRawDb()
    .prepare('SELECT * FROM token_usage_ledger WHERE session_id = ?')
    .get('s-claude') as Record<string, unknown>;
  assert.equal(row.uncached_input_tokens, 1000);
  assert.equal(row.cache_read_tokens, 200);
  assert.equal(row.cache_creation_tokens, 100);
  assert.equal(row.output_tokens, 300);
  assert.equal(row.reasoning_tokens, 50);
  assert.equal(row.total_tokens, 1600);
  assert.equal(row.reported_cost_usd, 0.25);
  assert.equal(row.context_tokens, 1200);
  assert.equal(row.source, 'live');
});

test('normalizes codex inclusive inputTokens and non-inclusive pi inputTokens without double counting', () => {
  const now = new Date(2026, 4, 10, 10, 0, 0);
  const { db, ledger } = setup({ now: () => now });
  const project = makeProject(db);
  const codexHarness = db.createHarness({ adapterId: 'codex', name: 'Codex' });
  const piHarness = db.createHarness({ adapterId: 'pi', name: 'Pi' });

  ledger.recordTurn({
    createdAt: localIso(2026, 5, 10),
    sessionId: 's-codex',
    projectId: project.id,
    role: 'commander',
    channel: 'web',
    nodeId: 'node-1',
    harnessId: codexHarness.id,
    adapterId: 'codex',
    modelId: 'gpt-5-codex',
    usage: {
      inputTokens: 10000,
      outputTokens: 800,
      cacheReadTokens: 6000,
      cacheCreationTokens: 1000,
    },
  });
  ledger.recordTurn({
    createdAt: localIso(2026, 5, 10),
    sessionId: 's-pi',
    projectId: project.id,
    role: 'operator',
    channel: 'web',
    nodeId: 'node-1',
    harnessId: piHarness.id,
    adapterId: 'pi',
    modelId: 'deepseek-v3',
    usage: { inputTokens: 5000, outputTokens: 200, cacheReadTokens: 2000, inputIncludesCache: true },
  });

  const summary = ledger.getSummary({ range: 'all' });
  assert.equal(summary.totals.uncachedInputTokens, 3000 + 3000);
  assert.equal(summary.totals.cacheReadTokens, 6000 + 2000);
  assert.equal(summary.totals.cacheCreationTokens, 1000);
  assert.equal(summary.totals.outputTokens, 800 + 200);
  assert.equal(summary.totals.totalTokens, 10800 + 5200);
  assert.equal(summary.roleSplit.operatorTokens, 5200);
  assert.equal(summary.roleSplit.commanderTokens, 10800);
});

/* ============================================================
   Backfill
   ============================================================ */

test('legacy sessions backfill is idempotent and marks history partial', () => {
  const { db, ledger } = setup({ now: () => new Date(2026, 4, 10, 10) });
  const project = makeProject(db);
  const harness = db.createHarness({ adapterId: 'claude-code', name: 'Claude Code' });
  const session = makeSession(db, { id: 'legacy-1', projectId: project.id, harnessId: harness.id });
  db.updateSession(session.id, {
    addUsage: {
      inputTokens: 500,
      outputTokens: 100,
      cacheReadTokens: 50,
      costUsd: 0.02,
    },
  });

  const first = ledger.backfillFromLegacySessions();
  assert.equal(first, 1);
  const summaryAfterFirst = ledger.getSummary({ range: 'all' });
  assert.equal(summaryAfterFirst.totals.uncachedInputTokens, 500);
  assert.equal(summaryAfterFirst.totals.cacheReadTokens, 50);
  assert.equal(summaryAfterFirst.totals.outputTokens, 100);
  assert.equal(summaryAfterFirst.totals.totalTokens, 650);
  assert.equal(summaryAfterFirst.totals.turnCount, 1);
  assert.equal(summaryAfterFirst.costs.reportedCostUsd, 0.02);

  // Second call must not duplicate rows.
  const second = ledger.backfillFromLegacySessions();
  assert.equal(second, 0);
  assert.equal(ledger.getSummary({ range: 'all' }).totals.totalTokens, 650);
  assert.equal(ledger.getSummary({ range: 'all' }).totals.turnCount, 1);

  const row = db
    .getRawDb()
    .prepare('SELECT source, adapter_id, total_tokens FROM token_usage_ledger LIMIT 1')
    .get() as Record<string, unknown>;
  assert.equal(row.source, 'backfill');
  assert.equal(row.adapter_id, 'claude-code');
  assert.equal(row.total_tokens, 650);

  const breakdown = ledger.getBreakdown({ range: 'all', groupBy: 'project' });
  assert.equal(breakdown.precision, 'partial');

  const sessions = ledger.getTopSessions({ range: 'all' });
  assert.equal(sessions.precision, 'partial');
  assert.equal(sessions.items[0]?.sessionId, 'legacy-1');
});

/* ============================================================
   Breakdown & labels
   ============================================================ */

test('breakdown aggregates across project/model/role/harness/node/credential', () => {
  const now = new Date(2026, 4, 10, 10);
  const { db, ledger } = setup({ now: () => now });
  db.upsertNode({ id: 'node-a', name: '主力节点 A', status: 'online', specs: NODE_SPECS, metrics: NODE_METRICS });
  db.upsertNode({ id: 'node-b', name: '远程节点 B', status: 'online', specs: NODE_SPECS, metrics: NODE_METRICS });
  const projectA = makeProject(db, '项目甲');
  const projectB = makeProject(db, '项目乙');
  const claudeHarness = db.createHarness({
    adapterId: 'claude-code',
    nodeId: 'node-a',
    name: 'Claude 主力引擎',
  });
  const codexHarness = db.createHarness({
    adapterId: 'codex',
    nodeId: 'node-b',
    name: 'Codex 引擎',
  });
  db.getCredentialStore().createCredential({
    id: 'cred-a',
    name: '主账号凭据',
    apiKey: 'sk-test',
    models: [
      {
        id: 'claude-sonnet-4-6',
        name: 'Sonnet',
        pricing: { currency: 'USD', inputPerMillion: 3, outputPerMillion: 15 },
      },
    ],
  });

  const rows = [
    {
      sessionId: 's1',
      projectId: projectA.id,
      role: 'commander' as const,
      harnessId: claudeHarness.id,
      adapterId: 'claude-code',
      modelId: 'claude-sonnet-4-6',
      nodeId: 'node-a',
      credentialId: 'cred-a',
      tokens: 5000,
    },
    {
      sessionId: 's2',
      projectId: projectA.id,
      role: 'operator' as const,
      harnessId: codexHarness.id,
      adapterId: 'codex',
      modelId: 'gpt-5',
      nodeId: 'node-b',
      credentialId: null,
      tokens: 3000,
    },
    {
      sessionId: 's3',
      projectId: projectB.id,
      role: 'pelican' as const,
      harnessId: claudeHarness.id,
      adapterId: 'claude-code',
      modelId: 'claude-opus-4-6',
      nodeId: 'node-a',
      credentialId: null,
      tokens: 2000,
    },
    {
      sessionId: 's4',
      projectId: projectB.id,
      role: 'commander' as const,
      harnessId: codexHarness.id,
      adapterId: 'codex',
      modelId: 'gpt-5',
      nodeId: 'node-b',
      credentialId: null,
      tokens: 1000,
    },
  ];
  for (const row of rows) {
    ledger.recordTurn({
      createdAt: localIso(2026, 5, 10),
      sessionId: row.sessionId,
      projectId: row.projectId,
      role: row.role,
      channel: 'web',
      nodeId: row.nodeId,
      harnessId: row.harnessId,
      adapterId: row.adapterId,
      credentialId: row.credentialId,
      modelId: row.modelId,
      usage: { inputTokens: row.tokens },
    });
  }

  const byProject = ledger.getBreakdown({ range: 'today', groupBy: 'project' });
  assert.equal(byProject.precision, 'exact');
  assert.deepEqual(
    byProject.items.map((item) => [item.key, item.label, item.totalTokens]),
    [
      [projectA.id, '项目甲', 8000],
      [projectB.id, '项目乙', 3000],
    ],
  );

  const byModel = ledger.getBreakdown({ range: 'today', groupBy: 'model' });
  assert.deepEqual(
    byModel.items.map((item) => [item.key, item.totalTokens]),
    [
      ['claude-sonnet-4-6', 5000],
      ['gpt-5', 4000],
      ['claude-opus-4-6', 2000],
    ],
  );

  const byRole = ledger.getBreakdown({ range: 'today', groupBy: 'role' });
  assert.deepEqual(
    byRole.items.map((item) => [item.key, item.label, item.totalTokens]),
    [
      ['commander', 'Commander 指挥官', 6000],
      ['operator', 'Operator 执行者', 3000],
      ['pelican', '鹈鹕总管', 2000],
    ],
  );

  const byHarness = ledger.getBreakdown({ range: 'today', groupBy: 'harness' });
  assert.deepEqual(
    byHarness.items.map((item) => [item.key, item.label, item.totalTokens]),
    [
      [claudeHarness.id, 'Claude 主力引擎', 7000],
      [codexHarness.id, 'Codex 引擎', 4000],
    ],
  );

  const byNode = ledger.getBreakdown({ range: 'today', groupBy: 'node' });
  assert.deepEqual(
    byNode.items.map((item) => [item.key, item.label, item.totalTokens]),
    [
      ['node-a', '主力节点 A', 7000],
      ['node-b', '远程节点 B', 4000],
    ],
  );

  const byCredential = ledger.getBreakdown({ range: 'today', groupBy: 'credential' });
  assert.deepEqual(
    byCredential.items.map((item) => [item.key, item.label, item.totalTokens]),
    [
      ['', '未绑定凭据', 6000],
      ['cred-a', '主账号凭据', 5000],
    ],
  );

  // Project filter narrows every dimension.
  const scoped = ledger.getBreakdown({
    range: 'today',
    groupBy: 'role',
    projectId: projectB.id,
  });
  assert.deepEqual(
    scoped.items.map((item) => [item.key, item.totalTokens]),
    [
      ['pelican', 2000],
      ['commander', 1000],
    ],
  );
});

/* ============================================================
   Subtree
   ============================================================ */

test('session subtree sums own + direct and nested child operators', () => {
  const now = new Date(2026, 4, 10, 10);
  const { db, ledger } = setup({ now: () => now });
  const project = makeProject(db);
  const harness = db.createHarness({ adapterId: 'claude-code', name: 'Claude' });

  const record = (
    sessionId: string,
    parentSessionId: string | null,
    role: 'commander' | 'operator',
    usage: Record<string, number>,
  ) =>
    ledger.recordTurn({
      createdAt: localIso(2026, 5, 10),
      sessionId,
      parentSessionId,
      projectId: project.id,
      role,
      channel: 'web',
      nodeId: 'node-1',
      harnessId: harness.id,
      adapterId: 'claude-code',
      modelId: 'claude-sonnet-4-6',
      usage,
    });

  record('cmd-1', null, 'commander', { cacheReadTokens: 1000 });
  record('op-1', 'cmd-1', 'operator', { cacheReadTokens: 1500, outputTokens: 500 });
  record('op-2', 'cmd-1', 'operator', { inputTokens: 500 });
  record('op-3', 'op-1', 'operator', { outputTokens: 700 });
  // Unrelated session must not leak into the subtree.
  record('other', null, 'commander', { inputTokens: 9999 });

  const subtree = ledger.getSessionSubtree('cmd-1');
  assert.equal(subtree.sessionId, 'cmd-1');
  assert.equal(subtree.ownTotalTokens, 1000);
  assert.equal(subtree.childrenTotalTokens, 2000 + 500 + 700);
  assert.equal(subtree.combinedTotalTokens, 4200);
  assert.equal(subtree.ownTurnCount, 1);
  assert.equal(subtree.childrenCount, 3);
  // Combined cache read: 1000 (own) + 1500 (op-1) = 2500; combined input = 1000 + 1500 + 500 = 3000.
  assert.ok(Math.abs(subtree.cacheHitRate - 2500 / 3000) < 1e-9);

  const leaf = ledger.getSessionSubtree('op-3');
  assert.equal(leaf.ownTotalTokens, 700);
  assert.equal(leaf.childrenTotalTokens, 0);
  assert.equal(leaf.childrenCount, 0);
  assert.equal(leaf.combinedTotalTokens, 700);
});

/* ============================================================
   Cost estimation
   ============================================================ */

test('cost estimation uses credential pricing USD/CNY and never guesses', () => {
  const now = new Date(2026, 4, 10, 10);
  const { db, ledger } = setup({ now: () => now });
  const project = makeProject(db);
  const harness = db.createHarness({ adapterId: 'claude-code', name: 'Claude' });

  db.getCredentialStore().createCredential({
    id: 'cred-usd',
    name: 'USD Cred',
    apiKey: 'sk-usd',
    models: [
      {
        id: 'claude-sonnet-4-6',
        name: 'Sonnet',
        pricing: {
          currency: 'USD',
          inputPerMillion: 3,
          outputPerMillion: 15,
          cacheReadPerMillion: 0.3,
          cacheCreationPerMillion: 3.75,
        },
      },
      {
        id: 'unique-model',
        name: 'Unique',
        pricing: { currency: 'USD', inputPerMillion: 1 },
      },
      {
        id: 'no-rate',
        name: 'No Rate',
        pricing: { currency: 'USD' },
      },
    ],
  });
  db.getCredentialStore().createCredential({
    id: 'cred-cny',
    name: 'CNY Cred',
    apiKey: 'sk-cny',
    models: [
      {
        id: 'deepseek-v3',
        name: 'DeepSeek V3',
        pricing: {
          currency: 'CNY',
          inputPerMillion: 2,
          outputPerMillion: 8,
          cacheReadPerMillion: 0.5,
        },
      },
    ],
  });
  db.getCredentialStore().createCredential({
    id: 'cred-ambig-1',
    name: 'Ambig 1',
    apiKey: 'sk-a1',
    models: [
      {
        id: 'shared-model',
        name: 'Shared',
        pricing: { currency: 'USD', inputPerMillion: 5, outputPerMillion: 5 },
      },
    ],
  });
  db.getCredentialStore().createCredential({
    id: 'cred-ambig-2',
    name: 'Ambig 2',
    apiKey: 'sk-a2',
    models: [
      {
        id: 'shared-model',
        name: 'Shared',
        pricing: { currency: 'USD', inputPerMillion: 9, outputPerMillion: 9 },
      },
    ],
  });

  const record = (
    sessionId: string,
    adapterId: string,
    credentialId: string | null,
    modelId: string,
    usage: Record<string, number>,
    reportedCostUsd?: number | null,
  ) =>
    ledger.recordTurn({
      createdAt: localIso(2026, 5, 10),
      sessionId,
      projectId: project.id,
      role: 'commander',
      channel: 'web',
      nodeId: 'node-1',
      harnessId: harness.id,
      adapterId,
      credentialId,
      modelId,
      usage,
      reportedCostUsd: reportedCostUsd ?? null,
    });

  // 1M uncached + 1M cache read + 1M cache creation + 1M output:
  // 3 + 0.3 + 3.75 + 15 = 22.05 USD
  record(
    's-usd',
    'claude-code',
    'cred-usd',
    'claude-sonnet-4-6',
    {
      inputTokens: 1_000_000,
      cacheReadTokens: 1_000_000,
      cacheCreationTokens: 1_000_000,
      outputTokens: 1_000_000,
    },
    0.5,
  );
  // DeepSeek input includes cache: 2M uncached (input 2M, no cache) * 2 + 1M output * 8 = 12 CNY
  record(
    's-cny',
    'deepseek',
    'cred-cny',
    'deepseek-v3',
    { inputTokens: 2_000_000, outputTokens: 1_000_000 },
  );
  // No credential id -> unique model fallback (1 USD/M * 1M input = 1 USD).
  record('s-unique', 'claude-code', null, 'unique-model', { inputTokens: 1_000_000 });
  // Ambiguous model across two credentials with no credential id -> no guess.
  record('s-ambig', 'claude-code', null, 'shared-model', { inputTokens: 1_000_000 });
  // Credential specified but model not configured in that credential -> no guess.
  record('s-missing', 'claude-code', 'cred-usd', 'unknown-model', { inputTokens: 1_000_000 });
  // Pricing with neither input nor output unit price is skipped.
  record('s-norate', 'claude-code', 'cred-usd', 'no-rate', { inputTokens: 1_000_000 });

  const summary = ledger.getSummary({ range: 'all' });
  assert.equal(summary.costs.reportedCostUsd, 0.5);
  assert.ok(Math.abs((summary.costs.estimatedByCurrency.USD ?? 0) - 23.05) < 1e-9);
  assert.ok(Math.abs((summary.costs.estimatedByCurrency.CNY ?? 0) - 12) < 1e-9);

  const byModel = ledger.getBreakdown({ range: 'all', groupBy: 'model' });
  const sonnet = byModel.items.find((item) => item.key === 'claude-sonnet-4-6')!;
  assert.ok(Math.abs((sonnet.estimatedByCurrency.USD ?? 0) - 22.05) < 1e-9);
  assert.equal(sonnet.reportedCostUsd, 0.5);
  const deepseek = byModel.items.find((item) => item.key === 'deepseek-v3')!;
  assert.ok(Math.abs((deepseek.estimatedByCurrency.CNY ?? 0) - 12) < 1e-9);
  assert.equal(deepseek.reportedCostUsd, null);

  const sessions = ledger.getTopSessions({ range: 'all', limit: 20 });
  const sonnetSession = sessions.items.find((item) => item.sessionId === 's-usd')!;
  assert.ok(Math.abs((sonnetSession.estimatedByCurrency.USD ?? 0) - 22.05) < 1e-9);
  assert.equal(sonnetSession.reportedCostUsd, 0.5);
});

/* ============================================================
   Daily budget alert
   ============================================================ */

test('daily budget alert fires at most once per local day', () => {
  let now = new Date(2026, 4, 10, 12, 0, 0);
  const { db, ledger } = setup({ now: () => now });
  const project = makeProject(db);
  const harness = db.createHarness({ adapterId: 'claude-code', name: 'Claude' });
  db.saveUsageAlertSettings({ dailyTokenLimit: 1000, feishuCompletionFooter: true });

  const record = (sessionId: string, tokens: number, createdAt: string) =>
    ledger.recordTurn({
      createdAt,
      sessionId,
      projectId: project.id,
      role: 'commander',
      channel: 'web',
      nodeId: 'node-1',
      harnessId: harness.id,
      adapterId: 'claude-code',
      modelId: 'claude-sonnet-4-6',
      usage: { inputTokens: tokens },
    });

  record('s1', 600, localIso(2026, 5, 10));
  let check = ledger.dailyAlertCheck();
  assert.equal(check.dayLocal, '2026-05-10');
  assert.equal(check.todayTokens, 600);
  assert.equal(check.dailyTokenLimit, 1000);
  assert.equal(check.exceeded, false);
  assert.equal(check.shouldNotify, false);

  record('s1', 500, localIso(2026, 5, 10));
  check = ledger.dailyAlertCheck();
  assert.equal(check.todayTokens, 1100);
  assert.equal(check.exceeded, true);
  assert.equal(check.shouldNotify, true);

  // Repeated checks on the same day never re-notify.
  check = ledger.dailyAlertCheck();
  assert.equal(check.exceeded, true);
  assert.equal(check.shouldNotify, false);

  // Next day: fresh budget window.
  now = new Date(2026, 4, 11, 12, 0, 0);
  check = ledger.dailyAlertCheck();
  assert.equal(check.dayLocal, '2026-05-11');
  assert.equal(check.todayTokens, 0);
  assert.equal(check.exceeded, false);
  assert.equal(check.shouldNotify, false);

  record('s2', 1500, localIso(2026, 5, 11));
  check = ledger.dailyAlertCheck();
  assert.equal(check.todayTokens, 1500);
  assert.equal(check.exceeded, true);
  assert.equal(check.shouldNotify, true);

  const summary = ledger.getSummary({ range: 'today' });
  assert.equal(summary.alert.dailyTokenLimit, 1000);
  assert.equal(summary.alert.todayTokens, 1500);
  assert.equal(summary.alert.exceeded, true);
  assert.equal(db.getUsageAlertSettings().feishuCompletionFooter, true);
});

/* ============================================================
   CSV export
   ============================================================ */

test('CSV escaping guards formula injection, quotes and newlines', () => {
  assert.equal(escapeCsvCell('=1+1'), "'=1+1");
  assert.equal(escapeCsvCell('+SUM(A1)'), "'+SUM(A1)");
  assert.equal(escapeCsvCell('-2+3'), "'-2+3");
  assert.equal(escapeCsvCell('@cmd'), "'@cmd");
  assert.equal(escapeCsvCell('  =cmd'), "'  =cmd");
  assert.equal(escapeCsvCell('a,b'), '"a,b"');
  assert.equal(escapeCsvCell('a"b'), '"a""b"');
  assert.equal(escapeCsvCell('line1\nline2'), '"line1\nline2"');
  assert.equal(escapeCsvCell(123), '123');
  assert.equal(escapeCsvCell(null), '');

  const { db, ledger } = setup({ now: () => new Date(2026, 4, 10, 10) });
  const project = makeProject(db, '=HYPERLINK("http://evil","x")');
  const harness = db.createHarness({ adapterId: 'claude-code', name: '+Harness, Inc' });
  const session = makeSession(db, {
    id: 'csv-session',
    projectId: project.id,
    harnessId: harness.id,
    title: '=CMD()\n"quoted",title',
  });

  ledger.recordTurn({
    createdAt: localIso(2026, 5, 10),
    sessionId: session.id,
    projectId: project.id,
    role: 'commander',
    channel: 'web',
    nodeId: 'node-1',
    harnessId: harness.id,
    adapterId: 'claude-code',
    modelId: '@model',
    usage: { inputTokens: 123, outputTokens: 7 },
    reportedCostUsd: 0.01,
  });

  const csv = ledger.csvExport({ range: 'all' });
  assert.ok(csv.startsWith('\uFEFF'));
  assert.ok(csv.includes('createdAt,dayLocal,sessionId'));
  assert.ok(csv.includes('sessionTitle'));
  // Formula-leading cells are prefixed with a single quote and CSV-quoted when needed.
  assert.ok(csv.includes(`"'=HYPERLINK(""http://evil"",""x"")"`));
  assert.ok(csv.includes(`"'+Harness, Inc"`));
  assert.ok(csv.includes('"\'=CMD()\n""quoted"",title"'));
  assert.ok(csv.includes("'@model"));
  // Plain model fallback and numbers remain intact.
  assert.ok(csv.includes(',123,0,0,7,0,130,0.01,'));
});

/* ============================================================
   Orchestrator integration
   ============================================================ */

test('orchestrator records full-dimension ledger turns and alerts once per day', async () => {
  const now = new Date(2026, 4, 10, 10, 0, 0);
  const { db, ledger } = setup({ now: () => now });
  const project = makeProject(db, 'Orch Project');
  const harness = db.createHarness({
    adapterId: 'claude-code',
    name: 'Claude',
    preferredCredentialId: 'cred-orch',
  });
  db.getCredentialStore().createCredential({
    id: 'cred-orch',
    name: 'Orch Cred',
    apiKey: 'sk-orch',
    endpoints: [{ protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', enabled: true }],
    models: [{ id: 'claude-sonnet-4-6', name: 'Sonnet', protocols: ['anthropic'] }],
  });
  const session = makeSession(db, {
    id: 'orch-cmd',
    projectId: project.id,
    harnessId: harness.id,
    modelId: 'claude-sonnet-4-6',
  });

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-usage-orch-'));
  const orchestrator = new Orchestrator({
    db,
    harnessesRoot: path.join(root, 'harnesses'),
    uploadsDir: path.join(root, 'uploads'),
    worktreesRoot: path.join(root, 'worktrees'),
    apiBaseUrl: 'http://127.0.0.1:1',
    broadcast: () => {},
    usageLedger: ledger,
  });
  db.saveUsageAlertSettings({ dailyTokenLimit: 100, feishuCompletionFooter: false });
  const alerts: Array<{ dayLocal: string; todayTokens: number }> = [];
  orchestrator.onDailyBudgetExceeded((info) => alerts.push({ dayLocal: info.dayLocal, todayTokens: info.todayTokens }));

  // Simulate a Feishu-originated turn bound to this session.
  (orchestrator as unknown as {
    activeReplyChannelBySession: Map<string, { channel: string }>;
  }).activeReplyChannelBySession.set(session.id, { channel: 'feishu' });

  const handleEvent = (
    orchestrator as unknown as {
      handleHarnessEvent: (harnessId: string, event: HarnessEvent) => Promise<void>;
    }
  ).handleHarnessEvent.bind(orchestrator);

  await handleEvent(harness.id, {
    type: 'turn_completed',
    sessionId: session.id,
    providerSessionId: 'ps-1',
    text: 'ok',
    summary: 'ok',
    usage: {
      inputTokens: 100,
      outputTokens: 30,
      cacheReadTokens: 20,
      costUsd: 0.12,
      cacheCreationTokens: 5,
      reasoningTokens: 7,
      inputIncludesCache: false,
    },
    contextTokens: 90.2,
  });

  const row = db
    .getRawDb()
    .prepare('SELECT * FROM token_usage_ledger WHERE session_id = ?')
    .get(session.id) as Record<string, unknown>;
  assert.equal(row.role, 'commander');
  assert.equal(row.channel, 'feishu');
  assert.equal(row.adapter_id, 'claude-code');
  assert.equal(row.credential_id, 'cred-orch');
  assert.equal(row.model_id, 'claude-sonnet-4-6');
  assert.equal(row.uncached_input_tokens, 100);
  assert.equal(row.cache_read_tokens, 20);
  assert.equal(row.cache_creation_tokens, 5);
  assert.equal(row.output_tokens, 30);
  assert.equal(row.reasoning_tokens, 7);
  assert.equal(row.total_tokens, 155);
  assert.equal(row.reported_cost_usd, 0.12);
  assert.equal(row.context_tokens, 90);
  assert.equal(row.source, 'live');
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0]?.todayTokens, 155);

  // sessions.usage_json keeps legacy fields and extended counters.
  const stored = db.getSession(session.id)!;
  assert.equal(stored.usage.inputTokens, 100);
  assert.equal(stored.usage.outputTokens, 30);
  assert.equal(stored.usage.cacheReadTokens, 20);
  assert.equal(stored.usage.costUsd, 0.12);
  assert.equal(stored.usage.cacheCreationTokens, 5);
  assert.equal(stored.usage.reasoningTokens, 7);
  assert.equal(stored.usage.inputIncludesCache, false);

  // Second turn same day accumulates session usage but does not re-alert.
  await handleEvent(harness.id, {
    type: 'turn_completed',
    sessionId: session.id,
    providerSessionId: 'ps-1',
    text: 'ok2',
    summary: 'ok2',
    usage: {
      inputTokens: 50,
      outputTokens: 10,
      cacheReadTokens: 5,
      costUsd: 0.03,
      cacheCreationTokens: 5,
      reasoningTokens: 7,
      inputIncludesCache: false,
    },
  });
  assert.equal(alerts.length, 1);
  const storedAfter = db.getSession(session.id)!;
  assert.equal(storedAfter.usage.inputTokens, 150);
  assert.equal(storedAfter.usage.costUsd, 0.15);
  assert.equal(storedAfter.usage.cacheCreationTokens, 10);
  assert.equal(storedAfter.usage.reasoningTokens, 14);
  assert.equal(ledger.getSummary({ range: 'today' }).totals.turnCount, 2);
});

test('orchestrator tags pelican and operator roles from session context', async () => {
  const { db, ledger } = setup({ now: () => new Date(2026, 4, 10, 10) });
  const harness = db.createHarness({ adapterId: 'codex', name: 'Codex' });
  db.ensureGlobalProject(fs.mkdtempSync(path.join(os.tmpdir(), 'sa-usage-global-')));
  const pelicanSession = makeSession(db, {
    id: 'pelican-cmd',
    projectId: GLOBAL_PROJECT_ID,
    harnessId: harness.id,
    modelId: 'gpt-5',
  });
  const project = makeProject(db, 'Op Project');
  const operatorSession = makeSession(db, {
    id: 'op-session',
    projectId: project.id,
    role: 'operator',
    harnessId: harness.id,
    modelId: 'gpt-5',
  });

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-usage-orch2-'));
  const orchestrator = new Orchestrator({
    db,
    harnessesRoot: path.join(root, 'harnesses'),
    uploadsDir: path.join(root, 'uploads'),
    worktreesRoot: path.join(root, 'worktrees'),
    apiBaseUrl: 'http://127.0.0.1:1',
    broadcast: () => {},
    usageLedger: ledger,
  });
  const handleEvent = (
    orchestrator as unknown as {
      handleHarnessEvent: (harnessId: string, event: HarnessEvent) => Promise<void>;
    }
  ).handleHarnessEvent.bind(orchestrator);

  for (const sessionId of [pelicanSession.id, operatorSession.id]) {
    await handleEvent(harness.id, {
      type: 'turn_completed',
      sessionId,
      providerSessionId: 'ps',
      text: 'done',
      summary: 'done',
      usage: { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 100, costUsd: null },
    });
  }

  const roles = db
    .getRawDb()
    .prepare('SELECT session_id, role FROM token_usage_ledger ORDER BY session_id ASC')
    .all() as Array<{ session_id: string; role: string }>;
  assert.deepEqual(
    roles.map((row) => [row.session_id, row.role]),
    [
      ['op-session', 'operator'],
      ['pelican-cmd', 'pelican'],
    ],
  );
  const summary = ledger.getSummary({ range: 'all' });
  assert.equal(summary.roleSplit.pelicanTokens, 1100);
  assert.equal(summary.roleSplit.operatorTokens, 1100);
  assert.equal(summary.roleSplit.strongTokens, 1100);
  assert.equal(summary.roleSplit.weakTokens, 1100);
  assert.equal(summary.roleSplit.weakRatio, 0.5);
});

test('global project operators stay operator (never pelican) on backfill and live turns', async () => {
  const { db, ledger } = setup({ now: () => new Date(2026, 4, 10, 10) });
  const harness = db.createHarness({ adapterId: 'codex', name: 'Codex' });
  db.ensureGlobalProject(fs.mkdtempSync(path.join(os.tmpdir(), 'sa-usage-global-op-')));

  // Backfill path: global commander -> pelican, global operator -> operator.
  const backfillCmd = makeSession(db, {
    id: 'global-backfill-cmd',
    projectId: GLOBAL_PROJECT_ID,
    role: 'commander',
    harnessId: harness.id,
    modelId: 'gpt-5',
  });
  const backfillOp = makeSession(db, {
    id: 'global-backfill-op',
    projectId: GLOBAL_PROJECT_ID,
    role: 'operator',
    harnessId: harness.id,
    modelId: 'gpt-5',
  });
  db.updateSession(backfillCmd.id, { addUsage: { inputTokens: 700, outputTokens: 0, cacheReadTokens: 0, costUsd: null } });
  db.updateSession(backfillOp.id, { addUsage: { inputTokens: 300, outputTokens: 0, cacheReadTokens: 0, costUsd: null } });
  assert.equal(ledger.backfillFromLegacySessions(), 2);

  const backfilledRoles = db
    .getRawDb()
    .prepare(
      `SELECT session_id, role FROM token_usage_ledger
       WHERE source = 'backfill' ORDER BY session_id ASC`,
    )
    .all() as Array<{ session_id: string; role: string }>;
  assert.deepEqual(
    backfilledRoles.map((row) => [row.session_id, row.role]),
    [
      ['global-backfill-cmd', 'pelican'],
      ['global-backfill-op', 'operator'],
    ],
  );

  // Live path through the orchestrator uses the same operator-first priority.
  const liveCmd = makeSession(db, {
    id: 'global-live-cmd',
    projectId: GLOBAL_PROJECT_ID,
    role: 'commander',
    harnessId: harness.id,
    modelId: 'gpt-5',
  });
  const liveOp = makeSession(db, {
    id: 'global-live-op',
    projectId: GLOBAL_PROJECT_ID,
    role: 'operator',
    harnessId: harness.id,
    modelId: 'gpt-5',
  });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-usage-global-op-orch-'));
  const orchestrator = new Orchestrator({
    db,
    harnessesRoot: path.join(root, 'harnesses'),
    uploadsDir: path.join(root, 'uploads'),
    worktreesRoot: path.join(root, 'worktrees'),
    apiBaseUrl: 'http://127.0.0.1:1',
    broadcast: () => {},
    usageLedger: ledger,
  });
  const handleEvent = (
    orchestrator as unknown as {
      handleHarnessEvent: (harnessId: string, event: HarnessEvent) => Promise<void>;
    }
  ).handleHarnessEvent.bind(orchestrator);
  for (const sessionId of [liveCmd.id, liveOp.id]) {
    await handleEvent(harness.id, {
      type: 'turn_completed',
      sessionId,
      providerSessionId: 'ps',
      text: 'done',
      summary: 'done',
      usage: { inputTokens: 400, outputTokens: 0, cacheReadTokens: 0, costUsd: null },
    });
  }

  const liveRoles = db
    .getRawDb()
    .prepare(
      `SELECT session_id, role FROM token_usage_ledger
       WHERE source = 'live' ORDER BY session_id ASC`,
    )
    .all() as Array<{ session_id: string; role: string }>;
  assert.deepEqual(
    liveRoles.map((row) => [row.session_id, row.role]),
    [
      ['global-live-cmd', 'pelican'],
      ['global-live-op', 'operator'],
    ],
  );

  // Global operator tokens must not inflate the strong (pelican+commander) bucket.
  const roleBreakdown = ledger.getBreakdown({ range: 'all', groupBy: 'role' });
  const byRole = new Map(roleBreakdown.items.map((item) => [item.key, item.totalTokens]));
  assert.equal(byRole.get('pelican'), 700 + 400);
  assert.equal(byRole.get('operator'), 300 + 400);
});
