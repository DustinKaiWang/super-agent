import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { HarnessEvent, WsServerMessage } from '@super-agent/protocol';
import { COMMANDER_COMPACT_SETTING_KEY } from '../src/context-compact.ts';
import { SuperAgentDb } from '../src/db.ts';
import { Orchestrator } from '../src/orchestrator.ts';

interface CapturedTurn {
  sessionId: string;
  harnessId: string;
  provider?: {
    mode?: string;
    apiKey?: string;
    baseUrl?: string;
    autoCompactTokens?: number;
  };
}

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const tempPaths: string[] = [];

after(() => {
  for (const tempPath of tempPaths) {
    fs.rmSync(tempPath, { recursive: true, force: true });
  }
});

function makeRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-commander-compact-repo-'));
  tempPaths.push(dir);
  return dir;
}

function makeOrchestrator(db: SuperAgentDb): {
  orchestrator: Orchestrator;
  broadcasts: WsServerMessage[];
  turns: CapturedTurn[];
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-commander-compact-'));
  tempPaths.push(root);
  const broadcasts: WsServerMessage[] = [];
  const turns: CapturedTurn[] = [];
  const orchestrator = new Orchestrator({
    db,
    harnessesRoot: path.join(root, 'harnesses'),
    uploadsDir: path.join(root, 'uploads'),
    worktreesRoot: path.join(root, 'worktrees'),
    apiBaseUrl: 'http://127.0.0.1:1',
    broadcast: (message) => broadcasts.push(message),
  });
  const internal = orchestrator as unknown as {
    harnessManager: {
      runTurn: (input: CapturedTurn) => string;
      cancelSession: () => void;
    };
  };
  internal.harnessManager.runTurn = (input) => {
    turns.push(input);
    return 'stub_req';
  };
  internal.harnessManager.cancelSession = () => {};
  (orchestrator as unknown as { sampleAndBroadcastNode: () => Promise<void> }).sampleAndBroadcastNode =
    async () => {};
  return { orchestrator, broadcasts, turns };
}

async function handleEvent(orchestrator: Orchestrator, event: HarnessEvent): Promise<void> {
  await (orchestrator as unknown as {
    handleHarnessEvent(harnessId: string, event: HarnessEvent): Promise<void>;
  }).handleHarnessEvent('test-harness', event);
}

function createRoleSession(
  db: SuperAgentDb,
  projectId: string,
  role: 'commander' | 'operator',
  harnessId: string,
  modelId: string,
  id: string,
): string {
  return db.createSession({
    id,
    projectId,
    role,
    title: role,
    nodeId: `local-${os.hostname().toLowerCase()}`,
    harnessId,
    modelId,
    branch: 'main',
    baseBranch: 'main',
    permissionLevel: 'read-only',
  }).id;
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = address && typeof address === 'object' ? address.port : 0;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  await new Promise<void>((resolve) => {
    const force = setTimeout(() => child.kill('SIGKILL'), 3_000);
    child.once('exit', () => {
      clearTimeout(force);
      resolve();
    });
    child.kill();
  });
}

test('global commander compact settings default to large and refresh only un-overridden commanders', () => {
  const db = new SuperAgentDb(':memory:');
  const { orchestrator, broadcasts } = makeOrchestrator(db);
  try {
    assert.deepEqual(orchestrator.getCommanderCompactSettings(), { defaultLevel: 'large' });

    const project = db.createProject({
      name: 'compact-global',
      repoPath: makeRepo(),
      defaultBranch: 'main',
    });
    const harness = db.createHarness({ adapterId: 'codex', name: 'Codex', mode: 'cli' });
    const followGlobal = createRoleSession(
      db,
      project.id,
      'commander',
      harness.id,
      'codex-model',
      'cmd-follow-global',
    );
    const overridden = createRoleSession(
      db,
      project.id,
      'commander',
      harness.id,
      'codex-model',
      'cmd-overridden',
    );

    orchestrator.updateCommanderSessionCompactLevel(followGlobal, null);
    orchestrator.updateCommanderSessionCompactLevel(overridden, 'large');
    assert.equal(db.getSession(followGlobal)!.contextStats?.autoCompactThreshold, 256_000);
    assert.equal(db.getSession(overridden)!.contextStats?.autoCompactThreshold, 256_000);

    const updated = orchestrator.updateCommanderCompactSettings('standard');
    assert.deepEqual(updated, { defaultLevel: 'standard' });
    assert.equal(db.getSetting(COMMANDER_COMPACT_SETTING_KEY), 'standard');
    assert.deepEqual(orchestrator.getCommanderCompactSettings(), { defaultLevel: 'standard' });

    assert.equal(db.getSession(followGlobal)!.contextStats?.autoCompactThreshold, 120_000);
    assert.equal(
      db.getSession(overridden)!.contextStats?.autoCompactThreshold,
      256_000,
      'explicit session tier must survive global updates',
    );
    assert.ok(
      broadcasts.some(
        (message) =>
          message.type === 'session.updated' &&
          message.session.id === followGlobal &&
          message.session.contextStats?.autoCompactThreshold === 120_000,
      ),
      'refreshed commander threshold must be broadcast',
    );
  } finally {
    orchestrator.dispose();
    db.close();
  }
});

