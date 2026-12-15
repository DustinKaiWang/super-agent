import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { engineCompactCapability } from '@super-agent/protocol';
import { CLI_ONLY_ADAPTERS, normalizeHarnessMode, SuperAgentDb } from '../src/db.ts';

test('antigravity is declared CLI-only and other engines keep both modes', () => {
  assert.ok(CLI_ONLY_ADAPTERS.has('antigravity'));
  assert.equal(normalizeHarnessMode('antigravity', 'sdk'), 'cli');
  assert.equal(normalizeHarnessMode('antigravity', 'cli'), 'cli');
  assert.equal(normalizeHarnessMode('antigravity', undefined), 'cli');
  assert.equal(normalizeHarnessMode('claude-code', 'cli'), 'cli');
  assert.equal(normalizeHarnessMode('claude-code', undefined), 'sdk');
  assert.equal(normalizeHarnessMode('deepseek', 'sdk'), 'sdk');
});

test('creating an antigravity config normalizes mode=sdk to cli', () => {
  const db = new SuperAgentDb(':memory:');
  const harness = db.createHarness({ adapterId: 'antigravity', name: 'Antigravity', mode: 'sdk' });
  assert.equal(harness.mode, 'cli');
  const cfg = db.listHarnesses().find((h) => h.id === harness.id)!;
  assert.equal(cfg.mode, 'cli');
  assert.deepEqual(db.resolveProviderConfig(harness.id).mode, 'cli');
});

test('updating an antigravity config can never switch it back to sdk', () => {
  const db = new SuperAgentDb(':memory:');
  const harness = db.createHarness({ adapterId: 'antigravity', name: 'Antigravity' });
  db.updateHarness(harness.id, { mode: 'sdk' });
  const cfg = db.listHarnesses().find((h) => h.id === harness.id)!;
  assert.equal(cfg.mode, 'cli');
  assert.deepEqual(db.resolveProviderConfig(harness.id).mode, 'cli');
});

test('legacy db rows with antigravity + sdk are migrated to cli on open', () => {
  // Build a minimal legacy database whose harnesses table already contains an
  // `antigravity` + `mode = 'sdk'` row before SuperAgentDb runs its migrations.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-antigravity-legacy-'));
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
    .prepare(
      `INSERT INTO harnesses (id, adapter_id, name, mode, base_url) VALUES ('ag-legacy', 'antigravity', 'Antigravity', 'sdk', 'https://generativelanguage.googleapis.com')`,
    )
    .run();
  raw.close();

  const db = new SuperAgentDb(dbPath);
  const legacy = db.listHarnesses().find((h) => h.id === 'ag-legacy')!;
  assert.equal(legacy.adapterId, 'antigravity');
  assert.equal(legacy.mode, 'cli');
  assert.deepEqual(db.resolveProviderConfig('ag-legacy').mode, 'cli');
  db.close(); // release the sqlite handle before removing the temp dir on Windows

  fs.rmSync(dir, { recursive: true, force: true });
});

test('non-antigravity sdk rows are left untouched by the migration', () => {
  const db = new SuperAgentDb(':memory:');
  const harness = db.createHarness({ adapterId: 'deepseek', name: 'DeepSeek', mode: 'sdk' });
  const cfg = db.listHarnesses().find((h) => h.id === harness.id)!;
  assert.equal(cfg.mode, 'sdk');
});

test('antigravity manual compaction is disabled in CLI-only mode', () => {
  const cap = engineCompactCapability('antigravity', 'cli');
  assert.equal(cap.supportsCompact, false);
  assert.match(cap.compactUnsupportedReason ?? '', /Antigravity CLI/);
});
