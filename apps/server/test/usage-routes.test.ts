import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Hono } from 'hono';
import {
  ModelPricingPresetSchema,
  SessionSubtreeUsageSchema,
  UsageAlertSettingsSchema,
  UsageBreakdownResponseSchema,
  UsageSummaryResponseSchema,
  UsageTopSessionsResponseSchema,
  type NodeMetrics,
  type NodeSpecs,
  type UsageLedgerRole,
} from '@super-agent/protocol';
import { SuperAgentDb } from '../src/db.ts';
import { mountUsageRoutes } from '../src/routes/usage.ts';
import { UsageLedger } from '../src/usage/usage-ledger.ts';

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

function localIso(year: number, month: number, day: number, hour = 10): string {
  return new Date(year, month - 1, day, hour, 0, 0).toISOString();
}

interface Seed {
  db: SuperAgentDb;
  ledger: UsageLedger;
  app: Hono;
  projectAId: string;
  projectBId: string;
  harnessId: string;
}

function seed(): Seed {
  const now = new Date(2026, 2, 15, 10, 0, 0);
  const db = new SuperAgentDb(':memory:');
  const ledger = new UsageLedger(db, { now: () => now });
  db.upsertNode({ id: 'node-a', name: '节点A', status: 'online', specs: SPECS, metrics: METRICS });
  const projectA = db.createProject({
    name: '项目A',
    repoPath: fs.mkdtempSync(path.join(os.tmpdir(), 'sa-routes-a-')),
    defaultBranch: 'main',
  });
  const projectB = db.createProject({
    name: '=SUM(A1:A2)',
    repoPath: fs.mkdtempSync(path.join(os.tmpdir(), 'sa-routes-b-')),
    defaultBranch: 'main',
  });
  const harness = db.createHarness({
    adapterId: 'claude-code',
    nodeId: 'node-a',
    name: 'Claude 主力',
  });
  db.getCredentialStore().createCredential({
    id: 'cred-usd',
    name: '主力凭据',
    apiKey: 'sk-test',
    models: [
      {
        id: 'claude-sonnet-4-6',
        name: 'Sonnet',
        pricing: { currency: 'USD', inputPerMillion: 3, outputPerMillion: 15 },
      },
    ],
  });
  db.createSession({
    id: 's-cmd-a',
    projectId: projectA.id,
    role: 'commander',
    title: '=ALERT()\n"cmd",A',
    nodeId: 'node-a',
    harnessId: harness.id,
    modelId: 'claude-sonnet-4-6',
    branch: 'main',
    baseBranch: 'main',
    permissionLevel: 'workspace-auto',
  });
  db.createSession({
    id: 's-op-a',
    projectId: projectA.id,
    role: 'operator',
    parentSessionId: 's-cmd-a',
    title: 'Operator A',
    nodeId: 'node-a',
    harnessId: harness.id,
    modelId: 'claude-sonnet-4-6',
    branch: 'main',
    baseBranch: 'main',
    permissionLevel: 'workspace-auto',
  });
  db.createSession({
    id: 's-cmd-b',
    projectId: projectB.id,
    role: 'commander',
    title: 'Commander B',
    nodeId: 'node-a',
    harnessId: harness.id,
    modelId: 'gpt-5',
    branch: 'main',
    baseBranch: 'main',
    permissionLevel: 'workspace-auto',
  });

  const record = (input: {
    createdAt: string;
    sessionId: string;
    parentSessionId?: string | null;
    projectId: string;
    role: UsageLedgerRole;
    credentialId?: string | null;
    modelId: string;
    inputTokens: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    reportedCostUsd?: number | null;
  }) =>
    ledger.recordTurn({
      createdAt: input.createdAt,
      sessionId: input.sessionId,
      parentSessionId: input.parentSessionId ?? null,
      projectId: input.projectId,
      role: input.role,
      channel: 'web',
      nodeId: 'node-a',
      harnessId: harness.id,
      adapterId: 'claude-code',
      credentialId: input.credentialId ?? null,
      modelId: input.modelId,
      usage: {
        inputTokens: input.inputTokens,
        outputTokens: input.outputTokens ?? 0,
        cacheReadTokens: input.cacheReadTokens ?? 0,
      },
      reportedCostUsd: input.reportedCostUsd ?? null,
    });

  // Today (2026-03-15), total 1300
  record({
    createdAt: localIso(2026, 3, 15),
    sessionId: 's-cmd-a',
    projectId: projectA.id,
    role: 'commander',
    credentialId: 'cred-usd',
    modelId: 'claude-sonnet-4-6',
    inputTokens: 1000,
    outputTokens: 100,
    cacheReadTokens: 200,
    reportedCostUsd: 0.1,
  });
  // Yesterday (2026-03-14), total 550
  record({
    createdAt: localIso(2026, 3, 14),
    sessionId: 's-op-a',
    parentSessionId: 's-cmd-a',
    projectId: projectA.id,
    role: 'operator',
    credentialId: null,
    modelId: 'claude-sonnet-4-6',
    inputTokens: 500,
    outputTokens: 50,
  });
  // 14 days ago (2026-03-01), total 330
  record({
    createdAt: localIso(2026, 3, 1),
    sessionId: 's-cmd-b',
    projectId: projectB.id,
    role: 'commander',
    credentialId: null,
    modelId: 'gpt-5',
    inputTokens: 300,
    outputTokens: 30,
  });
  // Outside 30d window (2026-02-01), total 2000
  record({
    createdAt: localIso(2026, 2, 1),
    sessionId: 's-cmd-b',
    projectId: projectB.id,
    role: 'commander',
    credentialId: null,
    modelId: 'gpt-5',
    inputTokens: 2000,
  });

  db.saveUsageAlertSettings({ dailyTokenLimit: 1000, feishuCompletionFooter: true });

  const app = new Hono();
  mountUsageRoutes(app, { db, ledger });
  return {
    db,
    ledger,
    app,
    projectAId: projectA.id,
    projectBId: projectB.id,
    harnessId: harness.id,
  };
}

