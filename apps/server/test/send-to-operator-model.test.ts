import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { NodeMetrics, NodeSpecs } from '@super-agent/protocol';
import WebSocket from 'ws';
import { SuperAgentDb } from '../src/db.js';
import { buildMcpToolRequest, getToolsForMcpRole } from '../src/mcp-bridge.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const tempPaths: string[] = [];

after(() => {
  for (const tempPath of tempPaths) {
    fs.rmSync(tempPath, { recursive: true, force: true });
  }
});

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

const NODE_ID = 'local-test-node';
const OPERATOR_ID = 'op-send-model';
const NATIVE_SESSION_ID = 'native-session-keep';

test('send_to_operator exposes optional modelId and keeps required fields unchanged', () => {
  const tool = getToolsForMcpRole('commander').find((item) => item.name === 'send_to_operator');
  assert.ok(tool, 'commander must expose send_to_operator');
  const schema = tool!.inputSchema as {
    required?: string[];
    properties?: Record<string, { type?: string; description?: string }>;
  };
  assert.deepEqual(schema.required, ['operatorId', 'prompt']);
  assert.equal(schema.properties?.modelId?.type, 'string');
  assert.match(schema.properties?.modelId?.description ?? '', /same-harness only/i);
  assert.equal(schema.properties?.operatorId?.type, 'string');
  assert.equal(schema.properties?.prompt?.type, 'string');
});

test('buildMcpToolRequest forwards modelId only when provided', () => {
  const config = {
    apiUrl: 'http://127.0.0.1:4310',
    projectId: 'proj-1',
    commanderSessionId: 'cmd-session-1',
    role: 'commander' as const,
  };

  const withModel = buildMcpToolRequest(
    'commander',
    'send_to_operator',
    { operatorId: 'op-1', prompt: 'continue', modelId: 'model-b' },
    config,
  );
  assert.deepEqual(withModel, {
    method: 'POST',
    path: '/api/internal/mcp/send-to-operator',
    body: {
      projectId: 'proj-1',
      operatorId: 'op-1',
      prompt: 'continue',
      modelId: 'model-b',
      commanderSessionId: 'cmd-session-1',
    },
  });

  const withoutModel = buildMcpToolRequest(
    'commander',
    'send_to_operator',
    { operatorId: 'op-1', prompt: 'continue', modelId: undefined },
    config,
  );
  const body = (withoutModel as { body: Record<string, unknown> }).body;
  assert.equal(Object.prototype.hasOwnProperty.call(body, 'modelId'), false);
});

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = address && typeof address === 'object' ? address.port : 0;
      server.close((err) => (err ? reject(err) : resolve(port)));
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
    child.kill('SIGTERM');
  });
}

