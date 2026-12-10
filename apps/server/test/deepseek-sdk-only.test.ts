import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { normalizeHarnessMode, SDK_ONLY_ADAPTERS, SuperAgentDb } from '../src/db.ts';

test('deepseek is declared SDK-only and other engines keep both modes', () => {
  assert.ok(SDK_ONLY_ADAPTERS.has('deepseek'));
  assert.equal(normalizeHarnessMode('deepseek', 'cli'), 'sdk');
  assert.equal(normalizeHarnessMode('deepseek', 'sdk'), 'sdk');
  assert.equal(normalizeHarnessMode('deepseek', undefined), 'sdk');
  assert.equal(normalizeHarnessMode('claude-code', 'cli'), 'cli');
  assert.equal(normalizeHarnessMode('claude-code', undefined), 'sdk');
  assert.equal(normalizeHarnessMode('antigravity', 'cli'), 'cli');
});

test('creating a deepseek config normalizes mode=cli to sdk', () => {
  const db = new SuperAgentDb(':memory:');
  const harness = db.createHarness({ adapterId: 'deepseek', name: 'DeepSeek', mode: 'cli' });
  assert.equal(harness.mode, 'sdk');
  const cfg = db.listHarnesses().find((h) => h.id === harness.id)!;
  assert.equal(cfg.mode, 'sdk');
  assert.deepEqual(db.resolveProviderConfig(harness.id).mode, 'sdk');
});

test('updating a deepseek config can never switch it back to cli', () => {
  const db = new SuperAgentDb(':memory:');
  const harness = db.createHarness({ adapterId: 'deepseek', name: 'DeepSeek' });
  db.updateHarness(harness.id, { mode: 'cli' });
  const cfg = db.listHarnesses().find((h) => h.id === harness.id)!;
  assert.equal(cfg.mode, 'sdk');
  assert.deepEqual(db.resolveProviderConfig(harness.id).mode, 'sdk');
});

test('legacy db rows with deepseek + cli are migrated to sdk on open', () => {
  // Build a minimal legacy database whose harnesses table already contains a
  // `deepseek` + `mode = 'cli'` row before SuperAgentDb runs its migrations.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-deepseek-legacy-'));
  const dbPath = path.join(dir, 'legacy.db');
  const raw = new DatabaseSync(dbPath);
  raw.exec(`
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
  `);
  raw
    .prepare(`INSERT INTO harnesses (id, adapter_id, name, mode, cli_path) VALUES ('ds-legacy', 'deepseek', 'DeepSeek', 'cli', '/usr/local/bin/dsh')`)
    .run();
  raw.close();

  const db = new SuperAgentDb(dbPath);
  const legacy = db.listHarnesses().find((h) => h.id === 'ds-legacy')!;
  assert.equal(legacy.adapterId, 'deepseek');
  assert.equal(legacy.mode, 'sdk');
  assert.deepEqual(db.resolveProviderConfig('ds-legacy').mode, 'sdk');
  db.close(); // release the sqlite handle before removing the temp dir on Windows

  fs.rmSync(dir, { recursive: true, force: true });
});

test('non-deepseek cli rows are left untouched by the migration', () => {
  const db = new SuperAgentDb(':memory:');
  const harness = db.createHarness({ adapterId: 'claude-code', name: 'Claude', mode: 'cli' });
  const cfg = db.listHarnesses().find((h) => h.id === harness.id)!;
  assert.equal(cfg.mode, 'cli');
});
