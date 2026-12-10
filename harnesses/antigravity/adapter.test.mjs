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
    emit({
      event: 'result',
      result: {
        status: 'SUCCESS',
        conversation_id: 'conv_123',
        usage: { input_tokens: 10, output_tokens: 5 },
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
