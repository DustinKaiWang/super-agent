// Standalone tests for the codex harness adapter (zero external deps).
// Run with: node --test harnesses/codex/adapter.test.mjs
//
// Spawns adapter.mjs as a real subprocess and drives the stdin/stdout NDJSON
// protocol, using fake `codex` shims in a temp dir as the stand-in CLI.

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_AUTO_COMPACT_TOKENS,
  DEFAULT_CODEX_MODELS,
  detectCodexNativeSandboxSupport,
  formatToolOutput,
  parseCmdShim,
  quoteWinArg,
  resolveTurnPermission,
  resolveAutoCompactTokens,
} from './adapter.mjs';

const IS_WIN = process.platform === 'win32';
const adapterPath = fileURLToPath(new URL('./adapter.mjs', import.meta.url));

// Find the `-c model_reasoning_effort="..."` pair in a codex argv array.
// The flag is a single element (`key="value"`), so match by key prefix.
function findReasoningEffortArgv(argv) {
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i]);
    if (a.startsWith('model_reasoning_effort=')) return { flagIndex: i - 1, value: a };
  }
  return null;
}

function hasFlagValue(argv, flag, value) {
  for (let i = 0; i < argv.length - 1; i++) {
    if (argv[i] === flag && argv[i + 1] === value) return true;
  }
  return false;
}

function hasConfigOverride(argv, override) {
  for (let i = 0; i < argv.length - 1; i++) {
    if (argv[i] === '-c' && argv[i + 1] === override) return true;
  }
  return false;
}

/* ============================================================
   FIXTURES: fake codex binaries
   ============================================================ */

const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-adapter-test-'));
process.on('exit', () => {
  try {
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  } catch {
    // best effort
  }
});

function writeFakeScript(name, body) {
  const p = path.join(fixtureDir, name);
  fs.writeFileSync(p, body, 'utf8');
  if (!IS_WIN) fs.chmodSync(p, 0o755);
  return p;
}

// Build a launchable "codex" that execs the given fake script with plain argv.
function makeCodexShim(name, scriptName) {
  if (IS_WIN) {
    // npm cmd-shim layout: the adapter resolves this to node + script.
    const shim = [
      '@SETLOCAL',
      '@IF EXIST "%~dp0\\node.exe" (',
      `  "%~dp0\\node.exe"  "%~dp0\\${scriptName}" %*`,
      ') ELSE (',
      '  @SETLOCAL',
      `  node  "%~dp0\\${scriptName}" %*`,
      ')',
      '',
    ].join('\r\n');
    const p = path.join(fixtureDir, `${name}.cmd`);
    fs.writeFileSync(p, shim, 'utf8');
    return p;
  }
  const p = path.join(fixtureDir, `${name}.sh`);
  fs.writeFileSync(p, `#!/bin/sh\nexec "${process.execPath}" "${path.join(fixtureDir, scriptName)}" "$@"\n`, {
    mode: 0o755,
  });
  return p;
}

const happyScript = writeFakeScript(
  'fake-codex.mjs',
  [
    `const events = [`,
    `  {"type":"thread.started","thread_id":"thread-123"},`,
    `  {"type":"item.completed","item":{"type":"agent_message","text":"hello world"}},`,
    `  {"type":"item.started","item":{"type":"command_execution","id":"c1","command":"echo hi"}},`,
    `  {"type":"item.completed","item":{"type":"command_execution","id":"c1","command":"echo hi","exit_code":0,"aggregated_output":"hi"}},`,
    `  {"type":"turn.completed","usage":{"input_tokens":5,"output_tokens":7,"cached_input_tokens":2}},`,
    `];`,
    `for (const ev of events) process.stdout.write(JSON.stringify(ev) + "\\n");`,
    `process.exit(0);`,
    ``,
  ].join('\n'),
);

const argvScript = writeFakeScript(
  'fake-argv.mjs',
  [
    `process.stdout.write(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:JSON.stringify(process.argv.slice(2))}}) + "\\n");`,
    `process.exit(0);`,
    ``,
  ].join('\n'),
);

// Reports the isolated CODEX_HOME contents (auth.json/config.toml) plus the
// env and argv the adapter launched it with, so SDK-mode tests can assert them.
const inspectHomeScript = writeFakeScript(
  'fake-inspect-home.mjs',
  [
    `import fs from 'node:fs';`,
    `import path from 'node:path';`,
    `const home = process.env.CODEX_HOME || '';`,
    `let auth = null;`,
    `let config = null;`,
    `try { auth = fs.readFileSync(path.join(home, 'auth.json'), 'utf8'); } catch {}`,
    `try { config = fs.readFileSync(path.join(home, 'config.toml'), 'utf8'); } catch {}`,
    `const payload = {`,
    `  auth,`,
    `  config,`,
    `  args: process.argv.slice(2),`,
    `  env: {`,
    `    OPENAI_API_KEY: process.env.OPENAI_API_KEY ?? null,`,
    `    OPENAI_BASE_URL: process.env.OPENAI_BASE_URL ?? null,`,
    `    CODEX_HOME: home,`,
    `  },`,
    `};`,
    `process.stdout.write(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:JSON.stringify(payload)}}) + "\\n");`,
    `process.exit(0);`,
    ``,
  ].join('\n'),
);

const slowScript = writeFakeScript(
  'fake-slow.mjs',
  [
    `process.stdout.write(JSON.stringify({type:"item.started",item:{type:"command_execution",id:"c1",command:"sleep"}}) + "\\n");`,
    `setTimeout(() => {`,
    `  process.stdout.write(JSON.stringify({type:"turn.completed",usage:{}}) + "\\n");`,
    `  process.exit(0);`,
    `}, 8000);`,
    ``,
  ].join('\n'),
);

const exit1Script = writeFakeScript(
  'fake-exit1.mjs',
  [`process.stderr.write("boom\\n");`, `process.exit(1);`, ``].join('\n'),
);

const policyErrorScript = writeFakeScript(
  'fake-policy-error.mjs',
  [
    `process.stdout.write(JSON.stringify({type:"error",message:"CreateProcess failed: rejected: blocked by policy"}) + "\\n");`,
    `process.exit(0);`,
    ``,
  ].join('\n'),
);

const bwrapErrorScript = writeFakeScript(
  'fake-bwrap-error.mjs',
  [
    `process.stderr.write("bwrap: No permissions to create a new namespace\\n");`,
    `process.exit(1);`,
    ``,
  ].join('\n'),
);

// Emits mcp_tool_call items whose `error` / `result` payloads are objects in
// the shapes Codex produces (object error, MCP content array, plain JSON object).
const mcpToolScript = writeFakeScript(
  'fake-mcp-tool.mjs',
  [
    `const events = [`,
    `  {"type":"item.completed","item":{"type":"mcp_tool_call","id":"m1","tool":"dispatch_operator","status":"failed","error":{"message":"requires approval, policy never"}}},`,
    `  {"type":"item.completed","item":{"type":"mcp_tool_call","id":"m2","tool":"list_nodes_and_capabilities","result":{"content":[{"type":"text","text":"ok"}]}}},`,
    `  {"type":"item.completed","item":{"type":"mcp_tool_call","id":"m3","tool":"inspect_operator","result":{"foo":"bar","n":2}}},`,
    `  {"type":"turn.completed","usage":{}},`,
    `];`,
    `for (const ev of events) process.stdout.write(JSON.stringify(ev) + "\\n");`,
    `process.exit(0);`,
    ``,
  ].join('\n'),
);

// Multi-step turn: an opening preamble agent_message, a tool call, then a
// final summary agent_message — the turn_completed summary must be the final
// one, not the preamble.
const multiStepScript = writeFakeScript(
  'fake-multistep.mjs',
  [
    `const events = [`,
    `  {"type":"thread.started","thread_id":"thread-ms"},`,
    `  {"type":"item.completed","item":{"type":"agent_message","text":"我先确认 package.json..."}},`,
    `  {"type":"item.started","item":{"type":"command_execution","id":"c1","command":"echo step"}},`,
    `  {"type":"item.completed","item":{"type":"command_execution","id":"c1","command":"echo step","exit_code":0,"aggregated_output":"step"}},`,
    `  {"type":"item.completed","item":{"type":"agent_message","text":"  全部步骤已完成，最终总结如下。  "}},`,
    `  {"type":"turn.completed","usage":{}},`,
    `];`,
    `for (const ev of events) process.stdout.write(JSON.stringify(ev) + "\\n");`,
    `process.exit(0);`,
    ``,
  ].join('\n'),
);

// Only an empty/whitespace agent_message: summary must fall back to the
// default copy.
const blankMessageScript = writeFakeScript(
  'fake-blank-message.mjs',
  [
    `const events = [`,
    `  {"type":"item.completed","item":{"type":"agent_message","text":"   "}},`,
    `  {"type":"turn.completed","usage":{}},`,
    `];`,
    `for (const ev of events) process.stdout.write(JSON.stringify(ev) + "\\n");`,
    `process.exit(0);`,
    ``,
  ].join('\n'),
);

