import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { computeContextTokens } from '@super-agent/protocol';
import type { HarnessEvent } from '@super-agent/protocol';
import { SuperAgentDb } from '../src/db.ts';
import { Orchestrator } from '../src/orchestrator.ts';

function makeOrchestrator(db: SuperAgentDb): Orchestrator {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-context-tokens-'));
  return new Orchestrator({
    db,
    harnessesRoot: path.join(root, 'harnesses'),
    uploadsDir: path.join(root, 'uploads'),
    worktreesRoot: path.join(root, 'worktrees'),
    apiBaseUrl: 'http://127.0.0.1:1',
    broadcast: () => {},
  });
}

function createSession(
  db: SuperAgentDb,
  projectId: string,
  adapterId: 'antigravity' | 'claude-code' | 'codex' | 'deepseek',
): string {
  const harness = db.createHarness({ adapterId, name: adapterId, mode: 'cli' });
  return db.createSession({
    id: `session-${adapterId}`,
    projectId,
    role: 'commander',
    title: adapterId,
    nodeId: `local-${os.hostname().toLowerCase()}`,
    harnessId: harness.id,
    modelId: `${adapterId}-model`,
    branch: 'main',
    baseBranch: 'main',
    permissionLevel: 'read-only',
  }).id;
}

async function handleEvent(orchestrator: Orchestrator, event: HarnessEvent): Promise<void> {
  await (orchestrator as unknown as {
    handleHarnessEvent(harnessId: string, event: HarnessEvent): Promise<void>;
  }).handleHarnessEvent('test-harness', event);
}

function ledgerContextTokens(db: SuperAgentDb, sessionId: string): number | null {
  const row = db
    .getRawDb()
    .prepare('SELECT context_tokens FROM token_usage_ledger WHERE session_id = ?')
    .get(sessionId) as { context_tokens?: number | null } | undefined;
  assert.ok(row, 'ledger row should exist');
  return row.context_tokens === undefined ? null : row.context_tokens;
}

/* ============================================================
   computeContextTokens
   ============================================================ */

test('computeContextTokens does not double count cache when inputIncludesCache is true', () => {
  // OpenAI/Codex/DeepSeek reporting: inputTokens already contains the cache buckets.
  assert.equal(
    computeContextTokens({ inputTokens: 1000, cacheReadTokens: 800, inputIncludesCache: true }),
    1000,
  );
  assert.equal(
    computeContextTokens({
      inputTokens: 1000,
      cacheReadTokens: 600,
      cacheCreationTokens: 500,
      inputIncludesCache: true,
    }),
    1100,
  );
  assert.equal(computeContextTokens({ inputTokens: 0, cacheReadTokens: 0, inputIncludesCache: true }), 0);
});

test('computeContextTokens stays additive when cache tokens are reported separately', () => {
  assert.equal(computeContextTokens({ inputTokens: 1000, cacheReadTokens: 800 }), 1800);
  assert.equal(
    computeContextTokens({ inputTokens: 1000, cacheReadTokens: 800, inputIncludesCache: false }),
    1800,
  );
  assert.equal(
    computeContextTokens({
      inputTokens: 1000,
      cacheReadTokens: 600,
      cacheCreationTokens: 500,
      inputIncludesCache: false,
    }),
    2100,
  );
  assert.equal(computeContextTokens(null), 0);
});

/* ============================================================
   turn-total must never become the context occupancy
   ============================================================ */

test('turn-total usage never overwrites context tokens or hits auto-compact threshold', async () => {
  const db = new SuperAgentDb(':memory:');
  const orchestrator = makeOrchestrator(db);
  const project = db.createProject({
    name: 'turn-total-codex',
    repoPath: fs.mkdtempSync(path.join(os.tmpdir(), 'sa-context-repo-')),
    defaultBranch: 'main',
  });
  const sessionId = createSession(db, project.id, 'codex');

  // A codex turn reports only a turn-wide aggregate (multi-step, > threshold once summed).
  await handleEvent(orchestrator, {
    type: 'turn_completed',
    sessionId,
    providerSessionId: 'provider-1',
    text: 'first',
    summary: 'first',
    usage: { inputTokens: 200_000, outputTokens: 500, cacheReadTokens: 120_000, costUsd: null, inputIncludesCache: true },
    contextTokensScope: 'turn-total',
  });

  const session = db.getSession(sessionId)!;
  const stats = session.contextStats!;
  assert.equal(stats.contextTokens, 0, 'turn-total aggregate must not be stored as occupancy');
  assert.equal(stats.contextTokensScope, 'turn-total');
  assert.equal(stats.autoCompactThreshold, 120_000);
  assert.ok(
    stats.contextTokens < (stats.autoCompactThreshold ?? Number.POSITIVE_INFINITY),
    'turn-total must stay below the auto-compact threshold',
  );
  assert.equal(ledgerContextTokens(db, sessionId), null, 'ledger must not record an aggregate occupancy');
});