async function waitForHealth(baseUrl: string, child: ChildProcess, getLogs: () => string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (true) {
    if (child.exitCode !== null) {
      throw new Error(`server exited before becoming ready (${child.exitCode}):\n${getLogs()}`);
    }
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return;
    } catch {
      // Retry until the control-plane listener is ready.
    }
    if (Date.now() >= deadline) throw new Error(`server did not become ready in time:\n${getLogs()}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function connectWs(baseUrl: string): Promise<{ ws: WebSocket; messages: Array<Record<string, unknown>> }> {
  const url = `${baseUrl.replace(/^http/, 'ws')}/ws`;
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const messages: Array<Record<string, unknown>> = [];
    ws.on('message', (data) => {
      try {
        messages.push(JSON.parse(String(data)) as Record<string, unknown>);
      } catch {
        // Ignore malformed frames.
      }
    });
    ws.once('open', () => resolve({ ws, messages }));
    ws.once('error', reject);
  });
}

test('send-to-operator switches same-harness model, preserves native session, broadcasts, and delivers follow-up', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-send-op-model-'));
  tempPaths.push(tempRoot);
  const repoPath = path.join(tempRoot, 'repo');
  fs.mkdirSync(repoPath, { recursive: true });
  const dbPath = path.join(tempRoot, 'test.db');
  const seedDb = new SuperAgentDb(dbPath);
  let child: ChildProcess | null = null;
  try {
    seedDb.upsertNode({
      id: NODE_ID,
      name: 'Local Test',
      kind: 'local',
      status: 'online',
      specs: SPECS,
      metrics: METRICS,
    });
    const project = seedDb.createProject({ name: 'send-op-model', repoPath, defaultBranch: 'main' });
    const harness = seedDb.createHarness({
      adapterId: 'claude-code',
      nodeId: NODE_ID,
      name: 'Claude CLI',
      mode: 'cli',
    });
    seedDb.addCustomModel({ harnessId: harness.id, id: 'model-a', name: 'Model A', enabled: true });
    seedDb.addCustomModel({ harnessId: harness.id, id: 'model-b', name: 'Model B', enabled: true });
    seedDb.addCustomModel({ harnessId: harness.id, id: 'model-disabled', name: 'Disabled', enabled: false });
    const otherHarness = seedDb.createHarness({
      adapterId: 'codex',
      nodeId: NODE_ID,
      name: 'Codex CLI',
      mode: 'cli',
    });
    seedDb.addCustomModel({ harnessId: otherHarness.id, id: 'codex-only', name: 'Codex Only', enabled: true });
    seedDb.createSession({
      id: OPERATOR_ID,
      projectId: project.id,
      role: 'operator',
      title: 'Operator',
      nodeId: NODE_ID,
      harnessId: harness.id,
      modelId: 'model-a',
      branch: 'main',
      baseBranch: 'main',
      permissionLevel: 'read-only',
    });
    seedDb.updateSession(OPERATOR_ID, { providerSessionId: NATIVE_SESSION_ID });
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
    await waitForHealth(baseUrl, child, () => logs);

    const post = (payload: Record<string, unknown>) =>
      fetch(`${baseUrl}/api/internal/mcp/send-to-operator`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

    const { ws, messages } = await connectWs(baseUrl);

    // 1) Switch to an enabled same-harness model + follow-up delivery.
    const switchedRes = await post({
      operatorId: OPERATOR_ID,
      prompt: 'follow-up after switch',
      modelId: 'model-b',
    });
    assert.equal(switchedRes.status, 200);
    const switchedBody = (await switchedRes.json()) as Record<string, unknown>;
    assert.equal(switchedBody.operatorId, OPERATOR_ID);
    assert.equal(switchedBody.modelId, 'model-b');
    assert.equal(switchedBody.modelSwitched, true);
    assert.equal(switchedBody.previousModelId, 'model-a');
    assert.equal(typeof switchedBody.status, 'string');

    // Wait briefly for WS frames to flush.
    await new Promise((resolve) => setTimeout(resolve, 150));
    const eventMsg = messages.find(
      (msg) =>
        msg.type === 'session.event' &&
        (msg.event as { type?: string } | undefined)?.type === 'model_switched',
    ) as
      | { sessionId?: string; event?: { type?: string; payload?: Record<string, unknown> } }
      | undefined;
    assert.ok(eventMsg, 'model switch must broadcast a model_switched session.event');
    assert.equal(eventMsg!.sessionId, OPERATOR_ID);
    assert.deepEqual(eventMsg!.event?.payload, { from: 'model-a', to: 'model-b', source: 'commander' });
    const updatedMsg = messages.find(
      (msg) =>
        msg.type === 'session.updated' &&
        (msg.session as { id?: string } | undefined)?.id === OPERATOR_ID,
    ) as { session?: { modelId?: string; providerSessionId?: string | null } } | undefined;
    assert.ok(updatedMsg, 'model switch must broadcast session.updated');
    assert.equal(updatedMsg!.session?.modelId, 'model-b');

    ws.close();
    await stopChild(child);
    child = null;

    const verifyDb = new SuperAgentDb(dbPath);
    try {
      const session = verifyDb.getSession(OPERATOR_ID)!;
      assert.equal(session.modelId, 'model-b');
      assert.equal(session.providerSessionId, NATIVE_SESSION_ID, 'native session must be preserved');
      const events = verifyDb.listSessionEvents(OPERATOR_ID);
      const switches = events.filter((ev) => ev.type === 'model_switched');
      assert.equal(switches.length, 1);
      assert.deepEqual(switches[0].payload, { from: 'model-a', to: 'model-b', source: 'commander' });
      const dispatches = events.filter((ev) => ev.type === 'commander_dispatch');
      assert.equal(dispatches.length, 1, 'follow-up message must be sent');
      assert.equal((dispatches[0].payload as { text?: string }).text, 'follow-up after switch');
    } finally {
      verifyDb.close();
    }

    // 2) Same modelId: no duplicate model_switched event, modelSwitched=false.
    const restarted = await startServer(tempRoot, dbPath);
    child = restarted.child;
    let restartedLogs = '';
    child.stdout?.on('data', (chunk) => {
      restartedLogs += String(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      restartedLogs += String(chunk);
    });
    const baseUrl2 = restarted.baseUrl;
    await waitForHealth(baseUrl2, child, () => restartedLogs);
    const post2 = (payload: Record<string, unknown>) =>
      fetch(`${baseUrl2}/api/internal/mcp/send-to-operator`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
    const sameModelRes = await post2({
      operatorId: OPERATOR_ID,
      prompt: 'same model follow-up',
      modelId: 'model-b',
    });
    assert.equal(sameModelRes.status, 200);
    const sameBody = (await sameModelRes.json()) as Record<string, unknown>;
    assert.equal(sameBody.modelId, 'model-b');
    assert.equal(sameBody.modelSwitched, false);
    assert.equal(Object.prototype.hasOwnProperty.call(sameBody, 'previousModelId'), false);

    // 3) Invalid modelIds (disabled / other harness / nonexistent) are rejected
    // with 400 listing available models and must not mutate or send.
    for (const badModel of ['model-disabled', 'codex-only', 'does-not-exist']) {
      const badRes = await post2({
        operatorId: OPERATOR_ID,
        prompt: `should not send for ${badModel}`,
        modelId: badModel,
      });
      assert.equal(badRes.status, 400, `${badModel} must be rejected`);
      const badBody = (await badRes.json()) as { error?: string; availableModelIds?: string[] };
      assert.match(badBody.error ?? '', /model-a/);
      assert.match(badBody.error ?? '', /model-b/);
      assert.match(badBody.error ?? '', /cross-harness/i);
      assert.deepEqual([...(badBody.availableModelIds ?? [])].sort(), ['model-a', 'model-b']);
    }

    // 4) Omitting modelId keeps the existing behavior and echoes the current model.
    const noModelRes = await post2({ operatorId: OPERATOR_ID, prompt: 'plain follow-up' });
    assert.equal(noModelRes.status, 200);
    const noModelBody = (await noModelRes.json()) as Record<string, unknown>;
    assert.equal(noModelBody.operatorId, OPERATOR_ID);
    assert.equal(noModelBody.modelId, 'model-b');
    assert.equal(noModelBody.modelSwitched, false);
    assert.equal(Object.prototype.hasOwnProperty.call(noModelBody, 'previousModelId'), false);

    await stopChild(child);
    child = null;

    const finalDb = new SuperAgentDb(dbPath);
    try {
      assert.equal(finalDb.getSession(OPERATOR_ID)!.modelId, 'model-b');
      const events = finalDb.listSessionEvents(OPERATOR_ID);
      assert.equal(
        events.filter((ev) => ev.type === 'model_switched').length,
        1,
        'same-model and rejected requests must not add model_switched events',
      );
      const dispatchTexts = events
        .filter((ev) => ev.type === 'commander_dispatch')
        .map((ev) => (ev.payload as { text?: string }).text);
      assert.ok(dispatchTexts.includes('follow-up after switch'));
      assert.ok(
        dispatchTexts.every((text) => !String(text).startsWith('should not send')),
        'rejected model requests must not deliver follow-up messages',
      );
    } finally {
      finalDb.close();
    }
  } finally {
    if (child) await stopChild(child);
  }
});

async function startServer(
  tempRoot: string,
  dbPath: string,
): Promise<{ child: ChildProcess; baseUrl: string }> {
  const port = await getFreePort();
  const serverDataDir = path.join(tempRoot, 'server-data-2');
  const child = spawn(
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
  return { child, baseUrl: `http://127.0.0.1:${port}` };
}
