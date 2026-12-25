import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { SuperAgentDb } from '../src/db.ts';

function seedLegacyDeepseekDb(dbPath: string, options?: { commanderNotNull?: boolean }): void {
  const raw = new DatabaseSync(dbPath);
  const notNull = options?.commanderNotNull ? 'NOT NULL' : '';
  raw.exec(`
    CREATE TABLE projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      repo_path TEXT NOT NULL,
      default_branch TEXT NOT NULL DEFAULT 'main',
      commander_harness_id TEXT ${notNull} DEFAULT 'claude-code',
      commander_model_id TEXT NOT NULL DEFAULT 'claude-opus-4-6',
      auto_merge INTEGER NOT NULL DEFAULT 1,
      memory_snapshot TEXT NOT NULL DEFAULT '',
      protect_main_branch INTEGER NOT NULL DEFAULT 1,
      pinned INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE TABLE harnesses (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      protocol TEXT NOT NULL DEFAULT 'stdio',
      enabled INTEGER NOT NULL DEFAULT 1,
      note TEXT NOT NULL DEFAULT '',
      base_url TEXT NOT NULL DEFAULT '',
      api_key TEXT NOT NULL DEFAULT '',
      last_synced_at TEXT,
      adapter_id TEXT NOT NULL DEFAULT '',
      node_id TEXT NOT NULL DEFAULT '',
      custom_headers TEXT NOT NULL DEFAULT '',
      mode TEXT NOT NULL DEFAULT 'sdk',
      cli_path TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE node_harnesses (
      node_id TEXT NOT NULL,
      harness_id TEXT NOT NULL,
      available INTEGER NOT NULL DEFAULT 1,
      version TEXT NOT NULL DEFAULT '0.1.0',
      detected_models_json TEXT NOT NULL DEFAULT '[]',
      last_probed_at TEXT NOT NULL,
      PRIMARY KEY (node_id, harness_id)
    );
    CREATE TABLE models (
      harness_id TEXT NOT NULL,
      id TEXT NOT NULL,
      name TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'detected',
      enabled INTEGER NOT NULL DEFAULT 1,
      default_perm TEXT NOT NULL DEFAULT 'workspace-auto',
      note TEXT NOT NULL DEFAULT '',
      tier TEXT,
      base_url TEXT NOT NULL DEFAULT '',
      api_key TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (harness_id, id)
    );
    CREATE TABLE project_model_overrides (
      project_id TEXT NOT NULL,
      harness_id TEXT NOT NULL,
      model_id TEXT NOT NULL,
      enabled INTEGER,
      note_override TEXT,
      PRIMARY KEY (project_id, harness_id, model_id)
    );
    CREATE TABLE sessions (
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
      pinned INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);

  const now = '2026-01-01T00:00:00.000Z';
  raw
    .prepare(
      `INSERT INTO harnesses (id, adapter_id, name, enabled, mode) VALUES
        ('claude-main', 'claude-code', 'Claude', 1, 'sdk'),
        ('deepseek-akeejf', 'deepseek', 'DeepSeek Unused 1', 1, 'sdk'),
        ('deepseek-i5ph7k', 'deepseek', 'DeepSeek Unused 2', 1, 'cli'),
        ('deepseek-hist', 'deepseek', 'DeepSeek Historical', 1, 'sdk')`,
    )
    .run();

  raw
    .prepare(
      `INSERT INTO node_harnesses (node_id, harness_id, available, last_probed_at) VALUES
        ('node-a', 'claude-code', 1, ?),
        ('node-a', 'deepseek', 1, ?),
        ('node-a', 'deepseek-akeejf', 1, ?)`,
    )
    .run(now, now, now);

  raw
    .prepare(
      `INSERT INTO models (harness_id, id, name) VALUES
        ('claude-main', 'claude-opus-4-6', 'Claude Opus'),
        ('deepseek-akeejf', 'deepseek-chat', 'DeepSeek Chat'),
        ('deepseek-hist', 'deepseek-reasoner', 'DeepSeek Reasoner')`,
    )
    .run();

  raw
    .prepare(
      `INSERT INTO projects (id, name, repo_path, commander_harness_id, commander_model_id, created_at) VALUES
        ('p-ds', 'DS Project', '/tmp/p-ds', 'deepseek-akeejf', 'deepseek-chat', ?),
        ('p-claude', 'Claude Project', '/tmp/p-claude', 'claude-main', 'claude-opus-4-6', ?)`,
    )
    .run(now, now);

  raw
    .prepare(
      `INSERT INTO project_model_overrides (project_id, harness_id, model_id, enabled) VALUES
        ('p-ds', 'deepseek-akeejf', 'deepseek-chat', 0),
        ('p-claude', 'claude-main', 'claude-opus-4-6', 1)`,
    )
    .run();

  raw
    .prepare(
      `INSERT INTO sessions (id, project_id, role, title, status, node_id, harness_id, model_id, created_at, updated_at) VALUES
        ('s-hist-ds', 'p-claude', 'operator', 'Legacy DeepSeek Session', 'done', 'node-a', 'deepseek-hist', 'deepseek-reasoner', ?, ?)`,
    )
    .run(now, now);

  raw
    .prepare(`INSERT INTO app_settings (key, value) VALUES (?, ?)`)
    .run('commander_pool_harness_ids', JSON.stringify(['claude-main', 'deepseek-akeejf', 'deepseek-i5ph7k']));
  raw
    .prepare(`INSERT INTO app_settings (key, value) VALUES (?, ?)`)
    .run(
      'commander_pool',
      JSON.stringify([
        { harnessId: 'claude-main', modelId: 'claude-opus-4-6' },
        { harnessId: 'deepseek-akeejf', modelId: 'deepseek-chat' },
      ]),
    );
  raw
    .prepare(`INSERT INTO app_settings (key, value) VALUES (?, ?)`)
    .run('commander_default_harness', 'deepseek-i5ph7k');
  raw
    .prepare(`INSERT INTO app_settings (key, value) VALUES (?, ?)`)
    .run('commander_default_model', 'deepseek-chat');

  raw.close();
}

test('legacy deepseek migration cleans unused rows, scrubs settings, preserves historical sessions and is idempotent', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-ds-migrate-'));
  const dbPath = path.join(dir, 'legacy.db');
  seedLegacyDeepseekDb(dbPath);

  const db = new SuperAgentDb(dbPath);
  const raw = db.getRawDb();

  // Unused deepseek instances are removed; historical one is disabled and kept for session integrity.
  const harnesses = db.listHarnesses();
  const ids = harnesses.map((h) => h.id);
  assert.ok(ids.includes('claude-main'));
  assert.equal(ids.includes('deepseek-akeejf'), false);
  assert.equal(ids.includes('deepseek-i5ph7k'), false);
  const hist = harnesses.find((h) => h.id === 'deepseek-hist');
  assert.ok(hist, 'historical deepseek harness with session reference should be retained');
  assert.equal(hist?.enabled, false);

  // node_harnesses, models, and project_model_overrides are scrubbed.
  const nhIds = (raw.prepare('SELECT harness_id FROM node_harnesses').all() as Array<{ harness_id: string }>).map(
    (r) => r.harness_id,
  );
  assert.deepEqual(nhIds, ['claude-code']);
  const modelHids = (raw.prepare('SELECT harness_id FROM models').all() as Array<{ harness_id: string }>).map(
    (r) => r.harness_id,
  );
  assert.deepEqual(modelHids, ['claude-main']);
  const ovHids = (
    raw.prepare('SELECT harness_id FROM project_model_overrides').all() as Array<{ harness_id: string }>
  ).map((r) => r.harness_id);
  assert.deepEqual(ovHids, ['claude-main']);

  // app_settings scrubbed.
  assert.deepEqual(db.getCommanderPoolHarnessIds(), ['claude-main']);
  assert.deepEqual(db.getCommanderPool(), [{ harnessId: 'claude-main', modelId: 'claude-opus-4-6' }]);
  // The retired default is rebound onto a valid engine (startup self-heal).
  assert.equal(db.getSetting('commander_default_harness'), 'claude-main');
  assert.equal(db.getSetting('commander_default_model'), 'claude-opus-4-6');

  // projects.commander_harness_id pointing at a retired deepseek harness is rebound
  // onto a currently valid engine (startup self-heal), with a valid model.
  const pDsRow = raw.prepare('SELECT commander_harness_id FROM projects WHERE id = ?').get('p-ds') as {
    commander_harness_id: string | null;
  };
  assert.equal(pDsRow.commander_harness_id, 'claude-main');
  assert.equal(db.getProject('p-ds')?.commanderHarnessId, 'claude-main');
  assert.equal(db.getProject('p-ds')?.commanderModelId, 'claude-opus-4-6');
  assert.equal(db.getProject('p-claude')?.commanderHarnessId, 'claude-main');

  // Reading historical sessions & details does not throw.
  const sessions = db.listProjectSessions('p-claude');
  assert.ok(sessions.some((s) => s.id === 's-hist-ds'));
  const detail = db.getSession('s-hist-ds');
  assert.equal(detail?.harnessId, 'deepseek-hist');
  assert.equal(detail?.modelId, 'deepseek-reasoner');
  assert.equal(db.getHarnessAdapterId('deepseek-hist'), 'deepseek');

  db.close();

  // Re-opening the migrated DB must be completely idempotent.
  const db2 = new SuperAgentDb(dbPath);
  assert.ok(db2.getSession('s-hist-ds'));
  assert.deepEqual(db2.getCommanderPoolHarnessIds(), ['claude-main']);
  db2.close();

  fs.rmSync(dir, { recursive: true, force: true });
});

test('legacy deepseek migration handles NOT NULL projects.commander_harness_id without throwing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-ds-migrate-notnull-'));
  const dbPath = path.join(dir, 'legacy-notnull.db');
  seedLegacyDeepseekDb(dbPath, { commanderNotNull: true });

  const db = new SuperAgentDb(dbPath);
  assert.equal(db.getProject('p-ds')?.commanderHarnessId, 'claude-main');
  assert.equal(db.getProject('p-claude')?.commanderHarnessId, 'claude-main');
  assert.ok(db.getSession('s-hist-ds'));
  db.close();

  fs.rmSync(dir, { recursive: true, force: true });
});
