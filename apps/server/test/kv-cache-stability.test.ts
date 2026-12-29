import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  GLOBAL_PROJECT_ID,
  type McpServerConfig,
  type NodeMetrics,
  type NodeSpecs,
} from '@super-agent/protocol';
import { SuperAgentDb } from '../src/db.ts';
import { GoalFileStore } from '../src/goals/goal-files.ts';
import { GoalStore } from '../src/goals/goal-store.ts';
import { Orchestrator } from '../src/orchestrator.ts';

const SPECS: NodeSpecs = {
  os: 'linux',
  arch: 'x64',
  runtime: 'host',
  cpuCores: 8,
  cpuLabel: 'Test CPU',
  ramTotalGb: 16,
  diskTotalGb: 128,
  cgroupLimited: false,
};

const METRICS: NodeMetrics = {
  cpuPct: 5,
  ramUsedGb: 2,
  ramFreeGb: 14,
  diskFreeGb: 100,
  gpu: null,
  activeOperators: 0,
  sampledAt: new Date('2026-01-01T00:00:00.000Z').toISOString(),
};

const EMPTY_USAGE = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: null };

interface CapturedTurn {
  sessionId: string;
  prompt: string;
  systemAppend?: string;
  mcpServers?: Record<string, McpServerConfig>;
}

function makeDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function setupNodeAndHarness(db: SuperAgentDb): { nodeId: string; harnessId: string; modelId: string } {
  db.upsertNode({ id: 'node-local', name: 'node-local', status: 'online', specs: SPECS, metrics: METRICS });
  const harness = db.createHarness({ adapterId: 'claude-code', nodeId: 'node-local', name: 'Claude' });
  db.recordNodeHarnessProbe({ nodeId: 'node-local', harnessId: 'claude-code', version: '1', models: [] });
  db.addCustomModel({ harnessId: harness.id, id: 'claude-sonnet-4', tier: 'balanced', enabled: true });
  return { nodeId: 'node-local', harnessId: harness.id, modelId: 'claude-sonnet-4' };
}

function makeTestEnv(options: { browserAvailable?: () => boolean; browserActive?: (projectId: string) => boolean } = {}) {
  const root = makeDir('sa-kv-cache-');
  const dbPath = path.join(root, 'test.db');
  const uploadsDir = path.join(root, 'uploads');
  const harnessesRoot = path.join(root, 'harnesses');
  const worktreesRoot = path.join(root, 'worktrees');
  const goalsDir = path.join(root, 'goals');
  const skillsDir = path.join(root, 'skills');
  fs.mkdirSync(uploadsDir, { recursive: true });
  fs.mkdirSync(harnessesRoot, { recursive: true });
  fs.mkdirSync(worktreesRoot, { recursive: true });
  fs.mkdirSync(goalsDir, { recursive: true });
  fs.mkdirSync(skillsDir, { recursive: true });

  const db = new SuperAgentDb(dbPath);
  db.setSkillsDir(skillsDir);
  const goalStore = new GoalStore(db.getRawDb());
  const { nodeId, harnessId, modelId } = setupNodeAndHarness(db);

  const turns: CapturedTurn[] = [];
  const createOrchestrator = (activeDb: SuperAgentDb, activeGoalStore: GoalStore) => {
    const orchestrator = new Orchestrator({
      db: activeDb,
      goalStore: activeGoalStore,
      harnessesRoot,
      uploadsDir,
      worktreesRoot,
      apiBaseUrl: 'http://127.0.0.1:1',
      localNodeId: nodeId,
      broadcast: () => {},
      browserService: {
        isActive: (projectId: string) => options.browserActive?.(projectId) ?? false,
        isAvailable: () => options.browserAvailable?.() ?? false,
      } as never,
    });
    const internal = orchestrator as unknown as {
      harnessManager: {
        runTurn: (cmd: CapturedTurn) => string;
        cancelSession: () => void;
      };
      handleHarnessEvent: (adapterId: string, event: unknown) => Promise<void>;
    };
    internal.harnessManager.runTurn = (cmd: CapturedTurn) => {
      turns.push(cmd);
      return `req_${turns.length}`;
    };
    internal.harnessManager.cancelSession = () => {};
    return {
      orchestrator,
      completeTurn: async (sessionId: string, providerSessionId = `ps_${sessionId}`) => {
        await internal.handleHarnessEvent('claude-code', {
          type: 'turn_completed',
          sessionId,
          providerSessionId,
          text: 'ok',
          summary: 'ok',
          usage: EMPTY_USAGE,
        });
      },
    };
  };

  const repoPath = makeDir('sa-kv-repo-');
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoPath });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoPath });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoPath });
  fs.writeFileSync(path.join(repoPath, 'README.md'), '# KV Test\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repoPath });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoPath });

  const project = db.createProject({
    name: 'KV Test Project',
    repoPath,
    defaultBranch: 'main',
    commanderHarnessId: harnessId,
    commanderModelId: modelId,
  });
  db.createSession({
    projectId: project.id,
    role: 'commander',
    title: 'Commander',
    nodeId,
    harnessId,
    modelId,
    branch: 'main',
    baseBranch: 'main',
    worktreePath: repoPath,
    permissionLevel: 'workspace-auto',
  });

  const { orchestrator, completeTurn } = createOrchestrator(db, goalStore);

  return {
    root,
    dbPath,
    goalsDir,
    skillsDir,
    db,
    goalStore,
    project,
    nodeId,
    harnessId,
    modelId,
    turns,
    orchestrator,
    completeTurn,
    createOrchestrator,
  };
}

