import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { NodeMetrics, NodeSpecs } from '@super-agent/protocol';
import { SuperAgentDb } from '../src/db.js';
import { getToolsForMcpRole } from '../src/mcp-bridge.js';
import {
  Orchestrator,
  buildOperatorFailureRecoveryAdvice,
} from '../src/orchestrator.js';
import { COMMANDER_CORE_RULES } from '../src/prompt-composer.js';
import { GLOBAL_CHAT_BASE_PROMPT } from '../src/prompts.js';
import {
  RouteHealthTracker,
  type RouteCandidateHarness,
  type RouteCandidateNode,
} from '../src/router.js';
import type { OperatorWatchdog } from '../src/operator-watchdog.js';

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

function makeRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-same-harness-repo-'));
  tempPaths.push(dir);
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'README.md'), 'hi\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

function stubHarness(orchestrator: Orchestrator): void {
  const mgr = (orchestrator as unknown as {
    harnessManager: {
      ensure: () => Promise<void>;
      send: () => void;
      cancel: () => void;
    };
  }).harnessManager;
  mgr.ensure = async () => {};
  mgr.send = () => {};
  mgr.cancel = () => {};
}

function handleHarnessEvent(
  orchestrator: Orchestrator,
): (adapterId: string, event: Record<string, unknown>) => Promise<void> {
  return (adapterId, event) =>
    (orchestrator as unknown as {
      handleHarnessEvent: (a: string, e: Record<string, unknown>) => Promise<void>;
    }).handleHarnessEvent(adapterId, event);
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function withTinyIdleTimeout<T>(fn: () => Promise<T>): Promise<T> {
  const prevIdle = process.env.SUPER_AGENT_OPERATOR_IDLE_TIMEOUT_MS;
  const prevTool = process.env.SUPER_AGENT_OPERATOR_TOOL_IDLE_TIMEOUT_MS;
  process.env.SUPER_AGENT_OPERATOR_IDLE_TIMEOUT_MS = '40';
  process.env.SUPER_AGENT_OPERATOR_TOOL_IDLE_TIMEOUT_MS = '40';
  try {
    return await fn();
  } finally {
    if (prevIdle === undefined) delete process.env.SUPER_AGENT_OPERATOR_IDLE_TIMEOUT_MS;
    else process.env.SUPER_AGENT_OPERATOR_IDLE_TIMEOUT_MS = prevIdle;
    if (prevTool === undefined) delete process.env.SUPER_AGENT_OPERATOR_TOOL_IDLE_TIMEOUT_MS;
    else process.env.SUPER_AGENT_OPERATOR_TOOL_IDLE_TIMEOUT_MS = prevTool;
  }
}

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
      // Retry until ready.
    }
    if (Date.now() >= deadline) throw new Error(`server did not become ready in time:\n${getLogs()}`);
    await delay(100);
  }
}

test('prompt and MCP tool description match updated same-harness retry guidance', () => {
  assert.ok(
    COMMANDER_CORE_RULES.includes(
      '- 算力分流：派单前查 `list_nodes_and_capabilities`，按实时健康度与余量跨节点、多引擎摊平（按需复用 `pinnedOperators`）。`send_to_operator` 用于原单返工、补测、解冲突，或同 harness 遇限额/单模型异常时传 `modelId` 原地换模型续跑（保住已有 worktree 和会话进度，别白白重派）；新工作直接 `dispatch_operator` 并行。',
    ),
  );
  assert.ok(
    GLOBAL_CHAT_BASE_PROMPT.includes(
      '- 通用派单：派单前查 `list_nodes_and_capabilities`（GUI 或本机环境任务派本机，其余优先远端），用 `dispatch_operator` 派出后简报收尾，严禁用宿主内置子代理替代 Operator；回执后用 `inspect_operator` 验收，按需 `send_to_operator`（支持同 harness 传 `modelId` 原地换模型续跑，保住已有进度）/`stop_operator` 管控。',
    ),
  );
  const tool = getToolsForMcpRole('commander').find((item) => item.name === 'send_to_operator');
  assert.equal(
    tool?.description,
    'Send follow-up instructions or code review feedback to an existing Operator (reusing its worktree and native session). Also supports passing modelId to switch to another enabled model under the same harness and resume in place after quota/429 or single-model failures without losing progress.',
  );
});

