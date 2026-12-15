// Standalone tests for the zero-dependency Antigravity adapter.
//
// Run with: node --test harnesses/antigravity/adapter.test.mjs
//
// These tests drive the adapter over its stdio NDJSON protocol using a fake
// `agy` CLI script, and cover probe, missing-CLI handling, streaming turn
// parsing, and cancellation.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const adapterPath = path.join(__dirname, 'adapter.mjs');
const IS_WIN = process.platform === 'win32';

const FAKE_CLI_SOURCE = `
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

if (args.includes('--version')) {
  process.stdout.write('agy 9.9.9\\n');
  process.exit(0);
}

if (args.includes('models')) {
  process.stdout.write('Fetching models...\\n');
  process.stdout.write('gemini-2.5-pro\\tGemini 2.5 Pro\\n');
  process.stdout.write('gemini-2.5-flash\\tGemini 2.5 Flash\\n');
  process.exit(0);
}

if (args.includes('-p')) {
  if (args[0] !== '-p') {
    process.stderr.write(\`Error: unexpected argument "\${args[0]}".\\n\`);
    process.exit(2);
  }

  // Count \`-p\` invocations so retry tests can assert how many times the CLI
  // actually ran.
  const counterPath = path.join(import.meta.dirname, 'invocations.txt');
  let count = 0;
  try {
    count = fs.readFileSync(counterPath, 'utf8').split('\\n').filter(Boolean).length;
  } catch {
    // first invocation
  }
  fs.appendFileSync(counterPath, \`\${count + 1}\\n\`);

  // Record the full argv of each turn so tests can assert flag pass-through
  // (e.g. \`--effort\` for cmd.reasoningEffort).
  fs.writeFileSync(path.join(import.meta.dirname, 'last_args.json'), JSON.stringify(args));

  // Transient-404 simulation modes (driven via FAKE_AGY_404):
  //   once         - first invocation fails with NOT_FOUND 404, then succeeds
  //   always       - every invocation fails with NOT_FOUND 404
  //   after_output - streams a text delta first, then fails with 404
  const emitNotFound = () => {
    emit({
      event: 'result',
      result: {
        status: 'ERROR',
        error: '[CLI_ERROR] NOT_FOUND (code 404): Requested entity was not found.',
        conversation_id: 'conv_404',
      },
    });
    process.exit(0);
  };

  const mode404 = process.env.FAKE_AGY_404 || '';
  if (mode404 === 'always' || (mode404 === 'once' && count === 0)) emitNotFound();

  if (mode404 === 'after_output') {
    emit({
      event: 'step_update',
      step_update: {
        step_type: 'agent_response',
        state: 'DONE',
        text_delta: 'partial answer',
        conversation_id: 'conv_123',
      },
    });
    emitNotFound();
  }

  emit({
    event: 'step_update',
    step_update: {
      step_type: 'agent_response',
      state: 'DONE',
      text_delta: '你好',
      conversation_id: 'conv_123',
    },
  });
  emit({
    event: 'step_update',
    step_update: {
      step_type: 'tool',
      state: 'DONE',
      step_index: 2,
      tool_name: 'run_command',
      tool_info: { parameters: { CommandLine: 'echo hi' }, output: 'hi' },
      conversation_id: 'conv_123',
    },
  });
  if (process.env.FAKE_AGY_MODE === 'hang') {
    setInterval(() => {}, 1000);
  } else {
    let usage = { input_tokens: 10, output_tokens: 5 };
    if (process.env.FAKE_AGY_USAGE) {
      try {
        const parsed = JSON.parse(process.env.FAKE_AGY_USAGE);
        usage = Array.isArray(parsed) ? parsed[Math.min(count, parsed.length - 1)] : parsed;
      } catch {
        // keep default
      }
    }
    emit({
      event: 'result',
      result: {
        status: 'SUCCESS',
        conversation_id: 'conv_123',
        usage,
      },
    });
    process.exit(0);
  }
}
`;