test('Commander freezes systemAppend across turns, injects delta once, and new session gets latest config', async () => {
  const env = makeTestEnv();
  const cmd1 = env.db.getCommanderSession(env.project.id)!;

  env.orchestrator.updateRoutingPolicy({ content: 'ROUTING_V1: prefer sonnet', updatedBy: 'user' });
  env.db.setSetting('commander_custom_prompt', 'CMD_CUSTOM_V1');

  // Turn 1: freezes systemAppend with V1 config
  await env.orchestrator.sendUserMessage(cmd1.id, 'first turn');
  assert.equal(env.turns.length, 1);
  const turn1 = env.turns[0]!;
  assert.ok(turn1.systemAppend?.includes('ROUTING_V1: prefer sonnet'));
  assert.ok(turn1.systemAppend?.includes('CMD_CUSTOM_V1'));
  assert.ok(!turn1.prompt.includes('<session_context_delta>'));
  await env.completeTurn(cmd1.id, 'ps_cmd1');

  // Mutate routing_policy, commander_custom_prompt, and add a skill mid-session
  env.orchestrator.updateRoutingPolicy({ content: 'ROUTING_V2: prefer opus', updatedBy: 'user' });
  env.db.setSetting('commander_custom_prompt', 'CMD_CUSTOM_V2');
  env.db.upsertSkill({
    id: 'kv-skill-alpha',
    name: 'KV Skill Alpha',
    description: 'Dynamic skill added mid-session',
    content: '# Alpha\nInstructions.',
    scope: 'all',
    enabled: true,
  });

  // Turn 2: systemAppend MUST be byte-for-byte identical; changes delivered once via delta tail
  await env.orchestrator.sendUserMessage(cmd1.id, 'second turn');
  assert.equal(env.turns.length, 2);
  const turn2 = env.turns[1]!;
  assert.equal(turn2.systemAppend, turn1.systemAppend);
  assert.ok(turn2.prompt.includes('<session_context_delta>'));
  assert.ok(turn2.prompt.includes('ROUTING_V2: prefer opus'));
  assert.ok(turn2.prompt.includes('CMD_CUSTOM_V2'));
  assert.ok(turn2.prompt.includes('kv-skill-alpha'));
  await env.completeTurn(cmd1.id, 'ps_cmd1');

  // Turn 3: no further changes -> NO duplicate delta injection
  await env.orchestrator.sendUserMessage(cmd1.id, 'third turn');
  assert.equal(env.turns.length, 3);
  const turn3 = env.turns[2]!;
  assert.equal(turn3.systemAppend, turn1.systemAppend);
  assert.ok(!turn3.prompt.includes('<session_context_delta>'));
  await env.completeTurn(cmd1.id, 'ps_cmd1');

  // A brand-new Commander session immediately receives V2 config in its frozen turn 1 systemAppend
  const cmd2 = env.db.createSession({
    projectId: env.project.id,
    role: 'commander',
    title: 'New Commander Session',
    nodeId: env.nodeId,
    harnessId: env.harnessId,
    modelId: env.modelId,
    branch: 'main',
    baseBranch: 'main',
    permissionLevel: 'workspace-auto',
  });
  await env.orchestrator.sendUserMessage(cmd2.id, 'fresh session turn 1');
  const turnNew = env.turns[3]!;
  assert.ok(turnNew.systemAppend?.includes('ROUTING_V2: prefer opus'));
  assert.ok(turnNew.systemAppend?.includes('CMD_CUSTOM_V2'));
  assert.ok(turnNew.systemAppend?.includes('kv-skill-alpha'));
  assert.notEqual(turnNew.systemAppend, turn1.systemAppend);
});

