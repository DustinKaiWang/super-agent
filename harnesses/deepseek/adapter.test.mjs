// Cross-platform unit tests for the zero-dependency Node ESM DeepSeek adapter
// (harnesses/deepseek/adapter.mjs).
//
// Run with: node --test harnesses/deepseek/adapter.test.mjs
//
// Pure tests for shell resolution / guidance / reasoningEffort mapping import
// the exported helpers directly and inject fake `platform` / `env` / `exists`,
// so Windows paths are never handed to the real fs/path on POSIX. End-to-end
// tests spawn the real adapter over stdio against a local node:http mock.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import {
  buildShellGuidance,
  buildShellInvocation,
  checkReadOnlyCommand,
  execWorkspaceTool,
  isReadOnlyBlockedToolName,
  isReadOnlyWorkspaceToolCall,
  mapDeepSeekReasoningEffort,
  persistSessionHistory,
  resolveChatCompletionsEndpoint,
  resolveScratchDir,
  resolveShellSpec,
  runShellCommand,
  updateReadOnlyStreak,
} from './adapter.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ADAPTER_PATH = path.resolve(__dirname, 'adapter.mjs');

/* ============================================================
   Pure shell-resolution tests
   ============================================================ */

test('resolveShellSpec uses /bin/sh on Linux and macOS', () => {
  for (const platform of ['linux', 'darwin']) {
    const spec = resolveShellSpec({ platform, env: {}, exists: () => false });
    assert.equal(spec.kind, 'posix');
    assert.equal(spec.platform, platform);
    assert.equal(spec.command, '/bin/sh');
    assert.deepEqual(spec.argsPrefix, ['-c']);
    assert.deepEqual(spec.env, {});
    assert.match(spec.label, /sh/);
  }
});

test('resolveShellSpec detects well-known Git Bash path on Windows', () => {
  const bashPath = 'C:\\Program Files\\Git\\bin\\bash.exe';
  const spec = resolveShellSpec({
    platform: 'win32',
    env: {},
    exists: (candidate) => candidate === bashPath,
  });
  assert.equal(spec.kind, 'git-bash');
  assert.equal(spec.command, bashPath);
  assert.deepEqual(spec.argsPrefix, ['-c']);
  assert.ok(!spec.argsPrefix.includes('-lc'), 'must never use -lc (login profile rewrites cwd)');
  assert.deepEqual(spec.env, { LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' });
});

test('resolveShellSpec honours SUPER_AGENT_GIT_BASH / CLAUDE_CODE_GIT_BASH_PATH over common paths', () => {
  const custom = 'D:\\custom\\Git\\bin\\bash.exe';
  const common = 'C:\\Program Files\\Git\\bin\\bash.exe';

  const viaSuperAgent = resolveShellSpec({
    platform: 'win32',
    env: { SUPER_AGENT_GIT_BASH: custom },
    // Both exist, but the env override must win.
    exists: (candidate) => candidate === custom || candidate === common,
  });
  assert.equal(viaSuperAgent.kind, 'git-bash');
  assert.equal(viaSuperAgent.command, custom);

  const viaClaudeCode = resolveShellSpec({
    platform: 'win32',
    env: { CLAUDE_CODE_GIT_BASH_PATH: custom },
    exists: (candidate) => candidate === custom || candidate === common,
  });
  assert.equal(viaClaudeCode.kind, 'git-bash');
  assert.equal(viaClaudeCode.command, custom);
});

test('resolveShellSpec falls back to UTF-8 PowerShell when no Git Bash exists', () => {
  const spec = resolveShellSpec({ platform: 'win32', env: {}, exists: () => false });
  assert.equal(spec.kind, 'powershell');
  assert.equal(spec.command, 'powershell.exe');
  assert.deepEqual(spec.argsPrefix, ['-NoProfile', '-NonInteractive', '-Command']);
  assert.deepEqual(spec.env, {});

  const invocation = buildShellInvocation(spec, 'echo hi');
  assert.equal(invocation.command, 'powershell.exe');
  assert.deepEqual(invocation.args.slice(0, -1), ['-NoProfile', '-NonInteractive', '-Command']);
  assert.match(invocation.args.at(-1), /\[Console\]::InputEncoding/);
  assert.match(invocation.args.at(-1), /UTF8Encoding/);
  assert.ok(invocation.args.at(-1).endsWith('echo hi'));

  // Git Bash / POSIX invocations must pass the command verbatim after -c.
  const posix = resolveShellSpec({ platform: 'linux', env: {}, exists: () => false });
  assert.deepEqual(buildShellInvocation(posix, 'echo hi').args, ['-c', 'echo hi']);
});

test('buildShellGuidance reports the real OS, selected shell and dialect hints', () => {
  const posix = resolveShellSpec({ platform: 'linux', env: {}, exists: () => false });
  const posixText = buildShellGuidance(posix);
  assert.match(posixText, /Linux/);
  assert.match(posixText, /\/bin\/sh/);

  const mac = resolveShellSpec({ platform: 'darwin', env: {}, exists: () => false });
  assert.match(buildShellGuidance(mac), /macOS/);

  const gitBash = resolveShellSpec({
    platform: 'win32',
    env: { SUPER_AGENT_GIT_BASH: 'C:\\Git\\bin\\bash.exe' },
    exists: () => true,
  });
  const gitBashText = buildShellGuidance(gitBash);
  assert.match(gitBashText, /Windows/);
  assert.match(gitBashText, /Git Bash/);
  assert.match(gitBashText, /POSIX/);
  assert.match(gitBashText, /C\.UTF-8/);

  const powershell = resolveShellSpec({ platform: 'win32', env: {}, exists: () => false });
  const powershellText = buildShellGuidance(powershell);
  assert.match(powershellText, /Windows/);
  assert.match(powershellText, /PowerShell/);
  assert.match(powershellText, /;/);
  assert.match(powershellText, /2>\$null/);
  assert.match(powershellText, /不要使用 `&&`/);
});

/* ============================================================
   reasoningEffort mapping (pure)
   ============================================================ */

test('mapDeepSeekReasoningEffort omits auto/empty/unknown and maps max -> high', () => {
  assert.equal(mapDeepSeekReasoningEffort(undefined), undefined);
  assert.equal(mapDeepSeekReasoningEffort(null), undefined);
  assert.equal(mapDeepSeekReasoningEffort(''), undefined);
  assert.equal(mapDeepSeekReasoningEffort('  '), undefined);
  assert.equal(mapDeepSeekReasoningEffort('auto'), undefined);
  assert.equal(mapDeepSeekReasoningEffort('bogus'), undefined);
  assert.equal(mapDeepSeekReasoningEffort('low'), 'low');
  assert.equal(mapDeepSeekReasoningEffort('medium'), 'medium');
  assert.equal(mapDeepSeekReasoningEffort('high'), 'high');
  assert.equal(mapDeepSeekReasoningEffort('max'), 'high');
  assert.equal(mapDeepSeekReasoningEffort('MAX'), 'high');
});

test('resolveChatCompletionsEndpoint appends /v1 only for bare bases and preserves custom paths', () => {
  assert.equal(
    resolveChatCompletionsEndpoint('https://api.deepseek.com'),
    'https://api.deepseek.com/v1/chat/completions',
  );
  assert.equal(
    resolveChatCompletionsEndpoint('https://api.deepseek.com/'),
    'https://api.deepseek.com/v1/chat/completions',
  );
  assert.equal(
    resolveChatCompletionsEndpoint('https://aigw.telecomjs.com/v1'),
    'https://aigw.telecomjs.com/v1/chat/completions',
  );
  assert.equal(
    resolveChatCompletionsEndpoint('https://open.bigmodel.cn/api/paas/v4'),
    'https://open.bigmodel.cn/api/paas/v4/chat/completions',
  );
  assert.equal(
    resolveChatCompletionsEndpoint('https://dashscope.aliyuncs.com/compatible-mode/v1/'),
    'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
  );
  assert.equal(
    resolveChatCompletionsEndpoint('https://host/v1beta/openai'),
    'https://host/v1beta/openai/chat/completions',
  );
});

/* ============================================================
   Real local run_command
   ============================================================ */

test('run_command preserves cwd and decodes UTF-8 output', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-ds-shell-'));
  fs.writeFileSync(path.join(workspace, 'marker.txt'), 'CWD-OK', 'utf8');
  try {
    const spec = resolveShellSpec();
    const command =
      spec.kind === 'powershell'
        ? "Get-Content marker.txt; Write-Output '中文输出-OK'"
        : "cat marker.txt && printf '中文输出-OK'";
    const [output, isError] = await runShellCommand(command, workspace);
    assert.equal(isError, false, `command failed: ${output}`);
    assert.match(output, /CWD-OK/);
    assert.match(output, /中文输出-OK/);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
  } catch (exc) {
    return exc && exc.code === 'EPERM';
  }
  // In containers whose PID 1 does not reap children, a killed process can
  // linger as a zombie (`Z`) while still answering signal 0. Treat it as dead.
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const closeParen = stat.lastIndexOf(')');
    const state = closeParen >= 0 ? stat.slice(closeParen + 2, closeParen + 3) : '';
    if (state === 'Z' || state === 'X') return false;
  } catch {
    // /proc is unavailable (macOS/Windows) or the process already exited.
  }
  return true;
}

async function waitForFile(filePath, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return fs.existsSync(filePath);
}

async function waitForPidExit(pid, timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return !isPidAlive(pid);
}

test('runShellCommand kills the process tree on timeout and leaves no grandchild holding stdio', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-ds-shell-timeout-'));
  fs.writeFileSync(
    path.join(workspace, 'hang.mjs'),
    "import fs from 'node:fs';\n" +
      "process.stdout.write('PARTIAL-OUTPUT\\n');\n" +
      "fs.writeFileSync(process.argv[2], String(process.pid));\n" +
      'setTimeout(() => {}, 60_000);\n',
    'utf8',
  );
  try {
    const started = Date.now();
    const [output, isError] = await runShellCommand('echo PARTIAL-OUTPUT; node hang.mjs grandchild.pid', workspace, {
      timeoutMs: 300,
      killGraceMs: 1500,
    });
    const elapsed = Date.now() - started;
    assert.equal(isError, true);
    assert.match(output, /timed out/i);
    assert.match(output, /PARTIAL-OUTPUT/, 'already-captured output must survive the timeout result');
    assert.ok(elapsed < 5000, `timeout must settle promptly, took ${elapsed}ms`);

    const pidPath = path.join(workspace, 'grandchild.pid');
    assert.ok(await waitForFile(pidPath, 1000), 'grandchild should have written its pid file');
    const pid = Number(fs.readFileSync(pidPath, 'utf8').trim());
    assert.ok(Number.isInteger(pid) && pid > 0, 'pid file must contain a valid process id');
    assert.equal(await waitForPidExit(pid, 2500), true, `grandchild pid ${pid} must not linger after timeout`);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('runShellCommand hard fallback settles with timeout output when close never fires', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-ds-shell-fallback-'));
  fs.writeFileSync(
    path.join(workspace, 'hang.mjs'),
    "import fs from 'node:fs';\n" +
      "process.stdout.write('PARTIAL-OUTPUT\\n');\n" +
      "fs.writeFileSync(process.argv[2], String(process.pid));\n" +
      'setTimeout(() => {}, 60_000);\n',
    'utf8',
  );
  let grandchildPid = 0;
  try {
    const started = Date.now();
    const [output, isError] = await runShellCommand('node hang.mjs grandchild.pid', workspace, {
      timeoutMs: 500,
      killGraceMs: 150,
      killTree: () => {},
    });
    const elapsed = Date.now() - started;
    assert.equal(isError, true);
    assert.match(output, /timed out/i);
    assert.ok(elapsed < 3000, `hard fallback must settle promptly, took ${elapsed}ms`);

    const pidPath = path.join(workspace, 'grandchild.pid');
    if (await waitForFile(pidPath, 2000)) {
      grandchildPid = Number(fs.readFileSync(pidPath, 'utf8').trim());
    }
  } finally {
    if (grandchildPid > 0) {
      try {
        process.kill(grandchildPid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
    // On Windows the shell parent may briefly hold the workspace as its cwd
    // while exiting after the killed grandchild; retry teardown for a moment.
    for (let attempt = 0; ; attempt += 1) {
      try {
        fs.rmSync(workspace, { recursive: true, force: true });
        break;
      } catch (err) {
        if (attempt >= 20) throw err;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  }
});

/* ============================================================
   End-to-end helpers (spawn adapter + mock HTTP server)
   ============================================================ */

function startMockServer() {
  const mock = { url: '', requests: [], handler: () => {}, server: null };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try {
        body = JSON.parse(raw);
      } catch {
        body = null;
      }
      const captured = { method: req.method, url: req.url ?? '', headers: req.headers, body };
      mock.requests.push(captured);
      try {
        mock.handler(captured, res);
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end(String(err));
      }
    });
  });
  mock.server = server;
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      mock.url = `http://127.0.0.1:${server.address().port}`;
      resolve(mock);
    });
  });
}

