import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { NodeMetrics, NodeSpecs } from '@super-agent/protocol';
import { SuperAgentDb } from '../src/db.ts';
import {
  DEFAULT_CONSECUTIVE_FAIL_THRESHOLD,
  DEFAULT_LONG_RUN_ALERT_MS,
  DEFAULT_OPERATOR_TOOL_IDLE_TIMEOUT_MS,
  DEFAULT_TOOL_LOOP_CALLS,
  DEFAULT_TOOL_LOOP_HARD_CALLS,
  OperatorWatchdog,
  type WatchdogAnomalyInfo,
  type WatchdogTimeoutInfo,
} from '../src/operator-watchdog.ts';
import { Orchestrator } from '../src/orchestrator.ts';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('uses relaxed default anomaly thresholds', () => {
  assert.equal(DEFAULT_LONG_RUN_ALERT_MS, 0);
  assert.equal(DEFAULT_TOOL_LOOP_CALLS, 0);
  assert.equal(DEFAULT_TOOL_LOOP_HARD_CALLS, 0);
  assert.equal(DEFAULT_CONSECUTIVE_FAIL_THRESHOLD, 6);
});

test('default tool-tier idle timeout matches the 5 minute model tier', () => {
  assert.equal(DEFAULT_OPERATOR_TOOL_IDLE_TIMEOUT_MS, 300_000);
});

test('default watchdog stays quiet on tool volume and flags 6 consecutive failures', () => {
  const anomalies: WatchdogAnomalyInfo[] = [];
  const wd = new OperatorWatchdog({
    idleTimeoutMs: 0,
    toolIdleTimeoutMs: 0,
    onTimeout: () => {},
    onAnomaly: (info) => anomalies.push(info),
  });
  wd.arm('s1');
  for (let i = 0; i < 120; i += 1) {
    wd.touch('s1', 'tool_call');
    wd.touch('s1', 'tool_result', { isError: false });
  }
  assert.equal(anomalies.length, 0, 'no mid-run tool_loop noise by default');
  for (let i = 0; i < 5; i += 1) {
    wd.touch('s1', 'tool_call');
    wd.touch('s1', 'tool_result', { isError: true });
  }
  assert.equal(anomalies.length, 0, '5 consecutive failures stay below the default threshold');
  wd.touch('s1', 'tool_call');
  wd.touch('s1', 'tool_result', { isError: true });
  assert.equal(anomalies.length, 1);
  assert.equal(anomalies[0].kind, 'consecutive_tool_failures');
  assert.equal(anomalies[0].consecutiveFailures, 6);
  wd.dispose();
});

function makeRepo(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sa-watchdog-repo-'));
}

/* ==================== Layer 1: startup recovery ==================== */

test('recoverStaleRunningSessions fails running Operators and idles running Commanders', () => {
  const db = new SuperAgentDb(':memory:');
  const project = db.createProject({ name: 'p', repoPath: makeRepo() });

  const base = {
    projectId: project.id,
    nodeId: 'node-a',
    harnessId: 'h',
    modelId: 'm',
    branch: 'b',
    baseBranch: 'main',
    permissionLevel: 'workspace-auto' as const,
  };

  const runningOp = db.createSession({
    ...base,
    role: 'operator',
    title: 'op-running',
    status: 'running',
  });
  const runningCmd = db.createSession({
    ...base,
    role: 'commander',
    title: 'cmd-running',
    status: 'running',
  });
  const doneOp = db.createSession({ ...base, role: 'operator', title: 'op-done', status: 'done' });
  const idleOp = db.createSession({ ...base, role: 'operator', title: 'op-idle', status: 'idle' });
  const failedOp = db.createSession({ ...base, role: 'operator', title: 'op-failed', status: 'failed' });

  const result = db.recoverStaleRunningSessions();
  assert.deepEqual(result.operators, [runningOp.id]);
  assert.deepEqual(result.commanders, [runningCmd.id]);

  // Running Operator → failed + a clear interruption timeline message.
  // (SessionStatus has no `'error'` member; `'failed'` is the error-like state.)
  const opAfter = db.getSession(runningOp.id)!;
  assert.equal(opAfter.status, 'failed');
  const errorEvents = db.listSessionEvents(runningOp.id).filter((e) => e.type === 'error');
  assert.equal(errorEvents.length, 1, 'exactly one interruption event is written');
  assert.equal(errorEvents[0].payload.code, 'CONTROL_PLANE_RESTART');
  assert.match(
    String(errorEvents[0].payload.message),
    /控制面重启，本轮执行已中断；可重新派发或继续发送指令。/,
  );

  // Running Commander → idle (input box usable again).
  assert.equal(db.getSession(runningCmd.id)!.status, 'idle');

  // Non-running sessions are left untouched.
  assert.equal(db.getSession(doneOp.id)!.status, 'done');
  assert.equal(db.getSession(idleOp.id)!.status, 'idle');
  assert.equal(db.getSession(failedOp.id)!.status, 'failed');

  // Idempotent: nothing left to recover on a second pass.
  assert.deepEqual(db.recoverStaleRunningSessions(), { operators: [], commanders: [] });
});