test('Pelican (__global__) freezes systemAppend and injects custom_prompt/routing_policy delta once', async () => {
  const env = makeTestEnv();
  const workspace = makeDir('sa-kv-pelican-');
  env.db.ensureGlobalProject(workspace);
  const pelican = env.db.getCommanderSession(GLOBAL_PROJECT_ID)!;

  env.orchestrator.updateRoutingPolicy({ content: 'PELICAN_ROUTE_V1', updatedBy: 'user' });
  env.db.setSetting('pelican_custom_prompt', 'PELICAN_STYLE_V1');

  await env.orchestrator.sendUserMessage(pelican.id, 'hello pelican');
  const turn1 = env.turns[0]!;
  assert.ok(turn1.systemAppend?.includes('PELICAN_ROUTE_V1'));
  assert.ok(turn1.systemAppend?.includes('PELICAN_STYLE_V1'));
  assert.ok(!turn1.prompt.includes('<session_context_delta>'));
  await env.completeTurn(pelican.id, 'ps_pelican');

  env.orchestrator.updateRoutingPolicy({ content: 'PELICAN_ROUTE_V2', updatedBy: 'user' });
  env.db.setSetting('pelican_custom_prompt', 'PELICAN_STYLE_V2');

  await env.orchestrator.sendUserMessage(pelican.id, 'second pelican msg');
  const turn2 = env.turns[1]!;
  assert.equal(turn2.systemAppend, turn1.systemAppend);
  assert.ok(turn2.prompt.includes('<session_context_delta>'));
  assert.ok(turn2.prompt.includes('PELICAN_ROUTE_V2'));
  assert.ok(turn2.prompt.includes('PELICAN_STYLE_V2'));
  await env.completeTurn(pelican.id, 'ps_pelican');

  await env.orchestrator.sendUserMessage(pelican.id, 'third pelican msg');
  const turn3 = env.turns[2]!;
  assert.equal(turn3.systemAppend, turn1.systemAppend);
  assert.ok(!turn3.prompt.includes('<session_context_delta>'));
});