test('commander session supports standard/large/max tiers and null follows the global setting', () => {
  const db = new SuperAgentDb(':memory:');
  const { orchestrator } = makeOrchestrator(db);
  try {
    const project = db.createProject({
      name: 'compact-tiers',
      repoPath: makeRepo(),
      defaultBranch: 'main',
    });
    const harness = db.createHarness({ adapterId: 'claude-code', name: 'Claude', mode: 'cli' });
    db.addCustomModel({
      harnessId: harness.id,
      id: 'opus-1m',
      name: 'Opus 1M',
      context1m: true,
      enabled: true,
    });
    const sessionId = createRoleSession(
      db,
      project.id,
      'commander',
      harness.id,
      'opus-1m',
      'cmd-tiers',
    );

    // Default global level is large; 1M model cap (850k) does not cap 256k.
    const initial = orchestrator.updateCommanderSessionCompactLevel(sessionId, null);
    assert.equal(initial.ok && initial.session.contextStats?.autoCompactThreshold, 256_000);

    const standard = orchestrator.updateCommanderSessionCompactLevel(sessionId, 'standard');
    assert.equal(standard.ok, true);
    if (standard.ok) {
      assert.equal(standard.session.contextCompactLevel, 'standard');
      assert.equal(standard.session.contextStats?.autoCompactThreshold, 120_000);
    }
    assert.equal(db.getSession(sessionId)!.contextCompactLevel, 'standard');

    const max = orchestrator.updateCommanderSessionCompactLevel(sessionId, 'max');
    assert.equal(max.ok, true);
    if (max.ok) {
      assert.equal(max.session.contextStats?.autoCompactThreshold, 850_000);
    }

    orchestrator.updateCommanderCompactSettings('standard');
    assert.equal(
      db.getSession(sessionId)!.contextStats?.autoCompactThreshold,
      850_000,
      'max override ignores the global tier and uses the 1M cap',
    );

    const large = orchestrator.updateCommanderSessionCompactLevel(sessionId, 'large');
    assert.equal(large.ok && large.session.contextStats?.autoCompactThreshold, 256_000);

    orchestrator.updateCommanderCompactSettings('max');
    assert.equal(
      db.getSession(sessionId)!.contextStats?.autoCompactThreshold,
      256_000,
      'explicit large override ignores global max',
    );

    const cleared = orchestrator.updateCommanderSessionCompactLevel(sessionId, null);
    assert.equal(cleared.ok, true);
    if (cleared.ok) {
      assert.equal(cleared.session.contextCompactLevel, null);
      assert.equal(cleared.session.contextStats?.autoCompactThreshold, 850_000);
    }
  } finally {
    orchestrator.dispose();
    db.close();
  }
});