// Only tool calls, no agent_message at all: summary must fall back to the
// default copy.
const noMessageScript = writeFakeScript(
  'fake-no-message.mjs',
  [
    `const events = [`,
    `  {"type":"item.started","item":{"type":"command_execution","id":"c1","command":"echo step"}},`,
    `  {"type":"item.completed","item":{"type":"command_execution","id":"c1","command":"echo step","exit_code":0,"aggregated_output":"step"}},`,
    `  {"type":"turn.completed","usage":{}},`,
    `];`,
    `for (const ev of events) process.stdout.write(JSON.stringify(ev) + "\\n");`,
    `process.exit(0);`,
    ``,
  ].join('\n'),
);

// One long single agent_message: summary must be truncated to 160 chars.
const longMessageScript = writeFakeScript(
  'fake-long-message.mjs',
  [
    `const text = "x".repeat(400);`,
    `const events = [`,
    `  {"type":"item.completed","item":{"type":"agent_message","text":text}},`,
    `  {"type":"turn.completed","usage":{}},`,
    `];`,
    `for (const ev of events) process.stdout.write(JSON.stringify(ev) + "\\n");`,
    `process.exit(0);`,
    ``,
  ].join('\n'),
);

const reasoningUsageScript = writeFakeScript(
  'fake-reasoning-usage.mjs',
  [
    `const events = [`,
    `  {"type":"thread.started","thread_id":"thread-reasoning"},`,
    `  {"type":"item.completed","item":{"type":"agent_message","text":"ok"}},`,
    `  {"type":"turn.completed","usage":{"input_tokens":100,"output_tokens":40,"cached_input_tokens":10,"reasoning_output_tokens":12,"cache_creation_input_tokens":7}},`,
    `];`,
    `for (const ev of events) process.stdout.write(JSON.stringify(ev) + "\\n");`,
    `process.exit(0);`,
    ``,
  ].join('\n'),
);

const reasoningUsageShim = makeCodexShim('codex-reasoning-usage', 'fake-reasoning-usage.mjs');
const multiStepShim = makeCodexShim('codex-multistep', 'fake-multistep.mjs');
const blankMessageShim = makeCodexShim('codex-blank-message', 'fake-blank-message.mjs');
const noMessageShim = makeCodexShim('codex-no-message', 'fake-no-message.mjs');
const longMessageShim = makeCodexShim('codex-long-message', 'fake-long-message.mjs');

const happyShim = makeCodexShim('codex-happy', 'fake-codex.mjs');
const argvShim = makeCodexShim('codex-argv', 'fake-argv.mjs');
const inspectHomeShim = makeCodexShim('codex-inspect-home', 'fake-inspect-home.mjs');
const slowShim = makeCodexShim('codex-slow', 'fake-slow.mjs');
const exit1Shim = makeCodexShim('codex-exit1', 'fake-exit1.mjs');
const mcpToolShim = makeCodexShim('codex-mcp-tool', 'fake-mcp-tool.mjs');
const policyErrorShim = makeCodexShim('codex-policy-error', 'fake-policy-error.mjs');
const bwrapErrorShim = makeCodexShim('codex-bwrap-error', 'fake-bwrap-error.mjs');

/* ============================================================
   ADAPTER SESSION DRIVER
   ============================================================ */

const sessions = new Set();

class AdapterSession {
  constructor(extraEnv = {}) {
    this.extraEnv = extraEnv;
    this.events = [];
    this.stderr = '';
    this.waiters = [];
    this.exitPromise = new Promise((resolve) => {
      this.resolveExit = resolve;
    });
  }

  start() {
    // Blank out host auto-compact overrides by default so tests are hermetic;
    // individual tests opt in via extraEnv.
    const env = {
      ...process.env,
      CODEX_AUTO_COMPACT_TOKENS: '',
      SUPER_AGENT_AUTO_COMPACT_TOKENS: '',
      SUPER_AGENT_CODEX_FORCE_SANDBOX: '',
      ...this.extraEnv,
    };
    this.child = spawn(process.execPath, [adapterPath], { stdio: ['pipe', 'pipe', 'pipe'], env });
    sessions.add(this);
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk) => {
      this.stderr += chunk;
    });
    this.rl = readline.createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.rl.on('line', (line) => {
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        return;
      }
      this.events.push(ev);
      for (let i = this.waiters.length - 1; i >= 0; i--) {
        const w = this.waiters[i];
        try {
          if (w.check(ev)) {
            clearTimeout(w.timer);
            this.waiters.splice(i, 1);
            w.resolve(ev);
          }
        } catch {
          // keep waiting on checker errors
        }
      }
    });
    this.child.on('exit', (code) => {
      this.exitCode = code;
      this.resolveExit(code);
    });
    this.child.on('error', () => {
      this.exitCode ??= -1;
      this.resolveExit(-1);
    });
    return this;
  }

  send(obj) {
    this.child.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  sendRaw(text) {
    this.child.stdin.write(`${text}\n`);
  }

  waitFor(check, timeout = 15000, desc = 'event') {
    const existing = this.events.find(check);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const w = {
        check,
        resolve,
        desc,
        timer: setTimeout(() => {
          const i = this.waiters.indexOf(w);
          if (i !== -1) this.waiters.splice(i, 1);
          const types = this.events.map((e) => e.type).join(',');
          reject(new Error(`timeout waiting for ${desc}; seen [${types}]`));
        }, timeout),
      };
      this.waiters.push(w);
    });
  }

  async close() {
    if (this.child.stdin.writable) this.child.stdin.end();
    await this.exitPromise;
    sessions.delete(this);
    return this.exitCode;
  }

  kill() {
    try {
      this.child.kill();
    } catch {
      // ignore
    }
    sessions.delete(this);
  }
}

test.after(() => {
  for (const s of sessions) s.kill();
});

/* ============================================================
   TESTS
   ============================================================ */

test('adapter.mjs passes node --check', () => {
  const res = spawnSync(process.execPath, ['--check', adapterPath], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr || res.stdout || 'syntax check failed');
});

test('probe reports CLI_NOT_FOUND for a missing binary', async () => {
  const s = new AdapterSession().start();
  try {
    s.send({
      type: 'probe',
      reqId: 'p1',
      provider: { cliPath: path.join(fixtureDir, 'no-such-codex.exe') },
    });
    const ev = await s.waitFor((e) => e.type === 'probe_result', 15000, 'probe_result');
    assert.equal(ev.reqId, 'p1');
    assert.equal(ev.cliStatus.ok, false);
    assert.equal(ev.cliStatus.binary, path.join(fixtureDir, 'no-such-codex.exe'));
    assert.match(ev.cliStatus.message, /未检测到本机 codex CLI/);
    assert.deepEqual(ev.models, DEFAULT_CODEX_MODELS);
    assert.deepEqual(ev.features, { resume: true, modelSwitchInSession: true, mcp: true });
    assert.equal(ev.version, '0.1.0');
  } finally {
    await s.close();
  }
});

test('probe detects an executable binary and falls back on model discovery', async () => {
  const s = new AdapterSession().start();
  try {
    // `node --version` succeeds; `node debug models` fails -> fallback tag.
    s.send({ type: 'probe', reqId: 'p2', provider: { cliPath: process.execPath } });
    const ev = await s.waitFor((e) => e.type === 'probe_result', 20000, 'probe_result');
    assert.equal(ev.reqId, 'p2');
    assert.equal(ev.cliStatus.ok, true);
    assert.equal(ev.cliStatus.binary, process.execPath);
    assert.ok(ev.cliStatus.version.startsWith('v'), ev.cliStatus.version);
    assert.match(ev.cliStatus.message, /Codex CLI 可用/);
    assert.match(ev.cliStatus.message, /模型源:fallback:exit/);
    assert.deepEqual(ev.models, DEFAULT_CODEX_MODELS);
  } finally {
    await s.close();
  }
});

test('run_turn reports CLI_NOT_FOUND when the binary is missing', async () => {
  const s = new AdapterSession().start();
  try {
    s.send({
      type: 'run_turn',
      sessionId: 's-notfound',
      provider: { mode: 'cli', cliPath: path.join(fixtureDir, 'no-such-codex.exe') },
      prompt: 'hi',
    });
    const ev = await s.waitFor((e) => e.type === 'error' && e.sessionId === 's-notfound');
    assert.equal(ev.code, 'CLI_NOT_FOUND');
    assert.match(ev.message, /未检测到本机 codex CLI/);
  } finally {
    await s.close();
  }
});

test('run_turn reports CONFIG_REQUIRED for sdk mode without an API key', async () => {
  const s = new AdapterSession().start();
  try {
    // process.execPath exists, so discovery passes and the SDK key check fires.
    s.send({
      type: 'run_turn',
      sessionId: 's-nokey',
      provider: { mode: 'sdk', cliPath: process.execPath },
      prompt: 'hi',
    });
    const ev = await s.waitFor((e) => e.type === 'error' && e.sessionId === 's-nokey');
    assert.equal(ev.code, 'CONFIG_REQUIRED');
    assert.match(ev.message, /API Key/);
  } finally {
    await s.close();
  }
});