test('Goal Runner freezes plan.md in systemAppend, delivers plan updates via delta, and survives server restart', async () => {
  const env = makeTestEnv();
  const goal = env.goalStore.createGoal(
    env.project.id,
    {
      title: 'KV Cache Goal',
      objective: 'Keep systemAppend byte-stable across goal wakeups',
      phases: [{ seq: 1, title: 'Phase A', goal: 'Implement' }],
      todos: [{ phaseSeq: 1, seq: 1, title: 'Task 1', kind: 'impl' }],
      criteria: [{ seq: 1, title: 'Tests pass', kind: 'command', command: 'echo ok', required: true }],
    },
    { integrationBranch: 'sa/goal-kv-test', baseBranch: 'main' },
  );
  env.goalStore.updateGoal(goal.id, { status: 'running' });

  const fileStore = new GoalFileStore(env.goalsDir);
  fileStore.writePlanFile(env.project.id, goal.id, '# Plan V1\n\nInitial immutable plan body.');

  const runner = await env.orchestrator.createAndRunGoalRunnerSession(goal.id, 'Start goal');
  assert.equal(env.turns.length, 1);
  const turn1 = env.turns[0]!;
  assert.ok(turn1.systemAppend?.includes('# Plan V1'));
  assert.ok(!turn1.systemAppend?.includes('## Goal 动态状态'));
  assert.ok(!turn1.prompt.includes('<session_context_delta>'));
  await env.completeTurn(runner.id, 'ps_goal_runner');

  // External plan.md edit + Todo/Criteria progress update
  fileStore.writePlanFile(env.project.id, goal.id, '# Plan V2\n\nUpdated external blueprint.');
  const detail = env.goalStore.getGoalDetail(goal.id)!;
  env.goalStore.upsertTodoByRunner(goal.id, {
    title: 'Task 1',
    status: 'in_progress',
    ...(detail.phases[0] ? { phaseId: detail.phases[0].id } : {}),
  });
  env.goalStore.recordCriterionResult(goal.id, detail.criteria[0]!.id, {
    status: 'passed',
  });

  await env.orchestrator.sendGoalRunnerWakeup(goal.id, 'Continue goal');
  assert.equal(env.turns.length, 2);
  const turn2 = env.turns[1]!;
  assert.equal(turn2.systemAppend, turn1.systemAppend);
  assert.ok(turn2.systemAppend?.includes('# Plan V1'));
  assert.ok(!turn2.systemAppend?.includes('# Plan V2'));
  assert.ok(turn2.prompt.includes('## Goal 动态状态'));
  assert.ok(turn2.prompt.includes('<session_context_delta>'));
  assert.ok(turn2.prompt.includes('Goal plan.md 已更新'));
  assert.ok(turn2.prompt.includes('goal_get_state({ includePlan: true })'));
  await env.completeTurn(runner.id, 'ps_goal_runner');

  // Simulate server restart: brand new DB handle & Orchestrator reading persisted SQLite snapshot
  const restartedDb = new SuperAgentDb(env.dbPath);
  restartedDb.setSkillsDir(env.skillsDir);
  const restartedGoalStore = new GoalStore(restartedDb.getRawDb());
  const { orchestrator: restartedOrch, completeTurn: completeRestarted } = env.createOrchestrator(
    restartedDb,
    restartedGoalStore,
  );
  await restartedOrch.sendGoalRunnerWakeup(goal.id, 'After restart wakeup');
  assert.equal(env.turns.length, 3);
  const turn3 = env.turns[2]!;
  assert.equal(turn3.systemAppend, turn1.systemAppend);
  assert.ok(!turn3.prompt.includes('<session_context_delta>'));
  await completeRestarted(runner.id, 'ps_goal_runner');
});

test('Operator freezes systemAppend on dispatch and keeps it byte-stable across send_to_operator continuations', async () => {
  const env = makeTestEnv();
  const cmd = env.db.getCommanderSession(env.project.id)!;

  env.db.setSetting('operator_custom_prompt', 'OP_CUSTOM_V1');
  const op = await env.orchestrator.dispatchOperatorFromCommander({
    projectId: env.project.id,
    commanderSessionId: cmd.id,
    title: 'KV Op Task',
    prompt: 'Do initial work',
  });
  assert.equal(env.turns.length, 1);
  const turn1 = env.turns[0]!;
  assert.ok(turn1.systemAppend?.includes('OP_CUSTOM_V1'));
  await env.completeTurn(op.id, 'ps_op1');

  // Update operator_custom_prompt, routing_policy, and skills mid-session
  env.db.setSetting('operator_custom_prompt', 'OP_CUSTOM_V2');
  env.orchestrator.updateRoutingPolicy({ content: 'ROUTING_V2_IGNORED_BY_OP_SYS', updatedBy: 'user' });
  env.db.upsertSkill({
    id: 'op-skill-late',
    name: 'Op Late Skill',
    description: 'Added after dispatch',
    content: '# Late\nSkill.',
    scope: 'all',
    enabled: true,
  });

  await env.orchestrator.sendUserMessage(op.id, 'Continue operator work', undefined, { source: 'commander' });
  const opTurns = env.turns.filter((t) => t.sessionId === op.id);
  assert.equal(opTurns.length, 2);
  const turn2 = opTurns[1]!;
  assert.equal(turn2.systemAppend, turn1.systemAppend);
  assert.ok(turn2.systemAppend?.includes('OP_CUSTOM_V1'));
  assert.ok(!turn2.systemAppend?.includes('OP_CUSTOM_V2'));
  assert.ok(turn2.prompt.includes('<session_context_delta>'));
  assert.ok(turn2.prompt.includes('OP_CUSTOM_V2'));
  assert.ok(turn2.prompt.includes('op-late-skill'));
});

