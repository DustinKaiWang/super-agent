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
  fs.writeFileSync(path.join(import.meta.dirname, 'last_env.json'), JSON.stringify({ AGY_CLI_AUTO_COMPACT_OVERRIDE: process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE ?? null }));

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

  const contextMode = process.env.FAKE_AGY_CONTEXT_MODE || '';
  const emitUsageStep = (tokens, index, conversationId = 'conv_context') => {
    emit({
      event: 'step_update',
      step_update: {
        step_type: 'agent_response',
        state: 'DONE',
        step_index: index,
        conversation_id: conversationId,
        usage: { input_tokens: tokens, output_tokens: 1, cache_read_tokens: 0 },
      },
    });
  };
  const emitContextResult = (tokens, conversationId = 'conv_context', outputTokens = 1) => {
    emit({
      event: 'result',
      result: {
        status: 'SUCCESS',
        conversation_id: conversationId,
        usage: { input_tokens: tokens, output_tokens: outputTokens, cache_read_tokens: 0 },
      },
    });
    process.exit(0);
  };

  if (contextMode === 'fallback-session') {
    emit({
      event: 'step_update',
      step_update: {
        step_type: 'agent_response',
        state: 'DONE',
        usage: { input_tokens: 1000, output_tokens: 1, cache_read_tokens: 0 },
      },
    });
    emitContextResult(1000, 'conv_context');
  } else if (contextMode === 'multi-step') {
    emitUsageStep(55000, 1);
    emit({
      event: 'step_update',
      step_update: {
        step_type: 'agent_response',
        state: 'DONE',
        step_index: 2,
        conversation_id: 'conv_context',
        usage: { input_tokens: 110000, output_tokens: 2, cache_read_tokens: 0 },
      },
    });
    emitContextResult(110000, 'conv_context', 2);
  } else if (contextMode === 'single-step') {
    emitContextResult(70000);
  } else if (contextMode === 'explicit-compact') {
    emit({
      event: 'context_compacted',
      message: 'Context compaction triggered',
    });
    emitUsageStep(100000, 1);
    emitContextResult(100000);
  } else if (contextMode === 'auto-compact-drop') {
    if (count === 0) {
      emitUsageStep(100000, 1);
      emitContextResult(100000);
    } else {
      emitUsageStep(30000, 1);
      emitContextResult(30000);
    }
  } else if (contextMode === 'history-total-regression') {
    // Per-step context window (~95k/102k) paired with a cumulative session
    // usage snapshot (~39M) in result.usage.
    if (count === 0) {
      emitUsageStep(95000, 1, 'conv_history');
      emitContextResult(39534000, 'conv_history', 2);
    } else {
      emitUsageStep(102000, 1, 'conv_history');
      emitContextResult(39735000, 'conv_history', 2);
    }
  } else if (contextMode === 'history-total-multi-step') {
    // Two single-step context samples in one turn, paired with a cumulative
    // session usage snapshot: each step_update.usage is the context of that
    // single request, so the last step (102k) wins and no compaction fires.
    emitUsageStep(95000, 1, 'conv_history_multi');
    emitUsageStep(102000, 2, 'conv_history_multi');
    emitContextResult(39534000, 'conv_history_multi', 2);
  } else if (contextMode === 'resume-no-baseline') {
    // Cold-start resume: result.usage is cumulative with no step_update usage.
    if (count === 0) {
      emitContextResult(39534000, 'conv_resume', 2);
    } else {
      emitUsageStep(102000, 1, 'conv_resume');
      emitContextResult(39735000, 'conv_resume', 2);
    }
  } else if (contextMode === 'real-auto-compact') {
    if (count === 0) {
      emitUsageStep(110000, 1, 'conv_real_compact');
      emitContextResult(110000, 'conv_real_compact', 1);
    } else {
      emitUsageStep(35000, 1, 'conv_real_compact');
      emitContextResult(35000, 'conv_real_compact', 1);
    }
  } else if (contextMode === 'cumulative-multi-step') {
    emitUsageStep(40000, 1, 'conv_cumulative');
    emitUsageStep(135000, 2, 'conv_cumulative');
    emitContextResult(135000, 'conv_cumulative', 2);
  } else if (contextMode === 'transcript-baseline') {
    emit({
      event: 'result',
      result: {
        status: 'SUCCESS',
        conversation_id: 'conv_transcript',
        usage: {
          input_tokens: 160,
          output_tokens: 35,
          cache_read_tokens: 80,
          cache_creation_tokens: 25,
          reasoning_tokens: 12,
        },
      },
    });
    process.exit(0);
  } else if (contextMode === 'transcript-post-only') {
    const dir = process.env.AGY_TRANSCRIPT_DIR;
    if (dir) {
      fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(
        path.join(dir, 'conv_transcript_post.jsonl'),
        JSON.stringify({
          event: 'step_update',
          step_update: {
            step_type: 'agent_response',
            state: 'DONE',
            usage: {
              input_tokens: 40,
              output_tokens: 7,
              cache_read_tokens: 10,
              cache_creation_tokens: 6,
              reasoning_tokens: 3,
            },
          },
        }) + '\\n',
      );
    }
    emit({
      event: 'result',
      result: { status: 'SUCCESS', conversation_id: 'conv_transcript_post' },
    });
    process.exit(0);
  }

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
async function runEffortTurn(adapter, fake, sessionId, reasoningEffort, model = 'gemini-2.5-pro') {
  const cmd = {
    type: 'run_turn',
    reqId: `t-${sessionId}`,
    sessionId,
    model,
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
    assert.deepEqual(first.usage, { inputTokens: 10, outputTokens: 5, cacheReadTokens: 100, costUsd: null, inputIncludesCache: false });

    adapter.send({
      type: 'run_turn',
      reqId: 'u2',
      sessionId: 'su2',
      ...base,
      providerSessionId: 'conv_123',
    });
    const second = await adapter.waitFor((e) => e.type === 'turn_completed' && e.sessionId === 'su2');
    assert.deepEqual(second.usage, { inputTokens: 15, outputTokens: 4, cacheReadTokens: 80, costUsd: null, inputIncludesCache: false });
  } finally {
    await adapter.close();
  }
});