test('buildOperatorFailureRecoveryAdvice prefers same-harness model switch when healthy alternative exists', () => {
  const nodes: RouteCandidateNode[] = [
    {
      id: 'node-a',
      enabled: true,
      status: 'online',
      os: 'linux',
      diskFreeGb: 100,
      ramFreeGb: 16,
      cpuPct: 10,
      availableHarnesses: ['antigravity', 'codex'],
    },
  ];
  const harnesses: RouteCandidateHarness[] = [
    {
      id: 'h-agy',
      adapterId: 'antigravity',
      enabled: true,
      boundNodeId: 'node-a',
      models: [
        { id: 'claude-sonnet-5-5-medium', enabled: true, weight: 50 },
        { id: 'gemini-helium-medium', enabled: true, weight: 60 },
        { id: 'disabled-model', enabled: false, weight: 90 },
      ],
    },
    {
      id: 'h-codex',
      adapterId: 'codex',
      enabled: true,
      boundNodeId: 'node-a',
      models: [{ id: 'gpt-5-codex', enabled: true, weight: 95 }],
    },
  ];

  const advice = buildOperatorFailureRecoveryAdvice({
    operatorId: 'op-429',
    nodeId: 'node-a',
    harnessId: 'h-agy',
    modelId: 'claude-sonnet-5-5-medium',
    nodes,
    harnesses,
    activeLoad: {},
    healthTracker: new RouteHealthTracker(),
  });

  assert.equal(advice.mode, 'same_harness_switch');
  assert.equal(advice.recommendedModelId, 'gemini-helium-medium');
  assert.deepEqual(advice.sameHarnessModels, ['gemini-helium-medium']);
  assert.match(advice.hints[0] ?? '', /优先原地换模型续跑/);
  assert.match(
    advice.hints[0] ?? '',
    /send_to_operator\(operatorId: "op-429", modelId: "gemini-helium-medium"/,
  );
  assert.ok(!advice.hints.join('\n').includes('disabled-model'));
  assert.match(advice.hints[1] ?? '', /若需跨引擎\/节点改派.*h-codex · gpt-5-codex/);
  assert.match(advice.guidance, /优先用 send_to_operator 传 modelId 原地换模型续跑/);
});

test('buildOperatorFailureRecoveryAdvice excludes disabled or cooling-down same-harness models and falls back to cross-route', () => {
  const nodes: RouteCandidateNode[] = [
    {
      id: 'node-a',
      enabled: true,
      status: 'online',
      os: 'linux',
      diskFreeGb: 100,
      ramFreeGb: 16,
      cpuPct: 10,
      availableHarnesses: ['antigravity', 'codex'],
    },
  ];
  const harnesses: RouteCandidateHarness[] = [
    {
      id: 'h-agy',
      adapterId: 'antigravity',
      enabled: true,
      boundNodeId: 'node-a',
      models: [
        { id: 'claude-sonnet-5-5-medium', enabled: true, weight: 50 },
        { id: 'gemini-helium-medium', enabled: true, weight: 60 },
        { id: 'disabled-model', enabled: false, weight: 90 },
      ],
    },
    {
      id: 'h-codex',
      adapterId: 'codex',
      enabled: true,
      boundNodeId: 'node-a',
      models: [{ id: 'gpt-5-codex', enabled: true, weight: 70 }],
    },
  ];
  const health = new RouteHealthTracker();
  health.recordFailure('node-a', 'h-agy', 'gemini-helium-medium', 'HTTP 429 quota exceeded');

  const advice = buildOperatorFailureRecoveryAdvice({
    operatorId: 'op-429',
    nodeId: 'node-a',
    harnessId: 'h-agy',
    modelId: 'claude-sonnet-5-5-medium',
    nodes,
    harnesses,
    activeLoad: {},
    healthTracker: health,
  });

  assert.equal(advice.mode, 'cross_route');
  assert.equal(advice.recommendedModelId, null);
  assert.deepEqual(advice.sameHarnessModels, []);
  const joined = [advice.guidance, ...advice.hints].join('\n');
  assert.ok(!joined.includes('gemini-helium-medium'), 'cooling-down model must not be recommended');
  assert.ok(!joined.includes('disabled-model'), 'disabled model must not be recommended');
  assert.match(joined, /- 推荐改派：node-a \/ h-codex · gpt-5-codex/);
});

test('execution error and IDLE_TIMEOUT receipts both recommend same-harness in-place switch when available', async () => {
  await withTinyIdleTimeout(async () => {
    const db = new SuperAgentDb(':memory:');
    db.upsertNode({
      id: 'node-a',
      name: 'node-a',
      status: 'online',
      specs: SPECS,
      metrics: METRICS,
    });
    db.recordNodeHarnessProbe({ nodeId: 'node-a', harnessId: 'antigravity', version: '1.0.0', models: [] });
    db.recordNodeHarnessProbe({ nodeId: 'node-a', harnessId: 'codex', version: '1.0.0', models: [] });
    const agy = db.createHarness({
      adapterId: 'antigravity',
      nodeId: 'node-a',
      name: 'AGY',
      mode: 'cli',
      availability: 'available',
    });
    db.addCustomModel({ harnessId: agy.id, id: 'claude-sonnet-5-5-medium', enabled: true });
    db.addCustomModel({ harnessId: agy.id, id: 'gemini-helium-medium', enabled: true });
    const codex = db.createHarness({
      adapterId: 'codex',
      nodeId: 'node-a',
      name: 'Codex',
      mode: 'cli',
      availability: 'available',
    });
    db.addCustomModel({ harnessId: codex.id, id: 'gpt-5-codex', enabled: true });

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-same-harness-orch-'));
    tempPaths.push(root);
    const orchestrator = new Orchestrator({
      db,
      harnessesRoot: path.join(root, 'harnesses'),
      uploadsDir: path.join(root, 'uploads'),
      worktreesRoot: path.join(root, 'worktrees'),
      apiBaseUrl: 'http://127.0.0.1:1',
      broadcast: () => {},
    });
    stubHarness(orchestrator);

    try {
      const project = await orchestrator.createProject({ name: 'demo', repoPath: makeRepo() });
      const commander = db.getCommanderSession(project.id)!;
      db.updateSession(commander.id, { status: 'running' });

      const opErr = db.createSession({
        projectId: project.id,
        role: 'operator',
        parentSessionId: commander.id,
        title: 'op-429-task',
        nodeId: 'node-a',
        harnessId: agy.id,
        modelId: 'claude-sonnet-5-5-medium',
        branch: project.defaultBranch,
        baseBranch: project.defaultBranch,
        worktreePath: project.repoPath,
        permissionLevel: 'workspace-auto',
        status: 'running',
      });

      await handleHarnessEvent(orchestrator)('antigravity', {
        type: 'error',
        sessionId: opErr.id,
        code: 'API_ERROR',
        message: '429 Too Many Requests: quota exhausted',
      });

      const pendingQueue = (
        orchestrator as unknown as { commanderPendingQueue: Map<string, Array<{ prompt: string }>> }
      ).commanderPendingQueue;
      const errReceipt = pendingQueue.get(commander.id)?.[0]?.prompt ?? '';
      assert.match(errReceipt, /优先原地换模型续跑/);
      assert.match(
        errReceipt,
        new RegExp(`send_to_operator\\(operatorId: "${opErr.id}", modelId: "gemini-helium-medium"`),
      );
      assert.match(errReceipt, /勿轻易重派丢失已有改动/);

      const opTimeout = db.createSession({
        projectId: project.id,
        role: 'operator',
        parentSessionId: commander.id,
        title: 'op-timeout-task',
        nodeId: 'node-a',
        harnessId: agy.id,
        modelId: 'claude-sonnet-5-5-medium',
        branch: project.defaultBranch,
        baseBranch: project.defaultBranch,
        worktreePath: project.repoPath,
        permissionLevel: 'workspace-auto',
        status: 'running',
      });
      (orchestrator as unknown as { watchdog: OperatorWatchdog }).watchdog.arm(opTimeout.id);
      await delay(120);

      const timeoutReceipt = pendingQueue.get(commander.id)?.[1]?.prompt ?? '';
      assert.match(timeoutReceipt, /错误码: IDLE_TIMEOUT/);
      assert.match(timeoutReceipt, /优先原地换模型续跑/);
      assert.match(
        timeoutReceipt,
        new RegExp(`send_to_operator\\(operatorId: "${opTimeout.id}", modelId: "gemini-helium-medium"`),
      );
    } finally {
      orchestrator.dispose();
    }
  });
});

test('send-to-operator resumes a failed Operator in place with new same-harness modelId while preserving providerSessionId and worktreePath', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-failed-op-resume-'));
  tempPaths.push(tempRoot);
  const repoPath = path.join(tempRoot, 'repo');
  const worktreePath = path.join(tempRoot, 'worktree-keep');
  fs.mkdirSync(repoPath, { recursive: true });
  fs.mkdirSync(worktreePath, { recursive: true });
  const dbPath = path.join(tempRoot, 'test.db');
  const operatorId = 'op-failed-resume';
  const nativeSessionId = 'native-session-failed-keep';

  const seedDb = new SuperAgentDb(dbPath);
  let child: ChildProcess | null = null;
  try {
    seedDb.upsertNode({
      id: 'local-test-node',
      name: 'Local Test',
      kind: 'local',
      status: 'online',
      specs: SPECS,
      metrics: METRICS,
    });
    const project = seedDb.createProject({ name: 'failed-resume', repoPath, defaultBranch: 'main' });
    const harness = seedDb.createHarness({
      adapterId: 'antigravity',
      nodeId: 'local-test-node',
      name: 'Antigravity CLI',
      mode: 'cli',
    });
    seedDb.addCustomModel({ harnessId: harness.id, id: 'claude-sonnet-5-5-medium', enabled: true });
    seedDb.addCustomModel({ harnessId: harness.id, id: 'gemini-helium-medium', enabled: true });

    seedDb.createSession({
      id: operatorId,
      projectId: project.id,
      role: 'operator',
      title: 'Failed Operator',
      nodeId: 'local-test-node',
      harnessId: harness.id,
      modelId: 'claude-sonnet-5-5-medium',
      branch: 'main',
      baseBranch: 'main',
      worktreePath,
      permissionLevel: 'workspace-auto',
      status: 'failed',
    });
    seedDb.updateSession(operatorId, {
      providerSessionId: nativeSessionId,
      summary: '执行异常 (API_ERROR): 429 quota exceeded',
    });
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

    const res = await fetch(`${baseUrl}/api/internal/mcp/send-to-operator`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operatorId,
        modelId: 'gemini-helium-medium',
        prompt: '继续完成未尽任务',
      }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.operatorId, operatorId);
    assert.equal(body.modelId, 'gemini-helium-medium');
    assert.equal(body.modelSwitched, true);
    assert.equal(body.previousModelId, 'claude-sonnet-5-5-medium');

    await stopChild(child);
    child = null;

    const verifyDb = new SuperAgentDb(dbPath);
    try {
      const updated = verifyDb.getSession(operatorId)!;
      assert.equal(updated.modelId, 'gemini-helium-medium');
      assert.equal(updated.providerSessionId, nativeSessionId, 'providerSessionId must be preserved');
      assert.equal(updated.worktreePath, worktreePath, 'worktreePath must be preserved');
      const events = verifyDb.listSessionEvents(operatorId);
      const switches = events.filter((ev) => ev.type === 'model_switched');
      assert.equal(switches.length, 1);
      assert.deepEqual(switches[0].payload, {
        from: 'claude-sonnet-5-5-medium',
        to: 'gemini-helium-medium',
        source: 'commander',
      });
      const dispatches = events.filter((ev) => ev.type === 'commander_dispatch');
      assert.equal(dispatches.length, 1);
      assert.equal((dispatches[0].payload as { text?: string }).text, '继续完成未尽任务');
    } finally {
      verifyDb.close();
    }
  } finally {
    if (child) await stopChild(child);
  }
});