test('MCP server set and deterministic key order stay frozen even when browser/skills change mid-session', async () => {
  let browserEnabled = false;
  const env = makeTestEnv({
    browserAvailable: () => browserEnabled,
    browserActive: () => browserEnabled,
  });
  const cmd = env.db.getCommanderSession(env.project.id)!;

  // Turn 1: browser OFF, 0 skills
  await env.orchestrator.sendUserMessage(cmd.id, 'turn 1 mcp check');
  const turn1 = env.turns[0]!;
  const keys1 = Object.keys(turn1.mcpServers ?? {});
  assert.deepEqual(keys1, [...keys1].sort(), 'MCP server keys must be deterministically sorted');
  assert.ok(keys1.includes('super_agent'));
  assert.ok(!keys1.includes('browser'));
  await env.completeTurn(cmd.id, 'ps_mcp');

  // Flip browser ON and add a skill mid-session
  browserEnabled = true;
  env.db.upsertSkill({
    id: 'mcp-mid-skill',
    name: 'Mid Skill',
    description: 'Added while session running',
    content: '# Mid\nSkill.',
    scope: 'all',
    enabled: true,
  });

  // Turn 2: running session MUST keep exact same MCP keys and config
  await env.orchestrator.sendUserMessage(cmd.id, 'turn 2 mcp check');
  const turn2 = env.turns[1]!;
  assert.deepEqual(Object.keys(turn2.mcpServers ?? {}), keys1);
  assert.deepEqual(turn2.mcpServers, turn1.mcpServers);
  assert.equal(JSON.stringify(turn2.mcpServers), JSON.stringify(turn1.mcpServers));
  await env.completeTurn(cmd.id, 'ps_mcp');

  // A new session picks up the newly enabled browser MCP server with deterministic key order
  const cmd2 = env.db.createSession({
    projectId: env.project.id,
    role: 'commander',
    title: 'Fresh MCP Session',
    nodeId: env.nodeId,
    harnessId: env.harnessId,
    modelId: env.modelId,
    branch: 'main',
    baseBranch: 'main',
    permissionLevel: 'workspace-auto',
  });
  await env.orchestrator.sendUserMessage(cmd2.id, 'fresh turn 1 mcp check');
  const turnNew = env.turns[2]!;
  const newKeys = Object.keys(turnNew.mcpServers ?? {});
  assert.deepEqual(newKeys, [...newKeys].sort());
  assert.ok(newKeys.includes('super_agent'));
  assert.ok(newKeys.includes('browser'));
});

