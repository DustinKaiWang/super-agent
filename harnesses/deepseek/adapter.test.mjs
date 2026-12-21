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
  isReadOnlyBlockedToolName,
  resolveChatCompletionsEndpoint,
  resolveReasoningEffort,
  resolveShellSpec,
  runShellCommand,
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

test('resolveReasoningEffort omits auto/empty/unknown and maps max -> high', () => {
  assert.equal(resolveReasoningEffort(undefined), null);
  assert.equal(resolveReasoningEffort(null), null);
  assert.equal(resolveReasoningEffort(''), null);
  assert.equal(resolveReasoningEffort('  '), null);
  assert.equal(resolveReasoningEffort('auto'), null);
  assert.equal(resolveReasoningEffort('bogus'), null);
  assert.equal(resolveReasoningEffort('low'), 'low');
  assert.equal(resolveReasoningEffort('medium'), 'medium');
  assert.equal(resolveReasoningEffort('high'), 'high');
  assert.equal(resolveReasoningEffort('MAX'), 'high');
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
   reasoningEffort wiring (auto / high / max)
   ============================================================ */

test("reasoningEffort 'auto' omits the field, 'high'/'max' send reasoning_effort:'high'", async () => {
  const mock = await startMockServer();
  const adapter = startAdapter();
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-ds-effort-'));
  try {
    mock.handler = (_req, res) => {
      writeSse(res, [deltaChunk({ content: 'ok' }), finishChunk('stop')]);
    };

    const autoId = `sess-auto-${Date.now()}`;
    adapter.send(runTurnCommand({ sessionId: autoId, baseUrl: mock.url, cwd: workspace, reasoningEffort: 'auto' }));
    await adapter.nextEvent((e) => e.type === 'turn_completed' && e.sessionId === autoId);

    const highId = `sess-high-${Date.now()}`;
    adapter.send(runTurnCommand({ sessionId: highId, baseUrl: mock.url, cwd: workspace, reasoningEffort: 'high' }));
    await adapter.nextEvent((e) => e.type === 'turn_completed' && e.sessionId === highId);

    const maxId = `sess-max-${Date.now()}`;
    adapter.send(runTurnCommand({ sessionId: maxId, baseUrl: mock.url, cwd: workspace, reasoningEffort: 'max' }));
    await adapter.nextEvent((e) => e.type === 'turn_completed' && e.sessionId === maxId);

    assert.equal(mock.requests.length, 3);
    assert.equal(Object.prototype.hasOwnProperty.call(mock.requests[0].body, 'reasoning_effort'), false);
    assert.equal(mock.requests[1].body.reasoning_effort, 'high');
    assert.equal(mock.requests[2].body.reasoning_effort, 'high');
  } finally {
    await adapter.stop();
    await closeMockServer(mock);
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('HTTP 400 on reasoning_effort retries without it and stops sending for later steps', async () => {
  const mock = await startMockServer();
  const adapter = startAdapter();
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-ds-effort-retry-'));
  fs.writeFileSync(path.join(workspace, 'note.txt'), 'NOTE', 'utf8');
  const sessionId = `sess-effort-retry-${Date.now()}`;
  try {
    mock.handler = (req, res) => {
      const msgs = req.body?.messages ?? [];
      const hasReasoningEffort = Object.prototype.hasOwnProperty.call(req.body ?? {}, 'reasoning_effort');
      if (hasReasoningEffort) {
        // Upstream dialect rejects the unknown parameter.
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Unknown parameter: reasoning_effort' } }));
        return;
      }
      if (msgs.some((m) => m.role === 'tool')) {
        // Round 2 after the tool result: final answer, still without the field.
        writeSse(res, [deltaChunk({ content: '重试成功，已完成。' }), finishChunk('stop')]);
      } else {
        // Round 1 retry: ask for a real tool call.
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
      }
    };

    adapter.send(runTurnCommand({ sessionId, baseUrl: mock.url, cwd: workspace, reasoningEffort: 'high' }));

    const completed = await adapter.nextEvent((e) => e.type === 'turn_completed' && e.sessionId === sessionId);
    assert.equal(completed.summary, '重试成功，已完成。');

    // 1) with reasoning_effort -> 400, 2) retry without it, 3) next step without it.
    assert.equal(mock.requests.length, 3);
    assert.equal(mock.requests[0].body.reasoning_effort, 'high');
    assert.equal(Object.prototype.hasOwnProperty.call(mock.requests[1].body, 'reasoning_effort'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(mock.requests[2].body, 'reasoning_effort'), false);
    // The retried step must still execute its tool call (not silently abort).
    const toolMsg = mock.requests[2].body.messages.find((m) => m.role === 'tool');
    assert.ok(toolMsg, 'tool result should be present in the follow-up request');
    assert.equal(toolMsg.content, 'NOTE');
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

test('read-only session filters browser_run_code_unsafe and hides write_file', async () => {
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
    assert.ok(!advertised.includes('write_file'), 'read-only must hide write_file');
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
