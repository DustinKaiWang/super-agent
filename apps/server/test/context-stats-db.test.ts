import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  ContextStatsSchema,
  computeContextTokens,
  emptyContextStats,
} from '@super-agent/protocol';
import { SuperAgentDb } from '../src/db.ts';

function makeRepo(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sa-context-stats-'));
}

function createSession(db: SuperAgentDb): string {
  const project = db.createProject({ name: 'context-stats', repoPath: makeRepo() });
  return db.createSession({
    projectId: project.id,
    role: 'commander',
    title: 'context stats',
    nodeId: 'node-a',
    harnessId: 'claude-code',
    modelId: 'claude-sonnet-4',
    branch: 'main',
    baseBranch: 'main',
    permissionLevel: 'workspace-auto',
  }).id;
}

test('context stats schema applies defaults and helpers normalize estimates', () => {
  const stats = ContextStatsSchema.parse({});
  assert.deepEqual(stats, {
    contextTokens: 0,
    contextLimit: null,
    autoCompactThreshold: null,
    compactCount: 0,
    lastCompactAt: null,
    compactEvidence: 'none',
  });
  assert.deepEqual(emptyContextStats(), stats);

  assert.equal(computeContextTokens(), 0);
  assert.equal(computeContextTokens(null), 0);
  assert.equal(computeContextTokens({}), 0);
  assert.equal(computeContextTokens({ inputTokens: 12.4, cacheReadTokens: 7.6 }), 20);
  assert.equal(computeContextTokens({ inputTokens: 2, cacheReadTokens: -8 }), 0);

  const scoped = ContextStatsSchema.parse({
    contextTokens: 1000,
    contextTokensScope: 'last-request',
  });
  assert.equal(scoped.contextTokensScope, 'last-request');

  const legacy = ContextStatsSchema.parse({ contextTokens: 1000 });
  assert.equal(legacy.contextTokensScope, undefined);
});

test('memory database reads and clears persisted context stats', () => {
  const db = new SuperAgentDb(':memory:');
  const sessionId = createSession(db);
  const stats = {
    ...emptyContextStats(),
    contextTokens: 120000,
    contextLimit: 200000,
    autoCompactThreshold: 120000,
    compactCount: 2,
    lastCompactAt: '2026-01-01T00:00:00.000Z',
    compactEvidence: 'event',
    contextTokensScope: 'last-request',
  } as const;

  assert.equal(db.getSession(sessionId)!.contextStats, undefined);
  db.updateSessionContextStats(sessionId, stats);
  assert.deepEqual(db.getSession(sessionId)!.contextStats, stats);

  db.updateSessionContextStats(sessionId, null);
  assert.equal(db.getSession(sessionId)!.contextStats, undefined);
  db.close();
});

test('context stats survives partial session updates', () => {
  const db = new SuperAgentDb(':memory:');
  const sessionId = createSession(db);
  db.updateSessionContextStats(sessionId, emptyContextStats());
  db.updateSession(sessionId, { status: 'running' });
  assert.deepEqual(db.getSession(sessionId)!.contextStats, emptyContextStats());
  db.close();
});

test('legacy sessions migrate safely and tolerate corrupt context JSON', () => {
  const dbPath = path.join(os.tmpdir(), `sa-legacy-context-stats-${Date.now()}.db`);
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    role TEXT NOT NULL,
    parent_session_id TEXT,
    title TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'idle',
    node_id TEXT NOT NULL,
    harness_id TEXT NOT NULL,
    model_id TEXT NOT NULL,
    provider_session_id TEXT,
    branch TEXT NOT NULL DEFAULT 'main',
    base_branch TEXT NOT NULL DEFAULT 'main',
    worktree_path TEXT,
    permission_level TEXT NOT NULL DEFAULT 'workspace-auto',
    reasoning_effort TEXT NOT NULL DEFAULT 'auto',
    summary TEXT NOT NULL DEFAULT '',
    diff_snapshot_json TEXT NOT NULL DEFAULT '[]',
    usage_json TEXT NOT NULL DEFAULT '{"inputTokens":0,"outputTokens":0,"cacheReadTokens":0,"costUsd":null}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`);
  legacy.close();

  let migrated: SuperAgentDb | undefined;
  try {
    migrated = new SuperAgentDb(dbPath);
    assert.equal(migrated.getSession('legacy'), null);
    const sessionId = migrated.createSession({
      projectId: migrated.createProject({ name: 'p', repoPath: makeRepo() }).id,
      role: 'commander',
      title: 'corrupt',
      nodeId: 'node-a',
      harnessId: 'h',
      modelId: 'm',
      branch: 'main',
      baseBranch: 'main',
      permissionLevel: 'workspace-auto',
    }).id;
    migrated.close();
    migrated = undefined;

    const raw = new DatabaseSync(dbPath);
    raw
      .prepare('UPDATE sessions SET context_stats_json = ? WHERE id = ?')
      .run(
        JSON.stringify({
          contextTokens: 321,
          contextLimit: null,
          autoCompactThreshold: 120000,
          compactCount: 0,
          lastCompactAt: null,
          compactEvidence: 'none',
        }),
        sessionId,
      );
    raw.close();
    const reopenedLegacy = new SuperAgentDb(dbPath);
    const legacySession = reopenedLegacy.getSession(sessionId)!;
    assert.equal(legacySession.contextStats?.contextTokens, 321);
    assert.equal(legacySession.contextStats?.contextTokensScope, undefined);
    reopenedLegacy.close();

    const rawBroken = new DatabaseSync(dbPath);
    rawBroken
      .prepare('UPDATE sessions SET context_stats_json = ? WHERE id = ?')
      .run('{broken', sessionId);
    rawBroken.close();
    const reopened = new SuperAgentDb(dbPath);
    assert.equal(reopened.getSession(sessionId)!.contextStats, undefined);
    reopened.close();
  } finally {
    migrated?.close();
    fs.rmSync(dbPath, { force: true });
  }
});