/* ==================== Layer 2: idle watchdog ==================== */

test('watchdog fires the model-tier idle timeout exactly once', async () => {
  const calls: WatchdogTimeoutInfo[] = [];
  const wd = new OperatorWatchdog({
    idleTimeoutMs: 40,
    toolIdleTimeoutMs: 120,
    onTimeout: (info) => calls.push(info),
  });
  wd.arm('s1');
  await delay(160);
  assert.equal(calls.length, 1, 'must fire exactly once');
  assert.equal(calls[0].sessionId, 's1');
  assert.equal(calls[0].phase, 'model');
  assert.equal(calls[0].openTools, 0);
  assert.equal(calls[0].idleMs, 40);
  wd.dispose();
});

test('streaming events reset the timer and suppress a false timeout', async () => {
  const calls: WatchdogTimeoutInfo[] = [];
  const wd = new OperatorWatchdog({
    idleTimeoutMs: 60,
    toolIdleTimeoutMs: 200,
    onTimeout: (info) => calls.push(info),
  });
  wd.arm('s1');
  for (let i = 0; i < 8; i += 1) {
    await delay(20);
    wd.touch('s1', 'assistant_delta');
  }
  assert.equal(calls.length, 0, 'continuous streaming must not time out');
  await delay(160);
  assert.equal(calls.length, 1, 'fires after streaming genuinely stops');
  assert.equal(calls[0].phase, 'model');
  wd.dispose();
});

test('an open tool call switches to the longer tool timeout, then back to idle', async () => {
  const calls: WatchdogTimeoutInfo[] = [];
  const wd = new OperatorWatchdog({
    idleTimeoutMs: 40,
    toolIdleTimeoutMs: 120,
    onTimeout: (info) => calls.push(info),
  });
  wd.arm('s1');
  wd.touch('s1', 'tool_call');
  await delay(80); // > idle (40) but < tool (120): must NOT fire
  assert.equal(calls.length, 0, 'tool tier must ignore the short model timeout');

  wd.touch('s1', 'tool_result'); // back to zero open tools → idle tier
  await delay(90); // > idle (40)
  assert.equal(calls.length, 1);
  assert.equal(calls[0].phase, 'model');
  assert.equal(calls[0].openTools, 0);
  wd.dispose();
});

test('a tool that exceeds the tool timeout fires with phase=tool', async () => {
  const calls: WatchdogTimeoutInfo[] = [];
  const wd = new OperatorWatchdog({
    idleTimeoutMs: 40,
    toolIdleTimeoutMs: 80,
    onTimeout: (info) => calls.push(info),
  });
  wd.arm('s1');
  wd.touch('s1', 'tool_call');
  await delay(160);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].phase, 'tool');
  assert.equal(calls[0].openTools, 1);
  assert.equal(calls[0].idleMs, 80);
  wd.dispose();
});

test('disarm and dispose prevent any timeout', async () => {
  const calls: WatchdogTimeoutInfo[] = [];
  const wd = new OperatorWatchdog({
    idleTimeoutMs: 40,
    toolIdleTimeoutMs: 120,
    onTimeout: (info) => calls.push(info),
  });
  wd.arm('a');
  wd.arm('b');
  wd.disarm('a');
  assert.equal(calls.length, 0);
  wd.dispose();
  await delay(140);
  assert.equal(calls.length, 0);
});