test('compactSession clears the frozen prompt snapshot so the next turn rebuilds with latest config', async () => {
  const env = makeTestEnv();
  const cmd = env.db.getCommanderSession(env.project.id)!;

  env.orchestrator.updateRoutingPolicy({ content: 'COMPACT_ROUTE_V1', updatedBy: 'user' });
  env.db.setSetting('commander_custom_prompt', 'COMPACT_CUSTOM_V1');

  // Turn 1 freezes the prompt with V1 config.
  await env.orchestrator.sendUserMessage(cmd.id, 'turn before freeze');
  const turn1 = env.turns[0]!;
  assert.ok(turn1.systemAppend?.includes('COMPACT_ROUTE_V1'));
  assert.ok(turn1.systemAppend?.includes('COMPACT_CUSTOM_V1'));
  await env.completeTurn(cmd.id, 'ps_cmd_compact');
  assert.ok(env.db.getSessionPromptSnapshot(cmd.id)?.frozenSystemAppend);

  // Mutate config after freezing; a normal turn only emits a delta and keeps the snapshot.
  env.orchestrator.updateRoutingPolicy({ content: 'COMPACT_ROUTE_V2', updatedBy: 'user' });
  env.db.setSetting('commander_custom_prompt', 'COMPACT_CUSTOM_V2');
  await env.orchestrator.sendUserMessage(cmd.id, 'turn before compact');
  const turn2 = env.turns[1]!;
  assert.equal(turn2.systemAppend, turn1.systemAppend);
  assert.ok(turn2.prompt.includes('<session_context_delta>'));
  await env.completeTurn(cmd.id, 'ps_cmd_compact');

  const internal = env.orchestrator as unknown as {
    harnessManager: { compactSession: (opts: unknown) => Promise<unknown> };
  };

  // A failed compaction must leave the frozen prompt cache intact.
  const originalCompact = internal.harnessManager.compactSession;
  internal.harnessManager.compactSession = async () => {
    throw new Error('compact boom');
  };
  const failed = await env.orchestrator.compactSession(cmd.id);
  assert.equal(failed.ok, false);
  assert.ok(env.db.getSessionPromptSnapshot(cmd.id)?.frozenSystemAppend);

  // Successful compaction persists the event and clears both frozen fields.
  internal.harnessManager.compactSession = async () => ({
    type: 'compacted',
    sessionId: cmd.id,
    trigger: 'manual',
    preTokens: 1200,
    postTokens: 300,
    summary: 'compacted',
    providerSessionId: 'ps_cmd_compact',
  });
  const compacted = await env.orchestrator.compactSession(cmd.id);
  assert.equal(compacted.ok, true);
  internal.harnessManager.compactSession = originalCompact;
  assert.equal(env.db.getSessionPromptSnapshot(cmd.id)?.frozenSystemAppend, null);
  assert.equal(env.db.getSessionPromptSnapshot(cmd.id)?.frozenPromptMetaJson, null);

  // Next turn rebuilds a fresh frozen prefix containing V2 and emits no stale delta.
  await env.orchestrator.sendUserMessage(cmd.id, 'turn after compact');
  const turnAfter = env.turns[2]!;
  assert.ok(turnAfter.systemAppend?.includes('COMPACT_ROUTE_V2'));
  assert.ok(!turnAfter.systemAppend?.includes('COMPACT_ROUTE_V1'));
  assert.ok(turnAfter.systemAppend?.includes('COMPACT_CUSTOM_V2'));
  assert.ok(!turnAfter.systemAppend?.includes('COMPACT_CUSTOM_V1'));
  assert.ok(!turnAfter.prompt.includes('<session_context_delta>'));
  assert.notEqual(turnAfter.systemAppend, turn1.systemAppend);
});