async function getJson(app: Hono, url: string): Promise<{ res: Response; body: unknown }> {
  const res = await app.request(url);
  const body = await res.json();
  return { res, body };
}

/* ============================================================
   Summary
   ============================================================ */

test('GET /api/usage/summary returns schema-valid totals, role split, costs, alert and trend', async () => {
  const { app, projectAId } = seed();

  const { res, body } = await getJson(app, '/api/usage/summary?range=7d');
  assert.equal(res.status, 200);
  const summary = UsageSummaryResponseSchema.parse(body);
  assert.equal(summary.range, '7d');
  assert.equal(summary.projectId, null);
  assert.equal(summary.totals.totalTokens, 1850);
  assert.equal(summary.totals.uncachedInputTokens, 1500);
  assert.equal(summary.totals.cacheReadTokens, 200);
  assert.equal(summary.totals.outputTokens, 150);
  assert.equal(summary.totals.totalInputTokens, 1700);
  assert.equal(summary.totals.turnCount, 2);
  assert.equal(summary.roleSplit.commanderTokens, 1300);
  assert.equal(summary.roleSplit.operatorTokens, 550);
  assert.equal(summary.roleSplit.strongTokens, 1300);
  assert.equal(summary.roleSplit.weakTokens, 550);
  assert.ok(Math.abs(summary.roleSplit.weakRatio - 550 / 1850) < 1e-9);
  assert.equal(summary.costs.reportedCostUsd, 0.1);
  assert.ok(Math.abs(summary.costs.estimatedByCurrency.USD - 0.00735) < 1e-9);
  assert.equal(summary.costs.estimatedByCurrency.CNY, 0);
  assert.equal(summary.alert.dailyTokenLimit, 1000);
  assert.equal(summary.alert.todayTokens, 1300);
  assert.equal(summary.alert.exceeded, true);
  assert.equal(summary.trend.length, 7);
  assert.equal(summary.trend[0]?.date, '2026-03-09');
  assert.equal(summary.trend[0]?.totalTokens, 0);
  assert.equal(summary.trend[6]?.date, '2026-03-15');
  assert.equal(summary.trend[6]?.totalTokens, 1300);
  assert.equal(summary.trend[5]?.date, '2026-03-14');
  assert.equal(summary.trend[5]?.weakTokens, 550);

  // Project filter
  const scoped = UsageSummaryResponseSchema.parse(
    (await getJson(app, `/api/usage/summary?range=7d&projectId=${projectAId}`)).body,
  );
  assert.equal(scoped.projectId, projectAId);
  assert.equal(scoped.totals.totalTokens, 1850);
  const scopedB = UsageSummaryResponseSchema.parse(
    (await getJson(app, `/api/usage/summary?range=7d&projectId=nonexistent`)).body,
  );
  assert.equal(scopedB.totals.totalTokens, 0);
  assert.equal(scopedB.totals.turnCount, 0);

  // Ranges
  const today = UsageSummaryResponseSchema.parse(
    (await getJson(app, '/api/usage/summary?range=today')).body,
  );
  assert.equal(today.trend.length, 1);
  assert.equal(today.trend[0]?.date, '2026-03-15');
  assert.equal(today.totals.totalTokens, 1300);

  const d30 = UsageSummaryResponseSchema.parse(
    (await getJson(app, '/api/usage/summary?range=30d')).body,
  );
  assert.equal(d30.trend.length, 30);
  assert.equal(d30.totals.totalTokens, 1300 + 550 + 330);

  const all = UsageSummaryResponseSchema.parse(
    (await getJson(app, '/api/usage/summary?range=all')).body,
  );
  assert.equal(all.totals.totalTokens, 1300 + 550 + 330 + 2000);
  assert.deepEqual(
    all.trend.map((point) => point.date),
    ['2026-02-01', '2026-03-01', '2026-03-14', '2026-03-15'],
  );
});

