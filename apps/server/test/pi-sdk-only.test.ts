import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { normalizeHarnessMode, SDK_ONLY_ADAPTERS, SuperAgentDb } from '../src/db.ts';

test('pi is declared SDK-only and other engines keep both modes', () => {
  assert.ok(SDK_ONLY_ADAPTERS.has('pi'));
  assert.equal(SDK_ONLY_ADAPTERS.has('deepseek'), false);
  assert.equal(normalizeHarnessMode('pi', 'cli'), 'sdk');
  assert.equal(normalizeHarnessMode('pi', 'sdk'), 'sdk');
  assert.equal(normalizeHarnessMode('pi', undefined), 'sdk');
  assert.equal(normalizeHarnessMode('claude-code', 'cli'), 'cli');
  assert.equal(normalizeHarnessMode('claude-code', undefined), 'sdk');
  assert.equal(normalizeHarnessMode('antigravity', 'cli'), 'cli');
});

test('creating a pi config normalizes mode=cli to sdk', () => {
  const db = new SuperAgentDb(':memory:');
  const harness = db.createHarness({ adapterId: 'pi', name: 'Pi', mode: 'cli' });
  assert.equal(harness.mode, 'sdk');
  const cfg = db.listHarnesses().find((h) => h.id === harness.id)!;
  assert.equal(cfg.mode, 'sdk');
  assert.deepEqual(db.resolveProviderConfig(harness.id).mode, 'sdk');
});

test('updating a pi config can never switch it back to cli', () => {
  const db = new SuperAgentDb(':memory:');
  const harness = db.createHarness({ adapterId: 'pi', name: 'Pi' });
  db.updateHarness(harness.id, { mode: 'cli' });
  const cfg = db.listHarnesses().find((h) => h.id === harness.id)!;
  assert.equal(cfg.mode, 'sdk');
  assert.deepEqual(db.resolveProviderConfig(harness.id).mode, 'sdk');
});

test('legacy db rows with pi + cli are migrated to sdk on open', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-pi-legacy-'));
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
    .prepare(`INSERT INTO harnesses (id, adapter_id, name, mode, cli_path) VALUES ('pi-legacy', 'pi', 'Pi', 'cli', '/usr/local/bin/pi')`)
    .run();
  raw.close();

  const db = new SuperAgentDb(dbPath);
  const legacy = db.listHarnesses().find((h) => h.id === 'pi-legacy')!;
  assert.equal(legacy.adapterId, 'pi');
  assert.equal(legacy.mode, 'sdk');
  assert.deepEqual(db.resolveProviderConfig('pi-legacy').mode, 'sdk');
  db.close();

  fs.rmSync(dir, { recursive: true, force: true });
});

test('non-pi cli rows are left untouched by the migration', () => {
  const db = new SuperAgentDb(':memory:');
  const harness = db.createHarness({ adapterId: 'claude-code', name: 'Claude', mode: 'cli' });
  const cfg = db.listHarnesses().find((h) => h.id === harness.id)!;
  assert.equal(cfg.mode, 'cli');
});