test('sdk mode seeds auth.json and config.toml for api key, base url and custom headers', async () => {
  const s = new AdapterSession().start();
  try {
    s.send({
      type: 'run_turn',
      sessionId: 's-sdk-home',
      provider: {
        mode: 'sdk',
        cliPath: inspectHomeShim,
        apiKey: 'sk-test-123',
        baseUrl: 'https://opencode.ai/zen/go/v1',
        customHeaders: 'x-opencode-session: {{session_id}}',
      },
      cwd: fixtureDir,
      prompt: 'hi',
    });
    const delta = await s.waitFor(
      (e) => e.type === 'assistant_delta' && e.sessionId === 's-sdk-home',
      15000,
      'assistant_delta',
    );
    const info = JSON.parse(delta.text);

    // auth.json must let the isolated CODEX_HOME resolve the API key.
    assert.ok(info.auth, 'auth.json should exist');
    assert.equal(JSON.parse(info.auth).OPENAI_API_KEY, 'sk-test-123');

    // config.toml must declare the provider, base url, env key and headers.
    assert.ok(info.config, 'config.toml should exist');
    assert.match(info.config, /model_provider = "super_agent"/);
    assert.match(info.config, /\[model_providers\.super_agent\]/);
    assert.match(info.config, /base_url = "https:\/\/opencode\.ai\/zen\/go\/v1"/);
    assert.match(info.config, /env_key = "OPENAI_API_KEY"/);
    assert.match(info.config, /wire_api = "responses"/);
    assert.match(info.config, /\[model_providers\.super_agent\.http_headers\]/);
    // Hyphenated header names must be quoted and the session template expanded.
    assert.match(info.config, /"x-opencode-session" = "s-sdk-home"/);
    // Auto-compact threshold is a bare TOML integer (never quoted) at top level.
    assert.match(info.config, /^model_auto_compact_token_limit = 120000$/m);
    assert.ok(!info.config.includes('model_auto_compact_token_limit = "120000"'));
    const compactIdx = info.args.indexOf('model_auto_compact_token_limit=120000');
    assert.ok(compactIdx > 0, JSON.stringify(info.args));
    assert.equal(info.args[compactIdx - 1], '-c');

    // Env still carries the key and base url for good measure.
    assert.equal(info.env.OPENAI_API_KEY, 'sk-test-123');
    assert.equal(info.env.OPENAI_BASE_URL, 'https://opencode.ai/zen/go/v1');

    // The legacy openai_base_url flag must be gone now that base_url is in config.
    assert.ok(!info.args.some((a) => a.includes('openai_base_url')), JSON.stringify(info.args));
  } finally {
    await s.close();
  }
});

test('run_turn streams happy-path events end to end', async () => {
  const s = new AdapterSession().start();
  try {
    s.send({
      type: 'run_turn',
      sessionId: 's-happy',
      provider: { mode: 'cli', cliPath: happyShim },
      cwd: fixtureDir,
      prompt: 'hi',
    });
    const delta = await s.waitFor(
      (e) => e.type === 'assistant_delta' && e.sessionId === 's-happy',
      15000,
      'assistant_delta',
    );
    assert.equal(delta.text, 'hello world');

    const toolCall = await s.waitFor(
      (e) => e.type === 'tool_call' && e.callId === 'c1',
      5000,
      'tool_call',
    );
    assert.equal(toolCall.tool, 'Bash');
    assert.equal(toolCall.input, 'echo hi');

    const toolResult = await s.waitFor(
      (e) => e.type === 'tool_result' && e.callId === 'c1',
      5000,
      'tool_result',
    );
    assert.equal(toolResult.output, 'hi');
    assert.equal(toolResult.isError, false);

    const done = await s.waitFor(
      (e) => e.type === 'turn_completed' && e.sessionId === 's-happy',
      5000,
      'turn_completed',
    );
    assert.equal(done.providerSessionId, 'thread-123');
    assert.equal(done.text, 'hello world');
    assert.equal(done.summary, 'hello world');
    assert.deepEqual(done.usage, {
      inputTokens: 5,
      outputTokens: 7,
      cacheReadTokens: 2,
      costUsd: null,
      inputIncludesCache: true,
    });
    // Codex only exposes turn-wide aggregate usage, never a single-request
    // context occupancy: scope must be explicit and contextTokens omitted.
    assert.equal(done.contextTokensScope, 'turn-total');
    assert.equal(Object.prototype.hasOwnProperty.call(done, 'contextTokens'), false);
  } finally {
    await s.close();
  }
});

test('run_turn extracts reasoning/cache-creation tokens and marks inputIncludesCache', async () => {
  const s = new AdapterSession().start();
  try {
    s.send({
      type: 'run_turn',
      sessionId: 's-reasoning',
      provider: { mode: 'cli', cliPath: reasoningUsageShim },
      cwd: fixtureDir,
      prompt: 'hi',
    });
    const done = await s.waitFor(
      (e) => e.type === 'turn_completed' && e.sessionId === 's-reasoning',
      15000,
      'turn_completed',
    );
    assert.deepEqual(done.usage, {
      inputTokens: 100,
      outputTokens: 40,
      cacheReadTokens: 10,
      costUsd: null,
      inputIncludesCache: true,
      reasoningTokens: 12,
      cacheCreationTokens: 7,
    });
  } finally {
    await s.close();
  }
});

test('turn_completed.summary picks the final agent_message, not the opening preamble', async () => {
  const s = new AdapterSession().start();
  try {
    s.send({
      type: 'run_turn',
      sessionId: 's-multistep',
      provider: { mode: 'cli', cliPath: multiStepShim },
      cwd: fixtureDir,
      prompt: 'hi',
    });

    const done = await s.waitFor(
      (e) => e.type === 'turn_completed' && e.sessionId === 's-multistep',
      15000,
      'turn_completed',
    );
    // The final (last) agent_message wins; it is also trimmed.
    assert.equal(done.summary, '全部步骤已完成，最终总结如下。');
    // Streaming text still concatenates the whole turn in order.
    assert.equal(done.text, '我先确认 package.json...\n\n  全部步骤已完成，最终总结如下。');
    const deltas = s.events.filter(
      (e) => e.type === 'assistant_delta' && e.sessionId === 's-multistep',
    );
    assert.equal(
      deltas.map((e) => e.text).join(''),
      '我先确认 package.json...\n\n  全部步骤已完成，最终总结如下。  ',
    );
  } finally {
    await s.close();
  }
});

test('turn_completed.summary falls back when all agent_messages are blank', async () => {
  const s = new AdapterSession().start();
  try {
    s.send({
      type: 'run_turn',
      sessionId: 's-blank-message',
      provider: { mode: 'cli', cliPath: blankMessageShim },
      cwd: fixtureDir,
      prompt: 'hi',
    });
    const done = await s.waitFor(
      (e) => e.type === 'turn_completed' && e.sessionId === 's-blank-message',
      15000,
      'turn_completed',
    );
    assert.equal(done.summary, '本轮任务已执行完成。');
    assert.equal(done.text, '本轮任务已执行完成。');
  } finally {
    await s.close();
  }
});

test('turn_completed.summary falls back when no agent_message is emitted', async () => {
  const s = new AdapterSession().start();
  try {
    s.send({
      type: 'run_turn',
      sessionId: 's-no-message',
      provider: { mode: 'cli', cliPath: noMessageShim },
      cwd: fixtureDir,
      prompt: 'hi',
    });
    const done = await s.waitFor(
      (e) => e.type === 'turn_completed' && e.sessionId === 's-no-message',
      15000,
      'turn_completed',
    );
    assert.equal(done.summary, '本轮任务已执行完成。');
    assert.equal(done.text, '本轮任务已执行完成。');
  } finally {
    await s.close();
  }
});

test('turn_completed.summary truncates a single long agent_message to 160 chars', async () => {
  const s = new AdapterSession().start();
  try {
    s.send({
      type: 'run_turn',
      sessionId: 's-long-message',
      provider: { mode: 'cli', cliPath: longMessageShim },
      cwd: fixtureDir,
      prompt: 'hi',
    });
    const done = await s.waitFor(
      (e) => e.type === 'turn_completed' && e.sessionId === 's-long-message',
      15000,
      'turn_completed',
    );
    assert.equal(done.summary.length, 160);
    assert.ok(done.summary.startsWith('x'.repeat(160)));
  } finally {
    await s.close();
  }
});

test('mcp_tool_call object error/result is rendered as readable text, never [object Object]', async () => {
  const s = new AdapterSession().start();
  try {
    s.send({
      type: 'run_turn',
      sessionId: 's-mcp-tool',
      provider: { mode: 'cli', cliPath: mcpToolShim },
      cwd: fixtureDir,
      prompt: 'hi',
    });

    const errResult = await s.waitFor(
      (e) => e.type === 'tool_result' && e.callId === 'm1',
      15000,
      'tool_result m1',
    );
    assert.equal(errResult.output, 'requires approval, policy never');
    assert.equal(errResult.isError, true);
    assert.ok(!errResult.output.includes('[object Object]'));

    const contentResult = await s.waitFor(
      (e) => e.type === 'tool_result' && e.callId === 'm2',
      5000,
      'tool_result m2',
    );
    assert.equal(contentResult.output, 'ok');
    assert.equal(contentResult.isError, false);

    const jsonResult = await s.waitFor(
      (e) => e.type === 'tool_result' && e.callId === 'm3',
      5000,
      'tool_result m3',
    );
    assert.match(jsonResult.output, /"foo": "bar"/);
    assert.ok(!jsonResult.output.includes('[object Object]'));
  } finally {
    await s.close();
  }
});