function createFakeCli() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-fake-'));
  const scriptName = 'fake-agy.mjs';
  fs.writeFileSync(path.join(dir, scriptName), FAKE_CLI_SOURCE, 'utf8');

  if (IS_WIN) {
    // `.mjs` cannot be executed directly on Windows; expose a `.cmd` shim (the
    // same layout npm uses) that re-launches the script under node.
    const shim = [
      '@echo off',
      'SETLOCAL',
      `"${process.execPath}"  "%~dp0${scriptName}" %*`,
      '',
    ].join('\r\n');
    const bin = path.join(dir, 'agy.cmd');
    fs.writeFileSync(bin, shim, 'utf8');
    return { dir, bin };
  }

  const bin = path.join(dir, 'agy.sh');
  fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${path.join(dir, scriptName)}" "$@"\n`, {
    mode: 0o755,
  });
  return { dir, bin };
}

function startAdapter(extraEnv = {}) {
  const child = spawn(process.execPath, [adapterPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ...extraEnv },
  });

  const events = [];
  const waiters = [];
  let stderr = '';

  const rl = readline.createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let ev;
    try {
      ev = JSON.parse(trimmed);
    } catch {
      return;
    }
    events.push(ev);
    for (const waiter of [...waiters]) {
      if (waiter.pred(ev)) {
        const idx = waiters.indexOf(waiter);
        if (idx >= 0) waiters.splice(idx, 1);
        clearTimeout(waiter.timer);
        waiter.resolve(ev);
      }
    }
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });

  const exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)));

  function waitFor(pred, timeoutMs = 5000) {
    const found = events.find(pred);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const waiter = { pred, resolve };
      waiter.timer = setTimeout(() => {
        const idx = waiters.indexOf(waiter);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(new Error(`timeout waiting for event; stderr=${stderr}`));
      }, timeoutMs);
      waiters.push(waiter);
    });
  }

  function send(obj) {
    child.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  async function close() {
    try {
      child.stdin.end();
    } catch {
      // ignore
    }
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 3000))]);
    try {
      rl.close();
    } catch {
      // ignore
    }
    try {
      child.kill('SIGKILL');
    } catch {
      // ignore
    }
  }

  return { child, events, send, waitFor, close, getStderr: () => stderr };
}

/** How many times the fake CLI actually ran a `-p` turn. */
function readInvocationCount(fake) {
  try {
    return fs.readFileSync(path.join(fake.dir, 'invocations.txt'), 'utf8').split('\n').filter(Boolean).length;
  } catch {
    return 0;
  }
}

/** The argv of the fake CLI's most recent `-p` turn (or null). */
function readLastArgs(fake) {
  try {
    return JSON.parse(fs.readFileSync(path.join(fake.dir, 'last_args.json'), 'utf8'));
  } catch {
    return null;
  }
}

/** Run a turn with `cmd.reasoningEffort` set and wait for completion. */
async function runEffortTurn(adapter, fake, sessionId, reasoningEffort) {
  const cmd = {
    type: 'run_turn',
    reqId: `t-${sessionId}`,
    sessionId,
    model: 'gemini-2.5-pro',
    cwd: fake.dir,
    permissionLevel: 'workspace-auto',
    provider: { mode: 'cli', cliPath: fake.bin },
    prompt: 'hi',
  };
  if (reasoningEffort !== undefined) cmd.reasoningEffort = reasoningEffort;
  adapter.send(cmd);
  await adapter.waitFor((e) => e.type === 'turn_completed' && e.sessionId === sessionId);
  return readLastArgs(fake);
}

/** Poll the adapter's stderr until it contains `substr`. */
function waitForStderr(adapter, substr, timeoutMs = 5000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const poll = () => {
      if (adapter.getStderr().includes(substr)) {
        resolve();
        return;
      }
      if (Date.now() - started > timeoutMs) {
        reject(new Error(`timeout waiting for stderr "${substr}"; got: ${adapter.getStderr()}`));
        return;
      }
      setTimeout(poll, 25);
    };
    poll();
  });
}

test('probe reports CLI ok and parses detected models', async () => {
  const fake = createFakeCli();
  const adapter = startAdapter();
  try {
    adapter.send({ type: 'probe', reqId: 'p1', provider: { mode: 'cli', cliPath: fake.bin } });
    const res = await adapter.waitFor((e) => e.type === 'probe_result' && e.reqId === 'p1');
    assert.equal(res.cliStatus.ok, true);
    assert.equal(res.version, 'agy 9.9.9');
    assert.equal(res.features.resume, true);
    assert.equal(res.features.mcp, true);
    assert.deepEqual(
      res.models.map((m) => m.id),
      ['gemini-2.5-pro', 'gemini-2.5-flash'],
    );
  } finally {
    await adapter.close();
  }
});