test('non-positive timeouts disable that tier', async () => {
  const calls: WatchdogTimeoutInfo[] = [];
  const wd = new OperatorWatchdog({
    idleTimeoutMs: 0,
    toolIdleTimeoutMs: 0,
    onTimeout: (info) => calls.push(info),
  });
  wd.arm('s1');
  await delay(80);
  assert.equal(calls.length, 0);
  wd.dispose();
});

/* ============ Layer 2 (orchestrator integration): late-terminal race ============ */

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

function handleHarnessEvent(orchestrator: Orchestrator) {
  return (
    orchestrator as unknown as {
      handleHarnessEvent: (harnessId: string, event: unknown) => Promise<void>;
    }
  ).handleHarnessEvent.bind(orchestrator);
}

function stubHarness(orchestrator: Orchestrator): void {
  const internal = orchestrator as unknown as {
    harnessManager: { runTurn: () => string; cancelSession: () => void };
  };
  internal.harnessManager.runTurn = () => 'stub_req';
  internal.harnessManager.cancelSession = () => {};
}

const IDLE_ENV = 'SUPER_AGENT_OPERATOR_IDLE_TIMEOUT_MS';
const TOOL_ENV = 'SUPER_AGENT_OPERATOR_TOOL_IDLE_TIMEOUT_MS';

/** Run `fn` with a tiny model-tier idle timeout so the watchdog fires fast. */
async function withTinyIdleTimeout<T>(fn: () => Promise<T>): Promise<T> {
  const prevIdle = process.env[IDLE_ENV];
  const prevTool = process.env[TOOL_ENV];
  process.env[IDLE_ENV] = '40';
  process.env[TOOL_ENV] = '5000';
  try {
    return await fn();
  } finally {
    if (prevIdle === undefined) delete process.env[IDLE_ENV];
    else process.env[IDLE_ENV] = prevIdle;
    if (prevTool === undefined) delete process.env[TOOL_ENV];
    else process.env[TOOL_ENV] = prevTool;
  }
}

interface TimedOutScenario {
  db: SuperAgentDb;
  orchestrator: Orchestrator;
  commanderId: string;
  operatorId: string;
  pendingQueueSize: () => number;
  errorEvents: () => number;
  assistantEvents: () => number;
}

/**
 * Build an Orchestrator whose watchdog uses a 40ms model-tier timeout, arm it
 * for one Commander-owned Operator turn, then wait until the timeout fires.
 * The Commander is kept `running` so the wakeup receipt is queued synchronously.
 */
