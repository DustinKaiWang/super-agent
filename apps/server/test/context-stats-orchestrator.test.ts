import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { HarnessEvent, WsServerMessage } from '@super-agent/protocol';
import { SuperAgentDb } from '../src/db.ts';
import { Orchestrator } from '../src/orchestrator.ts';

type UpdatedMessage = Extract<WsServerMessage, { type: 'session.updated' }>;

function makeOrchestrator(db: SuperAgentDb): { orchestrator: Orchestrator; updates: UpdatedMessage[] } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-context-stats-'));
  const updates: UpdatedMessage[] = [];
  const orchestrator = new Orchestrator({
    db,
    harnessesRoot: path.join(root, 'harnesses'),
    uploadsDir: path.join(root, 'uploads'),
    worktreesRoot: path.join(root, 'worktrees'),
    apiBaseUrl: 'http://127.0.0.1:1',
    broadcast: (message) => {
      if (message.type === 'session.updated') updates.push(message);
    },
  });
  return { orchestrator, updates };
}

function createSession(
  db: SuperAgentDb,
  projectId: string,
  adapterId: 'antigravity' | 'claude-code' | 'codex' | 'deepseek',
  role: 'commander' | 'operator' = 'commander',
): string {
  const harness = db.createHarness({ adapterId, name: adapterId, mode: 'cli' });
  return db.createSession({
    id: `session-${role}-${adapterId}`,
    projectId,
    role,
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

test('turn completed records latest context while usage keeps accumulating', async () => {
  const envNames = ['SUPER_AGENT_AUTO_COMPACT_TOKENS', 'CODEX_AUTO_COMPACT_TOKENS', 'DEEPSEEK_AUTO_COMPACT_TOKENS'];
  const savedEnv = envNames.map((envName) => [envName, process.env[envName]] as const);
  for (const adapterId of ['antigravity', 'codex', 'deepseek'] as const) {
    for (const envName of envNames) delete process.env[envName];
    try {
      const db = new SuperAgentDb(':memory:');
      const { orchestrator, updates } = makeOrchestrator(db);
      const project = db.createProject({
        name: `${adapterId}-stats`,
        repoPath: fs.mkdtempSync(path.join(os.tmpdir(), 'sa-context-repo-')),
        defaultBranch: 'main',
      });
      const sessionId = createSession(db, project.id, adapterId);
      await handleEvent(orchestrator, {
        type: 'turn_completed',
        sessionId,
        providerSessionId: 'provider-1',
        text: 'first',
        summary: 'first',
        usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 20, costUsd: null },
      });
      await handleEvent(orchestrator, {
        type: 'turn_completed',
        sessionId,
        providerSessionId: 'provider-2',
        text: 'second',
        summary: 'second',
        usage: { inputTokens: 200, outputTokens: 20, cacheReadTokens: 30, costUsd: null },
      });
      const session = db.getSession(sessionId)!;
      assert.equal(session.usage.inputTokens, 300);
      assert.equal(session.usage.cacheReadTokens, 50);
      assert.equal(session.contextStats?.contextTokens, 230);
      assert.equal(session.contextStats?.contextTokensScope, 'turn-total');
      assert.equal(session.contextStats?.autoCompactThreshold, 256_000);
      assert.equal(updates.at(-1)?.session.contextStats?.contextTokens, 230);
    } finally {
      for (const [envName, value] of savedEnv) {
        if (value === undefined) delete process.env[envName];
        else process.env[envName] = value;
      }
    }
  }
});

test('operator sessions use the engine-specific env auto compact fallback', async () => {
  const envNames = ['SUPER_AGENT_AUTO_COMPACT_TOKENS', 'CODEX_AUTO_COMPACT_TOKENS', 'DEEPSEEK_AUTO_COMPACT_TOKENS'];
  const savedEnv = envNames.map((envName) => [envName, process.env[envName]] as const);
  for (const envName of envNames) delete process.env[envName];
  try {
    process.env.SUPER_AGENT_AUTO_COMPACT_TOKENS = '125000';
    for (const adapterId of ['codex', 'deepseek'] as const) {
      const db = new SuperAgentDb(':memory:');
      const { orchestrator } = makeOrchestrator(db);
      const project = db.createProject({
        name: `${adapterId}-fallback`,
        repoPath: fs.mkdtempSync(path.join(os.tmpdir(), 'sa-context-repo-')),
        defaultBranch: 'main',
      });
      const sessionId = createSession(db, project.id, adapterId, 'operator');
      await handleEvent(orchestrator, {
        type: 'turn_completed',
        sessionId,
        providerSessionId: 'provider-fallback',
        text: '',
        summary: '',
        usage: { inputTokens: 50, outputTokens: 0, cacheReadTokens: 0, costUsd: null },
      });
      assert.equal(db.getSession(sessionId)?.contextStats?.autoCompactThreshold, 125_000);
    }
  } finally {
    for (const [envName, value] of savedEnv) {
      if (value === undefined) delete process.env[envName];
      else process.env[envName] = value;
    }
  }
});

test('compacted event updates compaction evidence and post tokens', async () => {
  const db = new SuperAgentDb(':memory:');
  const { orchestrator, updates } = makeOrchestrator(db);
  const project = db.createProject({
    name: 'compact-stats',
    repoPath: fs.mkdtempSync(path.join(os.tmpdir(), 'sa-context-repo-')),
    defaultBranch: 'main',
  });
  const sessionId = createSession(db, project.id, 'claude-code');
  await handleEvent(orchestrator, {
    type: 'compacted',
    sessionId,
    providerSessionId: 'provider-new',
    trigger: 'manual',
    postTokens: 4321.6,
    summary: 'compact',
  });
  const session = db.getSession(sessionId)!;
  assert.equal(session.contextStats?.compactCount, 1);
  assert.equal(session.contextStats?.contextTokens, 4322);
  assert.equal(session.contextStats?.contextTokensScope, 'last-request');
  assert.equal(session.contextStats?.compactEvidence, 'event');
  assert.ok(session.contextStats?.lastCompactAt);
  assert.equal(updates.at(-1)?.session.providerSessionId, 'provider-new');
  assert.equal(updates.at(-1)?.session.contextStats?.compactCount, 1);
});

test('multi-step turn with last-request context tokens keeps usage accumulating', async () => {
  const db = new SuperAgentDb(':memory:');
  const { orchestrator, updates } = makeOrchestrator(db);
  const project = db.createProject({
    name: 'last-request-stats',
    repoPath: fs.mkdtempSync(path.join(os.tmpdir(), 'sa-context-repo-')),
    defaultBranch: 'main',
  });
  const sessionId = createSession(db, project.id, 'claude-code');
  await handleEvent(orchestrator, {
    type: 'turn_completed',
    sessionId,
    providerSessionId: 'provider-1',
    text: 'step 1',
    summary: 'step 1',
    usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 20, costUsd: null },
    contextTokens: 90.4,
    contextTokensScope: 'last-request',
  });
  await handleEvent(orchestrator, {
    type: 'turn_completed',
    sessionId,
    providerSessionId: 'provider-2',
    text: 'step 2',
    summary: 'step 2',
    usage: { inputTokens: 200, outputTokens: 20, cacheReadTokens: 30, costUsd: null },
    contextTokens: 150.6,
    contextTokensScope: 'last-request',
  });
  const session = db.getSession(sessionId)!;
  assert.equal(session.usage.inputTokens, 300);
  assert.equal(session.usage.cacheReadTokens, 50);
  assert.equal(session.contextStats?.contextTokens, 151);
  assert.equal(session.contextStats?.contextTokensScope, 'last-request');
  assert.equal(updates.at(-1)?.session.contextStats?.contextTokens, 151);
  assert.equal(updates.at(-1)?.session.contextStats?.contextTokensScope, 'last-request');
});

test('turn completed without context tokens falls back to turn-total usage sum', async () => {
  const db = new SuperAgentDb(':memory:');
  const { orchestrator } = makeOrchestrator(db);
  const project = db.createProject({
    name: 'fallback-scope-stats',
    repoPath: fs.mkdtempSync(path.join(os.tmpdir(), 'sa-context-repo-')),
    defaultBranch: 'main',
  });
  const sessionId = createSession(db, project.id, 'codex');
  await handleEvent(orchestrator, {
    type: 'turn_completed',
    sessionId,
    providerSessionId: 'provider-fallback',
    text: '',
    summary: '',
    usage: { inputTokens: 80, outputTokens: 10, cacheReadTokens: 40, costUsd: null },
  });
  const session = db.getSession(sessionId)!;
  assert.equal(session.contextStats?.contextTokens, 120);
  assert.equal(session.contextStats?.contextTokensScope, 'turn-total');
});

test('auto compact event increments compact count and resets scope to last-request', async () => {
  const db = new SuperAgentDb(':memory:');
  const { orchestrator, updates } = makeOrchestrator(db);
  const project = db.createProject({
    name: 'auto-compact-stats',
    repoPath: fs.mkdtempSync(path.join(os.tmpdir(), 'sa-context-repo-')),
    defaultBranch: 'main',
  });
  const sessionId = createSession(db, project.id, 'claude-code');
  await handleEvent(orchestrator, {
    type: 'turn_completed',
    sessionId,
    providerSessionId: 'provider-1',
    text: '',
    summary: '',
    usage: { inputTokens: 140_000, outputTokens: 0, cacheReadTokens: 0, costUsd: null },
  });
  assert.equal(db.getSession(sessionId)?.contextStats?.contextTokensScope, 'turn-total');
  await handleEvent(orchestrator, {
    type: 'compacted',
    sessionId,
    providerSessionId: 'provider-auto',
    trigger: 'auto',
    preTokens: 140_000,
    postTokens: 1234.4,
  });
  const session = db.getSession(sessionId)!;
  assert.equal(session.contextStats?.compactCount, 1);
  assert.equal(session.contextStats?.contextTokens, 1234);
  assert.equal(session.contextStats?.contextTokensScope, 'last-request');
  assert.equal(session.contextStats?.compactEvidence, 'event');
  assert.equal(updates.at(-1)?.session.contextStats?.compactCount, 1);
  assert.equal(updates.at(-1)?.session.contextStats?.contextTokens, 1234);
});

test('turn completed with null context tokens and zero usage preserves previous context stats', async () => {
  const db = new SuperAgentDb(':memory:');
  const { orchestrator } = makeOrchestrator(db);
  const project = db.createProject({
    name: 'null-context-stats',
    repoPath: fs.mkdtempSync(path.join(os.tmpdir(), 'sa-context-repo-')),
    defaultBranch: 'main',
  });
  const sessionId = createSession(db, project.id, 'claude-code');
  await handleEvent(orchestrator, {
    type: 'turn_completed',
    sessionId,
    providerSessionId: 'provider-1',
    text: '',
    summary: '',
    usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 20, costUsd: null },
    contextTokens: 140,
    contextTokensScope: 'last-request',
  });
  await handleEvent(orchestrator, {
    type: 'turn_completed',
    sessionId,
    providerSessionId: 'provider-2',
    text: '',
    summary: '',
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: null },
    contextTokens: null,
  });
  const session = db.getSession(sessionId)!;
  assert.equal(session.contextStats?.contextTokens, 140);
  assert.equal(session.contextStats?.contextTokensScope, 'last-request');
});