test('turn-total preserves a previously measured last-request occupancy', async () => {
  const db = new SuperAgentDb(':memory:');
  const orchestrator = makeOrchestrator(db);
  const project = db.createProject({
    name: 'turn-total-preserve',
    repoPath: fs.mkdtempSync(path.join(os.tmpdir(), 'sa-context-repo-')),
    defaultBranch: 'main',
  });
  const sessionId = createSession(db, project.id, 'codex');

  await handleEvent(orchestrator, {
    type: 'turn_completed',
    sessionId,
    providerSessionId: 'provider-1',
    text: 'measured',
    summary: 'measured',
    usage: { inputTokens: 140, outputTokens: 10, cacheReadTokens: 20, costUsd: null },
    contextTokens: 140,
    contextTokensScope: 'last-request',
  });
  assert.equal(db.getSession(sessionId)?.contextStats?.contextTokens, 140);

  // Follow-up turn only exposes a turn-wide aggregate: the measured value survives.
  await handleEvent(orchestrator, {
    type: 'turn_completed',
    sessionId,
    providerSessionId: 'provider-2',
    text: 'aggregate',
    summary: 'aggregate',
    usage: { inputTokens: 180_000, outputTokens: 20, cacheReadTokens: 90_000, costUsd: null, inputIncludesCache: true },
    contextTokensScope: 'turn-total',
  });

  const stats = db.getSession(sessionId)!.contextStats!;
  assert.equal(stats.contextTokens, 140);
  assert.equal(stats.contextTokensScope, 'turn-total');
  assert.ok(stats.contextTokens < (stats.autoCompactThreshold ?? Number.POSITIVE_INFINITY));
});

test('last-request fallback honours inputIncludesCache so cache is not double counted', async () => {
  const db = new SuperAgentDb(':memory:');
  const orchestrator = makeOrchestrator(db);
  const project = db.createProject({
    name: 'last-request-includes-cache',
    repoPath: fs.mkdtempSync(path.join(os.tmpdir(), 'sa-context-repo-')),
    defaultBranch: 'main',
  });
  const sessionId = createSession(db, project.id, 'deepseek');

  await handleEvent(orchestrator, {
    type: 'turn_completed',
    sessionId,
    providerSessionId: 'provider-1',
    text: 'one step',
    summary: 'one step',
    usage: { inputTokens: 5_000, outputTokens: 30, cacheReadTokens: 4_000, costUsd: null, inputIncludesCache: true },
    contextTokensScope: 'last-request',
  });

  const session = db.getSession(sessionId)!;
  assert.equal(session.contextStats?.contextTokens, 5_000);
  assert.equal(session.contextStats?.contextTokensScope, 'last-request');
  assert.equal(ledgerContextTokens(db, sessionId), 5_000);
});

test('separately reported cache tokens remain additive for single-request occupancy', async () => {
  const db = new SuperAgentDb(':memory:');
  const orchestrator = makeOrchestrator(db);
  const project = db.createProject({
    name: 'last-request-additive',
    repoPath: fs.mkdtempSync(path.join(os.tmpdir(), 'sa-context-repo-')),
    defaultBranch: 'main',
  });
  const sessionId = createSession(db, project.id, 'claude-code');

  await handleEvent(orchestrator, {
    type: 'turn_completed',
    sessionId,
    providerSessionId: 'provider-1',
    text: 'one step',
    summary: 'one step',
    usage: { inputTokens: 5_000, outputTokens: 30, cacheReadTokens: 4_000, costUsd: null, inputIncludesCache: false },
    contextTokensScope: 'last-request',
  });

  const session = db.getSession(sessionId)!;
  assert.equal(session.contextStats?.contextTokens, 9_000);
  assert.equal(session.contextStats?.contextTokensScope, 'last-request');
  assert.equal(ledgerContextTokens(db, sessionId), 9_000);
});