test('formatToolOutput unwraps objects instead of stringifying to [object Object]', () => {
  assert.equal(formatToolOutput(null), '');
  assert.equal(formatToolOutput(undefined), '');
  assert.equal(formatToolOutput('plain'), 'plain');
  assert.equal(formatToolOutput({ message: 'requires approval, policy never' }), 'requires approval, policy never');
  assert.equal(formatToolOutput({ content: [{ type: 'text', text: 'ok' }] }), 'ok');
  assert.equal(formatToolOutput([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }]), 'ab');
  const json = formatToolOutput({ foo: 'bar' });
  assert.match(json, /"foo": "bar"/);
  assert.ok(!json.includes('[object Object]'));
});

test('detectCodexNativeSandboxSupport maps win32 to policy-blocked without probing', () => {
  let reads = 0;
  let spawns = 0;
  const result = detectCodexNativeSandboxSupport({
    platform: 'win32',
    env: {},
    cache: new Map(),
    readFileSync: () => {
      reads += 1;
      return '0\n';
    },
    spawnSync: () => {
      spawns += 1;
      return { status: 0 };
    },
  });
  assert.deepEqual(result, { supported: false, reason: 'windows-sandbox-blocked-by-policy' });
  assert.equal(reads, 0);
  assert.equal(spawns, 0);
});

test('detectCodexNativeSandboxSupport checks and caches Linux user namespaces', () => {
  let reads = 0;
  let spawns = 0;
  const maxZeroCache = new Map();
  const maxZeroDeps = {
    platform: 'linux',
    env: {},
    cache: maxZeroCache,
    readFileSync: (procPath) => {
      reads += 1;
      assert.equal(procPath, '/proc/sys/user/max_user_namespaces');
      return '0\n';
    },
    spawnSync: () => {
      spawns += 1;
      return { status: 0 };
    },
  };
  assert.deepEqual(detectCodexNativeSandboxSupport(maxZeroDeps), {
    supported: false,
    reason: 'linux-userns-unavailable',
  });
  assert.deepEqual(detectCodexNativeSandboxSupport(maxZeroDeps), {
    supported: false,
    reason: 'linux-userns-unavailable',
  });
  assert.equal(reads, 1);
  assert.equal(spawns, 0);

  for (const probeResult of [
    { status: 1 },
    { status: null, error: Object.assign(new Error('unshare EPERM'), { code: 'EPERM' }) },
    { status: null, error: Object.assign(new Error('unshare EINVAL'), { code: 'EINVAL' }) },
  ]) {
    let unshareCalls = 0;
    const deps = {
      platform: 'linux',
      env: {},
      cache: new Map(),
      readFileSync: () => '63453\n',
      spawnSync: (binary, args, options) => {
        unshareCalls += 1;
        assert.equal(binary, 'unshare');
        assert.deepEqual(args, ['--user', 'true']);
        assert.equal(options.timeout, 1000);
        return probeResult;
      },
    };
    assert.deepEqual(detectCodexNativeSandboxSupport(deps), {
      supported: false,
      reason: 'linux-userns-unavailable',
    });
    assert.deepEqual(detectCodexNativeSandboxSupport(deps), {
      supported: false,
      reason: 'linux-userns-unavailable',
    });
    assert.equal(unshareCalls, 1);
  }
});

test('detectCodexNativeSandboxSupport caches injected deps without cross-test pollution', () => {
  let successSpawns = 0;
  const successDeps = {
    platform: 'linux',
    env: {},
    readFileSync: () => '63453\n',
    spawnSync: () => {
      successSpawns += 1;
      return { status: 0 };
    },
  };
  assert.deepEqual(detectCodexNativeSandboxSupport(successDeps), {
    supported: true,
    reason: null,
  });
  assert.deepEqual(detectCodexNativeSandboxSupport(successDeps), {
    supported: true,
    reason: null,
  });
  assert.equal(successSpawns, 1);

  let blockedSpawns = 0;
  const blockedDeps = {
    platform: 'linux',
    env: {},
    readFileSync: () => '0\n',
    spawnSync: () => {
      blockedSpawns += 1;
      return { status: 0 };
    },
  };
  assert.deepEqual(detectCodexNativeSandboxSupport(blockedDeps), {
    supported: false,
    reason: 'linux-userns-unavailable',
  });
  assert.equal(blockedSpawns, 0);
});

test('detectCodexNativeSandboxSupport accepts usable Linux userns and darwin', () => {
  let unshareCalls = 0;
  const linux = detectCodexNativeSandboxSupport({
    platform: 'linux',
    env: {},
    cache: new Map(),
    readFileSync: () => '63453\n',
    spawnSync: () => {
      unshareCalls += 1;
      return { status: 0 };
    },
  });
  assert.deepEqual(linux, { supported: true, reason: null });
  assert.equal(unshareCalls, 1);

  let darwinCalls = 0;
  const darwin = detectCodexNativeSandboxSupport({
    platform: 'darwin',
    env: {},
    cache: new Map(),
    readFileSync: () => {
      darwinCalls += 1;
      return '0\n';
    },
    spawnSync: () => {
      darwinCalls += 1;
      return { status: 1 };
    },
  });
  assert.deepEqual(darwin, { supported: true, reason: null });
  assert.equal(darwinCalls, 0);
});

test('SUPER_AGENT_CODEX_FORCE_SANDBOX=1 bypasses probes on win32 and linux', () => {
  for (const platform of ['win32', 'linux']) {
    let probeCalls = 0;
    const result = detectCodexNativeSandboxSupport({
      platform,
      env: { SUPER_AGENT_CODEX_FORCE_SANDBOX: '1' },
      cache: new Map(),
      readFileSync: () => {
        probeCalls += 1;
        return '0\n';
      },
      spawnSync: () => {
        probeCalls += 1;
        return { status: 1 };
      },
    });
    assert.deepEqual(result, { supported: true, reason: null });
    assert.equal(probeCalls, 0);
  }
});

test('win32 workspace-auto downgrades new and resumed turns to bypass', () => {
  const deps = {
    platform: 'win32',
    env: {},
    cache: new Map(),
    readFileSync: () => {
      throw new Error('win32 detection must not read /proc');
    },
    spawnSync: () => {
      throw new Error('win32 detection must not spawn unshare');
    },
  };
  for (const providerSessionId of [undefined, 'thread-win-resume']) {
    const plan = resolveTurnPermission({ permissionLevel: 'workspace-auto', providerSessionId }, deps);
    assert.deepEqual(plan.args, ['--dangerously-bypass-approvals-and-sandbox']);
    assert.equal(plan.error, null);
    assert.match(plan.warning, /windows-sandbox-blocked-by-policy/);
  }
});

test('linux without user namespaces downgrades workspace-auto for new and resumed turns', () => {
  let maxZeroSpawns = 0;
  const maxZeroDeps = {
    platform: 'linux',
    env: {},
    cache: new Map(),
    readFileSync: () => '0\n',
    spawnSync: () => {
      maxZeroSpawns += 1;
      return { status: 0 };
    },
  };
  for (const providerSessionId of [undefined, 'thread-linux-resume']) {
    const plan = resolveTurnPermission({ permissionLevel: 'workspace-auto', providerSessionId }, maxZeroDeps);
    assert.deepEqual(plan.args, ['--dangerously-bypass-approvals-and-sandbox']);
    assert.equal(plan.error, null);
    assert.match(plan.warning, /linux-userns-unavailable/);
  }
  assert.equal(maxZeroSpawns, 0);

  for (const probeResult of [
    { status: 1 },
    { status: null, error: Object.assign(new Error('unshare EPERM'), { code: 'EPERM' }) },
    { status: null, error: Object.assign(new Error('unshare EINVAL'), { code: 'EINVAL' }) },
  ]) {
    let unshareCalls = 0;
    const deps = {
      platform: 'linux',
      env: {},
      cache: new Map(),
      readFileSync: () => '63453\n',
      spawnSync: () => {
        unshareCalls += 1;
        return probeResult;
      },
    };
    for (const providerSessionId of [undefined, 'thread-linux-resume']) {
      const plan = resolveTurnPermission({ permissionLevel: 'workspace-auto', providerSessionId }, deps);
      assert.deepEqual(plan.args, ['--dangerously-bypass-approvals-and-sandbox']);
      assert.equal(plan.error, null);
      assert.match(plan.warning, /linux-userns-unavailable/);
    }
    assert.equal(unshareCalls, 1);
  }
});