test('probe reports a friendly error when the CLI is missing', async () => {
  const adapter = startAdapter();
  try {
    const missing = path.join(os.tmpdir(), `missing-agy-${Date.now()}`);
    adapter.send({ type: 'probe', reqId: 'p2', provider: { mode: 'cli', cliPath: missing } });
    const res = await adapter.waitFor((e) => e.type === 'probe_result' && e.reqId === 'p2');
    assert.equal(res.cliStatus.ok, false);
    assert.match(res.cliStatus.message, /未找到本机 agy CLI/);
    assert.deepEqual(res.models, []);
  } finally {
    await adapter.close();
  }
});

test('probe in sdk mode reports the SDK as unavailable in Node', async () => {
  const adapter = startAdapter();
  try {
    adapter.send({ type: 'probe', reqId: 'p3', provider: { mode: 'sdk' } });
    const res = await adapter.waitFor((e) => e.type === 'probe_result' && e.reqId === 'p3');
    assert.equal(res.cliStatus.ok, false);
    assert.equal(res.version, '0.1.0');
    assert.equal(res.features.resume, false);
    assert.equal(res.models.length, 2);
  } finally {
    await adapter.close();
  }
});

test('run_turn streams deltas, tool events, and completes', async () => {
  const fake = createFakeCli();
  const adapter = startAdapter();
  try {
    adapter.send({
      type: 'run_turn',
      reqId: 't1',
      sessionId: 's1',
      model: 'gemini-2.5-pro',
      cwd: fake.dir,
      permissionLevel: 'workspace-auto',
      provider: { mode: 'cli', cliPath: fake.bin },
      prompt: 'hi',
    });

    const delta = await adapter.waitFor((e) => e.type === 'assistant_delta' && e.sessionId === 's1');
    assert.equal(delta.text, '你好');

    const call = await adapter.waitFor((e) => e.type === 'tool_call' && e.sessionId === 's1');
    assert.equal(call.callId, 'agy_step_2');
    assert.equal(call.tool, 'run_command');
    assert.equal(call.input, 'echo hi');

    const toolResult = await adapter.waitFor((e) => e.type === 'tool_result' && e.sessionId === 's1');
    assert.equal(toolResult.output, 'hi');
    assert.equal(toolResult.isError, false);

    const done = await adapter.waitFor((e) => e.type === 'turn_completed' && e.sessionId === 's1');
    assert.equal(done.providerSessionId, 'conv_123');
    assert.equal(done.text, '你好');
    assert.equal(done.usage.inputTokens, 10);
    assert.equal(done.usage.outputTokens, 5);
  } finally {
    await adapter.close();
  }
});

test('resumed conversation reports only the per-turn usage delta', async () => {
  const fake = createFakeCli();
  const adapter = startAdapter({
    FAKE_AGY_USAGE: JSON.stringify([
      { input_tokens: 10, output_tokens: 5, cache_read_tokens: 100 },
      { input_tokens: 25, output_tokens: 9, cache_read_tokens: 180 },
    ]),
  });
  try {
    const base = {
      model: 'gemini-2.5-pro',
      cwd: fake.dir,
      permissionLevel: 'workspace-auto',
      provider: { mode: 'cli', cliPath: fake.bin },
      prompt: 'hi',
    };
    adapter.send({ type: 'run_turn', reqId: 'u1', sessionId: 'su1', ...base });
    const first = await adapter.waitFor((e) => e.type === 'turn_completed' && e.sessionId === 'su1');
    assert.deepEqual(first.usage, { inputTokens: 10, outputTokens: 5, cacheReadTokens: 100, costUsd: null });

    adapter.send({
      type: 'run_turn',
      reqId: 'u2',
      sessionId: 'su2',
      ...base,
      providerSessionId: 'conv_123',
    });
    const second = await adapter.waitFor((e) => e.type === 'turn_completed' && e.sessionId === 'su2');
    assert.deepEqual(second.usage, { inputTokens: 15, outputTokens: 4, cacheReadTokens: 80, costUsd: null });
  } finally {
    await adapter.close();
  }
});