function closeMockServer(mock) {
  mock.server.closeAllConnections?.();
  return new Promise((resolve) => mock.server.close(() => resolve()));
}

function startAdapter(envExtra = {}) {
  const child = spawn(process.execPath, [ADAPTER_PATH], {
    cwd: __dirname,
    env: { ...process.env, ...envExtra },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const events = [];
  const waiters = [];
  const stderr = [];
  let cursor = 0;

  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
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
    for (const wake of waiters.splice(0, waiters.length)) wake();
  });
  child.stderr.on('data', (chunk) => stderr.push(chunk.toString('utf8')));

  const nextEvent = (pred, timeoutMs = 30_000) =>
    new Promise((resolve, reject) => {
      const pump = () => {
        while (cursor < events.length) {
          const ev = events[cursor++];
          if (!pred || pred(ev)) {
            clearTimeout(timer);
            resolve(ev);
            return;
          }
        }
        waiters.push(pump);
      };
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(pump);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(new Error(`timeout waiting for adapter event (stderr: ${stderr.join('')})`));
      }, timeoutMs);
      pump();
    });

  return {
    child,
    events,
    send: (cmd) => child.stdin.write(`${JSON.stringify(cmd)}\n`),
    nextEvent,
    stop: () =>
      new Promise((resolve) => {
        if (child.exitCode !== null) return resolve();
        child.once('exit', () => resolve());
        child.kill();
      }),
  };
}

function writeSse(res, chunks) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const chunk of chunks) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

const deltaChunk = (delta, usage) => ({ choices: [{ delta }], ...(usage ? { usage } : {}) });
const finishChunk = (finishReason, delta = {}) => ({ choices: [{ delta, finish_reason: finishReason }] });

function runTurnCommand({ sessionId, baseUrl, cwd, reasoningEffort, mcpServers }) {
  return {
    type: 'run_turn',
    reqId: `req-${sessionId}`,
    sessionId,
    providerSessionId: null,
    model: 'deepseek-chat',
    cwd,
    permissionLevel: 'workspace-auto',
    provider: { mode: 'sdk', baseUrl, apiKey: 'test-key', customHeaders: '' },
    prompt: 'do it',
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    ...(mcpServers === undefined ? {} : { mcpServers }),
  };
}

/** Names of every tool advertised on one captured `/chat/completions` body. */
const toolNamesOf = (request) => (request?.body?.tools ?? []).map((tool) => tool?.function?.name);

/* ============================================================
   reasoningEffort wiring (omitted / auto / low / medium / high / max)
   ============================================================ */