async function scenarioAfterIdleTimeout(): Promise<TimedOutScenario> {
  const db = new SuperAgentDb(':memory:');
  db.upsertNode({ id: 'node-a', name: 'node-a', status: 'online', specs: SPECS, metrics: METRICS });
  const harness = db.createHarness({ adapterId: 'claude-code', nodeId: 'node-a', name: 'Claude' });
  db.addCustomModel({ harnessId: harness.id, id: 'claude-sonnet-4-6', enabled: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-wd-int-'));
  const orchestrator = new Orchestrator({
    db,
    harnessesRoot: path.join(root, 'harnesses'),
    uploadsDir: path.join(root, 'uploads'),
    worktreesRoot: path.join(root, 'worktrees'),
    apiBaseUrl: 'http://127.0.0.1:1',
    broadcast: () => {},
  });
  stubHarness(orchestrator);
  const project = await orchestrator.createProject({ name: 'demo', repoPath: makeRepo() });
  const commander = db.getCommanderSession(project.id)!;
  db.updateSession(commander.id, { status: 'running' });

  const operator = db.createSession({
    projectId: project.id,
    role: 'operator',
    parentSessionId: commander.id,
    title: 'owned-op',
    nodeId: 'node-a',
    harnessId: harness.id,
    modelId: 'claude-sonnet-4-6',
    branch: project.defaultBranch,
    baseBranch: project.defaultBranch,
    worktreePath: project.repoPath,
    permissionLevel: 'workspace-auto',
    status: 'running',
  });

  (orchestrator as unknown as { watchdog: OperatorWatchdog }).watchdog.arm(operator.id);
  await delay(120); // 40ms idle timeout + generous scheduling margin

  const pendingQueue = (
    orchestrator as unknown as { commanderPendingQueue: Map<string, string[]> }
  ).commanderPendingQueue;

  return {
    db,
    orchestrator,
    commanderId: commander.id,
    operatorId: operator.id,
    pendingQueueSize: () => pendingQueue.get(commander.id)?.length ?? 0,
    errorEvents: () => db.listSessionEvents(operator.id).filter((e) => e.type === 'error').length,
    assistantEvents: () =>
      db.listSessionEvents(operator.id).filter((e) => e.type === 'assistant_msg').length,
  };
}

test('a late CANCELLED after an idle timeout does not overwrite failed', async () => {
  await withTinyIdleTimeout(async () => {
    const s = await scenarioAfterIdleTimeout();
    try {
      // Baseline: the watchdog already failed the Operator and woke the Commander once.
      assert.equal(s.db.getSession(s.operatorId)!.status, 'failed');
      assert.equal(s.errorEvents(), 1);
      const ev = s.db.listSessionEvents(s.operatorId).find((e) => e.type === 'error')!;
      assert.equal(ev.payload.code, 'IDLE_TIMEOUT');
      assert.equal(s.pendingQueueSize(), 1, 'timeout wakes the Commander exactly once');

      await handleHarnessEvent(s.orchestrator)('claude-code', {
        type: 'error',
        sessionId: s.operatorId,
        code: 'CANCELLED',
        message: '已取消',
      });

      assert.equal(
        s.db.getSession(s.operatorId)!.status,
        'failed',
        'late CANCELLED must not reset the session to idle',
      );
      assert.equal(s.errorEvents(), 1, 'late CANCELLED must not write a duplicate error event');
      assert.equal(s.pendingQueueSize(), 1, 'late CANCELLED must not re-wake the Commander');
    } finally {
      s.orchestrator.dispose();
    }
  });
});

test('a late turn_completed after an idle timeout does not fake a completion', async () => {
  await withTinyIdleTimeout(async () => {
    const s = await scenarioAfterIdleTimeout();
    try {
      assert.equal(s.db.getSession(s.operatorId)!.status, 'failed');
      assert.equal(s.assistantEvents(), 0);
      assert.equal(s.pendingQueueSize(), 1);

      await handleHarnessEvent(s.orchestrator)('claude-code', {
        type: 'turn_completed',
        sessionId: s.operatorId,
        providerSessionId: 'ps_late',
        text: 'done',
        summary: '任务完成',
        usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, costUsd: null },
      });

      assert.equal(
        s.db.getSession(s.operatorId)!.status,
        'failed',
        'late turn_completed must not flip failed → done',
      );
      assert.equal(
        s.assistantEvents(),
        0,
        'late turn_completed must not append a completion message',
      );
      assert.equal(
        s.pendingQueueSize(),
        1,
        'late turn_completed must not send a duplicate completion receipt',
      );
    } finally {
      s.orchestrator.dispose();
    }
  });
});

/* ==================== Layer 3: anomaly detection (onAnomaly) ==================== */

test('consecutive tool failures raise consecutive_tool_failures once, success resets the streak', () => {
  const anomalies: WatchdogAnomalyInfo[] = [];
  const wd = new OperatorWatchdog({
    idleTimeoutMs: 0,
    toolIdleTimeoutMs: 0,
    consecutiveFailThreshold: 4,
    toolLoopCalls: 0,
    toolLoopHardCalls: 0,
    longRunAlertMs: 0,
    onTimeout: () => {},
    onAnomaly: (info) => anomalies.push(info),
  });
  wd.arm('s1');
  for (let i = 0; i < 3; i += 1) {
    wd.touch('s1', 'tool_call');
    wd.touch('s1', 'tool_result', { isError: true });
  }
  assert.equal(anomalies.length, 0, '3 failures are below the threshold of 4');

  wd.touch('s1', 'tool_call');
  wd.touch('s1', 'tool_result', { isError: true });
  assert.equal(anomalies.length, 1);
  assert.equal(anomalies[0].kind, 'consecutive_tool_failures');
  assert.equal(anomalies[0].consecutiveFailures, 4);
  assert.equal(anomalies[0].failedToolCalls, 4);
  assert.equal(anomalies[0].toolCalls, 4);

  // Dedup: a 5th failure must not re-raise the same kind in the same turn.
  wd.touch('s1', 'tool_call');
  wd.touch('s1', 'tool_result', { isError: true });
  assert.equal(anomalies.length, 1, 'each kind fires at most once per turn');

  // A success resets the streak, so the next turn of failures re-arms nothing.
  wd.touch('s1', 'tool_call');
  wd.touch('s1', 'tool_result', { isError: false });
  wd.touch('s1', 'tool_call');
  wd.touch('s1', 'tool_result', { isError: true });
  assert.equal(anomalies.length, 1, 'still deduped within the same arm');
  wd.disarm('s1');

  // Fresh arm: consecutiveFailures restarted from 0, fires again after 4.
  wd.arm('s1');
  for (let i = 0; i < 4; i += 1) {
    wd.touch('s1', 'tool_call');
    wd.touch('s1', 'tool_result', { isError: true });
  }
  assert.equal(anomalies.length, 2, 'a re-armed turn can raise the anomaly again');
  assert.equal(anomalies[1].consecutiveFailures, 4);
  wd.dispose();
});

test('tool_loop fires once at the soft threshold and once at the hard cap', () => {
  const anomalies: WatchdogAnomalyInfo[] = [];
  const wd = new OperatorWatchdog({
    idleTimeoutMs: 0,
    toolIdleTimeoutMs: 0,
    consecutiveFailThreshold: 4,
    toolLoopCalls: 5,
    toolLoopHardCalls: 10,
    longRunAlertMs: 0,
    onTimeout: () => {},
    onAnomaly: (info) => anomalies.push(info),
  });
  wd.arm('s1');
  // 5 complete calls with 4 failures; the success interrupts the streak,
  // so only tool_loop may fire, never consecutive_tool_failures.
  wd.touch('s1', 'tool_call');
  wd.touch('s1', 'tool_result', { isError: true });
  wd.touch('s1', 'tool_call');
  wd.touch('s1', 'tool_result', { isError: true });
  wd.touch('s1', 'tool_call');
  wd.touch('s1', 'tool_result', { isError: false });
  wd.touch('s1', 'tool_call');
  wd.touch('s1', 'tool_result', { isError: true });
  wd.touch('s1', 'tool_call'); // 5th call
  wd.touch('s1', 'tool_result', { isError: true });
  assert.equal(anomalies.length, 1, 'no consecutive_tool_failures (streak never hit 4)');
  assert.equal(anomalies[0].kind, 'tool_loop');
  assert.equal(anomalies[0].toolCalls, 5);
  assert.equal(anomalies[0].failedToolCalls, 4);

  // Soft rule is deduped; keep going until the hard cap of 10 calls.
  for (let i = 0; i < 4; i += 1) {
    wd.touch('s1', 'tool_result', { isError: i >= 2 });
    wd.touch('s1', 'tool_call');
  }
  assert.equal(anomalies.length, 1, 'tool_loop deduped at 9 calls');
  wd.touch('s1', 'tool_call'); // 10th call → hard cap
  assert.equal(anomalies.length, 2);
  assert.equal(anomalies[1].kind, 'tool_loop');
  assert.equal(anomalies[1].toolCalls, 10);
  assert.equal(anomalies[1].failedToolCalls, 6);
  wd.dispose();
});

test('long_running fires after longRunAlertMs and is cleared by disarm', async () => {
  const anomalies: WatchdogAnomalyInfo[] = [];
  const wd = new OperatorWatchdog({
    idleTimeoutMs: 0,
    toolIdleTimeoutMs: 0,
    consecutiveFailThreshold: 0,
    toolLoopCalls: 0,
    toolLoopHardCalls: 0,
    longRunAlertMs: 40,
    onTimeout: () => {},
    onAnomaly: (info) => anomalies.push(info),
  });
  wd.arm('s1');
  await delay(90);
  assert.equal(anomalies.length, 1);
  assert.equal(anomalies[0].kind, 'long_running');
  assert.equal(anomalies[0].sessionId, 's1');
  assert.ok(anomalies[0].elapsedMs >= 35, 'elapsedMs reflects the wall clock');

  // Dedup within the same turn even if the timer path somehow re-enters.
  await delay(60);
  assert.equal(anomalies.length, 1, 'long_running deduped within one arm');
  wd.dispose();

  // disarm before the alert must prevent any anomaly.
  const anomalies2: WatchdogAnomalyInfo[] = [];
  const wd2 = new OperatorWatchdog({
    idleTimeoutMs: 0,
    toolIdleTimeoutMs: 0,
    consecutiveFailThreshold: 0,
    toolLoopCalls: 0,
    toolLoopHardCalls: 0,
    longRunAlertMs: 40,
    onTimeout: () => {},
    onAnomaly: (info) => anomalies2.push(info),
  });
  wd2.arm('s2');
  wd2.disarm('s2');
  await delay(90);
  assert.equal(anomalies2.length, 0, 'disarm must cancel the long-run alert');
  wd2.dispose();
});

test('a throwing onAnomaly must not break the idle watchdog', async () => {
  const timeouts: WatchdogTimeoutInfo[] = [];
  const anomalies: WatchdogAnomalyInfo[] = [];
  const wd = new OperatorWatchdog({
    idleTimeoutMs: 40,
    toolIdleTimeoutMs: 400,
    consecutiveFailThreshold: 1,
    toolLoopCalls: 0,
    toolLoopHardCalls: 0,
    longRunAlertMs: 0,
    onTimeout: (info) => timeouts.push(info),
    onAnomaly: () => {
      anomalies.push({
        sessionId: 'x',
        kind: 'consecutive_tool_failures',
        elapsedMs: 0,
        toolCalls: 0,
        failedToolCalls: 0,
        consecutiveFailures: 0,
        detail: 'throwing consumer',
      });
      throw new Error('consumer exploded');
    },
  });
  wd.arm('s1');
  wd.touch('s1', 'tool_call');
  wd.touch('s1', 'tool_result', { isError: true }); // anomaly fires + throws
  assert.equal(anomalies.length, 1, 'the anomaly callback was invoked');

  // A later streaming event must still refresh the timer without crashing.
  wd.touch('s1', 'tool_result', { isError: false });
  await delay(20);
  wd.touch('s1', 'assistant_delta');
  await delay(90); // > idle (40): the idle watchdog must still fire.
  assert.equal(timeouts.length, 1);
  assert.equal(timeouts[0].sessionId, 's1');
  assert.equal(timeouts[0].phase, 'model');
  wd.dispose();
});

test('re-arming resets every counter and the dedup set for a fresh turn', async () => {
  const anomalies: WatchdogAnomalyInfo[] = [];
  let anomalyCount = 0;
  const wd = new OperatorWatchdog({
    idleTimeoutMs: 0,
    toolIdleTimeoutMs: 0,
    consecutiveFailThreshold: 2,
    toolLoopCalls: 3,
    toolLoopHardCalls: 4,
    longRunAlertMs: 40,
    onTimeout: () => {},
    onAnomaly: () => {
      anomalyCount += 1;
    },
  });
  wd.arm('s1');
  // Drive both loop kinds + consecutive failures + long run in turn #1.
  wd.touch('s1', 'tool_call'); // 1
  wd.touch('s1', 'tool_result', { isError: true });
  wd.touch('s1', 'tool_call'); // 2 → soft loop (3 calls, ≥2 failures)
  wd.touch('s1', 'tool_result', { isError: true }); // 2 consecutive failures too
  wd.touch('s1', 'tool_call'); // 3
  wd.touch('s1', 'tool_call'); // 4 → hard cap
  assert.ok(anomalyCount >= 2, `turn 1 raised multiple anomalies (${anomalyCount})`);
  await delay(70); // long-running alert fires as well
  const turn1Count = anomalyCount;
  assert.ok(turn1Count >= 3, `long_running fired too (${turn1Count})`);

  // Re-arm: everything must reset; nothing fires from stale state.
  wd.arm('s1');
  wd.touch('s1', 'tool_call');
  wd.touch('s1', 'tool_result', { isError: true });
  assert.equal(anomalyCount, turn1Count, 'no stale anomaly re-fires after re-arm');

  // But fresh limits are enforced again within the new turn.
  wd.touch('s1', 'tool_call');
  wd.touch('s1', 'tool_result', { isError: true });
  assert.equal(anomalyCount, turn1Count + 1, 'consecutive_tool_failures re-armed');
  wd.touch('s1', 'tool_call');
  wd.touch('s1', 'tool_result', { isError: true });
  assert.equal(anomalyCount, turn1Count + 2, 'tool_loop re-armed');
  wd.dispose();
});