test('GET /api/usage/summary rejects invalid range with 400', async () => {
  const { app } = seed();
  const { res, body } = await getJson(app, '/api/usage/summary?range=forever');
  assert.equal(res.status, 400);
  assert.ok(typeof (body as { error?: string }).error === 'string');
});

/* ============================================================
   Breakdown
   ============================================================ */

test('GET /api/usage/breakdown returns schema-valid rankings per dimension', async () => {
  const { app, projectAId, projectBId, harnessId } = seed();

  const projectRes = UsageBreakdownResponseSchema.parse(
    (await getJson(app, '/api/usage/breakdown?range=all&groupBy=project')).body,
  );
  assert.equal(projectRes.precision, 'exact');
  assert.deepEqual(
    projectRes.items.map((item) => [item.key, item.label, item.totalTokens]),
    [
      [projectBId, '=SUM(A1:A2)', 2330],
      [projectAId, '项目A', 1850],
    ],
  );
  assert.ok(Math.abs((projectRes.items[1]?.estimatedByCurrency.USD ?? 0) - 0.00735) < 1e-9);
  assert.equal(projectRes.items[1]?.reportedCostUsd, 0.1);

  const modelRes = UsageBreakdownResponseSchema.parse(
    (await getJson(app, '/api/usage/breakdown?range=7d&groupBy=model')).body,
  );
  assert.deepEqual(
    modelRes.items.map((item) => [item.key, item.totalTokens]),
    [
      ['claude-sonnet-4-6', 1850],
    ],
  );

  const roleRes = UsageBreakdownResponseSchema.parse(
    (await getJson(app, '/api/usage/breakdown?range=7d&groupBy=role')).body,
  );
  assert.deepEqual(
    roleRes.items.map((item) => [item.key, item.label, item.totalTokens]),
    [
      ['commander', 'Commander 指挥官', 1300],
      ['operator', 'Operator 执行者', 550],
    ],
  );

  const harnessRes = UsageBreakdownResponseSchema.parse(
    (await getJson(app, '/api/usage/breakdown?range=7d&groupBy=harness')).body,
  );
  assert.equal(harnessRes.items[0]?.key, harnessId);
  assert.equal(harnessRes.items[0]?.label, 'Claude 主力');

  const nodeRes = UsageBreakdownResponseSchema.parse(
    (await getJson(app, '/api/usage/breakdown?range=7d&groupBy=node')).body,
  );
  assert.equal(nodeRes.items[0]?.label, '节点A');

  const credentialRes = UsageBreakdownResponseSchema.parse(
    (await getJson(app, '/api/usage/breakdown?range=7d&groupBy=credential')).body,
  );
  assert.deepEqual(
    credentialRes.items.map((item) => [item.key, item.label, item.totalTokens]),
    [
      ['cred-usd', '主力凭据', 1300],
      ['', '未绑定凭据', 550],
    ],
  );

  // Project filter
  const scoped = UsageBreakdownResponseSchema.parse(
    (await getJson(app, `/api/usage/breakdown?range=all&groupBy=project&projectId=${projectAId}`)).body,
  );
  assert.equal(scoped.items.length, 1);
  assert.equal(scoped.items[0]?.key, projectAId);
});

