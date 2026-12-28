import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { SuperAgentDb } from '../src/db.ts';

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sa-session-events-resilience-'));
}

test('listSessionEvents skips corrupt JSON rows instead of throwing', () => {
  const dir = makeTempDir();
  const dbPath = path.join(dir, 'test.db');
  const db = new SuperAgentDb(dbPath);
  const project = db.createProject({ name: 'events-resilience', repoPath: makeTempDir() });
  const session = db.createSession({
    projectId: project.id,
    role: 'commander',
    title: 'resilience',
    nodeId: 'node-a',
    harnessId: 'claude-code',
    modelId: 'claude-sonnet-4',
    branch: 'main',
    baseBranch: 'main',
    permissionLevel: 'workspace-auto',
  });

  db.appendSessionEvent({
    sessionId: session.id,
    type: 'user_msg',
    payload: { text: 'first valid' },
  });
  db.appendSessionEvent({
    sessionId: session.id,
    type: 'assistant_msg',
    payload: { text: 'second valid' },
  });

  // Inject one row with corrupted payload_json directly into SQLite.
  const raw = new DatabaseSync(dbPath);
  raw
    .prepare(
      `INSERT INTO session_events (id, session_id, seq, type, payload_json, usage_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run('corrupt-ev-1', session.id, 3, 'assistant_msg', '{not-valid-json', null, new Date().toISOString());
  raw.close();

  db.appendSessionEvent({
    sessionId: session.id,
    type: 'assistant_msg',
    payload: { text: 'fourth valid' },
  });

  const events = db.listSessionEvents(session.id, 0);
  assert.deepEqual(
    events.map((e) => (e.payload as { text?: string }).text),
    ['first valid', 'second valid', 'fourth valid'],
  );

  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
