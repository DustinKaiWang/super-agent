// Standalone cross-platform unit tests for the Grok Build harness adapter.
// Run with: node --test harnesses/grok-build/adapter.test.mjs

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_GROK_MODELS,
  buildPermissionArgs,
  buildTurnPrompt,
  detectGrokAuth,
  findGrokBinary,
  formatToolOutput,
  parseStreamEvent,
  probeGrok,
  quoteWinArg,
} from './adapter.mjs';

const IS_WIN = process.platform === 'win32';
const adapterPath = fileURLToPath(new URL('./adapter.mjs', import.meta.url));
const manifestPath = fileURLToPath(new URL('./manifest.json', import.meta.url));

function makeTempDir(prefix = 'grok-adapter-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakeGrokCli(dir, scriptBody) {
  const jsPath = path.join(dir, 'fake-grok.mjs');
  fs.writeFileSync(jsPath, scriptBody, 'utf8');
  if (IS_WIN) {
    const cmdPath = path.join(dir, 'grok.cmd');
    fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`, 'utf8');
    return cmdPath;
  }
  const shPath = path.join(dir, 'grok');
  fs.writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`, 'utf8');
  fs.chmodSync(shPath, 0o755);
  return shPath;
}

function startAdapter() {
  const proc = spawn(process.execPath, [adapterPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const events = [];
  const waiters = [];
  const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const ev = JSON.parse(trimmed);
    events.push(ev);
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].pred(ev)) {
        const w = waiters.splice(i, 1)[0];
        clearTimeout(w.timer);
        w.resolve(ev);
      }
    }
  });
  const send = (cmd) => {
    proc.stdin.write(`${JSON.stringify(cmd)}\n`);
  };
  const waitFor = (pred, timeoutMs = 8000, label = 'event') => {
    const hit = events.find(pred);
    if (hit) return Promise.resolve(hit);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.findIndex((w) => w.resolve === resolve);
        if (idx !== -1) waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for ${label}. Seen: ${JSON.stringify(events)}`));
      }, timeoutMs);
      waiters.push({ pred, resolve, timer });
    });
  };
  const close = () =>
    new Promise((resolve) => {
      if (proc.exitCode !== null || proc.signalCode !== null) {
        rl.close();
        resolve(proc.exitCode);
        return;
      }
      proc.once('close', (code) => {
        rl.close();
        resolve(code);
      });
      send({ type: 'shutdown' });
    });

  return { proc, events, send, waitFor, close };
}

function hasFlagValue(argv, flag, value) {
  for (let i = 0; i < argv.length - 1; i++) {
    if (argv[i] === flag && argv[i + 1] === value) return true;
  }
  return false;
}

function getFlagValue(argv, flag) {
  for (let i = 0; i < argv.length - 1; i++) {
    if (argv[i] === flag) return argv[i + 1];
  }
  return undefined;
}

/* ============================================================
   MANIFEST & UNIT TESTS
   ============================================================ */

test('manifest.json matches expected Grok Build contract', () => {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.deepEqual(manifest, {
    id: 'grok-build',
    name: 'Grok Build',
    version: '0.1.0',
    protocol: 'stdio · Node (CLI)',
    command: ['node', 'adapter.mjs'],
  });
});

test('findGrokBinary respects cliPath -> GROK_CLI_PATH -> PATH -> ~/.grok/bin', () => {
  const posixHome = '/home/tester';
  const defaultBin = path.posix.join(posixHome, '.grok', 'bin', 'grok');
  const envBin = '/opt/grok/bin/grok';
  const customBin = '/custom/grok';
  const pathBin = '/usr/local/bin/grok';

  const makeDeps = (existing) => ({
    platform: 'linux',
    homedir: () => posixHome,
    env: { GROK_CLI_PATH: '', PATH: '/usr/local/bin' },
    pathStr: '/usr/local/bin',
    existsSync: (p) => existing.has(p),
    statSync: (p) => ({ isFile: () => existing.has(p), mode: 0o755 }),
  });

  // 1. provider.cliPath wins
  assert.equal(findGrokBinary(customBin, makeDeps(new Set([customBin, envBin, pathBin, defaultBin]))), customBin);

  // 2. GROK_CLI_PATH wins over PATH & default
  const depsEnv = makeDeps(new Set([envBin, pathBin, defaultBin]));
  depsEnv.env.GROK_CLI_PATH = envBin;
  assert.equal(findGrokBinary('', depsEnv), envBin);

  // 3. PATH wins over default
  assert.equal(findGrokBinary('', makeDeps(new Set([pathBin, defaultBin]))), pathBin);

  // 4. Default ~/.grok/bin/grok fallback
  assert.equal(findGrokBinary('', makeDeps(new Set([defaultBin]))), defaultBin);

  // 5. Missing everywhere -> null
  assert.equal(findGrokBinary('', makeDeps(new Set())), null);

  // 6. Windows default ~/.grok/bin/grok.exe via fake path.win32 deps
  const winDefault = path.win32.join('D:\\Users\\dev', '.grok', 'bin', 'grok.exe');
  assert.equal(
    findGrokBinary('', {
      platform: 'win32',
      homedir: () => 'D:\\Users\\dev',
      env: { PATHEXT: '.EXE;.CMD' },
      pathStr: '',
      existsSync: (p) => p === winDefault,
      statSync: (p) => ({ isFile: () => p === winDefault, mode: 0o644 }),
    }),
    winDefault,
  );
});

test('probeGrok reports missing, installed+authed, installed+unauthed, and cliPath override', () => {
  const missing = probeGrok(
    {},
    {
      platform: 'linux',
      homedir: () => '/nope',
      env: { PATH: '' },
      pathStr: '',
      existsSync: () => false,
      statSync: () => {
        throw new Error('ENOENT');
      },
    },
  );
  assert.equal(missing.cliStatus.ok, false);
  assert.match(missing.cliStatus.message, /install\.sh/);
  assert.match(missing.cliStatus.message, /install\.ps1/);
  assert.match(missing.cliStatus.message, /@xai-official\/grok/);
  assert.match(missing.cliStatus.message, /grok login/);
  assert.equal(missing.models.length, 5);

  const authFile = path.posix.join('/home/dev', '.grok', 'auth.json');
  const fakeBin = '/custom/bin/grok';
  const authedByFile = probeGrok(
    { cliPath: fakeBin },
    {
      platform: 'linux',
      homedir: () => '/home/dev',
      env: {},
      pathStr: '',
      existsSync: (p) => p === fakeBin || p === authFile,
      statSync: (p) => ({ isFile: () => p === fakeBin, mode: 0o755 }),
      runChildSync: () => ({ status: 0, stdout: 'grok 0.9.1\n', stderr: '' }),
    },
  );
  assert.equal(authedByFile.cliStatus.ok, true);
  assert.equal(authedByFile.cliStatus.binary, fakeBin);
  assert.equal(authedByFile.cliStatus.version, 'grok 0.9.1');
  assert.match(authedByFile.cliStatus.message, /已认证 \(auth\.json\)/);

  const unauthed = probeGrok(
    { cliPath: fakeBin },
    {
      platform: 'linux',
      homedir: () => '/home/dev',
      env: {},
      pathStr: '',
      existsSync: (p) => p === fakeBin,
      statSync: (p) => ({ isFile: () => p === fakeBin, mode: 0o755 }),
      runChildSync: () => ({ status: 0, stdout: 'grok 0.9.1\n', stderr: '' }),
    },
  );
  assert.equal(unauthed.cliStatus.ok, true);
  assert.match(unauthed.cliStatus.message, /grok login/);

  // detectGrokAuth checks provider.apiKey and XAI_API_KEY
  assert.equal(
    detectGrokAuth({ apiKey: 'xai-test' }, { platform: 'linux', homedir: () => '/none', env: {}, existsSync: () => false })
      .source,
    'provider.apiKey',
  );
  assert.equal(
    detectGrokAuth({}, { platform: 'linux', homedir: () => '/none', env: { XAI_API_KEY: 'xai-env' }, existsSync: () => false })
      .source,
    'XAI_API_KEY',
  );
});

test('buildPermissionArgs and buildTurnPrompt behave as specified', () => {
  assert.deepEqual(buildPermissionArgs('full-auto'), ['--always-approve']);
  assert.deepEqual(buildPermissionArgs('workspace-auto'), ['--always-approve']);
  assert.deepEqual(buildPermissionArgs('read-only'), ['--dontAsk']);

  const firstTurn = buildTurnPrompt(
    { prompt: 'Hello', systemAppend: 'Be concise', attachments: [{ name: 'doc.txt', filePath: '/a/b.txt' }] },
    { existsSync: (p) => p === '/a/b.txt' },
  );
  assert.match(firstTurn, /<system_instructions>\nBe concise\n<\/system_instructions>/);
  assert.match(firstTurn, /<attachments>\n- doc\.txt: \/a\/b\.txt\n<\/attachments>/);
  assert.match(firstTurn, /Hello$/);

  const resumeTurn = buildTurnPrompt(
    { prompt: 'Follow up', systemAppend: 'Be concise', providerSessionId: 'sess-123' },
    { existsSync: () => false },
  );
  assert.doesNotMatch(resumeTurn, /system_instructions/);
  assert.equal(resumeTurn, 'Follow up');
});

test('parseStreamEvent handles sessionId, text deltas, tool calls, usage, and errors', () => {
  const state = {
    providerSessionId: null,
    fullText: '',
    lastMessageText: '',
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    costUsd: null,
    seenTools: new Set(),
    toolSeq: 0,
  };

  let actions = parseStreamEvent({ type: 'init', session_id: 'sid-42' }, state);
  assert.equal(state.providerSessionId, 'sid-42');
  assert.equal(actions.length, 0);

  actions = parseStreamEvent({ type: 'content_block_delta', delta: { text: 'Hel' } }, state);
  assert.deepEqual(actions, [{ kind: 'assistant_delta', text: 'Hel' }]);

  actions = parseStreamEvent({ type: 'readToolCall', id: 'tc1', args: { path: 'a.js' }, result: 'const x = 1;' }, state);
  assert.equal(actions[0].kind, 'activity');
  assert.equal(actions[0].tool, 'Read');
  assert.equal(actions[1].kind, 'tool_call');
  assert.equal(actions[2].kind, 'tool_result');
  assert.equal(actions[2].isError, false);

  actions = parseStreamEvent(
    {
      type: 'result',
      sessionId: 'sid-42',
      usage: { input_tokens: 120, output_tokens: 45, cached_tokens: 30, cost_usd: 0.012 },
    },
    state,
  );
  assert.equal(actions[0].kind, 'turn_completed');
  assert.equal(state.inputTokens, 120);
  assert.equal(state.outputTokens, 45);
  assert.equal(state.cacheReadTokens, 30);
  assert.equal(state.costUsd, 0.012);

  actions = parseStreamEvent({ type: 'error', error: { code: 'RATE_LIMIT', message: 'too fast' } }, state);
  assert.deepEqual(actions, [{ kind: 'error', code: 'RATE_LIMIT', message: 'too fast' }]);
});

test('quoteWinArg and formatToolOutput handle edge cases', () => {
  assert.equal(quoteWinArg('simple-arg'), 'simple-arg');
  assert.equal(quoteWinArg('two words'), '"two words"');
  assert.equal(formatToolOutput({ content: [{ type: 'text', text: 'ok' }] }), 'ok');
});

/* ============================================================
   END-TO-END SUBPROCESS NDJSON TESTS
   ============================================================ */

test('subprocess probe returns expected features and base models', async () => {
  const dir = makeTempDir();
  const fakeCli = createFakeGrokCli(
    dir,
    `if (process.argv.includes('--version')) { console.log('grok 1.2.3'); process.exit(0); }\n`,
  );
  const adapter = startAdapter();
  try {
    adapter.send({ type: 'probe', reqId: 'p1', provider: { cliPath: fakeCli, apiKey: 'xai-probe' } });
    const res = await adapter.waitFor((e) => e.type === 'probe_result' && e.reqId === 'p1', 8000, 'probe_result');
    assert.deepEqual(res.features, { resume: true, modelSwitchInSession: true, mcp: true });
    assert.equal(res.cliStatus.ok, true);
    assert.equal(res.cliStatus.version, 'grok 1.2.3');
    assert.deepEqual(
      res.models.map((m) => m.id),
      DEFAULT_GROK_MODELS.map((m) => m.id),
    );
  } finally {
    await adapter.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('subprocess run_turn streams text, tools, sessionId, usage, env, MCP cleanup, and resume', async () => {
  const dir = makeTempDir();
  const captureFile = path.join(dir, 'captured.json');
  const fakeCli = createFakeGrokCli(
    dir,
    `import fs from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('grok 1.2.3'); process.exit(0); }