test('reset commander context clears context and compact counters', async () => {
  const db = new SuperAgentDb(':memory:');
  const { orchestrator } = makeOrchestrator(db);
  const project = db.createProject({
    name: 'reset-stats',
    repoPath: fs.mkdtempSync(path.join(os.tmpdir(), 'sa-context-repo-')),
    defaultBranch: 'main',
  });
  const sessionId = createSession(db, project.id, 'codex');
  await handleEvent(orchestrator, {
    type: 'turn_completed',
    sessionId,
    providerSessionId: 'provider-1',
    text: '',
    summary: '',
    usage: { inputTokens: 100, outputTokens: 0, cacheReadTokens: 0, costUsd: null },
  });
  await handleEvent(orchestrator, {
    type: 'compacted',
    sessionId,
    trigger: 'manual',
    postTokens: 900,
  });
  const result = orchestrator.resetCommanderContext(sessionId);
  assert.equal(result.ok, true);
  if (result.ok) {
    const stats = result.session.contextStats;
    assert.equal(stats?.contextTokens, 0);
    assert.equal(stats?.compactCount, 0);
    assert.equal(stats?.lastCompactAt, null);
    assert.equal(stats?.compactEvidence, 'none');
    assert.equal(stats?.autoCompactThreshold, 256_000);
  }
  assert.equal(db.getSession(sessionId)?.contextStats?.compactCount, 0);
});