test('supported Linux userns and darwin keep native workspace-auto and read-only args', () => {
  const linuxDeps = {
    platform: 'linux',
    env: {},
    cache: new Map(),
    readFileSync: () => '63453\n',
    spawnSync: () => ({ status: 0 }),
  };
  const darwinDeps = {
    platform: 'darwin',
    env: {},
    cache: new Map(),
    readFileSync: () => {
      throw new Error('darwin detection must not read /proc');
    },
    spawnSync: () => {
      throw new Error('darwin detection must not spawn unshare');
    },
  };
  for (const deps of [linuxDeps, darwinDeps]) {
    for (const providerSessionId of [undefined, 'thread-native-resume']) {
      const workspace = resolveTurnPermission({ permissionLevel: 'workspace-auto', providerSessionId }, deps);
      assert.deepEqual(
        workspace.args,
        providerSessionId
          ? ['-c', 'sandbox_mode="workspace-write"', '-c', 'approval_policy="never"']
          : ['-s', 'workspace-write', '-c', 'approval_policy="never"'],
      );
      assert.equal(workspace.warning, null);
      assert.equal(workspace.error, null);

      const readOnly = resolveTurnPermission({ permissionLevel: 'read-only', providerSessionId }, deps);
      assert.deepEqual(
        readOnly.args,
        providerSessionId
          ? ['-c', 'sandbox_mode="read-only"', '-c', 'approval_policy="never"']
          : ['-s', 'read-only', '-c', 'approval_policy="never"'],
      );
      assert.equal(readOnly.warning, null);
      assert.equal(readOnly.error, null);
    }
  }
});

test('SUPER_AGENT_CODEX_FORCE_SANDBOX=1 forces native args on win32 and linux', () => {
  for (const platform of ['win32', 'linux']) {
    const deps = {
      platform,
      env: { SUPER_AGENT_CODEX_FORCE_SANDBOX: '1' },
      cache: new Map(),
      readFileSync: () => {
        throw new Error('forced native sandbox must not read /proc');
      },
      spawnSync: () => {
        throw new Error('forced native sandbox must not probe unshare');
      },
    };
    const workspace = resolveTurnPermission({ permissionLevel: 'workspace-auto' }, deps);
    assert.deepEqual(workspace.args, ['-s', 'workspace-write', '-c', 'approval_policy="never"']);
    assert.equal(workspace.warning, null);
    assert.equal(workspace.error, null);

    const readOnly = resolveTurnPermission(
      { permissionLevel: 'read-only', providerSessionId: 'thread-force-resume' },
      deps,
    );
    assert.deepEqual(readOnly.args, ['-c', 'sandbox_mode="read-only"', '-c', 'approval_policy="never"']);
    assert.equal(readOnly.warning, null);
    assert.equal(readOnly.error, null);
  }
});

test('read-only never downgrades to bypass on win32 or Linux without userns', () => {
  const scenarios = [
    {
      reason: 'windows-sandbox-blocked-by-policy',
      deps: {
        platform: 'win32',
        env: {},
        cache: new Map(),
        readFileSync: () => {
          throw new Error('win32 detection must not read /proc');
        },
        spawnSync: () => {
          throw new Error('win32 detection must not spawn unshare');
        },
      },
    },
    {
      reason: 'linux-userns-unavailable',
      deps: {
        platform: 'linux',
        env: {},
        cache: new Map(),
        readFileSync: () => '0\n',
        spawnSync: () => ({ status: 0 }),
      },
    },
    {
      reason: 'linux-userns-unavailable',
      deps: {
        platform: 'linux',
        env: {},
        cache: new Map(),
        readFileSync: () => '63453\n',
        spawnSync: () => ({ status: 1 }),
      },
    },
  ];
  for (const { reason, deps } of scenarios) {
    for (const providerSessionId of [undefined, 'thread-readonly-resume']) {
      const plan = resolveTurnPermission({ permissionLevel: 'read-only', providerSessionId }, deps);
      assert.equal(plan.args.includes('--dangerously-bypass-approvals-and-sandbox'), false);
      assert.deepEqual(plan.args, []);
      assert.equal(plan.warning, null);
      assert.equal(typeof plan.error, 'string');
      assert.match(plan.error, new RegExp(reason));
      assert.match(plan.error, /read-only/);
      assert.match(plan.error, /workspace-auto/);
      assert.match(plan.error, /DeepSeek Harness/);
    }
  }
});

test('full-auto keeps the bypass flag regardless of sandbox support', () => {
  const deps = {
    platform: 'win32',
    env: {},
    cache: new Map(),
    readFileSync: () => {
      throw new Error('full-auto must not probe /proc');
    },
    spawnSync: () => {
      throw new Error('full-auto must not spawn unshare');
    },
  };
  const plan = resolveTurnPermission({ permissionLevel: 'full-auto' }, deps);
  assert.deepEqual(plan.args, ['--dangerously-bypass-approvals-and-sandbox']);
  assert.equal(plan.warning, null);
  assert.equal(plan.error, null);
});

test('run_turn passes args verbatim (spaces, quotes, cmd metachars)', async () => {
  // Force native sandbox so this argv-shape test is independent of host userns.
  const s = new AdapterSession({ SUPER_AGENT_CODEX_FORCE_SANDBOX: '1' }).start();
  const cwd = fixtureDir;
  try {
    s.send({
      type: 'run_turn',
      sessionId: 's-argv',
      provider: { mode: 'cli', cliPath: argvShim },
      cwd,
      prompt: 'hi',
      mcpServers: {
        'srv 1': {
          command: 'C:\\path with space\\tool.exe',
          args: ['a b', 'c"d'],
          env: { 'K&E': 'v%PATH%x' },
        },
      },
    });
    const delta = await s.waitFor(
      (e) => e.type === 'assistant_delta' && e.sessionId === 's-argv',
      15000,
      'assistant_delta',
    );
    const argv = JSON.parse(delta.text);
    const expected = [
      'exec',
      '--json',
      '--skip-git-repo-check',
      '-C',
      cwd,
      '-s',
      'workspace-write',
      '-c',
      'approval_policy="never"',
      '-c',
      'model_auto_compact_token_limit=120000',
      '-c',
      // TOML basic-string escaping (parity with Python `json.dumps`):
      // each literal backslash of the command path must be doubled.
      'mcp_servers.srv_1.command="C:\\\\path with space\\\\tool.exe"',
      '-c',
      'mcp_servers.srv_1.args=["a b", "c\\"d"]',
      '-c',
      'mcp_servers.srv_1.env.K&E="v%PATH%x"',
      '-c',
      'mcp_servers.srv_1.default_tools_approval_mode="approve"',
      '-',
    ];
    assert.deepEqual(argv, expected);
  } finally {
    await s.close();
  }
});

test('run_turn honors SUPER_AGENT_CODEX_FORCE_SANDBOX=1 for workspace-auto and read-only', async () => {
  const forceEnv = { SUPER_AGENT_CODEX_FORCE_SANDBOX: '1' };

  const workspaceNew = await runArgvTurn('s-force-workspace-new', forceEnv, {
    permissionLevel: 'workspace-auto',
  });
  assert.ok(hasFlagValue(workspaceNew, '-s', 'workspace-write'), workspaceNew.join(' '));
  assert.ok(hasConfigOverride(workspaceNew, 'approval_policy="never"'), workspaceNew.join(' '));
  assert.ok(!workspaceNew.includes('--dangerously-bypass-approvals-and-sandbox'));

  const workspaceResume = await runArgvTurn('s-force-workspace-resume', forceEnv, {
    permissionLevel: 'workspace-auto',
    providerSessionId: 'thread-force-workspace',
  });
  assert.ok(
    hasConfigOverride(workspaceResume, 'sandbox_mode="workspace-write"'),
    workspaceResume.join(' '),
  );
  assert.ok(hasConfigOverride(workspaceResume, 'approval_policy="never"'));
  assert.ok(!workspaceResume.includes('--dangerously-bypass-approvals-and-sandbox'));

  const readOnlyNew = await runArgvTurn('s-force-readonly-new', forceEnv, {
    permissionLevel: 'read-only',
  });
  assert.ok(hasFlagValue(readOnlyNew, '-s', 'read-only'), readOnlyNew.join(' '));
  assert.ok(hasConfigOverride(readOnlyNew, 'approval_policy="never"'));
  assert.ok(!readOnlyNew.includes('--dangerously-bypass-approvals-and-sandbox'));

  const readOnlyResume = await runArgvTurn('s-force-readonly-resume', forceEnv, {
    permissionLevel: 'read-only',
    providerSessionId: 'thread-force-readonly',
  });
  assert.ok(
    hasConfigOverride(readOnlyResume, 'sandbox_mode="read-only"'),
    readOnlyResume.join(' '),
  );
  assert.ok(!readOnlyResume.includes('--dangerously-bypass-approvals-and-sandbox'));
});