test('context tokens report the last request rather than the turn total', async () => {
  const fake = createFakeCli();
  const adapter = startAdapter({ FAKE_AGY_CONTEXT_MODE: 'multi-step' });
  try {
    adapter.send({
      type: 'run_turn', reqId: 'ctx-multi', sessionId: 's-ctx-multi', model: 'gemini-2.5-pro',
      cwd: fake.dir, permissionLevel: 'workspace-auto',
      provider: { mode: 'cli', cliPath: fake.bin }, prompt: 'hi',
    });
    const done = await adapter.waitFor((e) => e.type === 'turn_completed' && e.sessionId === 's-ctx-multi');
    assert.deepEqual(done.usage, { inputTokens: 110000, outputTokens: 2, cacheReadTokens: 0, costUsd: null, inputIncludesCache: false });
    assert.equal(done.contextTokens, 110000);
    assert.equal(done.contextTokensScope, 'last-request');
    assert.equal(adapter.events.filter((e) => e.type === 'compacted').length, 0);
  } finally {
    await adapter.close();
  }
});

test('context tokens survive a step that arrives before conversation capture', async () => {
  const fake = createFakeCli();
  const adapter = startAdapter({ FAKE_AGY_CONTEXT_MODE: 'fallback-session' });
  try {
    adapter.send({
      type: 'run_turn', reqId: 'ctx-fallback', sessionId: 's-ctx-fallback', model: 'gemini-2.5-pro',
      cwd: fake.dir, permissionLevel: 'workspace-auto',
      provider: { mode: 'cli', cliPath: fake.bin }, prompt: 'hi',
    });
    const done = await adapter.waitFor((e) => e.type === 'turn_completed' && e.sessionId === 's-ctx-fallback');
    assert.equal(done.providerSessionId, 'conv_context');
    assert.equal(done.contextTokens, 1000);
    assert.equal(done.contextTokensScope, 'last-request');
  } finally {
    await adapter.close();
  }
});

test('result usage alone is never reported as last-request context tokens', async () => {
  const fake = createFakeCli();
  const adapter = startAdapter({ FAKE_AGY_CONTEXT_MODE: 'single-step' });
  try {
    adapter.send({
      type: 'run_turn', reqId: 'ctx-single', sessionId: 's-ctx-single', model: 'gemini-2.5-pro',
      cwd: fake.dir, permissionLevel: 'workspace-auto',
      provider: { mode: 'cli', cliPath: fake.bin }, prompt: 'hi',
    });
    const done = await adapter.waitFor((e) => e.type === 'turn_completed' && e.sessionId === 's-ctx-single');
    assert.equal('contextTokens' in done, false);
    assert.equal('contextTokensScope' in done, false);
    assert.deepEqual(done.usage, { inputTokens: 70000, outputTokens: 1, cacheReadTokens: 0, costUsd: null, inputIncludesCache: false });
    assert.equal(adapter.events.filter((e) => e.type === 'compacted').length, 0);
  } finally {
    await adapter.close();
  }
});

test('explicit compaction emits a single auto compact event', async () => {
  const fake = createFakeCli();
  const adapter = startAdapter({ FAKE_AGY_CONTEXT_MODE: 'explicit-compact' });
  try {
    adapter.send({
      type: 'run_turn', reqId: 'ctx-explicit', sessionId: 's-ctx-explicit', model: 'gemini-2.5-pro',
      cwd: fake.dir, permissionLevel: 'workspace-auto',
      provider: { mode: 'cli', cliPath: fake.bin }, prompt: 'hi',
    });
    const compacted = await adapter.waitFor((e) => e.type === 'compacted' && e.trigger === 'auto');
    await adapter.waitFor((e) => e.type === 'turn_completed' && e.sessionId === 's-ctx-explicit');
    assert.equal(compacted.sessionId, 's-ctx-explicit');
    assert.equal(compacted.providerSessionId, null);
    assert.equal(compacted.preTokens, null);
    assert.equal(compacted.postTokens, null);
    assert.equal(adapter.events.filter((e) => e.type === 'compacted').length, 1);
  } finally {
    await adapter.close();
  }
});

