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
      assert.equal(session.contextStats?.autoCompactThreshold, 120_000);
      assert.equal(updates.at(-1)?.session.contextStats?.contextTokens, 230);
    } finally {
      for (const [envName, value] of savedEnv) {
        if (value === undefined) delete process.env[envName];
        else process.env[envName] = value;
      }
    }
  }
});

test('super agent auto compact tokens is used as the engine-specific fallback', async () => {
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
      const sessionId = createSession(db, project.id, adapterId);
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
  assert.equal(session.contextStats?.compactEvidence, 'event');
  assert.ok(session.contextStats?.lastCompactAt);
  assert.equal(updates.at(-1)?.session.providerSessionId, 'provider-new');
  assert.equal(updates.at(-1)?.session.contextStats?.compactCount, 1);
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
    assert.equal(stats?.autoCompactThreshold, 120_000);
  }
  assert.equal(db.getSession(sessionId)?.contextStats?.compactCount, 0);
});