const mcpIdx = args.indexOf('--mcp-config');
const mcpPath = mcpIdx !== -1 ? args[mcpIdx + 1] : null;
const mcpContent = mcpPath && fs.existsSync(mcpPath) ? JSON.parse(fs.readFileSync(mcpPath, 'utf8')) : null;
fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({
  args,
  XAI_API_KEY: process.env.XAI_API_KEY || null,
  GROK_BASE_URL: process.env.GROK_BASE_URL || null,
  XAI_BASE_URL: process.env.XAI_BASE_URL || null,
  mcpPath,
  mcpContent,
}));
console.log(JSON.stringify({ type: 'init', sessionId: 'grok-sess-99' }));
console.log('plain text warning line');
console.log(JSON.stringify({ type: 'assistant_delta', text: 'Working... ' }));
console.log(JSON.stringify({ type: 'shellToolCall', id: 'sh1', args: { command: 'echo hi' }, result: 'hi' }));
console.log(JSON.stringify({ type: 'assistant_delta', text: 'Done!' }));
console.log(JSON.stringify({ type: 'result', session_id: 'grok-sess-99', usage: { inputTokens: 100, outputTokens: 25, cached_tokens: 10, costUsd: 0.005 } }));
`,
  );

  const adapter = startAdapter();
  try {
    // First turn (with systemAppend, model, workspace-auto, apiKey, baseUrl, mcpServers)
    adapter.send({
      type: 'run_turn',
      reqId: 'r1',
      sessionId: 'sa-1',
      model: 'grok-code-fast-1',
      cwd: dir,
      permissionLevel: 'workspace-auto',
      systemAppend: 'Follow rules',
      prompt: 'Inspect repo',
      provider: { cliPath: fakeCli, apiKey: 'xai-secret', baseUrl: 'https://proxy.example.com/v1/' },
      mcpServers: { helper: { command: 'node', args: ['srv.js'], env: { FOO: 'bar' } } },
    });

    const completed = await adapter.waitFor((e) => e.type === 'turn_completed' && e.sessionId === 'sa-1', 8000, 'turn_completed');
    assert.equal(completed.providerSessionId, 'grok-sess-99');
    assert.equal(completed.usage.inputTokens, 100);
    assert.equal(completed.usage.outputTokens, 25);
    assert.equal(completed.usage.cacheReadTokens, 10);
    assert.equal(completed.usage.costUsd, 0.005);

    const deltas = adapter.events.filter((e) => e.type === 'assistant_delta').map((e) => e.text);
    assert.ok(deltas.includes('plain text warning line'));
    assert.ok(deltas.includes('Working... '));
    assert.ok(deltas.includes('Done!'));
    assert.ok(adapter.events.some((e) => e.type === 'tool_call' && e.tool === 'Bash' && e.callId === 'sh1'));
    assert.ok(adapter.events.some((e) => e.type === 'tool_result' && e.callId === 'sh1' && e.isError === false));
    assert.ok(adapter.events.some((e) => e.type === 'activity' && e.phase === 'tool_input' && e.tool === 'Bash'));

    const cap = JSON.parse(fs.readFileSync(captureFile, 'utf8'));
    assert.equal(cap.XAI_API_KEY, 'xai-secret');
    assert.equal(cap.GROK_BASE_URL, 'https://proxy.example.com/v1');
    assert.equal(cap.XAI_BASE_URL, 'https://proxy.example.com/v1');
    assert.ok(hasFlagValue(cap.args, '--output-format', 'streaming-json'));
    assert.ok(hasFlagValue(cap.args, '--model', 'grok-code-fast-1'));
    assert.ok(cap.args.includes('--always-approve'));
    assert.match(getFlagValue(cap.args, '-p'), /system_instructions/);
    assert.deepEqual(cap.mcpContent, {
      mcpServers: { helper: { command: 'node', args: ['srv.js'], env: { FOO: 'bar' } } },
    });
    // Temp MCP config must be cleaned up once the child process closes
    for (let i = 0; i < 20 && fs.existsSync(cap.mcpPath); i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(fs.existsSync(cap.mcpPath), false);

    // Resume turn (read-only, must pass --resume and --dontAsk, must NOT re-inject systemAppend)
    adapter.send({
      type: 'run_turn',
      reqId: 'r2',
      sessionId: 'sa-2',
      providerSessionId: 'grok-sess-99',
      model: 'grok-4',
      cwd: dir,
      permissionLevel: 'read-only',
      systemAppend: 'Follow rules',
      prompt: 'Next step',
      provider: { cliPath: fakeCli },
    });
    await adapter.waitFor((e) => e.type === 'turn_completed' && e.sessionId === 'sa-2', 8000, 'resume turn_completed');
    const cap2 = JSON.parse(fs.readFileSync(captureFile, 'utf8'));
    assert.ok(hasFlagValue(cap2.args, '--resume', 'grok-sess-99'));
    assert.ok(cap2.args.includes('--dontAsk'));
    assert.equal(getFlagValue(cap2.args, '-p'), 'Next step');
  } finally {
    await adapter.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('subprocess handles error event, cancel, and compact_session', async () => {
  const dir = makeTempDir();
  const fakeErrorCli = createFakeGrokCli(
    dir,
    `console.log(JSON.stringify({ type: 'error', error: { code: 'AUTH_FAILED', message: 'bad key' } }));\n`,
  );
  const hangDir = makeTempDir();
  const fakeHangCli = createFakeGrokCli(hangDir, `setTimeout(() => {}, 30000);\n`);

  const adapter = startAdapter();
  try {
    // Error event
    adapter.send({
      type: 'run_turn',
      reqId: 'e1',
      sessionId: 'err-1',
      model: 'grok-build',
      cwd: dir,
      permissionLevel: 'full-auto',
      prompt: 'fail',
      provider: { cliPath: fakeErrorCli },
    });
    const errEv = await adapter.waitFor((e) => e.type === 'error' && e.sessionId === 'err-1', 8000, 'error');
    assert.equal(errEv.code, 'AUTH_FAILED');
    assert.match(errEv.message, /bad key/);

    // Compact unsupported
    adapter.send({
      type: 'compact_session',
      reqId: 'c1',
      sessionId: 'cmp-1',
      providerSessionId: 'grok-sess-1',
      model: 'grok-build',
      cwd: dir,
      permissionLevel: 'workspace-auto',
    });
    const cmpEv = await adapter.waitFor((e) => e.type === 'error' && e.reqId === 'c1', 8000, 'compact error');
    assert.equal(cmpEv.code, 'COMPACT_UNSUPPORTED');

    // Cancel running turn
    adapter.send({
      type: 'run_turn',
      reqId: 'h1',
      sessionId: 'hang-1',
      model: 'grok-build',
      cwd: hangDir,
      permissionLevel: 'workspace-auto',
      prompt: 'hang',
      provider: { cliPath: fakeHangCli },
    });
    await new Promise((r) => setTimeout(r, 150));
    adapter.send({ type: 'cancel', sessionId: 'hang-1' });
    adapter.send({ type: 'approval_response', sessionId: 'hang-1', approvalId: 'a1', decision: 'allow' });
    // Ensure protocol stays responsive after cancel and missing CLI reports null version
    adapter.send({ type: 'probe', reqId: 'after-cancel', provider: { cliPath: path.join(dir, 'does-not-exist') } });
    const after = await adapter.waitFor((e) => e.type === 'probe_result' && e.reqId === 'after-cancel', 8000, 'probe after cancel');
    assert.equal(after.cliStatus.ok, false);
    assert.equal(after.cliStatus.version, undefined);
    assert.equal(after.version, null);
  } finally {
    await adapter.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(hangDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
