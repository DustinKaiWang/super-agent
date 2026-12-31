import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { GLOBAL_PROJECT_ID, ProjectSchema } from '@super-agent/protocol';
import { SuperAgentDb } from '../src/db.ts';

function makeDbPath(prefix = 'sa-project-hidden-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return path.join(dir, 'state.db');
}

test('ProjectSchema accepts optional hidden boolean', () => {
  const base = {
    id: 'proj_1',
    name: 'demo',
    repoPath: '/tmp/demo',
    defaultBranch: 'main',
    commanderHarnessId: 'claude-code',
    commanderModelId: 'claude-opus-4-6',
    autoMerge: true,
    memorySnapshot: '',
    createdAt: '2026-01-01T00:00:00.000Z',
  };
  assert.equal(ProjectSchema.parse(base).hidden, undefined);
  assert.equal(ProjectSchema.parse({ ...base, hidden: true }).hidden, true);
  assert.equal(ProjectSchema.parse({ ...base, hidden: false }).hidden, false);
});

test('db defaults hidden to false and persists hidden true/false updates', () => {
  const dbPath = makeDbPath();
  const db = new SuperAgentDb(dbPath);
  const created = db.createProject({ name: 'alpha', repoPath: '/tmp/alpha' });
  assert.equal(created.hidden, false);

  const hiddenProj = db.updateProject(created.id, { hidden: true });
  assert.ok(hiddenProj);
  assert.equal(hiddenProj.hidden, true);
  assert.equal(db.getProject(created.id)?.hidden, true);
  assert.equal(db.listProjects().find((p) => p.id === created.id)?.hidden, true);

  // Unrelated field updates must preserve hidden state.
  const renamed = db.updateProject(created.id, { name: 'alpha-renamed' });
  assert.ok(renamed);
  assert.equal(renamed.name, 'alpha-renamed');
  assert.equal(renamed.hidden, true);

  // Un-hiding persists back to false.
  const shown = db.updateProject(created.id, { hidden: false });
  assert.ok(shown);
  assert.equal(shown.hidden, false);
  assert.equal(db.getProject(created.id)?.hidden, false);
});

test('db migrates legacy projects table without hidden column idempotently', () => {
  const dbPath = makeDbPath('sa-project-hidden-mig-');
  const raw = new DatabaseSync(dbPath);
  raw.exec(`
    CREATE TABLE projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      repo_path TEXT NOT NULL,
      default_branch TEXT NOT NULL DEFAULT 'main',
      commander_harness_id TEXT DEFAULT 'claude-code',
      commander_model_id TEXT NOT NULL DEFAULT 'claude-opus-4-6',
      auto_merge INTEGER NOT NULL DEFAULT 1,
      memory_snapshot TEXT NOT NULL DEFAULT '',
      protect_main_branch INTEGER NOT NULL DEFAULT 1,
      pinned INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    INSERT INTO projects (id, name, repo_path, created_at)
    VALUES ('proj_legacy', 'legacy', '/tmp/legacy', '2026-01-01T00:00:00.000Z');
  `);
  raw.close();

  const db1 = new SuperAgentDb(dbPath);
  const proj = db1.getProject('proj_legacy');
  assert.ok(proj);
  assert.equal(proj.hidden, false);

  const globalProj = db1.ensureGlobalProject('/tmp/global');
  assert.equal(globalProj.id, GLOBAL_PROJECT_ID);
  assert.equal(globalProj.hidden, false);

  // Re-opening runs migration idempotently.
  const db2 = new SuperAgentDb(dbPath);
  assert.equal(db2.getProject('proj_legacy')?.hidden, false);
});