test('a context-window collapse reports the new window without fabricating a compacted event', async () => {
  const fake = createFakeCli();
  const adapter = startAdapter({ FAKE_AGY_CONTEXT_MODE: 'auto-compact-drop' });
  try {
    const base = {
      model: 'gemini-2.5-pro', cwd: fake.dir, permissionLevel: 'workspace-auto',
      provider: { mode: 'cli', cliPath: fake.bin }, prompt: 'hi',
    };
    adapter.send({ type: 'run_turn', reqId: 'ctx-drop-1', sessionId: 's-ctx-drop', ...base });
    await adapter.waitFor((e) => e.type === 'turn_completed' && e.sessionId === 's-ctx-drop');
    adapter.send({
      type: 'run_turn', reqId: 'ctx-drop-2', sessionId: 's-ctx-drop', ...base,
      providerSessionId: 'conv_context',
    });
    const done = await adapter.waitFor((e) => e.type === 'turn_completed' && e.sessionId === 's-ctx-drop'
      && adapter.events.filter((x) => x.type === 'turn_completed' && x.sessionId === 's-ctx-drop').indexOf(e) >= 1);
    assert.equal(done.contextTokens, 30000);
    assert.equal(done.contextTokensScope, 'last-request');
    assert.equal(adapter.events.filter((e) => e.type === 'compacted').length, 0);
  } finally {
    await adapter.close();
  }
});

test('cumulative result usage never overrides per-request context tokens', async () => {
  const fake = createFakeCli();
  const adapter = startAdapter({ FAKE_AGY_CONTEXT_MODE: 'history-total-regression' });
  try {
    const base = {
      model: 'gemini-2.5-pro', cwd: fake.dir, permissionLevel: 'workspace-auto',
      provider: { mode: 'cli', cliPath: fake.bin }, prompt: 'hi',
    };
    adapter.send({ type: 'run_turn', reqId: 'hist-1', sessionId: 's-hist-1', ...base });
    const first = await adapter.waitFor((e) => e.type === 'turn_completed' && e.sessionId === 's-hist-1');
    assert.equal(first.providerSessionId, 'conv_history');
    assert.equal(first.contextTokens, 95000);
    assert.equal(first.contextTokensScope, 'last-request');

    adapter.send({
      type: 'run_turn', reqId: 'hist-2', sessionId: 's-hist-2', ...base,
      providerSessionId: 'conv_history',
    });
    const second = await adapter.waitFor((e) => e.type === 'turn_completed' && e.sessionId === 's-hist-2');
    assert.equal(second.providerSessionId, 'conv_history');
    assert.equal(second.contextTokens, 102000);
    assert.equal(second.contextTokensScope, 'last-request');
    assert.equal(adapter.events.filter((e) => e.type === 'compacted').length, 0);
  } finally {
    await adapter.close();
  }
});

test('cold-start resume with no baseline ignores cumulative result usage for context', async () => {
  const fake = createFakeCli();
  const adapter = startAdapter({ FAKE_AGY_CONTEXT_MODE: 'resume-no-baseline' });
  try {
    const base = {
      model: 'gemini-2.5-pro', cwd: fake.dir, permissionLevel: 'workspace-auto',
      provider: { mode: 'cli', cliPath: fake.bin }, prompt: 'hi',
    };
    adapter.send({
      type: 'run_turn', reqId: 'resume-1', sessionId: 's-resume-1', ...base,
      providerSessionId: 'conv_resume',
    });
    const first = await adapter.waitFor((e) => e.type === 'turn_completed' && e.sessionId === 's-resume-1');
    assert.equal(first.providerSessionId, 'conv_resume');
    assert.equal('contextTokens' in first, false);
    assert.deepEqual(first.usage, { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: null, inputIncludesCache: false });

    adapter.send({
      type: 'run_turn', reqId: 'resume-2', sessionId: 's-resume-2', ...base,
      providerSessionId: 'conv_resume',
    });
    const second = await adapter.waitFor((e) => e.type === 'turn_completed' && e.sessionId === 's-resume-2');
    assert.equal(second.contextTokens, 102000);
    assert.equal(second.contextTokensScope, 'last-request');
    assert.equal(adapter.events.filter((e) => e.type === 'compacted').length, 0);
  } finally {
    await adapter.close();
  }
});

test('a per-step context collapse updates contextTokens without fabricating compaction', async () => {
  const fake = createFakeCli();
  const adapter = startAdapter({ FAKE_AGY_CONTEXT_MODE: 'real-auto-compact' });
  try {
    const base = {
      model: 'gemini-2.5-pro', cwd: fake.dir, permissionLevel: 'workspace-auto',
      provider: { mode: 'cli', cliPath: fake.bin }, prompt: 'hi',
    };
    adapter.send({ type: 'run_turn', reqId: 'real-compact-1', sessionId: 's-real-compact-1', ...base });
    const first = await adapter.waitFor((e) => e.type === 'turn_completed' && e.sessionId === 's-real-compact-1');
    assert.equal(first.contextTokens, 110000);

    adapter.send({
      type: 'run_turn', reqId: 'real-compact-2', sessionId: 's-real-compact-2', ...base,
      providerSessionId: 'conv_real_compact',
    });
    const second = await adapter.waitFor((e) => e.type === 'turn_completed' && e.sessionId === 's-real-compact-2');
    assert.equal(second.contextTokens, 35000);
    assert.equal(second.contextTokensScope, 'last-request');
    assert.equal(adapter.events.filter((e) => e.type === 'compacted' && e.trigger === 'auto').length, 0);
  } finally {
    await adapter.close();
  }
});