test('runtime policy and bwrap failures append actionable root-cause hints', async () => {
  const policySession = new AdapterSession({ SUPER_AGENT_CODEX_FORCE_SANDBOX: '1' }).start();
  try {
    policySession.send({
      type: 'run_turn',
      sessionId: 's-policy-hint',
      provider: { mode: 'cli', cliPath: policyErrorShim },
      cwd: fixtureDir,
      prompt: 'hi',
      permissionLevel: 'workspace-auto',
    });
    const policyError = await policySession.waitFor(
      (e) => e.type === 'error' && e.sessionId === 's-policy-hint',
      15000,
      'policy error',
    );
    assert.equal(policyError.code, 'CODEX_ERROR');
    assert.match(policyError.message, /blocked by policy/);
    assert.match(policyError.message, /根因提示：/);
    assert.match(policyError.message, /SUPER_AGENT_CODEX_FORCE_SANDBOX=1/);
    assert.match(policyError.message, /workspace-auto/);
  } finally {
    await policySession.close();
  }

  const bwrapSession = new AdapterSession({ SUPER_AGENT_CODEX_FORCE_SANDBOX: '1' }).start();
  try {
    bwrapSession.send({
      type: 'run_turn',
      sessionId: 's-bwrap-hint',
      provider: { mode: 'cli', cliPath: bwrapErrorShim },
      cwd: fixtureDir,
      prompt: 'hi',
      permissionLevel: 'workspace-auto',
    });
    const bwrapError = await bwrapSession.waitFor(
      (e) => e.type === 'error' && e.sessionId === 's-bwrap-hint',
      15000,
      'bwrap error',
    );
    assert.equal(bwrapError.code, 'CLI_EXIT_ERROR');
    assert.match(bwrapError.message, /bwrap: No permissions to create a new namespace/);
    assert.match(bwrapError.message, /根因提示：/);
    assert.match(bwrapError.message, /user namespace/);
    assert.match(bwrapError.message, /workspace-auto/);
  } finally {
    await bwrapSession.close();
  }
});

// Unified reasoningEffort: real turns map the tier onto
// `-c model_reasoning_effort="..."` right after the sandbox flags; absent,
// empty, 'auto' or unknown values must not append the flag at all.
test('run_turn maps reasoningEffort tiers onto model_reasoning_effort', async () => {
  const cases = [
    ['low', 'low'],
    ['medium', 'medium'],
    ['high', 'high'],
    ['max', 'xhigh'],
    ['minimal', 'minimal'],
    ['xhigh', 'xhigh'],
  ];
  for (const [input, mapped] of cases) {
    const s = new AdapterSession().start();
    try {
      s.send({
        type: 'run_turn',
        sessionId: `s-effort-${input}`,
        provider: { mode: 'cli', cliPath: argvShim },
        cwd: fixtureDir,
        prompt: 'hi',
        reasoningEffort: input,
      });
      const delta = await s.waitFor(
        (e) => e.type === 'assistant_delta' && e.sessionId === `s-effort-${input}`,
        15000,
        'assistant_delta',
      );
      const argv = JSON.parse(delta.text);
      const hit = findReasoningEffortArgv(argv);
      assert.ok(hit, `expected model_reasoning_effort in argv for ${input}: ${argv.join(' ')}`);
      assert.equal(argv[hit.flagIndex], '-c');
      assert.equal(hit.value, `model_reasoning_effort="${mapped}"`);
    } finally {
      await s.close();
    }
  }
});

test('run_turn omits model_reasoning_effort for auto / empty / unknown / missing', async () => {
  const cases = [
    ['s-effort-auto', 'auto'],
    ['s-effort-empty', ''],
    ['s-effort-unknown', 'ultra'],
    ['s-effort-missing', undefined],
  ];
  for (const [sessionId, value] of cases) {
    const s = new AdapterSession().start();
    try {
      const sendObj = {
        type: 'run_turn',
        sessionId,
        provider: { mode: 'cli', cliPath: argvShim },
        cwd: fixtureDir,
        prompt: 'hi',
      };
      if (value !== undefined) sendObj.reasoningEffort = value;
      s.send(sendObj);
      const delta = await s.waitFor(
        (e) => e.type === 'assistant_delta' && e.sessionId === sessionId,
        15000,
        'assistant_delta',
      );
      const argv = JSON.parse(delta.text);
      assert.ok(
        !argv.some((a) => String(a).includes('model_reasoning_effort')),
        `unexpected model_reasoning_effort flag for ${sessionId}: ${argv.join(' ')}`,
      );
    } finally {
      await s.close();
    }
  }
});

test('probe turns (test_ session ids) keep model_reasoning_effort="low"', async () => {
  const s = new AdapterSession().start();
  try {
    s.send({
      type: 'run_turn',
      sessionId: 'test_probe-effort',
      provider: { mode: 'cli', cliPath: argvShim },
      cwd: fixtureDir,
      prompt: 'hi',
      reasoningEffort: 'max',
    });
    const delta = await s.waitFor(
      (e) => e.type === 'assistant_delta' && e.sessionId === 'test_probe-effort',
      15000,
      'assistant_delta',
    );
    const argv = JSON.parse(delta.text);
    const hit = findReasoningEffortArgv(argv);
    assert.ok(hit, `expected model_reasoning_effort in probe argv: ${argv.join(' ')}`);
    assert.equal(argv[hit.flagIndex], '-c');
    assert.equal(hit.value, 'model_reasoning_effort="low"');
    // The probe must not honor an explicit reasoningEffort of its own.
    assert.ok(
      !argv.includes('model_reasoning_effort="xhigh"'),
      `probe must stay low, got: ${argv.join(' ')}`,
    );
  } finally {
    await s.close();
  }
});

test('cancel stops the turn and the adapter exits cleanly on stdin EOF', async () => {
  const s = new AdapterSession().start();
  try {
    s.send({
      type: 'run_turn',
      sessionId: 's-cancel',
      provider: { mode: 'cli', cliPath: slowShim },
      cwd: fixtureDir,
      prompt: 'hi',
    });
    await s.waitFor(
      (e) => e.type === 'tool_call' && e.sessionId === 's-cancel',
      15000,
      'tool_call (turn started)',
    );
    s.send({ type: 'cancel', sessionId: 's-cancel' });
    await new Promise((r) => setTimeout(r, 700));
    assert.ok(
      !s.events.some((e) => e.type === 'turn_completed' || e.type === 'error'),
      `unexpected post-cancel events: ${JSON.stringify(s.events)}`,
    );
  } finally {
    const code = await s.close();
    assert.equal(code, 0);
  }
});

test('nonzero exit surfaces CLI_EXIT_ERROR with stderr tail', async () => {
  const s = new AdapterSession().start();
  try {
    s.send({
      type: 'run_turn',
      sessionId: 's-exit1',
      provider: { mode: 'cli', cliPath: exit1Shim },
      cwd: fixtureDir,
      prompt: 'hi',
    });
    const ev = await s.waitFor((e) => e.type === 'error' && e.sessionId === 's-exit1');
    assert.equal(ev.code, 'CLI_EXIT_ERROR');
    assert.match(ev.message, /boom/);
  } finally {
    await s.close();
  }
});

test('invalid JSON input yields INVALID_JSON and keeps serving', async () => {
  const s = new AdapterSession().start();
  try {
    s.sendRaw('this is not json');
    const ev = await s.waitFor((e) => e.type === 'error' && e.code === 'INVALID_JSON');
    assert.ok(ev.message);
    // The adapter must stay alive: a follow-up probe still answers.
    s.send({ type: 'probe', reqId: 'p-after', provider: { cliPath: path.join(fixtureDir, 'nope.exe') } });
    const probe = await s.waitFor((e) => e.type === 'probe_result' && e.reqId === 'p-after', 15000, 'probe_result');
    assert.equal(probe.cliStatus.ok, false);
  } finally {
    await s.close();
  }
});

test('compact_session is reported as unsupported', async () => {
  const s = new AdapterSession().start();
  try {
    s.send({ type: 'compact_session', sessionId: 's-compact', reqId: 'r-compact' });
    const ev = await s.waitFor((e) => e.type === 'error' && e.code === 'COMPACT_UNSUPPORTED');
    assert.equal(ev.sessionId, 's-compact');
    assert.equal(ev.reqId, 'r-compact');
  } finally {
    await s.close();
  }
});

async function runInspectTurn(sessionId, provider, extraEnv = {}) {
  const s = new AdapterSession(extraEnv).start();
  try {
    s.send({
      type: 'run_turn',
      sessionId,
      provider,
      cwd: fixtureDir,
      prompt: 'hi',
    });
    const delta = await s.waitFor(
      (e) => e.type === 'assistant_delta' && e.sessionId === sessionId,
      15000,
      'assistant_delta',
    );
    return JSON.parse(delta.text);
  } finally {
    await s.close();
  }
}

async function runArgvTurn(sessionId, extraEnv = {}, cmdOptions = {}) {
  const { provider: providerOptions = {}, ...cmdFields } = cmdOptions;
  const s = new AdapterSession(extraEnv).start();
  try {
    s.send({
      type: 'run_turn',
      sessionId,
      provider: { mode: 'cli', cliPath: argvShim, ...providerOptions },
      cwd: fixtureDir,
      prompt: 'hi',
      ...cmdFields,
    });
    const delta = await s.waitFor(
      (e) => e.type === 'assistant_delta' && e.sessionId === sessionId,
      15000,
      'assistant_delta',
    );
    return JSON.parse(delta.text);
  } finally {
    await s.close();
  }
}