test('Resumed session refreshes stale MCP apiBaseUrl/paths without altering frozen systemAppend', async () => {
  const env = makeTestEnv({
    browserAvailable: () => true,
    browserActive: () => true,
  });
  const cmd = env.db.getCommanderSession(env.project.id)!;
  const runtimeServerFile = path.join(env.root, 'runtime-server.json');

  // Turn 1: freeze snapshot via initial orchestrator
  await env.orchestrator.sendUserMessage(cmd.id, 'initial turn');
  assert.equal(env.turns.length, 1);
  const frozenSystemAppend = env.turns[0]!.systemAppend!;
  await env.completeTurn(cmd.id, 'ps_resume_mcp');

  // Simulate persisted frozen_prompt_meta_json from an older run on a stale port & old paths
  const snap = env.db.getSessionPromptSnapshot(cmd.id)!;
  assert.ok(snap.frozenPromptMetaJson);
  const staleMeta = JSON.parse(snap.frozenPromptMetaJson!) as {
    v: number;
    roleKind: string;
    mcpKeys: string[];
    mcpServers: Record<string, McpServerConfig>;
    hashes: Record<string, string>;
  };
  staleMeta.mcpServers.super_agent = {
    command: '/old/bin/node',
    args: ['/old/dist/mcp-bridge.js'],
    env: {
      SUPER_AGENT_API_URL: 'http://127.0.0.1:4399',
      SUPER_AGENT_PROJECT_ID: env.project.id,
      SUPER_AGENT_COMMANDER_ID: cmd.id,
      SUPER_AGENT_MCP_ROLE: 'commander',
    },
  };
  staleMeta.mcpKeys = Object.keys(staleMeta.mcpServers).sort();
  env.db.setSessionPromptSnapshot(cmd.id, {
    frozenSystemAppend: snap.frozenSystemAppend!,
    frozenPromptMetaJson: JSON.stringify(staleMeta),
  });

  // Restart with a fresh Orchestrator instance on a new port + runtimeServerFile
  const restarted = new Orchestrator({
    db: env.db,
    goalStore: env.goalStore,
    harnessesRoot: path.join(env.root, 'harnesses'),
    uploadsDir: path.join(env.root, 'uploads'),
    worktreesRoot: path.join(env.root, 'worktrees'),
    apiBaseUrl: 'http://127.0.0.1:4311',
    runtimeServerFile,
    localNodeId: env.nodeId,
    broadcast: () => {},
    browserService: {
      isActive: () => true,
      isAvailable: () => true,
    } as never,
  });
  const restartedInternal = restarted as unknown as {
    harnessManager: {
      runTurn: (turn: CapturedTurn) => string;
      cancelSession: () => void;
    };
  };
  restartedInternal.harnessManager.runTurn = (turn: CapturedTurn) => {
    env.turns.push(turn);
    return `req_restarted_${env.turns.length}`;
  };
  restartedInternal.harnessManager.cancelSession = () => {};

  await restarted.sendUserMessage(cmd.id, 'resumed turn');
  assert.equal(env.turns.length, 2);
  const resumedTurn = env.turns[1]!;

  // Frozen system prompt MUST stay byte-for-byte identical (KV Cache intact)
  assert.equal(resumedTurn.systemAppend, frozenSystemAppend);

  // Frozen MCP server set stays identical, but transport endpoint/paths are refreshed
  const resumedServers = resumedTurn.mcpServers ?? {};
  assert.deepEqual(Object.keys(resumedServers), staleMeta.mcpKeys);
  assert.equal(resumedServers.super_agent?.env?.SUPER_AGENT_API_URL, 'http://127.0.0.1:4311');
  assert.equal(resumedServers.super_agent?.env?.SUPER_AGENT_RUNTIME_FILE, runtimeServerFile);
  assert.equal(resumedServers.super_agent?.env?.SUPER_AGENT_PROJECT_ID, env.project.id);
  assert.equal(resumedServers.super_agent?.env?.SUPER_AGENT_COMMANDER_ID, cmd.id);
  assert.equal(resumedServers.super_agent?.env?.SUPER_AGENT_MCP_ROLE, 'commander');
  assert.equal(resumedServers.super_agent?.command, process.execPath);
  assert.notDeepEqual(resumedServers.super_agent?.args, ['/old/dist/mcp-bridge.js']);
  assert.ok(resumedServers.super_agent?.args?.some((arg) => arg.includes('mcp-bridge')));

  // setListeningPort dynamically updates apiBaseUrl for subsequent turns
  await env.completeTurn(cmd.id, 'ps_resume_mcp');
  restarted.setListeningPort(4322);
  await restarted.sendUserMessage(cmd.id, 'after port update');
  assert.equal(
    env.turns[2]!.mcpServers?.super_agent?.env?.SUPER_AGENT_API_URL,
    'http://127.0.0.1:4322',
  );
});
