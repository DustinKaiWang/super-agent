import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { SuperAgentDb } from '../src/db.ts';
import { Orchestrator } from '../src/orchestrator.ts';

function makeOrchestrator(db: SuperAgentDb): Orchestrator {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-create-proj-'));
  return new Orchestrator({
    db,
    harnessesRoot: path.join(root, 'harnesses'),
    uploadsDir: path.join(root, 'uploads'),
    worktreesRoot: path.join(root, 'worktrees'),
    apiBaseUrl: 'http://127.0.0.1:1',
    broadcast: () => {},
  });
}

function makeRepo(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sa-create-proj-repo-'));
}

test('creating the same directory twice reuses one project (case/separator variants)', async () => {
  const db = new SuperAgentDb(':memory:');
  const orchestrator = makeOrchestrator(db);
  const repo = makeRepo();
  // Windows paths are case-insensitive; POSIX only differs by trailing separators.
  const variant = process.platform === 'win32' ? repo.toUpperCase() : `${repo}${path.sep}`;

  const first = await orchestrator.createProject({ name: 'demo', repoPath: repo });
  const second = await orchestrator.createProject({ name: 'demo', repoPath: variant });

  assert.equal(second.id, first.id, 'second create must return the same project id');
  assert.equal(db.listProjects().length, 1, 'must not insert a duplicate project row');
  assert.equal(db.getProject(first.id)!.name, 'demo');
});

test('concurrent createProject calls for the same directory share one creation', async () => {
  const db = new SuperAgentDb(':memory:');
  const orchestrator = makeOrchestrator(db);
  const repo = makeRepo();

  const [a, b] = await Promise.all([
    orchestrator.createProject({ name: 'demo', repoPath: repo }),
    orchestrator.createProject({ name: 'demo', repoPath: repo }),
  ]);

  assert.equal(a.id, b.id, 'concurrent calls must resolve to the same project');
  assert.equal(db.listProjects().length, 1, 'must not insert a duplicate project row');
});