test('operator thresholds and provider payload ignore commander compact settings', async () => {
  const savedCodex = process.env.CODEX_AUTO_COMPACT_TOKENS;
  const savedSuper = process.env.SUPER_AGENT_AUTO_COMPACT_TOKENS;
  process.env.CODEX_AUTO_COMPACT_TOKENS = '150000';
  delete process.env.SUPER_AGENT_AUTO_COMPACT_TOKENS;

  const db = new SuperAgentDb(':memory:');
  const { orchestrator, turns } = makeOrchestrator(db);
  try {
    const project = db.createProject({
      name: 'compact-operator',
      repoPath: makeRepo(),
      defaultBranch: 'main',
    });
    const harness = db.createHarness({ adapterId: 'codex', name: 'Codex', mode: 'cli' });
    const commanderId = createRoleSession(
      db,
      project.id,
      'commander',
      harness.id,
      'codex-model',
      'cmd-provider',
    );
    const operatorId = createRoleSession(
      db,
      project.id,
      'operator',
      harness.id,
      'codex-model',
      'op-provider',
    );

    orchestrator.updateCommanderCompactSettings('standard');
    await handleEvent(orchestrator, {
      type: 'turn_completed',
      sessionId: commanderId,
      providerSessionId: 'ps-cmd',
      text: 'ok',
      summary: 'ok',
      usage: { inputTokens: 10, outputTokens: 1, cacheReadTokens: 0, costUsd: null },
    });
    await handleEvent(orchestrator, {
      type: 'turn_completed',
      sessionId: operatorId,
      providerSessionId: 'ps-op',
      text: 'ok',
      summary: 'ok',
      usage: { inputTokens: 10, outputTokens: 1, cacheReadTokens: 0, costUsd: null },
    });

    assert.equal(db.getSession(commanderId)!.contextStats?.autoCompactThreshold, 120_000);
    assert.equal(db.getSession(operatorId)!.contextStats?.autoCompactThreshold, 150_000);

    await orchestrator.sendUserMessage(commanderId, 'commander turn');
    await orchestrator.sendUserMessage(operatorId, 'operator turn');

    const commanderTurn = turns.find((turn) => turn.sessionId === commanderId);
    const operatorTurn = turns.find((turn) => turn.sessionId === operatorId);
    assert.ok(commanderTurn, 'commander turn should reach harness');
    assert.ok(operatorTurn, 'operator turn should reach harness');
    assert.equal(commanderTurn!.provider?.autoCompactTokens, 120_000);
    assert.equal(operatorTurn!.provider?.autoCompactTokens, undefined);
    assert.equal(
      Object.prototype.hasOwnProperty.call(operatorTurn!.provider ?? {}, 'autoCompactTokens'),
      false,
      'operator provider payload must not carry autoCompactTokens',
    );

    // Global changes only affect the commander; operator stays on the env fallback.
    orchestrator.updateCommanderCompactSettings('max');
    assert.equal(db.getSession(commanderId)!.contextStats?.autoCompactThreshold, 256_000);
    assert.equal(db.getSession(operatorId)!.contextStats?.autoCompactThreshold, 150_000);
  } finally {
    orchestrator.dispose();
    db.close();
    if (savedCodex === undefined) delete process.env.CODEX_AUTO_COMPACT_TOKENS;
    else process.env.CODEX_AUTO_COMPACT_TOKENS = savedCodex;
    if (savedSuper === undefined) delete process.env.SUPER_AGENT_AUTO_COMPACT_TOKENS;
    else process.env.SUPER_AGENT_AUTO_COMPACT_TOKENS = savedSuper;
  }
});

test('commander threshold caps at 85% of known contextLimit for every tier', async () => {
  const db = new SuperAgentDb(':memory:');
  const { orchestrator } = makeOrchestrator(db);
  try {
    const project = db.createProject({
      name: 'compact-limit',
      repoPath: makeRepo(),
      defaultBranch: 'main',
    });
    const harness = db.createHarness({ adapterId: 'codex', name: 'Codex', mode: 'cli' });
    const sessionId = createRoleSession(
      db,
      project.id,
      'commander',
      harness.id,
      'codex-model',
      'cmd-limit',
    );
    db.updateSessionContextStats(sessionId, {
      contextTokens: 0,
      contextLimit: 200_000,
      autoCompactThreshold: 120_000,
      compactCount: 0,
      lastCompactAt: null,
      compactEvidence: 'none',
    });

    orchestrator.updateCommanderSessionCompactLevel(sessionId, 'large');
    assert.equal(db.getSession(sessionId)!.contextStats?.autoCompactThreshold, 170_000);

    orchestrator.updateCommanderSessionCompactLevel(sessionId, 'max');
    assert.equal(db.getSession(sessionId)!.contextStats?.autoCompactThreshold, 170_000);

    await handleEvent(orchestrator, {
      type: 'turn_completed',
      sessionId,
      providerSessionId: 'ps-limit',
      text: 'ok',
      summary: 'ok',
      usage: { inputTokens: 100, outputTokens: 1, cacheReadTokens: 0, costUsd: null },
    });
    assert.equal(
      db.getSession(sessionId)!.contextStats?.autoCompactThreshold,
      170_000,
      'turn completion preserves the 0.85 cap from stored contextLimit',
    );
  } finally {
    orchestrator.dispose();
    db.close();
  }
});