test('reasoningEffort omits omitted/auto and maps low/medium/high/max', async () => {
  const mock = await startMockServer();
  const adapter = startAdapter();
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-ds-effort-'));
  try {
    mock.handler = (_req, res) => {
      writeSse(res, [deltaChunk({ content: 'ok' }), finishChunk('stop')]);
    };

    const cases = [
      { effort: undefined, expected: undefined },
      { effort: 'auto', expected: undefined },
      { effort: 'low', expected: 'low' },
      { effort: 'medium', expected: 'medium' },
      { effort: 'high', expected: 'high' },
      { effort: 'max', expected: 'high' },
    ];
    const stamp = Date.now();
    for (const [idx, item] of cases.entries()) {
      const sessionId = `sess-effort-${idx}-${stamp}`;
      adapter.send(runTurnCommand({ sessionId, baseUrl: mock.url, cwd: workspace, reasoningEffort: item.effort }));
      await adapter.nextEvent((e) => e.type === 'turn_completed' && e.sessionId === sessionId);
    }

    assert.equal(mock.requests.length, cases.length);
    for (const [idx, item] of cases.entries()) {
      const body = mock.requests[idx].body;
      if (item.expected === undefined) {
        assert.equal(
          Object.prototype.hasOwnProperty.call(body, 'reasoning_effort'),
          false,
          `expected no reasoning_effort for ${String(item.effort)}`,
        );
      } else {
        assert.equal(body.reasoning_effort, item.expected, `unexpected mapping for ${String(item.effort)}`);
      }
    }
  } finally {
    await adapter.stop();
    await closeMockServer(mock);
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('HTTP 400 on reasoning_effort retries without it and stops sending for later requests', async () => {
  const mock = await startMockServer();
  const adapter = startAdapter();
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-ds-effort-retry-'));
  fs.writeFileSync(path.join(workspace, 'note.txt'), 'NOTE', 'utf8');
  const sessionId = `sess-effort-retry-${Date.now()}`;
  try {
    let toolIssued = false;
    mock.handler = (req, res) => {
      const hasReasoningEffort = Object.prototype.hasOwnProperty.call(req.body ?? {}, 'reasoning_effort');
      if (hasReasoningEffort) {
        // Upstream dialect rejects the unknown parameter.
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Unknown parameter: reasoning_effort' } }));
        return;
      }
      if (!toolIssued) {
        toolIssued = true;
        writeSse(res, [
          deltaChunk({
            tool_calls: [
              {
                index: 0,
                id: 'call_note',
                function: { name: 'read_file', arguments: JSON.stringify({ path: 'note.txt' }) },
              },
            ],
          }),
          finishChunk('tool_calls'),
        ]);
        return;
      }
      writeSse(res, [deltaChunk({ content: '?????????' }), finishChunk('stop')]);
    };

    adapter.send(runTurnCommand({ sessionId, baseUrl: mock.url, cwd: workspace, reasoningEffort: 'high' }));

    const completed = await adapter.nextEvent((e) => e.type === 'turn_completed' && e.sessionId === sessionId);
    assert.equal(completed.summary, '?????????');

    // 1) with reasoning_effort -> 400, 2) retry without it, 3) next step without it.
    assert.equal(mock.requests.length, 3);
    assert.equal(mock.requests[0].body.reasoning_effort, 'high');
    assert.equal(Object.prototype.hasOwnProperty.call(mock.requests[1].body, 'reasoning_effort'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(mock.requests[2].body, 'reasoning_effort'), false);
    // The retried step must still execute its tool call (not silently abort).
    const toolMsg = mock.requests[2].body.messages.find((m) => m.role === 'tool');
    assert.ok(toolMsg, 'tool result should be present in the follow-up request');
    assert.equal(toolMsg.content, 'NOTE');

    // A later turn in the same session must keep omitting the field too.
    adapter.send(runTurnCommand({ sessionId, baseUrl: mock.url, cwd: workspace, reasoningEffort: 'high' }));
    await adapter.nextEvent((e) => e.type === 'turn_completed' && e.sessionId === sessionId);
    assert.equal(mock.requests.length, 4);
    assert.equal(Object.prototype.hasOwnProperty.call(mock.requests[3].body, 'reasoning_effort'), false);
  } finally {
    await adapter.stop();
    await closeMockServer(mock);
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('HTTP 422 mentioning reasoning_effort also retries once without the field', async () => {
  const mock = await startMockServer();
  const adapter = startAdapter();
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-ds-effort-422-'));
  const sessionId = `sess-effort-422-${Date.now()}`;
  try {
    mock.handler = (req, res) => {
      if (Object.prototype.hasOwnProperty.call(req.body ?? {}, 'reasoning_effort')) {
        res.writeHead(422, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({ error: { message: 'Unprocessable: REASONING_EFFORT is not supported by this model' } }),
        );
        return;
      }
      writeSse(res, [deltaChunk({ content: 'ok after 422' }), finishChunk('stop')]);
    };

    adapter.send(runTurnCommand({ sessionId, baseUrl: mock.url, cwd: workspace, reasoningEffort: 'medium' }));
    const completed = await adapter.nextEvent((e) => e.type === 'turn_completed' && e.sessionId === sessionId);
    assert.equal(completed.summary, 'ok after 422');
    assert.equal(mock.requests.length, 2);
    assert.equal(mock.requests[0].body.reasoning_effort, 'medium');
    assert.equal(Object.prototype.hasOwnProperty.call(mock.requests[1].body, 'reasoning_effort'), false);
  } finally {
    await adapter.stop();
    await closeMockServer(mock);
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('unrelated HTTP 400 is surfaced without stripping reasoning_effort or poisoning the session', async () => {
  const mock = await startMockServer();
  const adapter = startAdapter();
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-ds-effort-400-other-'));
  const sessionId = `sess-effort-400-other-${Date.now()}`;
  try {
    let phase = 0;
    mock.handler = (_req, res) => {
      phase += 1;
      if (phase === 1) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Invalid model: deepseek-chat' } }));
        return;
      }
      writeSse(res, [deltaChunk({ content: 'recovered' }), finishChunk('stop')]);
    };

    adapter.send(runTurnCommand({ sessionId, baseUrl: mock.url, cwd: workspace, reasoningEffort: 'high' }));
    const err = await adapter.nextEvent((e) => e.type === 'error' && e.sessionId === sessionId);
    assert.match(String(err.message), /HTTP 400/);
    assert.match(String(err.message), /Invalid model/);
    // No blind retry: only the original request was sent, still with reasoning_effort.
    assert.equal(mock.requests.length, 1);
    assert.equal(mock.requests[0].body.reasoning_effort, 'high');

    // The session was not marked unsupported, so the next turn still sends it.
    adapter.send(runTurnCommand({ sessionId, baseUrl: mock.url, cwd: workspace, reasoningEffort: 'high' }));
    const completed = await adapter.nextEvent((e) => e.type === 'turn_completed' && e.sessionId === sessionId);
    assert.equal(completed.summary, 'recovered');
    assert.equal(mock.requests.length, 2);
    assert.equal(mock.requests[1].body.reasoning_effort, 'high');
  } finally {
    await adapter.stop();
    await closeMockServer(mock);
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

/* ============================================================
   Sliding idle timeout (SUPER_AGENT_DEEPSEEK_IDLE_TIMEOUT_MS)
   ============================================================ */

test('streaming that keeps producing chunks is never killed by the idle timeout', async () => {
  const mock = await startMockServer();
  // Idle window 120ms, chunks every 40ms for a total > 260ms: a fixed
  // wall-clock kill or a naive per-request timeout would abort this turn;
  // the sliding idle window must let it finish.
  const adapter = startAdapter({ SUPER_AGENT_DEEPSEEK_IDLE_TIMEOUT_MS: '120' });
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-ds-stream-ok-'));
  const sessionId = `sess-stream-ok-${Date.now()}`;
  try {
    mock.handler = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      let sent = 0;
      const timer = setInterval(() => {
        sent += 1;
        res.write(`data: ${JSON.stringify(deltaChunk({ content: `chunk-${sent} ` }))}\n\n`);
        if (sent >= 12) {
          clearInterval(timer);
          res.write(`data: ${JSON.stringify(finishChunk('stop'))}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
        }
      }, 40);
    };

    adapter.send(runTurnCommand({ sessionId, baseUrl: mock.url, cwd: workspace }));
    const completed = await adapter.nextEvent((e) => e.type === 'turn_completed' && e.sessionId === sessionId);
    assert.ok(completed.text.includes('chunk-12'), 'all streamed chunks must be received');
  } finally {
    await adapter.stop();
    await closeMockServer(mock);
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('a hung stream is aborted after the idle timeout and reports an error', async () => {
  const mock = await startMockServer();
  const adapter = startAdapter({ SUPER_AGENT_DEEPSEEK_IDLE_TIMEOUT_MS: '120' });
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-ds-stream-hang-'));
  const sessionId = `sess-stream-hang-${Date.now()}`;
  try {
    mock.handler = (_req, res) => {
      // Send response headers plus a single chunk, then stall forever.
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify(deltaChunk({ content: 'stalled' }))}\n\n`);
      // No further writes, no end(): the connection stays open.
    };

    const started = Date.now();
    adapter.send(runTurnCommand({ sessionId, baseUrl: mock.url, cwd: workspace }));
    const errEvent = await adapter.nextEvent(
      (e) => e.type === 'error' && e.sessionId === sessionId && e.code === 'SDK_ERROR',
      10_000,
    );
    const elapsed = Date.now() - started;
    assert.match(errEvent.message, /空闲超时/);
    assert.ok(elapsed < 5_000, `abort must be timely, took ${elapsed}ms`);

    // The aborted turn must not be reported as completed.
    await assert.rejects(
      adapter.nextEvent((e) => e.type === 'turn_completed' && e.sessionId === sessionId, 300),
    );
  } finally {
    await adapter.stop();
    await closeMockServer(mock);
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

/* ============================================================
   read_file read window (default 400 lines)
   ============================================================ */

test('read_file returns up to 400 lines by default with a truncation hint', async () => {
  const mock = await startMockServer();
  const adapter = startAdapter();
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-ds-readfile-'));
  fs.writeFileSync(
    path.join(workspace, 'big.txt'),
    Array.from({ length: 1000 }, (_, i) => `L${i + 1}`).join('\n'),
    'utf8',
  );
  const sessionId = `sess-readfile-${Date.now()}`;
  try {
    mock.handler = (req, res) => {
      const msgs = req.body?.messages ?? [];
      if (msgs.some((m) => m.role === 'tool')) {
        writeSse(res, [deltaChunk({ content: '读取完成。' }), finishChunk('stop')]);
      } else {
        writeSse(res, [
          deltaChunk({
            tool_calls: [
              {
                index: 0,
                id: 'call_big',
                function: { name: 'read_file', arguments: JSON.stringify({ path: 'big.txt' }) },
              },
            ],
          }),
          finishChunk('tool_calls'),
        ]);
      }
    };

    adapter.send(runTurnCommand({ sessionId, baseUrl: mock.url, cwd: workspace }));
    await adapter.nextEvent((e) => e.type === 'turn_completed' && e.sessionId === sessionId);

    assert.equal(mock.requests.length, 2);
    const toolMsg = mock.requests[1].body.messages.find((m) => m.role === 'tool');
    assert.ok(toolMsg, 'tool result should be present in the follow-up request');
    const lines = toolMsg.content.split('\n');
    assert.equal(lines.length, 400 + 1, 'default read must return exactly 400 file lines + hint');
    assert.equal(lines[0], 'L1');
    assert.equal(lines[399], 'L400');
    assert.ok(!toolMsg.content.includes('L401'), 'line 401 must not leak into the default window');
    assert.match(toolMsg.content, /可能被截断/);
    assert.match(toolMsg.content, /共 1000 行/);
  } finally {
    await adapter.stop();
    await closeMockServer(mock);
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('read_file supports offset/limit and startLine alias for files beyond 1000 lines', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-ds-readfile-page-'));
  try {
    const total = 2500;
    fs.writeFileSync(
      path.join(workspace, 'lines.txt'),
      Array.from({ length: total }, (_, i) => `L${i + 1}`).join('\n'),
      'utf8',
    );

    const [midOut, midErr] = await execWorkspaceTool(
      'read_file',
      { path: 'lines.txt', offset: 1801, limit: 300 },
      workspace,
    );
    assert.equal(midErr, false);
    const midLines = midOut.split('\n');
    assert.equal(midLines.length, 301, '300 lines + pagination hint');
    assert.equal(midLines[0], 'L1801');
    assert.equal(midLines[299], 'L2100');
    assert.ok(!midOut.includes('L2101'), 'lines past offset+limit must not leak');
    const hint = midLines.at(-1);
    assert.match(hint, /文件共 2500 行/);
    assert.match(hint, /第 1801-2100 行/);
    assert.match(hint, /offset=2101/);

    const [aliasOut, aliasErr] = await execWorkspaceTool(
      'read_file',
      { path: 'lines.txt', startLine: 2101, limit: 1000 },
      workspace,
    );
    assert.equal(aliasErr, false);
    const aliasLines = aliasOut.split('\n');
    assert.equal(aliasLines.length, 400, 'remaining lines need no truncation hint');
    assert.equal(aliasLines[0], 'L2101');
    assert.equal(aliasLines.at(-1), 'L2500');

    const [cappedOut, cappedErr] = await execWorkspaceTool(
      'read_file',
      { path: 'lines.txt', offset: 1, limit: 5000 },
      workspace,
    );
    assert.equal(cappedErr, false);
    const cappedLines = cappedOut.split('\n');
    assert.equal(cappedLines.length, 1000 + 1, 'limit is capped at 1000 lines');
    assert.equal(cappedLines[999], 'L1000');
    assert.match(cappedLines.at(-1), /offset=1001/);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('read_file rejects binary files containing NUL bytes', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-ds-readfile-bin-'));
  try {
    fs.writeFileSync(
      path.join(workspace, 'drawing.dwg'),
      Buffer.from([0x50, 0x4e, 0x47, 0x00, 0x41, 0x42, 0x43]),
    );
    const [out, isError] = await execWorkspaceTool('read_file', { path: 'drawing.dwg' }, workspace);
    assert.equal(isError, true);
    assert.match(out, /二进制|NUL/);
    assert.match(out, /file-inspector|run_command/);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('read_file rejects files larger than 2MB before reading them into memory', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-ds-readfile-large-'));
  try {
    fs.writeFileSync(
      path.join(workspace, 'huge.txt'),
      Buffer.alloc(2 * 1024 * 1024 + 1, 0x41),
    );
    const [out, isError] = await execWorkspaceTool('read_file', { path: 'huge.txt' }, workspace);
    assert.equal(isError, true);
    assert.match(out, /超大|2MB/);
    assert.match(out, /file-inspector|run_command/);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('list_dir reads entries asynchronously in sorted order', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-ds-listdir-'));
  try {
    fs.writeFileSync(path.join(workspace, 'b.txt'), 'b', 'utf8');
    fs.writeFileSync(path.join(workspace, 'a.txt'), 'a', 'utf8');
    fs.mkdirSync(path.join(workspace, 'sub'));
    const [out, isError] = await execWorkspaceTool('list_dir', { path: '.' }, workspace);
    assert.equal(isError, false);
    assert.deepEqual(out.split('\n'), ['a.txt', 'b.txt', 'sub']);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

/* ============================================================
   Platform Skill MCP bridge (read_skill / list_skills)
   ============================================================ */

const skillsMcpServers = (apiUrl, role) => ({
  skills: {
    env: {
      SUPER_AGENT_API_URL: apiUrl,
      SUPER_AGENT_PROJECT_ID: 'proj-1',
      SUPER_AGENT_SKILL_ROLE: role,
    },
  },
});

test('Operator mode: skills MCP injects read_skill/list_skills and POSTs to the skill endpoint', async () => {
  const mock = await startMockServer();
  const adapter = startAdapter();
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-ds-skill-op-'));
  const sessionId = `sess-skill-op-${Date.now()}`;
  const SKILL_BODY = '# Skill: deploy\nSTEP-ONE-OF-SKILL';
  try {
    mock.handler = (req, res) => {
      if (req.url.startsWith('/api/internal/skills/read')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ content: [{ type: 'text', text: SKILL_BODY }] }));
        return;
      }
      const msgs = req.body?.messages ?? [];
      if (msgs.some((m) => m.role === 'tool')) {
        writeSse(res, [deltaChunk({ content: '技能已读取。' }), finishChunk('stop')]);
      } else {
        writeSse(res, [
          deltaChunk({
            tool_calls: [
              {
                index: 0,
                id: 'call_skill',
                function: {
                  name: 'read_skill',
                  arguments: JSON.stringify({ name: 'deploy', file: 'SKILL.md' }),
                },
              },
            ],
          }),
          finishChunk('tool_calls'),
        ]);
      }
    };

    adapter.send(
      runTurnCommand({
        sessionId,
        baseUrl: mock.url,
        cwd: workspace,
        mcpServers: skillsMcpServers(mock.url, 'operator'),
      }),
    );
    await adapter.nextEvent((e) => e.type === 'turn_completed' && e.sessionId === sessionId);

    const chatRequests = mock.requests.filter((r) => r.url.includes('/chat/completions'));
    assert.equal(chatRequests.length, 2, 'one tool round then the final answer');

    // Both skill tools are advertised next to the native workspace tools.
    const advertised = toolNamesOf(chatRequests[0]);
    assert.ok(advertised.includes('read_skill'), `missing read_skill in ${advertised.join(',')}`);
    assert.ok(advertised.includes('list_skills'), `missing list_skills in ${advertised.join(',')}`);
    assert.ok(advertised.includes('write_file'), 'Operator workspace tools must still be present');
    assert.ok(!advertised.includes('dispatch_operator'), 'commander tools must not leak into Operator mode');

    const readCall = mock.requests.find((r) => r.url.startsWith('/api/internal/skills/read'));
    assert.ok(readCall, 'read_skill must hit POST /api/internal/skills/read');
    assert.equal(readCall.method, 'POST');
    assert.deepEqual(readCall.body, {
      projectId: 'proj-1',
      role: 'operator',
      name: 'deploy',
      file: 'SKILL.md',
    });

    const toolMsg = chatRequests[1].body.messages.find((m) => m.role === 'tool');
    assert.ok(toolMsg, 'skill body must be fed back to the model');
    assert.match(toolMsg.content, /STEP-ONE-OF-SKILL/);
  } finally {
    await adapter.stop();
    await closeMockServer(mock);
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('Commander mode: skills MCP coexists with super_agent tools and GETs the skill index', async () => {
  const mock = await startMockServer();
  const adapter = startAdapter();
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-ds-skill-cmd-'));
  const sessionId = `sess-skill-cmd-${Date.now()}`;
  try {
    mock.handler = (req, res) => {
      if (req.url.startsWith('/api/internal/skills/index')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ skills: [{ name: 'deploy', summary: 'Deploy to prod' }] }));
        return;
      }
      const msgs = req.body?.messages ?? [];
      if (msgs.some((m) => m.role === 'tool')) {
        writeSse(res, [deltaChunk({ content: '技能清单已获取。' }), finishChunk('stop')]);
      } else {
        writeSse(res, [
          deltaChunk({
            tool_calls: [
              {
                index: 0,
                id: 'call_index',
                function: { name: 'list_skills', arguments: '{}' },
              },
            ],
          }),
          finishChunk('tool_calls'),
        ]);
      }
    };

    adapter.send(
      runTurnCommand({
        sessionId,
        baseUrl: mock.url,
        cwd: workspace,
        mcpServers: {
          super_agent: {
            env: {
              SUPER_AGENT_API_URL: mock.url,
              SUPER_AGENT_PROJECT_ID: 'proj-1',
              SUPER_AGENT_COMMANDER_ID: 'cmd-1',
            },
          },
          ...skillsMcpServers(mock.url, 'commander'),
        },
      }),
    );
    await adapter.nextEvent((e) => e.type === 'turn_completed' && e.sessionId === sessionId);

    const chatRequests = mock.requests.filter((r) => r.url.includes('/chat/completions'));
    assert.equal(chatRequests.length, 2);

    const advertised = toolNamesOf(chatRequests[0]);
    assert.ok(advertised.includes('dispatch_operator'), 'commander MCP tools must stay available');
    assert.ok(advertised.includes('read_skill'), `missing read_skill in ${advertised.join(',')}`);
    assert.ok(advertised.includes('list_skills'), `missing list_skills in ${advertised.join(',')}`);
    assert.ok(!advertised.includes('write_file'), 'Commander mode must not expose workspace tools');

    const indexCall = mock.requests.find((r) => r.url.startsWith('/api/internal/skills/index'));
    assert.ok(indexCall, 'list_skills must hit GET /api/internal/skills/index');
    assert.equal(indexCall.method, 'GET');
    assert.match(indexCall.url, /projectId=proj-1/);
    assert.match(indexCall.url, /role=commander/);

    const toolMsg = chatRequests[1].body.messages.find((m) => m.role === 'tool');
    assert.ok(toolMsg);
    assert.match(toolMsg.content, /deploy/);
    assert.match(toolMsg.content, /Deploy to prod/);
  } finally {
    await adapter.stop();
    await closeMockServer(mock);
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('without mcpServers.skills no read_skill/list_skills tool is advertised in either mode', async () => {
  const mock = await startMockServer();
  const adapter = startAdapter();
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-ds-skill-off-'));
  try {
    mock.handler = (_req, res) => {
      writeSse(res, [deltaChunk({ content: 'ok' }), finishChunk('stop')]);
    };

    const operatorSession = `sess-skill-off-op-${Date.now()}`;
    adapter.send(runTurnCommand({ sessionId: operatorSession, baseUrl: mock.url, cwd: workspace }));
    await adapter.nextEvent((e) => e.type === 'turn_completed' && e.sessionId === operatorSession);

    const commanderSession = `sess-skill-off-cmd-${Date.now()}`;
    adapter.send(
      runTurnCommand({
        sessionId: commanderSession,
        baseUrl: mock.url,
        cwd: workspace,
        mcpServers: {
          super_agent: {
            env: { SUPER_AGENT_API_URL: mock.url, SUPER_AGENT_PROJECT_ID: 'proj-1' },
          },
        },
      }),
    );
    await adapter.nextEvent((e) => e.type === 'turn_completed' && e.sessionId === commanderSession);

    const chatRequests = mock.requests.filter((r) => r.url.includes('/chat/completions'));
    assert.equal(chatRequests.length, 2);
    for (const request of chatRequests) {
      const advertised = toolNamesOf(request);
      assert.ok(!advertised.includes('read_skill'), `read_skill must be absent: ${advertised.join(',')}`);
      assert.ok(!advertised.includes('list_skills'), `list_skills must be absent: ${advertised.join(',')}`);
    }
    assert.equal(
      mock.requests.filter((r) => r.url.startsWith('/api/internal/skills/')).length,
      0,
      'no skill control-plane call must happen without the skills MCP config',
    );
  } finally {
    await adapter.stop();
    await closeMockServer(mock);
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('skill control-plane failures surface a readable error instead of breaking the turn', async () => {
  const mock = await startMockServer();
  const adapter = startAdapter();
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-ds-skill-err-'));
  const sessionId = `sess-skill-err-${Date.now()}`;
  try {
    let sawToolResultError = false;
    mock.handler = (req, res) => {
      if (req.url.startsWith('/api/internal/skills/read')) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'skill not found: nope' }));
        return;
      }
      const msgs = req.body?.messages ?? [];
      if (msgs.some((m) => m.role === 'tool')) {
        writeSse(res, [deltaChunk({ content: '读取失败，已告知用户。' }), finishChunk('stop')]);
      } else {
        writeSse(res, [
          deltaChunk({
            tool_calls: [
              {
                index: 0,
                id: 'call_missing',
                function: { name: 'read_skill', arguments: JSON.stringify({ name: 'nope' }) },
              },
            ],
          }),
          finishChunk('tool_calls'),
        ]);
      }
    };

    adapter.send(
      runTurnCommand({
        sessionId,
        baseUrl: mock.url,
        cwd: workspace,
        mcpServers: skillsMcpServers(mock.url, 'operator'),
      }),
    );

    // Drain events until completion, remembering whether the tool result was flagged.
    const done = (async () => {
      for (;;) {
        const ev = await adapter.nextEvent(
          (e) =>
            e.sessionId === sessionId && (e.type === 'tool_result' || e.type === 'turn_completed'),
        );
        if (ev.type === 'tool_result') {
          if (ev.isError === true && /read_skill/.test(ev.output ?? '')) sawToolResultError = true;
          continue;
        }
        return ev;
      }
    })();
    const completed = await done;
    assert.ok(completed.text.includes('读取失败'), 'turn must still finish with the model answer');
    assert.ok(sawToolResultError, 'the failing skill call must be reported as an error tool result');
  } finally {
    await adapter.stop();
    await closeMockServer(mock);
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('usage accumulates reasoningTokens and cacheCreationTokens and marks inputIncludesCache', async () => {
  const mock = await startMockServer();
  const adapter = startAdapter();
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-ds-usage-'));
  const sessionId = `sess-usage-${Date.now()}`;
  try {
    mock.handler = (req, res) => {
      const msgs = req.body?.messages ?? [];
      if (msgs.some((m) => m.role === 'tool')) {
        writeSse(res, [
          deltaChunk(
            { content: '完成' },
            {
              prompt_tokens: 100,
              completion_tokens: 20,
              prompt_cache_hit_tokens: 30,
              prompt_tokens_details: { cached_tokens: 30, cache_creation_tokens: 15 },
              completion_tokens_details: { reasoning_tokens: 4 },
            },
          ),
          finishChunk('stop'),
        ]);
      } else {
        writeSse(res, [
          deltaChunk(
            {
              tool_calls: [
                {
                  index: 0,
                  id: 'call_usage',
                  function: { name: 'list_dir', arguments: JSON.stringify({ path: '.' }) },
                },
              ],
            },
            {
              prompt_tokens: 50,
              completion_tokens: 10,
              prompt_cache_hit_tokens: 10,
              prompt_tokens_details: { cache_creation_tokens: 5 },
              completion_tokens_details: { reasoning_tokens: 9 },
            },
          ),
          finishChunk('tool_calls'),
        ]);
      }
    };

    adapter.send(runTurnCommand({ sessionId, baseUrl: mock.url, cwd: workspace }));
    const completed = await adapter.nextEvent((e) => e.type === 'turn_completed' && e.sessionId === sessionId);
    assert.deepEqual(completed.usage, {
      inputTokens: 150,
      outputTokens: 30,
      cacheReadTokens: 40,
      cacheCreationTokens: 20,
      reasoningTokens: 13,
      costUsd: null,
      inputIncludesCache: true,
    });
    assert.equal(completed.contextTokens, 100);
    assert.equal(completed.contextTokensScope, 'last-request');
  } finally {
    await adapter.stop();
    await closeMockServer(mock);
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

/* ============================================================
   read-only guard: shell command policy
   ============================================================ */

const SKILLS_ROOT = path.resolve('/opt/sa/bundled-skills');

test('read-only allows inspection commands and bundled-skills node scripts', () => {
  const allowed = [
    'ls -la',
    'cat README.md',
    'rg -n "foo" src',
    'grep -rn "TODO" . | head -20',
    'git log --oneline -5',
    'git diff --stat',
    'git status --short',
    'node --version',
    "cat a.txt 2>/dev/null || true",
    'ls missing.txt 2>/dev/null',
    "rg 'a>b' docs",
    `node ${SKILLS_ROOT}/file-inspector/scripts/inspect-pdf.mjs summary book.pdf`,
    `"${SKILLS_ROOT}/skills/foo/run.mjs" list`,
  ];
  for (const command of allowed) {
    const verdict = checkReadOnlyCommand(command, {
      cwd: '/workspace',
      allowedScriptRoots: [SKILLS_ROOT],
    });
    assert.equal(verdict.allowed, true, `must allow: ${command} (${verdict.reason})`);
  }
});

test('read-only blocks write redirections', () => {
  for (const command of [
    'echo hi > out.txt',
    'cat a.txt >> out.txt',
    'ls 2> err.log',
    'printf x 1> file.txt',
    'echo y >| force.txt',
  ]) {
    const verdict = checkReadOnlyCommand(command, { cwd: '/workspace', allowedScriptRoots: [SKILLS_ROOT] });
    assert.equal(verdict.allowed, false, `must block: ${command}`);
    assert.match(verdict.reason, /重定向|写入/);
  }
});

test('read-only blocks mutating and destructive commands', () => {
  for (const command of [
    'rm -rf /tmp/x',
    'rm file.txt',
    'del file.txt',
    'mv a.txt b.txt',
    'cp a.txt b.txt',
    'chmod +x run.sh',
    'mkdir build',
    'touch new.txt',
    'git commit -m "wip"',
    'git push origin main',
    'git add -A',
    'git reset --hard',
    'npm install lodash',
    'pnpm install',
    'pnpm add -D vitest',
    'yarn add react',
    'npm ci',
    'curl -o out.html https://example.com',
    'find . -name "*.log" -delete',
    'find . -type f -exec rm {} \\;',
    'sed -i "s/a/b/" file.txt',
    'ls && rm -rf build',
  ]) {
    const verdict = checkReadOnlyCommand(command, { cwd: '/workspace', allowedScriptRoots: [SKILLS_ROOT] });
    assert.equal(verdict.allowed, false, `must block: ${command}`);
  }
});

test('read-only blocks inline code execution in every dialect', () => {
  for (const command of [
    'node -e "require(\'fs\').writeFileSync(\'x\',\'y\')"',
    'node --eval "process.exit(0)"',
    'node --print "1+1"',
    'python -c "open(\'x\',\'w\').write(\'y\')"',
    'python3 -c "print(1)"',
    'powershell -c "Remove-Item x"',
    'pwsh -Command "Set-Content x y"',
    'bash -c "rm -rf /"',
    'sh -c "echo hi > x"',
    'cmd /c del x',
    'echo x | node',
    'echo "console.log(1)" | node',
  ]) {
    const verdict = checkReadOnlyCommand(command, { cwd: '/workspace', allowedScriptRoots: [SKILLS_ROOT] });
    assert.equal(verdict.allowed, false, `must block: ${command}`);
  }
});

test('read-only blocks node scripts outside the bundled-skills roots', () => {
  for (const command of [
    'node scripts/evil.mjs',
    'node /etc/passwd.js',
    `node ${SKILLS_ROOT}-evil/run.mjs`,
    'python build.py',
  ]) {
    const verdict = checkReadOnlyCommand(command, { cwd: '/workspace', allowedScriptRoots: [SKILLS_ROOT] });
    assert.equal(verdict.allowed, false, `must block: ${command}`);
    assert.match(verdict.reason, /bundled-skills|允许/);
  }
});

test('read-only blocks node scripts when no bundled-skills root is configured', () => {
  const verdict = checkReadOnlyCommand(`node ${SKILLS_ROOT}/file-inspector/scripts/inspect-pdf.mjs summary a.pdf`, {
    cwd: '/workspace',
    allowedScriptRoots: [],
  });
  assert.equal(verdict.allowed, false);
});

test('read-only rejects an empty command', () => {
  const verdict = checkReadOnlyCommand('   ', { cwd: '/workspace', allowedScriptRoots: [SKILLS_ROOT] });
  assert.equal(verdict.allowed, false);
});

/* ============================================================
   read-only guard: quoted paths, env expansion, cross-platform
   ============================================================ */

const SKILLS_ENV = { SUPER_AGENT_BUNDLED_SKILLS_DIR: SKILLS_ROOT };
const WIN_SKILLS_ROOT = 'C:/Users/me/AppData/Local/SuperAgent/bundled-skills';

test('read-only allows quoted script paths (double / single / spaced)', () => {
  const allowed = [
    // The regression this suite guards: quoted paths used to collapse to `""`.
    `node "${SKILLS_ROOT}/file-inspector/scripts/inspect-dwg.mjs" summary "C:/a.dwg"`,
    `node '${SKILLS_ROOT}/file-inspector/scripts/inspect-dwg.mjs' summary 'C:/a b.dwg'`,
    `node "${SKILLS_ROOT}/file-inspector/scripts/inspect-dwg.mjs"`,
    `node "${SKILLS_ROOT}/skill with space/scripts/run.mjs" list`,
    `node ${SKILLS_ROOT}/skill\ with\ space/scripts/run.mjs list`,
    // Quoted arguments that are not paths must not confuse the path check.
    `rg -n "node -e" docs`,
    `grep "a>b" docs`,
    `grep -rn 'x;y' src | head -5`,
  ];
  for (const command of allowed) {
    const verdict = checkReadOnlyCommand(command, {
      cwd: '/workspace',
      allowedScriptRoots: [SKILLS_ROOT],
    });
    assert.equal(verdict.allowed, true, `must allow: ${command} (${verdict.reason})`);
  }
});

test('read-only blocks write redirects written outside quotes only', () => {
  for (const command of [
    `node "${SKILLS_ROOT}/file-inspector/scripts/inspect-dwg.mjs" > out.txt`,
    `cat "a b.txt" >> out.txt`,
    `grep "x" a.txt > "out file.txt"`,
    `echo "hi" >| force.txt`,
  ]) {
    const verdict = checkReadOnlyCommand(command, { cwd: '/workspace', allowedScriptRoots: [SKILLS_ROOT] });
    assert.equal(verdict.allowed, false, `must block: ${command}`);
    assert.match(verdict.reason, /重定向|写入/);
  }
});

test('read-only expands $SUPER_AGENT_BUNDLED_SKILLS_DIR for path validation', () => {
  for (const command of [
    'node "$SUPER_AGENT_BUNDLED_SKILLS_DIR/file-inspector/scripts/inspect-dwg.mjs" summary a.dwg',
    'node "${SUPER_AGENT_BUNDLED_SKILLS_DIR}/file-inspector/scripts/inspect-dwg.mjs" summary a.dwg',
    'node $SUPER_AGENT_BUNDLED_SKILLS_DIR/file-inspector/scripts/inspect-dwg.mjs summary a.dwg',
    'node "$env:SUPER_AGENT_BUNDLED_SKILLS_DIR/file-inspector/scripts/inspect-dwg.mjs" summary a.dwg',
    'node %SUPER_AGENT_BUNDLED_SKILLS_DIR%/file-inspector/scripts/inspect-dwg.mjs summary a.dwg',
  ]) {
    const verdict = checkReadOnlyCommand(command, {
      cwd: '/workspace',
      allowedScriptRoots: [SKILLS_ROOT],
      env: SKILLS_ENV,
    });
    assert.equal(verdict.allowed, true, `must allow: ${command} (${verdict.reason})`);
  }
});

test('read-only rejects script paths that escape the roots after expansion', () => {
  for (const command of [
    'node "$SUPER_AGENT_BUNDLED_SKILLS_DIR/../../evil.mjs"',
    'node "${SUPER_AGENT_BUNDLED_SKILLS_DIR}/file-inspector/../../../evil.mjs"',
    `node "${SKILLS_ROOT}/file-inspector/scripts/../../../../evil.mjs"`,
    'node "C:/outside/evil.mjs"',
    'node "$SUPER_AGENT_BUNDLED_SKILLS_DIR-evil/run.mjs"',
  ]) {
    const verdict = checkReadOnlyCommand(command, {
      cwd: '/workspace',
      allowedScriptRoots: [SKILLS_ROOT],
      env: SKILLS_ENV,
    });
    assert.equal(verdict.allowed, false, `must block: ${command}`);
    assert.match(verdict.reason, /bundled-skills|允许/);
  }
});

test('read-only rejects unknown variables and command substitution', () => {
  for (const command of [
    'node "$HOME/file-inspector/scripts/inspect-dwg.mjs"',
    'node "$SOME_OTHER_DIR/run.mjs"',
    'node "%APPDATA%/run.mjs"',
    'node "${}/run.mjs"',
    'node "$(which evil).mjs"',
    'node "`echo /opt/sa/bundled-skills/x.mjs`"',
    'node $(echo /opt/sa/bundled-skills/x.mjs)',
    'SCRIPTS="$(echo hi)"; node "$SCRIPTS/run.mjs"',
    'node "$UNSET_BUNDLED/file-inspector/scripts/inspect-dwg.mjs"',
  ]) {
    const verdict = checkReadOnlyCommand(command, {
      cwd: '/workspace',
      allowedScriptRoots: [SKILLS_ROOT],
      env: SKILLS_ENV,
    });
    assert.equal(verdict.allowed, false, `must block: ${command}`);
  }
});

test('read-only follows same-line local variable assignments', () => {
  for (const command of [
    'SCRIPTS="$SUPER_AGENT_BUNDLED_SKILLS_DIR/file-inspector/scripts"; node "$SCRIPTS/inspect-dwg.mjs" summary a.dwg',
    'SCRIPTS="$SUPER_AGENT_BUNDLED_SKILLS_DIR/file-inspector/scripts" && node "$SCRIPTS/inspect-dwg.mjs" summary a.dwg',
    '$Scripts = "$env:SUPER_AGENT_BUNDLED_SKILLS_DIR/file-inspector/scripts"; node "$Scripts/inspect-dwg.mjs" summary a.dwg',
  ]) {
    const verdict = checkReadOnlyCommand(command, {
      cwd: '/workspace',
      allowedScriptRoots: [SKILLS_ROOT],
      env: SKILLS_ENV,
    });
    assert.equal(verdict.allowed, true, `must allow: ${command} (${verdict.reason})`);
  }
  // A local that resolves outside the roots is still rejected.
  const escaped = checkReadOnlyCommand(
    'SCRIPTS="$SUPER_AGENT_BUNDLED_SKILLS_DIR/../../"; node "$SCRIPTS/evil.mjs"',
    { cwd: '/workspace', allowedScriptRoots: [SKILLS_ROOT], env: SKILLS_ENV },
  );
  assert.equal(escaped.allowed, false);
  // An unresolved local is rejected as well.
  const unresolved = checkReadOnlyCommand('SCRIPTS="$UNKNOWN/x"; node "$SCRIPTS/run.mjs"', {
    cwd: '/workspace',
    allowedScriptRoots: [SKILLS_ROOT],
    env: SKILLS_ENV,
  });
  assert.equal(unresolved.allowed, false);
});

test('read-only allows bare env / printenv but validates wrapped commands', () => {
  for (const command of ['env', 'env | sort', 'printenv', 'printenv PATH', 'env -0 | head -3']) {
    const verdict = checkReadOnlyCommand(command, { cwd: '/workspace', allowedScriptRoots: [SKILLS_ROOT] });
    assert.equal(verdict.allowed, true, `must allow: ${command} (${verdict.reason})`);
  }
  for (const command of [
    'env VAR=1 rm -rf /',
    'env -i PATH=/bin rm -rf /',
    'env /bin/rm -rf /',
    'env -S "rm -rf /"',
    'env LANG=C node -e "process.exit(0)"',
    'env node /etc/passwd.js',
  ]) {
    const verdict = checkReadOnlyCommand(command, { cwd: '/workspace', allowedScriptRoots: [SKILLS_ROOT] });
    assert.equal(verdict.allowed, false, `must block: ${command}`);
  }
  // A wrapped bundled-skills script stays allowed.
  const wrapped = checkReadOnlyCommand(
    `env LANG=C node "${SKILLS_ROOT}/file-inspector/scripts/inspect-dwg.mjs" summary a.dwg`,
    { cwd: '/workspace', allowedScriptRoots: [SKILLS_ROOT] },
  );
  assert.equal(wrapped.allowed, true, wrapped.reason);
});

test('read-only normalizes Windows paths (C:/, C:\\, Git Bash /c/)', () => {
  const opts = { cwd: 'C:/workspace', allowedScriptRoots: [WIN_SKILLS_ROOT], platform: 'win32' };
  for (const command of [
    `node "${WIN_SKILLS_ROOT}/file-inspector/scripts/inspect-dwg.mjs" summary "C:/a.dwg"`,
    `node "C:\\Users\\me\\AppData\\Local\\SuperAgent\\bundled-skills\\file-inspector\\scripts\\inspect-dwg.mjs" summary a.dwg`,
    `node "/c/Users/me/AppData/Local/SuperAgent/bundled-skills/file-inspector/scripts/inspect-dwg.mjs" summary a.dwg`,
    // Case-insensitive prefix match on win32.
    `node "c:/users/me/appdata/local/superagent/bundled-skills/file-inspector/scripts/inspect-dwg.mjs"`,
    `node "C:\\USERS\\ME\\AppData\\Local\\SuperAgent\\Bundled-Skills\\file-inspector\\scripts\\inspect-dwg.mjs"`,
    'node "$SUPER_AGENT_BUNDLED_SKILLS_DIR/file-inspector/scripts/inspect-dwg.mjs" summary a.dwg',
  ]) {
    const verdict = checkReadOnlyCommand(command, {
      ...opts,
      env: { SUPER_AGENT_BUNDLED_SKILLS_DIR: WIN_SKILLS_ROOT },
    });
    assert.equal(verdict.allowed, true, `must allow: ${command} (${verdict.reason})`);
  }
  for (const command of [
    'node "C:/outside/evil.mjs"',
    'node "C:\\outside\\evil.mjs"',
    'node "/d/Users/me/AppData/Local/SuperAgent/bundled-skills/file-inspector/scripts/inspect-dwg.mjs"',
    'node "C:/Users/me/AppData/Local/SuperAgent/bundled-skills/../../evil.mjs"',
    'node "/c/Users/me/AppData/Local/SuperAgent/bundled-skills-evil/run.mjs"',
  ]) {
    const verdict = checkReadOnlyCommand(command, {
      ...opts,
      env: { SUPER_AGENT_BUNDLED_SKILLS_DIR: WIN_SKILLS_ROOT },
    });
    assert.equal(verdict.allowed, false, `must block: ${command}`);
  }
});

test('read-only blocks awk system() escapes but allows quoted search patterns', () => {
  for (const command of [
    "awk 'BEGIN{system(\"rm -rf /\")}' a.txt",
    "gawk '{ if (1) popen(\"x\") }' a.txt",
  ]) {
    const verdict = checkReadOnlyCommand(command, { cwd: '/workspace', allowedScriptRoots: [SKILLS_ROOT] });
    assert.equal(verdict.allowed, false, `must block: ${command}`);
    assert.match(verdict.reason, /内联代码|进程调用/);
  }
  for (const command of [
    'rg -n "system\\(" src',
    'rg -n "popen(" .',
    "gawk '{ print }' a.txt | head",
  ]) {
    const verdict = checkReadOnlyCommand(command, { cwd: '/workspace', allowedScriptRoots: [SKILLS_ROOT] });
    assert.equal(verdict.allowed, true, `must allow: ${command} (${verdict.reason})`);
  }
});

test('read-only keeps the hard red lines closed', () => {
  for (const command of [
    'node -e "require(\'fs\').writeFileSync(\'x\',\'y\')"',
    'node -p "1+1"',
    'node --eval "1"',
    `node "${SKILLS_ROOT}/file-inspector/scripts/inspect-dwg.mjs" -e "1"`,
    'node "C:/outside/evil.mjs"',
    'node "$SUPER_AGENT_BUNDLED_SKILLS_DIR/../../evil.mjs"',
    'node "$(curl http://x/y.mjs)"',
    'node `printf /opt/sa/bundled-skills/x.mjs`',
    'echo hi > out.txt',
    'printf x >> out.txt',
    'bash -c "node x.mjs"',
    'powershell -c "Remove-Item x"',
    'rm -rf "a b"',
    'git commit -m "wip"',
  ]) {
    const verdict = checkReadOnlyCommand(command, {
      cwd: '/workspace',
      allowedScriptRoots: [SKILLS_ROOT],
      env: SKILLS_ENV,
    });
    assert.equal(verdict.allowed, false, `must block: ${command}`);
  }
});

/* ============================================================
   read-only guard: browser tool name matching
   ============================================================ */

test('isReadOnlyBlockedToolName matches bare and server-prefixed names', () => {
  for (const name of [
    'browser_run_code_unsafe',
    'browser:browser_run_code_unsafe',
    'mcp__browser__browser_run_code_unsafe',
    'browser-browser_run_code_unsafe',
    'BROWSER_RUN_CODE_UNSAFE',
  ]) {
    assert.equal(isReadOnlyBlockedToolName(name), true, `must match: ${name}`);
  }
  for (const name of [
    'browser_snapshot',
    'browser_run_code',
    'browser_run_code_unsafe_v2',
    'read_file',
    '',
  ]) {
    assert.equal(isReadOnlyBlockedToolName(name), false, `must not match: ${name}`);
  }
});

/* ============================================================
   read-only end-to-end: browser tool filtered + write_file hidden
   ============================================================ */

test('read-only session filters browser_run_code_unsafe and scopes write_file to the scratch dir', async () => {
  const mock = await startMockServer();
  const adapter = startAdapter();
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-ds-readonly-'));
  const sessionId = `sess-readonly-${Date.now()}`;
  try {
    mock.handler = (req, res) => {
      if (req.url.startsWith('/api/internal/browser/tools')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            tools: [
              { name: 'browser_snapshot', description: 'snap', inputSchema: { type: 'object' } },
              {
                name: 'browser_run_code_unsafe',
                description: 'run js',
                inputSchema: { type: 'object' },
              },
              {
                name: 'mcp__browser__browser_run_code_unsafe',
                description: 'prefixed',
                inputSchema: { type: 'object' },
              },
            ],
          }),
        );
        return;
      }
      const msgs = req.body?.messages ?? [];
      if (msgs.some((m) => m.role === 'tool')) {
        writeSse(res, [deltaChunk({ content: '只读完成。' }), finishChunk('stop')]);
      } else {
        writeSse(res, [
          deltaChunk({
            tool_calls: [
              {
                index: 0,
                id: 'call_code',
                function: { name: 'browser_run_code_unsafe', arguments: '{"code":"1+1"}' },
              },
            ],
          }),
          finishChunk('tool_calls'),
        ]);
      }
    };

    adapter.send({
      ...runTurnCommand({
        sessionId,
        baseUrl: mock.url,
        cwd: workspace,
        mcpServers: {
          browser: { env: { SUPER_AGENT_API_URL: mock.url, SUPER_AGENT_PROJECT_ID: 'proj-1' } },
        },
      }),
      permissionLevel: 'read-only',
    });
    await adapter.nextEvent((e) => e.type === 'turn_completed' && e.sessionId === sessionId);

    const chatRequests = mock.requests.filter((r) => r.url.includes('/chat/completions'));
    const advertised = toolNamesOf(chatRequests[0]);
    assert.ok(advertised.includes('browser_snapshot'), 'read-only still exposes safe browser tools');
    assert.ok(
      !advertised.some((name) => isReadOnlyBlockedToolName(name)),
      `unsafe browser tool leaked: ${advertised.join(',')}`,
    );
    assert.ok(
      advertised.includes('write_file'),
      'read-only keeps write_file, scoped to the session scratch dir',
    );
    const writeTool = chatRequests[0].body.tools.find((t) => t.function?.name === 'write_file');
    assert.match(
      String(writeTool.function.description),
      /SUPER_AGENT_SCRATCH_DIR/,
      'read-only write_file description must point at the scratch dir',
    );
    assert.match(String(writeTool.function.description), /read-only|只读/i);
    assert.ok(
      String(chatRequests[0].body.messages[0].content).includes('SUPER_AGENT_SCRATCH_DIR'),
      'read-only system guidance must surface the scratch dir path',
    );
    assert.ok(advertised.includes('run_command'), 'read-only keeps a guarded run_command');
    assert.ok(advertised.includes('read_file'));

    // The hallucinated unsafe call must be refused locally, never forwarded.
    assert.ok(
      !mock.requests.some((r) => r.url.startsWith('/api/internal/browser/call')),
      'read-only must not forward browser_run_code_unsafe to the control plane',
    );
    const toolResult = adapter.events.find((e) => e.type === 'tool_result');
    assert.ok(toolResult && toolResult.isError === true, 'blocked call must report an error result');
    assert.match(toolResult.output, /只读/);
  } finally {
    await adapter.stop();
    await closeMockServer(mock);
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('read-only run_command executes an allowed inspection command', async () => {
  const mock = await startMockServer();
  const adapter = startAdapter();
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-ds-readonly-ok-'));
  fs.writeFileSync(path.join(workspace, 'notes.txt'), 'READONLY-OK', 'utf8');
  const sessionId = `sess-readonly-ok-${Date.now()}`;
  try {
    mock.handler = (req, res) => {
      const msgs = req.body?.messages ?? [];
      if (msgs.some((m) => m.role === 'tool')) {
        writeSse(res, [deltaChunk({ content: '检索完成。' }), finishChunk('stop')]);
      } else {
        writeSse(res, [
          deltaChunk({
            tool_calls: [
              {
                index: 0,
                id: 'call_ls',
                function: { name: 'run_command', arguments: JSON.stringify({ command: 'cat notes.txt' }) },
              },
            ],
          }),
          finishChunk('tool_calls'),
        ]);
      }
    };

    adapter.send({
      ...runTurnCommand({ sessionId, baseUrl: mock.url, cwd: workspace }),
      permissionLevel: 'read-only',
    });
    await adapter.nextEvent((e) => e.type === 'turn_completed' && e.sessionId === sessionId);

    const toolMsg = mock.requests
      .find((r) => r.url.includes('/chat/completions') && (r.body?.messages ?? []).some((m) => m.role === 'tool'))
      ?.body.messages.find((m) => m.role === 'tool');
    assert.ok(toolMsg, 'inspection command result must reach the model');
    assert.match(toolMsg.content, /READONLY-OK/);
  } finally {
    await adapter.stop();
    await closeMockServer(mock);
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

/* ============================================================
   Incremental atomic session history persistence
   ============================================================ */

test('persistSessionHistory writes atomically, replaces prior history, and swallows failures', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-ds-hist-helper-'));
  try {
    const histPath = path.join(dir, 'session.json');
    persistSessionHistory(histPath, [{ role: 'user', content: 'first' }]);
    assert.deepEqual(JSON.parse(fs.readFileSync(histPath, 'utf8')), [
      { role: 'user', content: 'first' },
    ]);
    persistSessionHistory(histPath, [{ role: 'user', content: 'second' }]);
    assert.deepEqual(JSON.parse(fs.readFileSync(histPath, 'utf8')), [
      { role: 'user', content: 'second' },
    ]);

    // Failures (missing directory, unwritable target) must never escape.
    assert.doesNotThrow(() =>
      persistSessionHistory(path.join(dir, 'missing-dir', 'x.json'), [
        { role: 'user', content: 'boom' },
      ]),
    );
    assert.doesNotThrow(() => persistSessionHistory(dir, [{ role: 'user', content: 'boom' }]));
    const leftovers = fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'));
    assert.deepEqual(leftovers, [], 'temporary files must be renamed or cleaned up');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('session history is persisted before the first LLM request and after each tool step', async () => {
  const mock = await startMockServer();
  const adapter = startAdapter();
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-ds-history-e2e-'));
  const sessionId = `sess-history-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const histDir = path.join(os.tmpdir(), 'super-agent-deepseek-sdk');
  const histPath = path.join(histDir, `${sessionId}.json`);
  fs.rmSync(histPath, { force: true });
  let firstRequestSnapshot = null;
  let secondRequestSnapshot = null;
  try {
    fs.writeFileSync(path.join(workspace, 'note.txt'), 'HISTORY-OK', 'utf8');
    mock.handler = (req, res) => {
      const msgs = req.body?.messages ?? [];
      if (msgs.some((m) => m.role === 'tool')) {
        secondRequestSnapshot = JSON.parse(fs.readFileSync(histPath, 'utf8'));
        writeSse(res, [deltaChunk({ content: '增量落盘完成。' }), finishChunk('stop')]);
      } else {
        // Must already be on disk before the adapter issues the first LLM call.
        firstRequestSnapshot = JSON.parse(fs.readFileSync(histPath, 'utf8'));
        writeSse(res, [
          deltaChunk({
            tool_calls: [
              {
                index: 0,
                id: 'call_read_note',
                function: { name: 'read_file', arguments: JSON.stringify({ path: 'note.txt' }) },
              },
            ],
          }),
          finishChunk('tool_calls'),
        ]);
      }
    };

    adapter.send(runTurnCommand({ sessionId, baseUrl: mock.url, cwd: workspace }));
    await adapter.nextEvent((e) => e.type === 'turn_completed' && e.sessionId === sessionId);

    assert.ok(firstRequestSnapshot, 'history snapshot captured on the first LLM request');
    const persistedUser = firstRequestSnapshot.find((m) => m.role === 'user');
    assert.ok(persistedUser, 'user message must be persisted before the first LLM request');
    assert.match(JSON.stringify(persistedUser.content), /do it/);

    assert.ok(secondRequestSnapshot, 'history snapshot captured on the follow-up LLM request');
    assert.ok(
      secondRequestSnapshot.some((m) => m.role === 'assistant' && Array.isArray(m.tool_calls)),
      'assistant tool call must be persisted incrementally',
    );
    const persistedTool = secondRequestSnapshot.find((m) => m.role === 'tool');
    assert.ok(persistedTool, 'tool result must be persisted incrementally');
    assert.match(persistedTool.content, /HISTORY-OK/);

    const finalSnapshot = JSON.parse(fs.readFileSync(histPath, 'utf8'));
    assert.ok(
      finalSnapshot.some(
        (m) => m.role === 'assistant' && /增量落盘完成/.test(String(m.content ?? '')),
      ),
      'final assistant reply must be persisted at turn end',
    );
    const leftovers = fs
      .readdirSync(histDir)
      .filter((name) => name.startsWith(`.${sessionId}.json.`) && name.endsWith('.tmp'));
    assert.deepEqual(leftovers, [], 'no atomic temp files should remain');
  } finally {
    await adapter.stop();
    await closeMockServer(mock);
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(histPath, { force: true });
  }
});

/* ============================================================
   read-only scratch dir ($SUPER_AGENT_SCRATCH_DIR)
   ============================================================ */

test('resolveScratchDir falls back to os.tmpdir() when the env points inside the workspace', () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-scratch-ws-'));
  const inside = path.join(workspace, 'scratch');
  try {
    // A workspace-internal override must never be honoured.
    const fallback = resolveScratchDir('sess-xyz', workspace, { SUPER_AGENT_SCRATCH_DIR: inside });
    assert.equal(
      fallback,
      path.join(os.tmpdir(), 'super-agent-scratch', 'sess-xyz'),
      'inside-workspace override must fall back to the tmpdir default',
    );
    assert.ok(fs.existsSync(fallback), 'the scratch dir must be created on demand');
    assert.ok(!fs.existsSync(inside), 'the rejected override must not be created');

    // `cwd` itself as the override is rejected too.
    assert.equal(
      resolveScratchDir('sess-xyz', workspace, { SUPER_AGENT_SCRATCH_DIR: workspace }),
      path.join(os.tmpdir(), 'super-agent-scratch', 'sess-xyz'),
    );

    // An external override that really lives outside the workspace is honoured.
    const external = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-scratch-ext-'));
    try {
      const chosen = resolveScratchDir('sess-xyz', workspace, { SUPER_AGENT_SCRATCH_DIR: external });
      assert.equal(chosen, path.resolve(external));
    } finally {
      fs.rmSync(external, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('read-only write_file writes inside $SUPER_AGENT_SCRATCH_DIR only', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-scratch-w-'));
  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-scratch-d-'));
  try {
    const allowed = await execWorkspaceTool(
      'write_file',
      { path: '$SUPER_AGENT_SCRATCH_DIR/calc.mjs', content: 'console.log(1+1);' },
      workspace,
      { permissionLevel: 'read-only', scratchDir },
    );
    assert.equal(allowed[1], false, `scratch write must succeed: ${allowed[0]}`);
    assert.equal(
      fs.readFileSync(path.join(scratchDir, 'calc.mjs'), 'utf8'),
      'console.log(1+1);',
    );

    // The `${...}` / `%...%` spellings resolve to the same scratch dir.
    const braced = await execWorkspaceTool(
      'write_file',
      { path: '${SUPER_AGENT_SCRATCH_DIR}/calc.py', content: 'print(2)' },
      workspace,
      { permissionLevel: 'read-only', scratchDir },
    );
    assert.equal(braced[1], false, `braced scratch write must succeed: ${braced[0]}`);

    // Writing into the user workspace stays forbidden.
    for (const badPath of [
      'repo-note.md',
      path.join(workspace, 'repo-note.md'),
      '$SUPER_AGENT_SCRATCH_DIR/../escape.txt',
      path.join(scratchDir, '..', 'escape.txt'),
      '../escape.txt',
      '/tmp/outside-scratch.txt',
    ]) {
      const [out, isErr] = await execWorkspaceTool(
        'write_file',
        { path: badPath, content: 'nope' },
        workspace,
        { permissionLevel: 'read-only', scratchDir },
      );
      assert.equal(isErr, true, `must reject read-only write to: ${badPath} (${out})`);
      assert.match(out, /只读/);
    }
    assert.deepEqual(
      fs.readdirSync(workspace),
      [],
      'no read-only write may ever land in the user workspace',
    );

    // A symlink inside the scratch dir pointing back into the workspace is a
    // symlink escape and must be refused as well.
    if (process.platform !== 'win32') {
      const link = path.join(scratchDir, 'sneaky');
      fs.symlinkSync(workspace, link);
      const [out, isErr] = await execWorkspaceTool(
        'write_file',
        { path: path.join(link, 'escaped.txt'), content: 'nope' },
        workspace,
        { permissionLevel: 'read-only', scratchDir },
      );
      assert.equal(isErr, true, `symlink escape must be rejected: ${out}`);
      assert.deepEqual(fs.readdirSync(workspace), [], 'symlink escape must not write into the repo');
    }

    // A scratch dir that lives inside the workspace is rejected outright.
    const nested = await execWorkspaceTool(
      'write_file',
      { path: 'calc.mjs', content: 'x' },
      workspace,
      { permissionLevel: 'read-only', scratchDir: path.join(workspace, 'scratch') },
    );
    assert.equal(nested[1], true, 'workspace-internal scratch dir must be rejected');
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(scratchDir, { recursive: true, force: true });
  }
});

test('read-only guard allows scratch-dir scripts and --out into the scratch dir', () => {
  const scratchDir = path.resolve('/tmp/super-agent-scratch/sess-1');
  const env = { SUPER_AGENT_BUNDLED_SKILLS_DIR: SKILLS_ROOT, SUPER_AGENT_SCRATCH_DIR: scratchDir };
  const opts = { cwd: '/workspace', allowedScriptRoots: [SKILLS_ROOT], env };

  for (const command of [
    'node "$SUPER_AGENT_SCRATCH_DIR/calc.mjs"',
    'node "${SUPER_AGENT_SCRATCH_DIR}/calc.mjs" 3',
    'node %SUPER_AGENT_SCRATCH_DIR%/calc.mjs',
    'python3 "$SUPER_AGENT_SCRATCH_DIR/calc.py"',
    `node "${SKILLS_ROOT}/file-inspector/scripts/inspect-dwg.mjs" render --out "$SUPER_AGENT_SCRATCH_DIR/out.svg"`,
    `node "${SKILLS_ROOT}/file-inspector/scripts/inspect-pdf.mjs" summary a.pdf --out "$SUPER_AGENT_SCRATCH_DIR/out.txt"`,
  ]) {
    const verdict = checkReadOnlyCommand(command, opts);
    assert.equal(verdict.allowed, true, `must allow: ${command} (${verdict.reason})`);
  }

  for (const command of [
    // traversal out of the scratch dir
    'node "$SUPER_AGENT_SCRATCH_DIR/../evil.mjs"',
    'node "$SUPER_AGENT_SCRATCH_DIR/../../evil.mjs"',
    'node "$SUPER_AGENT_SCRATCH_DIR/sub/../../evil.mjs"',
    // scripts inside the (read-only) user repo stay blocked
    'node ./repo.mjs',
    'node repo.mjs',
    'node scripts/build.mjs',
    'python3 ./repo.py',
    // inline code stays blocked even when the cwd is the scratch dir
    'node -e "1"',
    'python3 -c "print(1)"',
    // writing into the repo through a redirection stays blocked
    'echo hi > repo.txt',
    'node "$SUPER_AGENT_SCRATCH_DIR/calc.mjs" > /workspace/out.txt',
  ]) {
    const verdict = checkReadOnlyCommand(command, opts);
    assert.equal(verdict.allowed, false, `must block: ${command}`);
  }
});

test('runShellCommand exports SUPER_AGENT_SCRATCH_DIR to the child process', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-scratch-env-'));
  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-scratch-env-d-'));
  try {
    const [out, isErr] = await runShellCommand(
      'node -e "process.stdout.write(String(process.env.SUPER_AGENT_SCRATCH_DIR))"',
      workspace,
      { scratchDir },
    );
    assert.equal(isErr, false, out);
    assert.equal(out.trim(), path.resolve(scratchDir));
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(scratchDir, { recursive: true, force: true });
  }
});


/* ============================================================
   read_file line-range slicing (startLine / endLine / offset / limit)
   ============================================================ */

test('read_file startLine/endLine slice a file and keep a short read verbatim', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-ds-readfile-range-'));
  try {
    fs.writeFileSync(
      path.join(workspace, 'lines.txt'),
      Array.from({ length: 30 }, (_, i) => `L${i + 1}`).join('\n'),
      'utf8',
    );
    // startLine + endLine returns exactly that inclusive range; because lines
    // remain past the window the trailing hint reports the range + next startLine.
    const [rangeOut, rangeErr] = await execWorkspaceTool(
      'read_file',
      { path: 'lines.txt', startLine: 10, endLine: 14 },
      workspace,
    );
    assert.equal(rangeErr, false);
    const rangeLines = rangeOut.split('\n');
    assert.deepEqual(rangeLines.slice(0, 5), ['L10', 'L11', 'L12', 'L13', 'L14']);
    assert.match(rangeOut, /Showing lines 10-14 of 30/);
    assert.match(rangeOut, /startLine=15/);
    assert.ok(!rangeOut.includes('L9\n'), 'lines before startLine must not leak');
    assert.ok(!rangeOut.includes('L15'), 'lines past endLine must not leak');

    // A slice that runs all the way to EOF is complete: verbatim, no hint line.
    const [tailOut, tailErr] = await execWorkspaceTool(
      'read_file',
      { path: 'lines.txt', startLine: 27, endLine: 30 },
      workspace,
    );
    assert.equal(tailErr, false);
    assert.equal(tailOut, 'L27\nL28\nL29\nL30');

    // offset is a full alias of startLine, limit caps the window.
    const [aliasOut, aliasErr] = await execWorkspaceTool(
      'read_file',
      { path: 'lines.txt', offset: 20, limit: 3 },
      workspace,
    );
    assert.equal(aliasErr, false);
    assert.deepEqual(aliasOut.split('\n').slice(0, 3), ['L20', 'L21', 'L22']);
    assert.match(aliasOut, /Showing lines 20-22 of 30/);

    // endLine narrower than limit wins; limit narrower than endLine wins too.
    const [limitWins, lwErr] = await execWorkspaceTool(
      'read_file',
      { path: 'lines.txt', startLine: 5, endLine: 20, limit: 2 },
      workspace,
    );
    assert.equal(lwErr, false);
    assert.deepEqual(limitWins.split('\n').slice(0, 2), ['L5', 'L6']);
    assert.ok(!limitWins.includes('L7'), 'limit must narrow the endLine window');

    // A file that fits entirely inside the default window stays byte-for-byte
    // as-is (no range header, no hint) so callers get the raw content.
    const [fullOut, fullErr] = await execWorkspaceTool('read_file', { path: 'lines.txt' }, workspace);
    assert.equal(fullErr, false);
    assert.equal(fullOut, Array.from({ length: 30 }, (_, i) => `L${i + 1}`).join('\n'));

    // Slicing a large file reports the returned range and the next startLine.
    const big = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-ds-readfile-range-big-'));
    fs.writeFileSync(
      path.join(big, 'big.txt'),
      Array.from({ length: 1000 }, (_, i) => `B${i + 1}`).join('\n'),
      'utf8',
    );
    const [bigOut, bigErr] = await execWorkspaceTool('read_file', { path: 'big.txt', startLine: 1 }, big);
    assert.equal(bigErr, false);
    assert.match(bigOut, /Showing lines 1-400 of 1000/);
    assert.match(bigOut, /startLine=401/);
    assert.match(bigOut, /offset=401/);
    assert.ok(!bigOut.includes('B401'));
    fs.rmSync(big, { recursive: true, force: true });
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

/* ============================================================
   edit_file: unique-match guard + read-only refusal
   ============================================================ */

test('edit_file replaces a unique match and refuses 0 / ambiguous matches', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-ds-editfile-'));
  try {
    const target = path.join(workspace, 'app.txt');
    fs.writeFileSync(target, 'alpha beta\nalpha beta\n', 'utf8');

    // Ambiguous (2 occurrences) without replace_all must fail and not write.
    const [dupOut, dupErr] = await execWorkspaceTool(
      'edit_file',
      { path: 'app.txt', old_string: 'alpha', new_string: 'ALPHA' },
      workspace,
    );
    assert.equal(dupErr, true);
    assert.match(dupOut, /2 处/);
    assert.match(dupOut, /replace_all/);
    assert.equal(fs.readFileSync(target, 'utf8'), 'alpha beta\nalpha beta\n');

    // Zero matches must fail clearly and not write.
    const [missOut, missErr] = await execWorkspaceTool(
      'edit_file',
      { path: 'app.txt', old_string: 'gamma', new_string: 'GAMMA' },
      workspace,
    );
    assert.equal(missErr, true);
    assert.match(missOut, /未找到匹配/);
    assert.equal(fs.readFileSync(target, 'utf8'), 'alpha beta\nalpha beta\n');

    // Unique match succeeds.
    const [okOut, okErr] = await execWorkspaceTool(
      'edit_file',
      { path: 'app.txt', old_string: 'alpha beta\nalpha beta', new_string: 'alpha gamma\nalpha beta' },
      workspace,
    );
    assert.equal(okErr, false, okOut);
    assert.equal(fs.readFileSync(target, 'utf8'), 'alpha gamma\nalpha beta\n');

    // replace_all replaces every occurrence; target/replacement aliases work.
    const [allOut, allErr] = await execWorkspaceTool(
      'edit_file',
      { path: 'app.txt', target: 'alpha', replacement: 'X', replace_all: true },
      workspace,
    );
    assert.equal(allErr, false, allOut);
    assert.equal(fs.readFileSync(target, 'utf8'), 'X gamma\nX beta\n');

    // Exactly one occurrence with replace_all still works.
    const [oneOut, oneErr] = await execWorkspaceTool(
      'edit_file',
      { path: 'app.txt', old_string: 'gamma', new_string: 'delta', replace_all: true },
      workspace,
    );
    assert.equal(oneErr, false, oneOut);
    assert.equal(fs.readFileSync(target, 'utf8'), 'X delta\nX beta\n');
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('edit_file is refused in read-only mode and never touches the file', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-ds-editfile-ro-'));
  try {
    const target = path.join(workspace, 'app.txt');
    fs.writeFileSync(target, 'original\n', 'utf8');
    const [out, isErr] = await execWorkspaceTool(
      'edit_file',
      { path: 'app.txt', old_string: 'original', new_string: 'changed' },
      workspace,
      { permissionLevel: 'read-only' },
    );
    assert.equal(isErr, true);
    assert.match(out, /只读/);
    assert.equal(fs.readFileSync(target, 'utf8'), 'original\n');
    assert.equal(isReadOnlyBlockedToolName('edit_file'), true);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

/* ============================================================
   grep_search: pure-Node recursive scan
   ============================================================ */

test('grep_search skips node_modules/.git/binary and reports relPath:lineNo', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-ds-grep-'));
  try {
    fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
    fs.mkdirSync(path.join(workspace, 'node_modules', 'pkg'), { recursive: true });
    fs.mkdirSync(path.join(workspace, '.git'), { recursive: true });
    fs.mkdirSync(path.join(workspace, '.sa-bundle-tmp-123'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'src', 'a.txt'), 'line1\nNEEDLE here\nline3\n', 'utf8');
    fs.writeFileSync(path.join(workspace, 'src', 'b.txt'), 'nothing\n', 'utf8');
    fs.writeFileSync(path.join(workspace, 'node_modules', 'pkg', 'index.js'), 'NEEDLE\n', 'utf8');
    fs.writeFileSync(path.join(workspace, '.git', 'config'), 'NEEDLE\n', 'utf8');
    fs.writeFileSync(path.join(workspace, '.sa-bundle-tmp-123', 'x.txt'), 'NEEDLE\n', 'utf8');
    fs.writeFileSync(path.join(workspace, 'bin.dat'), Buffer.from([0x00, 0x4e, 0x45, 0x45, 0x44]));

    const [out, isErr] = await execWorkspaceTool('grep_search', { pattern: 'NEEDLE' }, workspace);
    assert.equal(isErr, false);
    const lines = out.split('\n');
    assert.equal(lines.length, 1, `only src/a.txt should match: ${out}`);
    assert.equal(lines[0], 'src/a.txt:2: NEEDLE here');

    // isRegex + ignoreCase + glob filter.
    const [reOut, reErr] = await execWorkspaceTool(
      'grep_search',
      { pattern: 'needle\\s+here', isRegex: true, ignoreCase: true, glob: '*.txt' },
      workspace,
    );
    assert.equal(reErr, false);
    assert.equal(reOut, 'src/a.txt:2: NEEDLE here');

    // Non-matching pattern reports empty result, never an error.
    const [noneOut, noneErr] = await execWorkspaceTool('grep_search', { pattern: 'ZZZ_NOPE' }, workspace);
    assert.equal(noneErr, false);
    assert.match(noneOut, /未找到匹配/);

    // maxResults caps the result list and flags truncation.
    fs.writeFileSync(
      path.join(workspace, 'src', 'many.txt'),
      Array.from({ length: 12 }, (_, i) => `NEEDLE ${i}`).join('\n'),
      'utf8',
    );
    const [capOut, capErr] = await execWorkspaceTool(
      'grep_search',
      { pattern: 'NEEDLE', maxResults: 3 },
      workspace,
    );
    assert.equal(capErr, false);
    const capLines = capOut.split('\n').filter((l) => l.includes('NEEDLE'));
    assert.equal(capLines.length, 3);
    assert.match(capOut, /上限 3 条/);

    // read-only sessions may still search.
    const [roOut, roErr] = await execWorkspaceTool(
      'grep_search',
      { pattern: 'NEEDLE here' },
      workspace,
      { permissionLevel: 'read-only' },
    );
    assert.equal(roErr, false);
    assert.match(roOut, /src\/a\.txt:2/);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

/* ============================================================
   12-step consecutive read-only soft reminder (helper-level)
   ============================================================ */

test('updateReadOnlyStreak nudges on every 12 consecutive read-only steps and resets on a write', () => {
  let streak = 0;
  let nudges = 0;
  for (let i = 1; i <= 11; i++) {
    const res = updateReadOnlyStreak(streak, [true], { permissionLevel: 'workspace-auto' });
    streak = res.streak;
    assert.equal(res.nudge, null, `no nudge before step 12 (got one at ${i})`);
  }
  const twelfth = updateReadOnlyStreak(streak, [true], { permissionLevel: 'workspace-auto' });
  assert.equal(twelfth.streak, 12);
  assert.equal(typeof twelfth.nudge, 'string');
  assert.match(twelfth.nudge, /write_file|edit_file/);
  nudges += 1;

  // A non-read-only call in the step resets the streak to 0.
  const mixed = updateReadOnlyStreak(twelfth.streak, [true, false], { permissionLevel: 'workspace-auto' });
  assert.equal(mixed.streak, 0);
  assert.equal(mixed.nudge, null);
  const empty = updateReadOnlyStreak(twelfth.streak, [], { permissionLevel: 'workspace-auto' });
  assert.equal(empty.streak, 0);

  // Read-only permission sessions never nudge.
  const ro = updateReadOnlyStreak(11, [true], { permissionLevel: 'read-only' });
  assert.equal(ro.streak, 0);
  assert.equal(ro.nudge, null);

  // Every 12th step nudges again (24, 36).
  streak = 0;
  for (let i = 1; i <= 24; i++) {
    const res = updateReadOnlyStreak(streak, [true], { permissionLevel: 'workspace-auto' });
    streak = res.streak;
    if (i % 12 === 0) {
      assert.equal(typeof res.nudge, 'string', `nudge expected at step ${i}`);
      nudges += 1;
    } else {
      assert.equal(res.nudge, null, `unexpected nudge at step ${i}`);
    }
  }
  assert.equal(nudges, 3);
});

test('isReadOnlyWorkspaceToolCall distinguishes inspection from writes', () => {
  const readOnlyCalls = [
    ['read_file', { path: 'a.txt' }],
    ['list_dir', { path: '.' }],
    ['grep_search', { pattern: 'x' }],
    ['read_skill', { name: 'file-inspector' }],
    ['list_skills', {}],
    ['run_command', { command: 'ls -la' }],
  ];
  for (const [name, args] of readOnlyCalls) {
    assert.equal(isReadOnlyWorkspaceToolCall(name, args, '/workspace'), true, `${name} must be read-only`);
  }
  const mutating = [
    ['write_file', { path: 'a.txt', content: 'x' }],
    ['edit_file', { path: 'a.txt', old_string: 'a', new_string: 'b' }],
    ['run_command', { command: 'rm -rf x' }],
    ['run_command', { command: 'node -e "1"' }],
    ['run_command', { command: 'echo hi > out.txt' }],
  ];
  for (const [name, args] of mutating) {
    assert.equal(isReadOnlyWorkspaceToolCall(name, args, '/workspace'), false, `${name} must not be read-only`);
  }
});