test('cancel aborts an in-flight turn without crashing the adapter', async () => {
  const fake = createFakeCli();
  const adapter = startAdapter({ FAKE_AGY_MODE: 'hang' });
  try {
    adapter.send({
      type: 'run_turn',
      reqId: 't2',
      sessionId: 's2',
      model: 'gemini-2.5-pro',
      cwd: fake.dir,
      permissionLevel: 'workspace-auto',
      provider: { mode: 'cli', cliPath: fake.bin },
      prompt: 'hi',
    });

    await adapter.waitFor((e) => e.type === 'assistant_delta' && e.sessionId === 's2');
    adapter.send({ type: 'cancel', sessionId: 's2' });

    // Give the adapter a moment to tear the process down.
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(
      adapter.events.some((e) => e.type === 'turn_completed' && e.sessionId === 's2'),
      false,
    );

    // The adapter must still be responsive after cancellation.
    adapter.send({ type: 'probe', reqId: 'p4', provider: { mode: 'cli', cliPath: '/definitely/not/here' } });
    const res = await adapter.waitFor((e) => e.type === 'probe_result' && e.reqId === 'p4');
    assert.equal(res.cliStatus.ok, false);
  } finally {
    await adapter.close();
  }
});

test('compact_session invokes CLI without duplicating binary path in args', async () => {
  const fake = createFakeCli();
  const adapter = startAdapter();
  try {
    adapter.send({
      type: 'compact_session',
      reqId: 'c1',
      sessionId: 's3',
      providerSessionId: 'conv_123',
      model: 'gemini-2.5-pro',
      cwd: fake.dir,
      provider: { mode: 'cli', cliPath: fake.bin },
    });

    const res = await adapter.waitFor((e) => e.type === 'compacted' && e.reqId === 'c1');
    assert.equal(res.sessionId, 's3');
    assert.equal(res.providerSessionId, 'conv_123');
  } finally {
    await adapter.close();
  }
});

test('transient 404 on the first attempt is silently retried and succeeds', async () => {
  const fake = createFakeCli();
  const adapter = startAdapter({ FAKE_AGY_404: 'once' });
  try {
    adapter.send({
      type: 'run_turn',
      reqId: 'r1',
      sessionId: 's404a',
      model: 'gemini-2.5-pro',
      cwd: fake.dir,
      permissionLevel: 'workspace-auto',
      provider: { mode: 'cli', cliPath: fake.bin },
      prompt: 'hi',
      retry404DelaysMs: [10, 10],
    });

    const done = await adapter.waitFor((e) => e.type === 'turn_completed' && e.sessionId === 's404a', 10000);
    assert.equal(done.providerSessionId, 'conv_123');
    assert.equal(done.text, '你好');

    // No red error must leak to the control plane for a transient 404.
    assert.equal(adapter.events.some((e) => e.type === 'error' && e.sessionId === 's404a'), false);
    assert.equal(readInvocationCount(fake), 2);
  } finally {
    await adapter.close();
  }
});

test('transient 404 exhausts retries and reports an annotated error', async () => {
  const fake = createFakeCli();
  const adapter = startAdapter({ FAKE_AGY_404: 'always' });
  try {
    adapter.send({
      type: 'run_turn',
      reqId: 'r2',
      sessionId: 's404b',
      model: 'gemini-2.5-pro',
      cwd: fake.dir,
      permissionLevel: 'workspace-auto',
      providerSessionId: 'conv_prev',
      provider: { mode: 'cli', cliPath: fake.bin },
      prompt: 'hi',
      retry404DelaysMs: [10, 10],
    });

    const err = await adapter.waitFor((e) => e.type === 'error' && e.sessionId === 's404b', 15000);
    assert.equal(err.code, 'CLI_ERROR');
    assert.match(err.message, /Requested entity was not found/);
    assert.match(err.message, /已自动重试 2 次/);
    assert.match(err.message, /resume 会话/);

    // 1 initial attempt + 2 retries, and no output side effects streamed.
    assert.equal(readInvocationCount(fake), 3);
    assert.equal(adapter.events.some((e) => e.type === 'turn_completed' && e.sessionId === 's404b'), false);
    assert.equal(adapter.events.some((e) => e.type === 'assistant_delta' && e.sessionId === 's404b'), false);
    assert.equal(adapter.events.some((e) => e.type === 'tool_call' && e.sessionId === 's404b'), false);
  } finally {
    await adapter.close();
  }
});

