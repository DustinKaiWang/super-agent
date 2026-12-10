import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { SuperAgentDb } from '../src/db.ts';
import { Orchestrator } from '../src/orchestrator.ts';

function makeOrchestrator(db: SuperAgentDb): Orchestrator {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-harness-heal-'));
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
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sa-harness-heal-repo-'));
}

test('fresh db: first random-id cli engine becomes the default and project binding', async () => {
  const db = new SuperAgentDb(':memory:');
  const orchestrator = makeOrchestrator(db);

  const harness = db.createHarness({ adapterId: 'claude-code', name: 'Claude Code', mode: 'cli' });
  assert.ok(harness.id.startsWith('claude-code-'), `expected random-id card, got ${harness.id}`);
  assert.notEqual(harness.id, 'claude-code');

  const defaults = db.getCommanderDefaults();
  assert.equal(defaults.harnessId, harness.id, 'defaults must point at the real card, not a phantom id');

  const project = await orchestrator.createProject({ name: 'demo', repoPath: makeRepo() });
  assert.equal(project.commanderHarnessId, harness.id, 'new project must bind to the real card');
  assert.equal(db.getProject(project.id)!.commanderHarnessId, harness.id);
});

test('project created before any card self-heals once the first cli card is added', async () => {
  const db = new SuperAgentDb(':memory:');
  const orchestrator = makeOrchestrator(db);

  // No harnesses yet: project + Commander inherit the legacy phantom literal.
  const project = await orchestrator.createProject({ name: 'legacy', repoPath: makeRepo() });
  assert.equal(project.commanderHarnessId, 'claude-code');
  const beforeCommander = db.getCommanderSession(project.id)!;
  assert.equal(beforeCommander.harnessId, 'claude-code');

  // Creating the first real CLI card must adopt + migrate dangling references.
  const harness = db.createHarness({ adapterId: 'claude-code', name: 'Claude Code', mode: 'cli' });

  const healedProject = db.getProject(project.id)!;
  assert.equal(healedProject.commanderHarnessId, harness.id, 'project must migrate to the real card');
  const healedCommander = db.getCommanderSession(project.id)!;
  assert.equal(healedCommander.harnessId, harness.id, 'Commander session must migrate to the real card');

  const invocation = db.resolveModelInvocation(healedProject.commanderHarnessId, healedProject.commanderModelId);
  assert.equal(invocation.provider.mode, 'cli');
});

test('deleting an in-use engine migrates project + Commander session to a remaining card', async () => {
  const db = new SuperAgentDb(':memory:');
  const orchestrator = makeOrchestrator(db);

  const first = db.createHarness({ adapterId: 'claude-code', name: 'First', mode: 'cli' });
  const second = db.createHarness({ adapterId: 'claude-code', name: 'Second', mode: 'cli' });

  const project = await orchestrator.createProject({ name: 'demo', repoPath: makeRepo() });
  assert.equal(db.getProject(project.id)!.commanderHarnessId, first.id);
  assert.equal(db.getCommanderSession(project.id)!.harnessId, first.id);

  db.deleteHarness(first.id);

  assert.equal(db.getProject(project.id)!.commanderHarnessId, second.id, 'project must fall back to a live card');
  assert.equal(db.getCommanderSession(project.id)!.harnessId, second.id, 'Commander session must fall back to a live card');
});

test('getProjectState / createCommanderSession heal a stale harnessId and persist it', async () => {
  const db = new SuperAgentDb(':memory:');
  const orchestrator = makeOrchestrator(db);

  const harness = db.createHarness({ adapterId: 'claude-code', name: 'Claude Code', mode: 'cli' });
  const project = await orchestrator.createProject({ name: 'demo', repoPath: makeRepo() });
  const commander = db.getCommanderSession(project.id)!;

  // Corrupt the bindings to simulate an engine card deleted behind our back.
  db.updateProject(project.id, { commanderHarnessId: 'ghost-engine' });
  db.updateSession(commander.id, { harnessId: 'ghost-engine' });

  const state = await orchestrator.getProjectState(project.id);
  assert.ok(state, 'project state must exist');
  assert.equal(state!.project.commanderHarnessId, harness.id);
  assert.equal(state!.commander.harnessId, harness.id);
  assert.equal(db.getProject(project.id)!.commanderHarnessId, harness.id, 'heal must persist to the project row');
  assert.equal(db.getCommanderSession(project.id)!.harnessId, harness.id, 'heal must persist to the session row');

  // Same self-heal path when starting a brand-new conversation.
  db.updateProject(project.id, { commanderHarnessId: 'ghost-engine-2' });
  const fresh = orchestrator.createCommanderSession(project.id);
  assert.equal(fresh.harnessId, harness.id);
  assert.equal(db.getProject(project.id)!.commanderHarnessId, harness.id);
});