test('resolveAutoCompactTokens defaults to 120K, honors overrides and 0 disables', () => {
  assert.equal(DEFAULT_AUTO_COMPACT_TOKENS, 120000);
  assert.equal(resolveAutoCompactTokens({}), 120000);
  assert.equal(resolveAutoCompactTokens({ SUPER_AGENT_AUTO_COMPACT_TOKENS: '200000' }), 200000);
  assert.equal(resolveAutoCompactTokens({ CODEX_AUTO_COMPACT_TOKENS: '150000' }), 150000);
  // CODEX_* wins over SUPER_AGENT_*.
  assert.equal(
    resolveAutoCompactTokens({
      CODEX_AUTO_COMPACT_TOKENS: '150000',
      SUPER_AGENT_AUTO_COMPACT_TOKENS: '200000',
    }),
    150000,
  );
  // Empty CODEX_* falls through to SUPER_AGENT_*.
  assert.equal(
    resolveAutoCompactTokens({
      CODEX_AUTO_COMPACT_TOKENS: '',
      SUPER_AGENT_AUTO_COMPACT_TOKENS: '200000',
    }),
    200000,
  );
  assert.equal(resolveAutoCompactTokens({ CODEX_AUTO_COMPACT_TOKENS: '0' }), null);
  assert.equal(resolveAutoCompactTokens({ SUPER_AGENT_AUTO_COMPACT_TOKENS: '0' }), null);
  // Invalid / non-positive values fall back to the default.
  assert.equal(resolveAutoCompactTokens({ CODEX_AUTO_COMPACT_TOKENS: 'abc' }), 120000);
  assert.equal(resolveAutoCompactTokens({ CODEX_AUTO_COMPACT_TOKENS: '-5' }), 120000);
  assert.equal(resolveAutoCompactTokens({ CODEX_AUTO_COMPACT_TOKENS: '12.5' }), 120000);
});

test('sdk mode writes naked model_auto_compact_token_limit even without base url', async () => {
  const info = await runInspectTurn('s-sdk-compact-default', {
    mode: 'sdk',
    cliPath: inspectHomeShim,
    apiKey: 'sk-test-compact',
  });
  assert.ok(info.config, 'config.toml should exist for SDK auto-compact config');
  assert.match(info.config, /^model_auto_compact_token_limit = 120000$/m);
  assert.ok(!info.config.includes('model_auto_compact_token_limit = "120000"'));
  const idx = info.args.indexOf('model_auto_compact_token_limit=120000');
  assert.ok(idx > 0, JSON.stringify(info.args));
  assert.equal(info.args[idx - 1], '-c');
});

test('cli mode passes default model_auto_compact_token_limit via -c', async () => {
  const argv = await runArgvTurn('s-cli-compact-default');
  const idx = argv.indexOf('model_auto_compact_token_limit=120000');
  assert.ok(idx > 0, JSON.stringify(argv));
  assert.equal(argv[idx - 1], '-c');
});

test('auto-compact env overrides flow to both SDK config.toml and CLI -c flags', async () => {
  const sdkInfo = await runInspectTurn(
    's-sdk-compact-custom',
    { mode: 'sdk', cliPath: inspectHomeShim, apiKey: 'sk-test-compact', baseUrl: 'https://example.test/v1' },
    { SUPER_AGENT_AUTO_COMPACT_TOKENS: '200000' },
  );
  assert.match(sdkInfo.config, /^model_auto_compact_token_limit = 200000$/m);
  assert.ok(!sdkInfo.config.includes('120000'));
  const sdkIdx = sdkInfo.args.indexOf('model_auto_compact_token_limit=200000');
  assert.ok(sdkIdx > 0, JSON.stringify(sdkInfo.args));
  assert.equal(sdkInfo.args[sdkIdx - 1], '-c');

  // CODEX_AUTO_COMPACT_TOKENS takes precedence over SUPER_AGENT_AUTO_COMPACT_TOKENS.
  const argv = await runArgvTurn('s-cli-compact-precedence', {
    CODEX_AUTO_COMPACT_TOKENS: '150000',
    SUPER_AGENT_AUTO_COMPACT_TOKENS: '200000',
  });
  const idx = argv.indexOf('model_auto_compact_token_limit=150000');
  assert.ok(idx > 0, JSON.stringify(argv));
  assert.equal(argv[idx - 1], '-c');
  assert.ok(!argv.some((a) => String(a).includes('200000')));
});

test('auto-compact 0 disables injection in both SDK and CLI modes', async () => {
  const sdkInfo = await runInspectTurn(
    's-sdk-compact-disabled',
    { mode: 'sdk', cliPath: inspectHomeShim, apiKey: 'sk-test-compact', baseUrl: 'https://example.test/v1' },
    { CODEX_AUTO_COMPACT_TOKENS: '0' },
  );
  assert.ok(sdkInfo.config, 'provider config.toml should still exist');
  assert.ok(!sdkInfo.config.includes('model_auto_compact_token_limit'));
  assert.ok(
    !sdkInfo.args.some((a) => String(a).includes('model_auto_compact_token_limit')),
    JSON.stringify(sdkInfo.args),
  );

  const argv = await runArgvTurn('s-cli-compact-disabled', { SUPER_AGENT_AUTO_COMPACT_TOKENS: '0' });
  assert.ok(
    !argv.some((a) => String(a).includes('model_auto_compact_token_limit')),
    JSON.stringify(argv),
  );
});

test('invalid auto-compact env value falls back to 120000', async () => {
  const argv = await runArgvTurn('s-cli-compact-invalid', {
    SUPER_AGENT_AUTO_COMPACT_TOKENS: 'not-a-number',
  });
  const idx = argv.indexOf('model_auto_compact_token_limit=120000');
  assert.ok(idx > 0, JSON.stringify(argv));
  assert.equal(argv[idx - 1], '-c');
});

test('provider.autoCompactTokens wins over env in resolveAutoCompactTokens', () => {
  // Finite positive provider value beats both env keys and the default.
  assert.equal(resolveAutoCompactTokens({}, { autoCompactTokens: 210000 }), 210000);
  assert.equal(
    resolveAutoCompactTokens(
      { CODEX_AUTO_COMPACT_TOKENS: '150000', SUPER_AGENT_AUTO_COMPACT_TOKENS: '200000' },
      { autoCompactTokens: 210000 },
    ),
    210000,
  );
  // Fractional values are floored to an integer (TOML i64 requirement).
  assert.equal(resolveAutoCompactTokens({}, { autoCompactTokens: 130500.9 }), 130500);
  // Missing / invalid provider values fall back to the original env logic.
  assert.equal(resolveAutoCompactTokens({}, {}), 120000);
  assert.equal(resolveAutoCompactTokens({}, { autoCompactTokens: 0 }), 120000);
  assert.equal(resolveAutoCompactTokens({}, { autoCompactTokens: -1 }), 120000);
  assert.equal(resolveAutoCompactTokens({}, { autoCompactTokens: Number.NaN }), 120000);
  assert.equal(resolveAutoCompactTokens({}, { autoCompactTokens: Number.POSITIVE_INFINITY }), 120000);
  assert.equal(resolveAutoCompactTokens({}, { autoCompactTokens: '200000' }), 120000);
  assert.equal(
    resolveAutoCompactTokens({ SUPER_AGENT_AUTO_COMPACT_TOKENS: '200000' }, { autoCompactTokens: null }),
    200000,
  );
});

test('provider.autoCompactTokens flows to SDK config.toml and CLI -c flags', async () => {
  const sdkInfo = await runInspectTurn('s-sdk-compact-provider', {
    mode: 'sdk',
    cliPath: inspectHomeShim,
    apiKey: 'sk-test-compact-provider',
    autoCompactTokens: 180000,
  });
  assert.ok(sdkInfo.config, 'config.toml should exist when autoCompactTokens is set');
  assert.match(sdkInfo.config, /^model_auto_compact_token_limit = 180000$/m);
  assert.ok(!sdkInfo.config.includes('120000'));
  const sdkIdx = sdkInfo.args.indexOf('model_auto_compact_token_limit=180000');
  assert.ok(sdkIdx > 0, JSON.stringify(sdkInfo.args));
  assert.equal(sdkInfo.args[sdkIdx - 1], '-c');
});

test('provider.autoCompactTokens beats env overrides in CLI mode', async () => {
  const s = new AdapterSession({ CODEX_AUTO_COMPACT_TOKENS: '150000' }).start();
  try {
    s.send({
      type: 'run_turn',
      sessionId: 's-cli-compact-provider-env',
      provider: { mode: 'cli', cliPath: argvShim, autoCompactTokens: 190000 },
      cwd: fixtureDir,
      prompt: 'hi',
    });
    const delta = await s.waitFor(
      (e) => e.type === 'assistant_delta' && e.sessionId === 's-cli-compact-provider-env',
      15000,
      'assistant_delta',
    );
    const argv = JSON.parse(delta.text);
    const idx = argv.indexOf('model_auto_compact_token_limit=190000');
    assert.ok(idx > 0, JSON.stringify(argv));
    assert.equal(argv[idx - 1], '-c');
    assert.ok(!argv.some((a) => String(a).includes('150000')), JSON.stringify(argv));
  } finally {
    await s.close();
  }
});

test('invalid provider.autoCompactTokens falls back to the 120000 default', async () => {
  const s = new AdapterSession({ CODEX_AUTO_COMPACT_TOKENS: '', SUPER_AGENT_AUTO_COMPACT_TOKENS: '' }).start();
  try {
    s.send({
      type: 'run_turn',
      sessionId: 's-cli-compact-provider-invalid',
      provider: { mode: 'cli', cliPath: argvShim, autoCompactTokens: -5 },
      cwd: fixtureDir,
      prompt: 'hi',
    });
    const delta = await s.waitFor(
      (e) => e.type === 'assistant_delta' && e.sessionId === 's-cli-compact-provider-invalid',
      15000,
      'assistant_delta',
    );
    const argv = JSON.parse(delta.text);
    const idx = argv.indexOf('model_auto_compact_token_limit=120000');
    assert.ok(idx > 0, JSON.stringify(argv));
    assert.equal(argv[idx - 1], '-c');
  } finally {
    await s.close();
  }
});