test('404 after streamed output is never retried', async () => {
  const fake = createFakeCli();
  const adapter = startAdapter({ FAKE_AGY_404: 'after_output' });
  try {
    adapter.send({
      type: 'run_turn',
      reqId: 'r3',
      sessionId: 's404c',
      model: 'gemini-2.5-pro',
      cwd: fake.dir,
      permissionLevel: 'workspace-auto',
      provider: { mode: 'cli', cliPath: fake.bin },
      prompt: 'hi',
      retry404DelaysMs: [10, 10],
    });

    const delta = await adapter.waitFor((e) => e.type === 'assistant_delta' && e.sessionId === 's404c');
    assert.equal(delta.text, 'partial answer');

    const err = await adapter.waitFor((e) => e.type === 'error' && e.sessionId === 's404c');
    assert.equal(err.code, 'CLI_ERROR');
    assert.match(err.message, /Requested entity was not found/);
    assert.equal(err.message.includes('已自动重试'), false);

    // Side effects were already streamed, so the CLI must not re-run.
    assert.equal(readInvocationCount(fake), 1);
    assert.equal(adapter.events.some((e) => e.type === 'turn_completed' && e.sessionId === 's404c'), false);
  } finally {
    await adapter.close();
  }
});

test('cancel during 404 backoff aborts the pending retry immediately', async () => {
  const fake = createFakeCli();
  const adapter = startAdapter({ FAKE_AGY_404: 'always' });
  try {
    adapter.send({
      type: 'run_turn',
      reqId: 'r4',
      sessionId: 's404d',
      model: 'gemini-2.5-pro',
      cwd: fake.dir,
      permissionLevel: 'workspace-auto',
      provider: { mode: 'cli', cliPath: fake.bin },
      prompt: 'hi',
      retry404DelaysMs: [2000],
    });

    // First attempt failed silently; the adapter is now backing off.
    await waitForStderr(adapter, 'auto-retry 1/1');
    adapter.send({ type: 'cancel', sessionId: 's404d' });

    // The 2s backoff must not survive the cancel: no second invocation.
    await new Promise((resolve) => setTimeout(resolve, 3000));
    assert.equal(readInvocationCount(fake), 1);
    assert.equal(adapter.events.some((e) => e.type === 'turn_completed' && e.sessionId === 's404d'), false);
    assert.equal(adapter.events.some((e) => e.type === 'error' && e.sessionId === 's404d'), false);

    // The adapter must stay responsive after cancellation.
    adapter.send({ type: 'probe', reqId: 'p5', provider: { mode: 'cli', cliPath: '/definitely/not/here' } });
    const res = await adapter.waitFor((e) => e.type === 'probe_result' && e.reqId === 'p5');
    assert.equal(res.cliStatus.ok, false);
  } finally {
    await adapter.close();
  }
});

test('run_turn passes cmd.reasoningEffort through as --effort <level>', async () => {
  const fake = createFakeCli();
  const adapter = startAdapter();
  try {
    for (const [idx, effort] of ['low', 'high', 'max'].entries()) {
      const args = await runEffortTurn(adapter, fake, `s-effort-${idx}`, effort);
      assert.ok(Array.isArray(args), 'fake CLI should record its argv');
      const flagIdx = args.indexOf('--effort');
      assert.notEqual(flagIdx, -1, `expected --effort in argv for level "${effort}"`);
      assert.equal(args[flagIdx + 1], effort);
      // Exactly one --effort flag per turn.
      assert.equal(args.filter((a) => a === '--effort').length, 1);
    }

    // Case/whitespace variants normalize to a valid level.
    const normArgs = await runEffortTurn(adapter, fake, 's-effort-norm', 'HIGH ');
    const normIdx = normArgs.indexOf('--effort');
    assert.notEqual(normIdx, -1);
    assert.equal(normArgs[normIdx + 1], 'high');
  } finally {
    await adapter.close();
  }
});

test('run_turn omits --effort for auto, missing, or invalid reasoningEffort', async () => {
  const fake = createFakeCli();
  const adapter = startAdapter();
  try {
    const cases = ['auto', undefined, null, '', 'ultra', 'medium-high', 42];
    for (const [idx, effort] of cases.entries()) {
      const args = await runEffortTurn(adapter, fake, `s-noeffort-${idx}`, effort);
      assert.ok(Array.isArray(args), 'fake CLI should record its argv');
      assert.equal(args.includes('--effort'), false, `expected no --effort for ${JSON.stringify(effort)}`);
    }
  } finally {
    await adapter.close();
  }
});