test('GET /api/usage/breakdown rejects invalid groupBy/range and marks backfill partial', async () => {
  const { app, ledger, projectAId } = seed();
  const badGroup = await getJson(app, '/api/usage/breakdown?range=7d&groupBy=unknown');
  assert.equal(badGroup.res.status, 400);
  const badRange = await getJson(app, '/api/usage/breakdown?range=bad&groupBy=project');
  assert.equal(badRange.res.status, 400);

  ledger.recordTurn({
    createdAt: localIso(2026, 3, 15),
    sessionId: 's-backfill',
    projectId: projectAId,
    role: 'commander',
    channel: 'web',
    nodeId: 'node-a',
    harnessId: 'missing-harness',
    adapterId: 'claude-code',
    modelId: 'claude-sonnet-4-6',
    usage: { inputTokens: 100 },
    source: 'backfill',
  });
  const partial = UsageBreakdownResponseSchema.parse(
    (await getJson(app, '/api/usage/breakdown?range=7d&groupBy=project')).body,
  );
  assert.equal(partial.precision, 'partial');
  const sessionsPartial = UsageTopSessionsResponseSchema.parse(
    (await getJson(app, '/api/usage/sessions?range=7d')).body,
  );
  assert.equal(sessionsPartial.precision, 'partial');
});

/* ============================================================
   Top sessions & subtree
   ============================================================ */

test('GET /api/usage/sessions returns top sessions with labels and validates limit', async () => {
  const { app, harnessId } = seed();
  const { res, body } = await getJson(app, '/api/usage/sessions?range=7d&limit=1');
  assert.equal(res.status, 200);
  const parsed = UsageTopSessionsResponseSchema.parse(body);
  assert.equal(parsed.range, '7d');
  assert.equal(parsed.precision, 'exact');
  assert.equal(parsed.items.length, 1);
  const top = parsed.items[0]!;
  assert.equal(top.sessionId, 's-cmd-a');
  assert.ok(top.title.startsWith('=ALERT()'));
  assert.equal(top.role, 'commander');
  assert.equal(top.projectName, '项目A');
  assert.equal(top.modelId, 'claude-sonnet-4-6');
  assert.equal(top.harnessId, harnessId);
  assert.equal(top.totalTokens, 1300);
  assert.equal(top.uncachedInputTokens, 1000);
  assert.equal(top.cacheReadTokens, 200);
  assert.equal(top.outputTokens, 100);
  assert.ok(Math.abs(top.cacheHitRate - 200 / 1200) < 1e-9);
  assert.equal(top.turnCount, 1);
  assert.equal(top.reportedCostUsd, 0.1);
  assert.ok(Math.abs(top.estimatedByCurrency.USD - 0.0051) < 1e-9);
  assert.equal(top.lastUsedAt, localIso(2026, 3, 15));

  for (const bad of ['0', '101', 'abc', '-1']) {
    const resBad = await app.request(`/api/usage/sessions?range=7d&limit=${bad}`);
    assert.equal(resBad.status, 400, `limit=${bad} should be rejected`);
  }

  const all = UsageTopSessionsResponseSchema.parse(
    (await getJson(app, '/api/usage/sessions?range=7d&limit=20')).body,
  );
  assert.deepEqual(
    all.items.map((item) => item.sessionId),
    ['s-cmd-a', 's-op-a'],
  );
});

test('GET /api/usage/sessions/:id/subtree returns own + descendant usage', async () => {
  const { app } = seed();
  const { res, body } = await getJson(app, '/api/usage/sessions/s-cmd-a/subtree');
  assert.equal(res.status, 200);
  const subtree = SessionSubtreeUsageSchema.parse(body);
  assert.equal(subtree.sessionId, 's-cmd-a');
  assert.equal(subtree.ownTotalTokens, 1300);
  assert.equal(subtree.childrenTotalTokens, 550);
  assert.equal(subtree.combinedTotalTokens, 1850);
  assert.equal(subtree.ownTurnCount, 1);
  assert.equal(subtree.childrenCount, 1);
  assert.ok(Math.abs(subtree.cacheHitRate - 200 / 1700) < 1e-9);

  const unknown = SessionSubtreeUsageSchema.parse(
    (await getJson(app, '/api/usage/sessions/does-not-exist/subtree')).body,
  );
  assert.equal(unknown.combinedTotalTokens, 0);
  assert.equal(unknown.childrenCount, 0);
});

/* ============================================================
   CSV export
   ============================================================ */