/* ============================================================
   SDK ISOLATED CODEX_HOME CREDENTIAL CLEANUP
   ============================================================ */

// The adapter keeps its per-session isolated SDK home under os.tmpdir();
// mirror that layout here so tests can inspect it after a turn.
function sdkHomeFor(sessionId) {
  return path.join(os.tmpdir(), 'super-agent-codex-sdk', sessionId.replace(/[^a-zA-Z0-9._-]/g, '_'));
}

function removeSdkHome(sessionId) {
  try {
    fs.rmSync(sdkHomeFor(sessionId), { recursive: true, force: true });
  } catch {
    // best effort
  }
}

async function waitForFileGone(filePath, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (!fs.existsSync(filePath)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !fs.existsSync(filePath);
}

test('sdk mode scrubs the isolated auth.json after a successful turn but keeps the session dir', async () => {
  const sessionId = 's-sdk-scrub-ok';
  const home = sdkHomeFor(sessionId);
  removeSdkHome(sessionId);
  const s = new AdapterSession().start();
  try {
    s.send({
      type: 'run_turn',
      sessionId,
      provider: {
        mode: 'sdk',
        cliPath: inspectHomeShim,
        apiKey: 'sk-scrub-ok-123',
        baseUrl: 'https://example.test/v1',
      },
      cwd: fixtureDir,
      prompt: 'hi',
    });
    const delta = await s.waitFor(
      (e) => e.type === 'assistant_delta' && e.sessionId === sessionId,
      15000,
      'assistant_delta',
    );
    // During the turn the isolated home must have carried the plaintext key.
    const info = JSON.parse(delta.text);
    assert.ok(info.auth, 'auth.json should exist while the turn runs');
    assert.equal(JSON.parse(info.auth).OPENAI_API_KEY, 'sk-scrub-ok-123');

    await s.waitFor((e) => e.type === 'turn_completed' && e.sessionId === sessionId, 15000, 'turn_completed');

    // After the turn the plaintext credential is gone while the session dir and
    // its non-secret config.toml survive, so resuming a conversation still works.
    assert.equal(fs.existsSync(path.join(home, 'auth.json')), false, 'auth.json must be scrubbed');
    assert.ok(fs.existsSync(home), 'the isolated session directory must be preserved');
    assert.ok(fs.existsSync(path.join(home, 'config.toml')), 'config.toml must be preserved');
    assert.ok(
      !fs.readFileSync(path.join(home, 'config.toml'), 'utf8').includes('sk-scrub-ok-123'),
      'config.toml must not retain the plaintext key',
    );
  } finally {
    await s.close();
    removeSdkHome(sessionId);
  }
});

test('sdk mode scrubs the isolated auth.json after a failed turn', async () => {
  const sessionId = 's-sdk-scrub-fail';
  const home = sdkHomeFor(sessionId);
  removeSdkHome(sessionId);
  const s = new AdapterSession().start();
  try {
    s.send({
      type: 'run_turn',
      sessionId,
      provider: { mode: 'sdk', cliPath: exit1Shim, apiKey: 'sk-scrub-fail-123' },
      cwd: fixtureDir,
      prompt: 'hi',
    });
    const ev = await s.waitFor((e) => e.type === 'error' && e.sessionId === sessionId, 15000, 'error');
    assert.equal(ev.code, 'CLI_EXIT_ERROR');
    assert.equal(
      fs.existsSync(path.join(home, 'auth.json')),
      false,
      'auth.json must be scrubbed after an error',
    );
    assert.ok(fs.existsSync(home), 'the isolated session directory must be preserved');
  } finally {
    await s.close();
    removeSdkHome(sessionId);
  }
});

test('sdk mode scrubs the isolated auth.json when a turn is cancelled', async () => {
  const sessionId = 's-sdk-scrub-cancel';
  const home = sdkHomeFor(sessionId);
  removeSdkHome(sessionId);
  const s = new AdapterSession().start();
  try {
    s.send({
      type: 'run_turn',
      sessionId,
      provider: { mode: 'sdk', cliPath: slowShim, apiKey: 'sk-scrub-cancel-123' },
      cwd: fixtureDir,
      prompt: 'hi',
    });
    await s.waitFor(
      (e) => e.type === 'tool_call' && e.sessionId === sessionId,
      15000,
      'tool_call (turn started)',
    );
    assert.ok(fs.existsSync(home), 'isolated home should exist during the turn');
    s.send({ type: 'cancel', sessionId });
    assert.ok(
      await waitForFileGone(path.join(home, 'auth.json')),
      'auth.json must be scrubbed after cancel/abort',
    );
    assert.ok(fs.existsSync(home), 'the isolated session directory must be preserved');
  } finally {
    await s.close();
    removeSdkHome(sessionId);
  }
});

test('sdk mode drops config.toml when it would retain the plaintext key', async () => {
  const sessionId = 's-sdk-scrub-headerkey';
  const home = sdkHomeFor(sessionId);
  removeSdkHome(sessionId);
  const s = new AdapterSession().start();
  try {
    s.send({
      type: 'run_turn',
      sessionId,
      provider: {
        mode: 'sdk',
        cliPath: inspectHomeShim,
        apiKey: 'sk-scrub-secret-123',
        baseUrl: 'https://example.test/v1',
        // A custom header echoing the key would otherwise persist it in the TOML
        // file, so that file must be scrubbed as well.
        customHeaders: 'authorization: Bearer sk-scrub-secret-123',
      },
      cwd: fixtureDir,
      prompt: 'hi',
    });
    await s.waitFor((e) => e.type === 'assistant_delta' && e.sessionId === sessionId, 15000, 'assistant_delta');
    await s.waitFor((e) => e.type === 'turn_completed' && e.sessionId === sessionId, 15000, 'turn_completed');
    assert.equal(fs.existsSync(path.join(home, 'auth.json')), false, 'auth.json must be scrubbed');
    assert.equal(
      fs.existsSync(path.join(home, 'config.toml')),
      false,
      'config.toml must be scrubbed when it retains the plaintext key',
    );
    assert.ok(fs.existsSync(home), 'the isolated session directory must be preserved');
  } finally {
    await s.close();
    removeSdkHome(sessionId);
  }
});

test('cli mode never touches an external auth.json', async () => {
  // A host-side CODEX_HOME standing in for the user's ~/.codex/: CLI mode must
  // leave its auth.json untouched (only SDK-mode isolated dirs are scrubbed).
  const hostHome = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-adapter-host-home-'));
  const hostAuth = path.join(hostHome, 'auth.json');
  fs.writeFileSync(hostAuth, JSON.stringify({ OPENAI_API_KEY: 'sk-host-login' }, null, 2), 'utf8');
  const before = fs.readFileSync(hostAuth, 'utf8');

  const s = new AdapterSession({ CODEX_HOME: hostHome }).start();
  try {
    s.send({
      type: 'run_turn',
      sessionId: 's-cli-keep-auth',
      provider: { mode: 'cli', cliPath: inspectHomeShim },
      cwd: fixtureDir,
      prompt: 'hi',
    });
    const delta = await s.waitFor(
      (e) => e.type === 'assistant_delta' && e.sessionId === 's-cli-keep-auth',
      15000,
      'assistant_delta',
    );
    // CLI mode must not redirect codex at an isolated SDK home.
    const info = JSON.parse(delta.text);
    assert.equal(info.env.CODEX_HOME, hostHome);

    await s.waitFor(
      (e) => e.type === 'turn_completed' && e.sessionId === 's-cli-keep-auth',
      15000,
      'turn_completed',
    );
    assert.ok(fs.existsSync(hostAuth), 'host auth.json must not be deleted in cli mode');
    assert.equal(fs.readFileSync(hostAuth, 'utf8'), before, 'host auth.json must be unchanged');
  } finally {
    await s.close();
    try {
      fs.rmSync(hostHome, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
});

test('quoteWinArg follows MSVCRT list2cmdline rules', () => {
  assert.equal(quoteWinArg('simple'), 'simple');
  assert.equal(quoteWinArg(''), '""');
  assert.equal(quoteWinArg('a b'), '"a b"');
  assert.equal(quoteWinArg('a"b'), '"a\\"b"');
  assert.equal(quoteWinArg('trail\\'), '"trail\\\\"');
  assert.equal(quoteWinArg('a&b|c'), '"a&b|c"');
});

if (IS_WIN) {
  test('parseCmdShim resolves npm cmd-shims to node + script', () => {
    const fakeScript = path.join(fixtureDir, 'fake-codex.mjs');
    const resolved = parseCmdShim(happyShim);
    assert.ok(resolved, 'shim should parse');
    assert.equal(resolved.script, fakeScript);
    // No node.exe next to the shim in the fixture dir -> fall back to the
    // runtime executing this test.
    assert.equal(resolved.prog, process.execPath);
  });
}