test('HTTP settings and PATCH session routes persist Commander tiers and reject operators', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-commander-compact-http-'));
  const repoPath = path.join(tempRoot, 'repo');
  fs.mkdirSync(repoPath, { recursive: true });
  const dbPath = path.join(tempRoot, 'test.db');
  const seedDb = new SuperAgentDb(dbPath);
  let child: ChildProcess | null = null;
  try {
    const project = seedDb.createProject({
      name: 'compact-http',
      repoPath,
      defaultBranch: 'main',
    });
    const harness = seedDb.createHarness({ adapterId: 'claude-code', name: 'Claude', mode: 'cli' });
    seedDb.addCustomModel({
      harnessId: harness.id,
      id: 'opus-1m',
      name: 'Opus 1M',
      context1m: true,
      enabled: true,
    });
    const commanderId = createRoleSession(
      seedDb,
      project.id,
      'commander',
      harness.id,
      'opus-1m',
      'cmd-http',
    );
    const operatorId = createRoleSession(
      seedDb,
      project.id,
      'operator',
      harness.id,
      'opus-1m',
      'op-http',
    );
    seedDb.close();

    const port = await getFreePort();
    const serverDataDir = path.join(tempRoot, 'server-data');
    child = spawn(
      process.execPath,
      ['--import', 'tsx', path.join(REPO_ROOT, 'apps/server/src/index.ts')],
      {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          PORT: String(port),
          SUPER_AGENT_ENV: 'prod',
          SUPER_AGENT_DATA_DIR: serverDataDir,
          SUPER_AGENT_DB: dbPath,
          SUPER_AGENT_WORKTREES: path.join(serverDataDir, 'worktrees'),
          SUPER_AGENT_HARNESSES: path.join(REPO_ROOT, 'harnesses'),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let logs = '';
    child.stdout?.on('data', (chunk) => {
      logs += String(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      logs += String(chunk);
    });

    const baseUrl = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 15_000;
    while (true) {
      if (child.exitCode !== null) {
        throw new Error(`server exited before becoming ready (${child.exitCode}):\n${logs}`);
      }
      try {
        const health = await fetch(`${baseUrl}/api/health`);
        if (health.ok) break;
      } catch {
        // Retry until the control-plane listener is ready.
      }
      if (Date.now() >= deadline) {
        throw new Error(`server did not become ready in time:\n${logs}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    const initial = await fetch(`${baseUrl}/api/settings/commander-compact`);
    assert.equal(initial.status, 200);
    assert.deepEqual(await initial.json(), { defaultLevel: 'large' });

    const invalid = await fetch(`${baseUrl}/api/settings/commander-compact`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ defaultLevel: 'bogus' }),
    });
    assert.equal(invalid.status, 400);

    const updated = await fetch(`${baseUrl}/api/settings/commander-compact`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ defaultLevel: 'standard' }),
    });
    assert.equal(updated.status, 200);
    assert.deepEqual(await updated.json(), { defaultLevel: 'standard' });

    const maxPatch = await fetch(`${baseUrl}/api/sessions/${commanderId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contextCompactLevel: 'max' }),
    });
    assert.equal(maxPatch.status, 200);
    const maxBody = (await maxPatch.json()) as {
      session: { contextCompactLevel: string | null; contextStats?: { autoCompactThreshold?: number | null } };
    };
    assert.equal(maxBody.session.contextCompactLevel, 'max');
    assert.equal(maxBody.session.contextStats?.autoCompactThreshold, 850_000);

    const clearPatch = await fetch(`${baseUrl}/api/sessions/${commanderId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contextCompactLevel: null }),
    });
    assert.equal(clearPatch.status, 200);
    const clearBody = (await clearPatch.json()) as {
      session: { contextCompactLevel: string | null; contextStats?: { autoCompactThreshold?: number | null } };
    };
    assert.equal(clearBody.session.contextCompactLevel, null);
    assert.equal(clearBody.session.contextStats?.autoCompactThreshold, 120_000);

    const operatorPatch = await fetch(`${baseUrl}/api/sessions/${operatorId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contextCompactLevel: 'standard' }),
    });
    assert.equal(operatorPatch.status, 400);

    await stopChild(child);
    child = null;
    const verifyDb = new SuperAgentDb(dbPath);
    try {
      assert.equal(verifyDb.getSetting(COMMANDER_COMPACT_SETTING_KEY), 'standard');
      assert.equal(verifyDb.getSession(commanderId)!.contextCompactLevel, null);
      assert.equal(verifyDb.getSession(commanderId)!.contextStats?.autoCompactThreshold, 120_000);
      assert.equal(verifyDb.getSession(operatorId)!.contextCompactLevel, null);
    } finally {
      verifyDb.close();
    }
  } finally {
    if (child) await stopChild(child);
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