test('GET /api/usage/export.csv returns BOM CSV with escaped formula cells', async () => {
  const { app } = seed();
  const res = await app.request('/api/usage/export.csv?range=all');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'text/csv; charset=utf-8');
  assert.equal(
    res.headers.get('content-disposition'),
    'attachment; filename="super-agent-usage-all.csv"',
  );
  const text = Buffer.from(await res.arrayBuffer()).toString('utf8');
  assert.ok(text.startsWith('\uFEFF'));
  assert.ok(text.includes('createdAt,dayLocal,sessionId,sessionTitle,projectId,projectName'));
  // Formula-leading project name and session title are neutralized.
  assert.ok(text.includes(`'=SUM(A1:A2)`));
  assert.ok(!text.includes(',=SUM(A1:A2),'));
  assert.ok(text.includes('"\'=ALERT()\n""cmd"",A"'));
  // Rows present for all dates, ordered ascending by createdAt.
  assert.ok(text.indexOf('2026-02-01') < text.indexOf('2026-03-15'));
  // Range filter is applied.
  const res7d = await app.request('/api/usage/export.csv?range=7d');
  const text7d = await res7d.text();
  assert.ok(text7d.includes('s-cmd-a'));
  assert.ok(!text7d.includes('2026-02-01'));
  assert.equal(
    res7d.headers.get('content-disposition'),
    'attachment; filename="super-agent-usage-7d.csv"',
  );

  const bad = await app.request('/api/usage/export.csv?range=nope');
  assert.equal(bad.status, 400);
});

/* ============================================================
   Alerts & presets
   ============================================================ */

test('GET/PUT /api/usage/alerts round-trips settings and rejects invalid values', async () => {
  const { app } = seed();
  const initial = UsageAlertSettingsSchema.parse((await getJson(app, '/api/usage/alerts')).body);
  assert.equal(initial.dailyTokenLimit, 1000);
  assert.equal(initial.feishuCompletionFooter, true);

  const putRes = await app.request('/api/usage/alerts', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ dailyTokenLimit: 250000, feishuCompletionFooter: false }),
  });
  assert.equal(putRes.status, 200);
  const saved = UsageAlertSettingsSchema.parse(await putRes.json());
  assert.equal(saved.dailyTokenLimit, 250000);
  assert.equal(saved.feishuCompletionFooter, false);

  const readBack = UsageAlertSettingsSchema.parse((await getJson(app, '/api/usage/alerts')).body);
  assert.equal(readBack.dailyTokenLimit, 250000);
  assert.equal(readBack.feishuCompletionFooter, false);

  // Partial patch keeps the other field, and null clears the limit.
  const partialRes = await app.request('/api/usage/alerts', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ dailyTokenLimit: null }),
  });
  assert.equal(partialRes.status, 200);
  const cleared = UsageAlertSettingsSchema.parse(await partialRes.json());
  assert.equal(cleared.dailyTokenLimit, null);
  assert.equal(cleared.feishuCompletionFooter, false);

  for (const invalidBody of [
    JSON.stringify({ dailyTokenLimit: -1 }),
    JSON.stringify({ dailyTokenLimit: 1.5 }),
    JSON.stringify({ dailyTokenLimit: '100' }),
    JSON.stringify({ feishuCompletionFooter: 'yes' }),
    'not-json',
    '[]',
  ]) {
    const res = await app.request('/api/usage/alerts', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: invalidBody,
    });
    assert.equal(res.status, 400, `body ${invalidBody} should be rejected`);
  }
});

test('GET /api/usage/pricing-presets returns schema-valid built-in presets', async () => {
  const { app } = seed();
  const { res, body } = await getJson(app, '/api/usage/pricing-presets');
  assert.equal(res.status, 200);
  const presets = (body as { presets: unknown[] }).presets;
  assert.ok(Array.isArray(presets));
  assert.ok(presets.length >= 12);
  const parsed = presets.map((preset) => ModelPricingPresetSchema.parse(preset));
  const ids = new Set(parsed.map((preset) => preset.id));
  for (const expected of [
    'claude-opus-4',
    'claude-sonnet-4',
    'gpt-5',
    'gpt-5-codex',
    'o3',
    'gemini-2-5-pro',
    'gemini-2-5-flash',
    'deepseek-v3',
    'deepseek-v4',
    'deepseek-r1',
    'glm-4',
    'glm-5',
  ]) {
    assert.ok(ids.has(expected), `missing preset ${expected}`);
  }
  const currencies = new Set(parsed.map((preset) => preset.pricing.currency));
  assert.ok(currencies.has('USD'));
  assert.ok(currencies.has('CNY'));
});