test('multi-step usage reports the last single-request context and turn usage deltas', async () => {
  const fake = createFakeCli();
  const adapter = startAdapter({ FAKE_AGY_CONTEXT_MODE: 'cumulative-multi-step' });
  try {
    adapter.send({
      type: 'run_turn', reqId: 'cum-1', sessionId: 's-cum-1', model: 'gemini-2.5-pro',
      cwd: fake.dir, permissionLevel: 'workspace-auto',
      provider: { mode: 'cli', cliPath: fake.bin }, prompt: 'hi',
    });
    const done = await adapter.waitFor((e) => e.type === 'turn_completed' && e.sessionId === 's-cum-1');
    assert.equal(done.usage.inputTokens, 135000);
    assert.equal(done.contextTokens, 135000);
    assert.equal(done.contextTokensScope, 'last-request');
    assert.equal(adapter.events.filter((e) => e.type === 'compacted').length, 0);
  } finally {
    await adapter.close();
  }
});

test('two single-step context samples in one turn never diff into fake compaction', async () => {
  const fake = createFakeCli();
  const adapter = startAdapter({ FAKE_AGY_CONTEXT_MODE: 'history-total-multi-step' });
  try {
    adapter.send({
      type: 'run_turn', reqId: 'hist-multi', sessionId: 's-hist-multi', model: 'gemini-2.5-pro',
      cwd: fake.dir, permissionLevel: 'workspace-auto',
      provider: { mode: 'cli', cliPath: fake.bin }, prompt: 'hi',
    });
    const done = await adapter.waitFor((e) => e.type === 'turn_completed' && e.sessionId === 's-hist-multi');
    assert.equal(done.providerSessionId, 'conv_history_multi');
    assert.equal(done.contextTokens, 102000);
    assert.equal(done.contextTokensScope, 'last-request');
    assert.equal(adapter.events.filter((e) => e.type === 'compacted').length, 0);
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

test('run_turn skips --effort when the model already carries an effort suffix', async () => {
  const fake = createFakeCli();
  const adapter = startAdapter();
  try {
    const models = [
      'claude-sonnet-5-5-medium',
      'gemini-helium-medium',
      'gemini-neon-high',
      'gemini-helium-xhigh',
      'Gemini Neon (High)',
      'gemini-neon-max',
      'gemini-neon_LOW',
      'gemini-neon-high[1m]',
    ];
    for (const [idx, model] of models.entries()) {
      const args = await runEffortTurn(adapter, fake, `s-suffix-${idx}`, 'high', model);
      assert.ok(Array.isArray(args), 'fake CLI should record its argv');
      assert.equal(args.includes('--effort'), false, `expected no --effort for model "${model}"`);
      const modelIdx = args.indexOf('--model');
      assert.notEqual(modelIdx, -1, `expected --model in argv for "${model}"`);
    }
  } finally {
    await adapter.close();
  }
});

test('run_turn keeps --effort for models without a built-in effort suffix', async () => {
  const fake = createFakeCli();
  const adapter = startAdapter();
  try {
    for (const [idx, model] of ['claude-sonnet-5-5', 'gemini-helium'].entries()) {
      const args = await runEffortTurn(adapter, fake, `s-nosuffix-${idx}`, 'high', model);
      assert.ok(Array.isArray(args), 'fake CLI should record its argv');
      const flagIdx = args.indexOf('--effort');
      assert.notEqual(flagIdx, -1, `expected --effort in argv for model "${model}"`);
      assert.equal(args[flagIdx + 1], 'high');
    }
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
/** The AGY_CLI_AUTO_COMPACT_OVERRIDE seen by the fake CLI's most recent `-p` turn. */
function readLastAutoCompactEnv(fake) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(fake.dir, 'last_env.json'), 'utf8'));
    return parsed.AGY_CLI_AUTO_COMPACT_OVERRIDE;
  } catch {
    return undefined;
  }
}

function readOverlay(sessionId) {
  const overlayRoot = path.join(os.tmpdir(), 'super-agent-agy', sessionId);
  const pluginDir = path.join(overlayRoot, '.agents', 'plugins', 'super-agent-runtime');
  return {
    overlayRoot,
    pluginDir,
    mcpConfig: JSON.parse(fs.readFileSync(path.join(pluginDir, 'mcp_config.json'), 'utf8')),
    settings: JSON.parse(fs.readFileSync(path.join(overlayRoot, 'settings.json'), 'utf8')),
    agentsMd: fs.readFileSync(path.join(pluginDir, 'rules', 'AGENTS.md'), 'utf8'),
  };
}

/** Send one run_turn with optional overlay payload and wait for ITS turn_completed. */
async function runTurnWithOverlay(adapter, fake, sessionId, opts = {}) {
  const { systemAppend, mcpServers, providerExtra } = opts;
  const isDone = (e) => e.type === "turn_completed" && e.sessionId === sessionId;
  const priorDones = adapter.events.filter(isDone).length;
  adapter.send({
    type: "run_turn",
    reqId: `ov-${sessionId}-${Date.now()}`,
    sessionId,
    model: "gemini-2.5-pro",
    cwd: fake.dir,
    permissionLevel: "workspace-auto",
    provider: { mode: "cli", cliPath: fake.bin, ...(providerExtra || {}) },
    prompt: "hi",
    ...(systemAppend !== undefined ? { systemAppend } : {}),
    ...(mcpServers !== undefined ? { mcpServers } : {}),
  });
  // Events accumulate across turns, so wait for the (priorDones + 1)-th match.
  await adapter.waitFor((e) => isDone(e) && adapter.events.filter(isDone).indexOf(e) >= priorDones);
}

test('run_turn injects AGY_CLI_AUTO_COMPACT_OVERRIDE (default 120K, overridable)', async () => {
  const fake = createFakeCli();
  // Default: nothing set -> 120K is injected.
  const adapterDefault = startAdapter({ AGY_CLI_AUTO_COMPACT_OVERRIDE: '' });
  try {
    await runTurnWithOverlay(adapterDefault, fake, 's-compact-default');
    assert.equal(readLastAutoCompactEnv(fake), '120K');
  } finally {
    await adapterDefault.close();
  }

  // External env override wins over the default.
  const adapterEnv = startAdapter({ AGY_CLI_AUTO_COMPACT_OVERRIDE: '180K' });
  try {
    await runTurnWithOverlay(adapterEnv, fake, 's-compact-env');
    assert.equal(readLastAutoCompactEnv(fake), '180K');
  } finally {
    await adapterEnv.close();
  }

  // provider.autoCompactOverride wins over the inherited env value.
  const adapterProvider = startAdapter({ AGY_CLI_AUTO_COMPACT_OVERRIDE: '180K' });
  try {
    adapterProvider.send({
      type: 'run_turn',
      reqId: 't-compact-provider',
      sessionId: 's-compact-provider',
      model: 'gemini-2.5-pro',
      cwd: fake.dir,
      permissionLevel: 'workspace-auto',
      provider: { mode: 'cli', cliPath: fake.bin, autoCompactOverride: '90K' },
      prompt: 'hi',
    });
    await adapterProvider.waitFor((e) => e.type === 'turn_completed' && e.sessionId === 's-compact-provider');
    assert.equal(readLastAutoCompactEnv(fake), '90K');
  } finally {
    await adapterProvider.close();
  }

  // provider.autoCompactTokens (finite positive int) maps to a K shorthand and
  // wins over the inherited env value.
  const adapterTokens = startAdapter({ AGY_CLI_AUTO_COMPACT_OVERRIDE: '180K' });
  try {
    adapterTokens.send({
      type: 'run_turn',
      reqId: 't-compact-tokens',
      sessionId: 's-compact-tokens',
      model: 'gemini-2.5-pro',
      cwd: fake.dir,
      permissionLevel: 'workspace-auto',
      provider: { mode: 'cli', cliPath: fake.bin, autoCompactTokens: 200000 },
      prompt: 'hi',
    });
    await adapterTokens.waitFor((e) => e.type === 'turn_completed' && e.sessionId === 's-compact-tokens');
    assert.equal(readLastAutoCompactEnv(fake), '200K');
  } finally {
    await adapterTokens.close();
  }

  // autoCompactOverride still outweighs autoCompactTokens.
  const adapterBoth = startAdapter({ AGY_CLI_AUTO_COMPACT_OVERRIDE: '180K' });
  try {
    adapterBoth.send({
      type: 'run_turn',
      reqId: 't-compact-both',
      sessionId: 's-compact-both',
      model: 'gemini-2.5-pro',
      cwd: fake.dir,
      permissionLevel: 'workspace-auto',
      provider: { mode: 'cli', cliPath: fake.bin, autoCompactOverride: '90K', autoCompactTokens: 200000 },
      prompt: 'hi',
    });
    await adapterBoth.waitFor((e) => e.type === 'turn_completed' && e.sessionId === 's-compact-both');
    assert.equal(readLastAutoCompactEnv(fake), '90K');
  } finally {
    await adapterBoth.close();
  }

  // Sub-1000 token values floor to the 1K minimum instead of emitting '0K'.
  const adapterTiny = startAdapter({ AGY_CLI_AUTO_COMPACT_OVERRIDE: '' });
  try {
    adapterTiny.send({
      type: 'run_turn',
      reqId: 't-compact-tiny',
      sessionId: 's-compact-tiny',
      model: 'gemini-2.5-pro',
      cwd: fake.dir,
      permissionLevel: 'workspace-auto',
      provider: { mode: 'cli', cliPath: fake.bin, autoCompactTokens: 400 },
      prompt: 'hi',
    });
    await adapterTiny.waitFor((e) => e.type === 'turn_completed' && e.sessionId === 's-compact-tiny');
    assert.equal(readLastAutoCompactEnv(fake), '1K');
  } finally {
    await adapterTiny.close();
  }

  // Invalid autoCompactTokens falls back to the env value, then the 120K default.
  const adapterInvalid = startAdapter({ AGY_CLI_AUTO_COMPACT_OVERRIDE: '180K' });
  try {
    adapterInvalid.send({
      type: 'run_turn',
      reqId: 't-compact-invalid',
      sessionId: 's-compact-invalid',
      model: 'gemini-2.5-pro',
      cwd: fake.dir,
      permissionLevel: 'workspace-auto',
      provider: { mode: 'cli', cliPath: fake.bin, autoCompactTokens: 0 },
      prompt: 'hi',
    });
    await adapterInvalid.waitFor((e) => e.type === 'turn_completed' && e.sessionId === 's-compact-invalid');
    assert.equal(readLastAutoCompactEnv(fake), '180K');
  } finally {
    await adapterInvalid.close();
  }
});

test('repeated identical overlay config leaves overlay file mtimes untouched', async () => {
  const fake = createFakeCli();
  const adapter = startAdapter();
  const sessionId = 's-overlay-mtime';
  try {
    const systemAppend = 'OVERLAY-MTIME-TEST rules';
    const mcpServers = {
      super_agent: { command: process.execPath, args: ['-v'] },
    };
    const overlayRoot = path.join(os.tmpdir(), 'super-agent-agy', sessionId);
    const pluginDir = path.join(overlayRoot, '.agents', 'plugins', 'super-agent-runtime');
    const overlayFiles = [
      path.join(pluginDir, 'plugin.json'),
      path.join(pluginDir, 'mcp_config.json'),
      path.join(overlayRoot, 'settings.json'),
      path.join(pluginDir, 'rules', 'AGENTS.md'),
    ];

    // Turn 1 materialises the overlay.
    await runTurnWithOverlay(adapter, fake, sessionId, { systemAppend, mcpServers });
    for (const file of overlayFiles) {
      assert.ok(fs.existsSync(file), `expected overlay file to exist: ${file}`);
    }

    // Backdate every overlay file so any rewrite by turn 2 is unmistakable.
    const backdated = new Date(Date.now() - 3600_000);
    for (const file of overlayFiles) fs.utimesSync(file, backdated, backdated);
    const before = overlayFiles.map((file) => fs.statSync(file).mtimeMs);

    // Turn 2 with the exact same config must not rewrite (or bump) anything.
    await runTurnWithOverlay(adapter, fake, sessionId, { systemAppend, mcpServers });
    const after = overlayFiles.map((file) => fs.statSync(file).mtimeMs);
    assert.deepEqual(after, before, 'identical overlay config must not touch overlay file mtimes');

    // Turn 3 with a changed systemAppend does rewrite AGENTS.md.
    const agentsMd = overlayFiles[overlayFiles.length - 1];
    await runTurnWithOverlay(adapter, fake, sessionId, { systemAppend: 'OVERLAY-MTIME-TEST rules v2', mcpServers });
    assert.ok(fs.statSync(agentsMd).mtimeMs > before[before.length - 1], 'changed AGENTS.md must be rewritten');
    assert.ok(fs.readFileSync(agentsMd, 'utf8').includes('OVERLAY-MTIME-TEST rules v2'));
  } finally {
    await adapter.close();
  }
});

test('global super-agent MCP overlay uses pelican server alias and global tool rules', async () => {
  const fake = createFakeCli();
  const adapter = startAdapter();
  try {
    for (const [index, key] of ['super_agent', 'super-agent'].entries()) {
      const sessionId = `s-overlay-global-${index}`;
      const mcpServers = {
        [key]: {
          command: process.execPath,
          args: ['-v'],
          env: { SUPER_AGENT_MCP_ROLE: 'global' },
        },
        browser: { command: process.execPath, args: ['browser.js'] },
      };
      await runTurnWithOverlay(adapter, fake, sessionId, { systemAppend: 'GLOBAL-RULES', mcpServers });

      const overlay = readOverlay(sessionId);
      assert.deepEqual(Object.keys(overlay.mcpConfig.mcpServers).sort(), ['browser', 'pelican']);
      assert.deepEqual(overlay.mcpConfig.mcpServers.pelican.env, { SUPER_AGENT_MCP_ROLE: 'global' });
      assert.ok(
        overlay.settings.permissions.allow.includes('mcp(super-agent-runtime_pelican/*)'),
        'global MCP allow rule must target the short pelican alias',
      );
      assert.ok(overlay.settings.permissions.allow.includes('mcp(pelican/*)'));
      assert.ok(overlay.settings.permissions.allow.includes('mcp(super-agent-runtime_browser/*)'));
      assert.ok(!overlay.settings.permissions.allow.includes('mcp(super-agent-runtime_super_agent/*)'));
      assert.ok(overlay.agentsMd.includes('MCP 服务器 `super-agent-runtime_pelican`'));
      assert.ok(overlay.agentsMd.includes('`list_projects_metadata`'));
      assert.ok(overlay.agentsMd.includes('`inspect_project_commander`'));
      assert.ok(overlay.agentsMd.includes('`dispatch_to_project_commander`'));
      assert.ok(!overlay.agentsMd.includes('merge_operator_branch'));
      const ruleIdx = overlay.agentsMd.indexOf('## Super Agent 调度工具铁律（Antigravity 运行时）');
      const sysIdx = overlay.agentsMd.indexOf('GLOBAL-RULES');
      assert.ok(ruleIdx === 0, 'dispatch tool rules must appear at the very start of AGENTS.md');
      assert.ok(sysIdx > ruleIdx, 'dispatch tool rules must precede systemAppend');
    }
  } finally {
    await adapter.close();
  }
});

test('project Commander MCP overlay keeps super_agent and the six orchestration tools', async () => {
  const fake = createFakeCli();
  const adapter = startAdapter();
  try {
    const sessionId = 's-overlay-commander';
    const mcpServers = {
      super_agent: { command: process.execPath, args: ['-v'] },
      browser: { command: process.execPath, args: ['browser.js'] },
    };
    await runTurnWithOverlay(adapter, fake, sessionId, { systemAppend: 'COMMANDER-RULES', mcpServers });

    const overlay = readOverlay(sessionId);
    assert.deepEqual(Object.keys(overlay.mcpConfig.mcpServers).sort(), ['browser', 'super_agent']);
    assert.ok(overlay.settings.permissions.allow.includes('mcp(super-agent-runtime_super_agent/*)'));
    assert.ok(overlay.settings.permissions.allow.includes('mcp(super-agent-runtime_browser/*)'));
    assert.ok(!overlay.settings.permissions.allow.includes('mcp(super-agent-runtime_pelican/*)'));
    assert.ok(overlay.agentsMd.includes('MCP 服务器 `super-agent-runtime_super_agent`'));
    const commanderTools = [
      'list_nodes_and_capabilities',
      'dispatch_operator',
      'send_to_operator',
      'inspect_operator',
      'merge_operator_branch',
      'stop_operator',
    ];
    for (const tool of commanderTools) {
      assert.ok(overlay.agentsMd.includes(`\`${tool}\``), `missing commander tool: ${tool}`);
    }
    assert.ok(!overlay.agentsMd.includes('super-agent-runtime_pelican'));
    assert.ok(!overlay.agentsMd.includes('dispatch_to_project_commander'));
    const ruleIdx = overlay.agentsMd.indexOf('## Super Agent 调度工具铁律（Antigravity 运行时）');
    const sysIdx = overlay.agentsMd.indexOf('COMMANDER-RULES');
    assert.ok(ruleIdx === 0, 'dispatch tool rules must appear at the very start of AGENTS.md');
    assert.ok(sysIdx > ruleIdx, 'dispatch tool rules must precede systemAppend');
  } finally {
    await adapter.close();
  }
});

test('Antigravity MCP tool names for global and project Commander stay within 64 characters', async () => {
  const fake = createFakeCli();
  const adapter = startAdapter();
  const toolNameRe = /^[a-zA-Z0-9_-]{1,64}$/;
  const cases = [
    {
      sessionId: 's-tool-name-global',
      serverKey: 'pelican',
      mcpServers: {
        super_agent: {
          command: process.execPath,
          args: ['-v'],
          env: { SUPER_AGENT_MCP_ROLE: 'global' },
        },
        browser: { command: process.execPath, args: ['browser.js'] },
      },
      tools: [
        'dispatch_operator',
        'send_to_operator',
        'inspect_operator',
        'stop_operator',
        'list_projects_metadata',
        'inspect_project_commander',
        'list_nodes_and_capabilities',
        'dispatch_to_project_commander',
        'routing_policy',
      ],
    },
    {
      sessionId: 's-tool-name-commander',
      serverKey: 'super_agent',
      mcpServers: {
        super_agent: { command: process.execPath, args: ['-v'] },
        browser: { command: process.execPath, args: ['browser.js'] },
      },
      tools: [
        'list_nodes_and_capabilities',
        'dispatch_operator',
        'send_to_operator',
        'inspect_operator',
        'merge_operator_branch',
        'stop_operator',
        'routing_policy',
      ],
    },
  ];

  try {
    for (const item of cases) {
      await runTurnWithOverlay(adapter, fake, item.sessionId, {
        systemAppend: 'TOOL-NAME-INVARIANT',
        mcpServers: item.mcpServers,
      });

      const overlay = readOverlay(item.sessionId);
      const superAgentKeys = Object.keys(overlay.mcpConfig.mcpServers).filter((key) => key !== 'browser');
      assert.deepEqual(superAgentKeys, [item.serverKey]);

      const serviceName = `super-agent-runtime_${item.serverKey}`;
      assert.ok(
        overlay.settings.permissions.allow.includes(`mcp(${serviceName}/*)`),
        `allow rule must target ${serviceName}`,
      );
      assert.ok(overlay.agentsMd.includes(`MCP 服务器 \`${serviceName}\``), `AGENTS.md must target ${serviceName}`);

      for (const toolName of item.tools) {
        const fullName = `mcp_${serviceName}_${toolName}`;
        assert.match(fullName, toolNameRe, `${fullName} must match Antigravity's MCP tool name grammar`);
      }
    }
  } finally {
    await adapter.close();
  }
});

test('run_turn reports CWD_NOT_FOUND instead of CLI_NOT_FOUND when cwd is missing', async () => {
  const fake = createFakeCli();
  const adapter = startAdapter();
  try {
    const missingCwd = path.join(fake.dir, 'missing-run-turn-cwd');
    adapter.send({
      type: 'run_turn',
      reqId: 't-missing-cwd',
      sessionId: 's-missing-cwd',
      model: 'gemini-2.5-pro',
      cwd: missingCwd,
      permissionLevel: 'workspace-auto',
      provider: { mode: 'cli', cliPath: fake.bin },
      prompt: 'hi',
    });

    const err = await adapter.waitFor((e) => e.type === 'error' && e.sessionId === 's-missing-cwd');
    assert.equal(err.code, 'CWD_NOT_FOUND');
    assert.match(err.message, /工作目录不存在/);
    assert.ok(err.message.includes(missingCwd));
    assert.equal(adapter.events.some((e) => e.type === 'error' && e.code === 'CLI_NOT_FOUND'), false);
    assert.equal(readInvocationCount(fake), 0);
  } finally {
    await adapter.close();
  }
});

test('cold-start resume reads a pre-turn transcript baseline and reports the real delta', async () => {
  const fake = createFakeCli();
  const transcriptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-transcript-'));
  fs.writeFileSync(
    path.join(transcriptDir, 'conv_transcript.jsonl'),
    `${JSON.stringify({
      event: 'step_update',
      step_update: {
        step_type: 'agent_response',
        state: 'DONE',
        usage: {
          input_tokens: 100,
          output_tokens: 20,
          cache_read_tokens: 50,
          cache_creation_tokens: 10,
          thought_tokens: 4,
        },
      },
    })}\n`,
    'utf8',
  );
  const adapter = startAdapter({
    FAKE_AGY_CONTEXT_MODE: 'transcript-baseline',
    AGY_TRANSCRIPT_DIR: transcriptDir,
  });
  try {
    adapter.send({
      type: 'run_turn',
      reqId: 'transcript-1',
      sessionId: 's-transcript-1',
      model: 'gemini-2.5-pro',
      cwd: fake.dir,
      permissionLevel: 'workspace-auto',
      provider: { mode: 'cli', cliPath: fake.bin },
      providerSessionId: 'conv_transcript',
      prompt: 'hi',
    });
    const done = await adapter.waitFor((e) => e.type === 'turn_completed' && e.sessionId === 's-transcript-1');
    assert.equal(done.providerSessionId, 'conv_transcript');
    assert.deepEqual(done.usage, {
      inputTokens: 60,
      outputTokens: 15,
      cacheReadTokens: 30,
      cacheCreationTokens: 15,
      reasoningTokens: 8,
      costUsd: null,
      inputIncludesCache: false,
    });
  } finally {
    await adapter.close();
    fs.rmSync(transcriptDir, { recursive: true, force: true });
  }
});

test('resumed turn falls back to the post-turn transcript total when result has no usage', async () => {
  const fake = createFakeCli();
  const transcriptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-transcript-post-'));
  fs.writeFileSync(
    path.join(transcriptDir, 'conv_transcript_post.jsonl'),
    `${JSON.stringify({
      event: 'step_update',
      step_update: {
        step_type: 'agent_response',
        state: 'DONE',
        usage: {
          input_tokens: 100,
          output_tokens: 20,
          cache_read_tokens: 50,
          cache_creation_tokens: 10,
          thought_tokens: 4,
        },
      },
    })}\n`,
    'utf8',
  );
  const adapter = startAdapter({
    FAKE_AGY_CONTEXT_MODE: 'transcript-post-only',
    AGY_TRANSCRIPT_DIR: transcriptDir,
  });
  try {
    adapter.send({
      type: 'run_turn',
      reqId: 'transcript-post-1',
      sessionId: 's-transcript-post-1',
      model: 'gemini-2.5-pro',
      cwd: fake.dir,
      permissionLevel: 'workspace-auto',
      provider: { mode: 'cli', cliPath: fake.bin },
      providerSessionId: 'conv_transcript_post',
      prompt: 'hi',
    });
    const done = await adapter.waitFor((e) => e.type === 'turn_completed' && e.sessionId === 's-transcript-post-1');
    assert.equal(done.providerSessionId, 'conv_transcript_post');
    assert.deepEqual(done.usage, {
      inputTokens: 40,
      outputTokens: 7,
      cacheReadTokens: 10,
      cacheCreationTokens: 6,
      reasoningTokens: 3,
      costUsd: null,
      inputIncludesCache: false,
    });
  } finally {
    await adapter.close();
    fs.rmSync(transcriptDir, { recursive: true, force: true });
  }
});

test('compact_session reports CWD_NOT_FOUND instead of CLI_NOT_FOUND when cwd is missing', async () => {
  const fake = createFakeCli();
  const adapter = startAdapter();
  try {
    const missingCwd = path.join(fake.dir, 'missing-compact-cwd');
    adapter.send({
      type: 'compact_session',
      reqId: 'c-missing-cwd',
      sessionId: 's-missing-compact-cwd',
      providerSessionId: 'conv_123',
      model: 'gemini-2.5-pro',
      cwd: missingCwd,
      provider: { mode: 'cli', cliPath: fake.bin },
    });

    const err = await adapter.waitFor((e) => e.type === 'error' && e.reqId === 'c-missing-cwd');
    assert.equal(err.code, 'CWD_NOT_FOUND');
    assert.match(err.message, /工作目录不存在/);
    assert.ok(err.message.includes(missingCwd));
    assert.equal(adapter.events.some((e) => e.type === 'error' && e.code === 'CLI_NOT_FOUND'), false);
    assert.equal(readInvocationCount(fake), 0);
  } finally {
    await adapter.close();
  }
});
