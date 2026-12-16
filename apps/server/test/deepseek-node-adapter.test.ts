// End-to-end tests for the zero-dependency Node ESM DeepSeek adapter
// (harnesses/deepseek/adapter.mjs). Each test spawns the real adapter over
// stdio (`process.execPath adapter.mjs`) and talks the NDJSON protocol against
// a local node:http mock of the OpenAI-compatible /chat/completions SSE API.

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ADAPTER_PATH = path.resolve(__dirname, '../../../harnesses/deepseek/adapter.mjs');

/* ============================================================
   Helpers
   ============================================================ */

interface CapturedRequest {
  headers: http.IncomingHttpHeaders;
  body: any;
}

interface MockServer {
  url: string;
  requests: CapturedRequest[];
  /** Registered per test; writes the HTTP response for one chat request. */
  handler: (req: CapturedRequest, res: http.ServerResponse) => void;
  server: http.Server;
}

function startMockServer(): Promise<MockServer> {
  const mock: MockServer = {
    url: '',
    requests: [],
    handler: () => {},
    server: undefined as unknown as http.Server,
  };
  const server = http.createServer((req: http.IncomingMessage, res: http.ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: any = null;
      try {
        body = JSON.parse(raw);
      } catch {
        body = null;
      }
      const captured = { headers: req.headers, body };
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
  return new Promise<MockServer>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      mock.url = `http://127.0.0.1:${addr.port}`;
      resolve(mock);
    });
  });
}

function closeMockServer(mock: MockServer): Promise<void> {
  // Destroy open keep-alive sockets so close() resolves promptly.
  mock.server.closeAllConnections?.();
  return new Promise<void>((resolve) => mock.server.close(() => resolve()));
}

interface AdapterHandle {
  child: ChildProcess;
  events: any[];
  /** Resolve the next event matching `pred` (scans forward, never rewinds). */
  nextEvent: (pred?: (ev: any) => boolean, timeoutMs?: number) => Promise<any>;
  send: (cmd: any) => void;
  stderr: string[];
  exit: Promise<{ code: number | null; signal: string | null }>;
}

function startAdapter(env: NodeJS.ProcessEnv = {}): AdapterHandle {
  const child = spawn(process.execPath, [ADAPTER_PATH], {
    cwd: path.dirname(ADAPTER_PATH),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: { ...process.env, ...env },
  });
  const events: any[] = [];
  const waiters: Array<() => void> = [];
  const stderr: string[] = [];
  let cursor = 0;

  const rl = readline.createInterface({ input: child.stdout!, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let ev: any;
    try {
      ev = JSON.parse(trimmed);
    } catch {
      return;
    }
    events.push(ev);
    const pending = waiters.splice(0, waiters.length);
    for (const w of pending) w();
  });
  child.stderr!.on('data', (c: Buffer) => stderr.push(c.toString('utf8')));

  const nextEvent = (pred?: (ev: any) => boolean, timeoutMs = 15_000): Promise<any> =>
    new Promise<any>((resolve, reject) => {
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
    nextEvent,
    send: (cmd: any) => child.stdin!.write(`${JSON.stringify(cmd)}\n`),
    stderr,
    exit: new Promise((resolve) => {
      child.on('exit', (code, signal) => resolve({ code, signal }));
    }),
  };
}

function stopAdapter(adapter: AdapterHandle): Promise<void> {
  return new Promise<void>((resolve) => {
    if (adapter.child.exitCode !== null) {
      resolve();
      return;
    }
    adapter.child.once('exit', () => resolve());
    adapter.child.kill();
  });
}

/** OpenAI-compatible SSE response writer. */
function writeSse(res: http.ServerResponse, chunks: any[]): void {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const chunk of chunks) {
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  }
  res.write('data: [DONE]\n\n');
  res.end();
}

const deltaChunk = (delta: any, usage?: any) => ({
  choices: [{ delta }],
  ...(usage ? { usage } : {}),
});

const finishChunk = (finishReason: string, delta: any = {}) => ({
  choices: [{ delta, finish_reason: finishReason }],
});

/* ============================================================
   Tests
   ============================================================ */

test('run_turn without API key reports CONFIG_REQUIRED', async () => {
  const adapter = startAdapter();
  try {
    adapter.send({
      type: 'run_turn',
      reqId: 'r1',
      sessionId: 'sess-no-key',
      providerSessionId: null,
      model: 'deepseek-chat',
      cwd: os.tmpdir(),
      permissionLevel: 'workspace-auto',
      provider: { mode: 'sdk', baseUrl: 'https://api.deepseek.com', apiKey: '', customHeaders: '' },
      prompt: 'hi',
    });
    const ev = await adapter.nextEvent((e) => e.type === 'error');
    assert.equal(ev.code, 'CONFIG_REQUIRED');
    assert.equal(ev.sessionId, 'sess-no-key');
    assert.match(ev.message, /API Key/);
  } finally {
    await stopAdapter(adapter);
  }
});

test('probe returns SDK models, cliStatus and features', async () => {
  const adapter = startAdapter();
  try {
    adapter.send({ type: 'probe', reqId: 'probe-1', provider: { mode: 'sdk', apiKey: '' } });
    const ev = await adapter.nextEvent((e) => e.type === 'probe_result');
    assert.equal(ev.reqId, 'probe-1');
    assert.deepEqual(ev.models, [
      { id: 'deepseek-chat', name: 'DeepSeek Chat', source: 'detected' },
      { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner', source: 'detected' },
    ]);
    assert.equal(ev.cliStatus.ok, true);
    assert.equal(ev.cliStatus.binary, 'deepseek-sdk');
    assert.deepEqual(ev.features, { resume: true, modelSwitchInSession: true, mcp: true });
    assert.equal(ev.version, '0.1.0');
  } finally {
    await stopAdapter(adapter);
  }
});

test('run_turn streams reasoning/content, executes read_file tool and reports usage', async () => {
  const mock = await startMockServer();
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-ds-workspace-'));
  fs.writeFileSync(path.join(workspace, 'hello.txt'), 'HELLO-CONTENT', 'utf8');
  const adapter = startAdapter();
  const sessionId = `sess-stream-${Date.now()}`;
  try {
    mock.handler = (req, res) => {
      const msgs = req.body?.messages ?? [];
      if (msgs.some((m: any) => m.role === 'tool')) {
        // Second round: answer after the tool result.
        writeSse(res, [
          deltaChunk({ content: '最终回答：文件内容已确认。' }),
          deltaChunk({}, { prompt_tokens: 11, completion_tokens: 4 }),
        ]);
      } else {
        // First round: emit reasoning, content, and a streamed read_file tool call.
        writeSse(res, [
          deltaChunk({ reasoning_content: '先读取文件看看内容。' }),
          deltaChunk({ content: '我来读取文件。' }),
          deltaChunk({ tool_calls: [{ index: 0, id: 'call_1', function: { name: 'read_file', arguments: '{"path": "hel' } }] }),
          deltaChunk({ tool_calls: [{ index: 0, function: { arguments: 'lo.txt"}' } }] }),
          deltaChunk({}, { prompt_tokens: 7, completion_tokens: 3 }),
        ]);
      }
    };

    adapter.send({
      type: 'run_turn',
      reqId: 'r2',
      sessionId,
      providerSessionId: null,
      model: 'deepseek-reasoner[1m]',
      cwd: workspace,
      permissionLevel: 'workspace-auto',
      provider: { mode: 'sdk', baseUrl: mock.url, apiKey: 'test-key-123', customHeaders: '' },
      prompt: 'read the file',
    });

    // The SDK adapter only forwards delta.content (reasoning_content chunks
    // are accepted but not re-emitted), so the first visible delta is content.
    const firstDelta = await adapter.nextEvent(
      (e) => e.type === 'assistant_delta' && e.text === '我来读取文件。',
    );
    assert.equal(firstDelta.sessionId, sessionId);

    const toolCall = await adapter.nextEvent((e) => e.type === 'tool_call');
    assert.equal(toolCall.tool, 'read_file');
    assert.equal(toolCall.callId, 'call_1');
    assert.equal(toolCall.input, '{"path":"hello.txt"}');

    const toolResult = await adapter.nextEvent((e) => e.type === 'tool_result');
    assert.equal(toolResult.callId, 'call_1');
    assert.equal(toolResult.isError, false);
    assert.equal(toolResult.output, 'HELLO-CONTENT');

    await adapter.nextEvent((e) => e.type === 'assistant_delta' && e.text === '最终回答：文件内容已确认。');

    const completed = await adapter.nextEvent((e) => e.type === 'turn_completed');
    assert.equal(completed.providerSessionId, completed.sessionId);
    assert.equal(completed.text, '最终回答：文件内容已确认。');
    assert.equal(completed.summary, '最终回答：文件内容已确认。');
    assert.deepEqual(completed.usage, {
      inputTokens: 18, // 7 + 11
      outputTokens: 7, // 3 + 4
      cacheReadTokens: 0,
      reasoningTokens: 0,
      costUsd: null,
      inputIncludesCache: true,
    });

    // The outbound request must look like the OpenAI JS SDK, including the
    // Cloudflare-safe default User-Agent and the Bearer key.
    assert.equal(mock.requests.length, 2);
    assert.equal(mock.requests[0].headers['user-agent'], 'OpenAI/JS 4.86.0');
    assert.equal(mock.requests[0].headers.authorization, 'Bearer test-key-123');
    // "[1m]" suffix is stripped before hitting the API.
    assert.equal(mock.requests[0].body.model, 'deepseek-reasoner');
    assert.equal(mock.requests[0].body.stream, true);
    // Second request carries the assistant tool call + tool result history.
    const secondMsgs = mock.requests[1].body.messages;
    assert.equal(secondMsgs.at(-1).role, 'tool');
    assert.equal(secondMsgs.at(-2).tool_calls?.[0]?.id, 'call_1');
  } finally {
    await stopAdapter(adapter);
    await closeMockServer(mock);
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('run_turn keeps running past the old 12-step ceiling and keeps the real summary', async () => {
  const mock = await startMockServer();
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-ds-multistep-'));
  fs.writeFileSync(path.join(workspace, 'note.txt'), 'NOTE', 'utf8');
  const adapter = startAdapter();
  const sessionId = `sess-multistep-${Date.now()}`;
  try {
    mock.handler = (_req, res) => {
      const round = mock.requests.length;
      if (round <= 15) {
        writeSse(res, [
          deltaChunk({
            tool_calls: [
              {
                index: 0,
                id: `call_${round}`,
                function: { name: 'read_file', arguments: JSON.stringify({ path: 'note.txt' }) },
              },
            ],
          }),
          finishChunk('tool_calls'),
          deltaChunk({}, { prompt_tokens: 10, completion_tokens: 2 }),
        ]);
      } else {
        writeSse(res, [
          deltaChunk({ content: '已完成 15 次读取，' }),
          deltaChunk({ content: '最终总结：无需修改。' }),
          finishChunk('stop'),
          deltaChunk({}, { prompt_tokens: 10, completion_tokens: 5 }),
        ]);
      }
    };

    adapter.send({
      type: 'run_turn',
      reqId: 'r-multistep',
      sessionId,
      providerSessionId: null,
      model: 'deepseek-chat',
      cwd: workspace,
      permissionLevel: 'workspace-auto',
      provider: { mode: 'sdk', baseUrl: mock.url, apiKey: 'key', customHeaders: '' },
      prompt: 'inspect then summarize',
    });

    const completed = await adapter.nextEvent((e) => e.type === 'turn_completed', 30_000);
    assert.equal(mock.requests.length, 16, 'must not stop at the old 12-step ceiling');
    assert.equal(completed.text, '已完成 15 次读取，最终总结：无需修改。');
    assert.equal(completed.summary, '已完成 15 次读取，最终总结：无需修改。');
    assert.deepEqual(completed.usage, {
      inputTokens: 160,
      outputTokens: 35,
      cacheReadTokens: 0,
      reasoningTokens: 0,
      costUsd: null,
      inputIncludesCache: true,
    });
  } finally {
    await stopAdapter(adapter);
    await closeMockServer(mock);
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('run_turn retries a bare empty stop instead of reporting fake completion', async () => {
  const mock = await startMockServer();
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-ds-empty-'));
  fs.writeFileSync(path.join(workspace, 'note.txt'), 'NOTE', 'utf8');
  const adapter = startAdapter();
  const sessionId = `sess-empty-${Date.now()}`;
  try {
    mock.handler = (_req, res) => {
      const round = mock.requests.length;
      if (round === 1) {
        writeSse(res, [
          deltaChunk({
            tool_calls: [
              {
                index: 0,
                id: 'call_read',
                function: { name: 'read_file', arguments: JSON.stringify({ path: 'note.txt' }) },
              },
            ],
          }),
          finishChunk('tool_calls'),
        ]);
      } else if (round === 2) {
        // The buggy models returned an empty content + finish_reason=stop
        // after a tool result. That must not be treated as completion.
        writeSse(res, [finishChunk('stop')]);
      } else {
        writeSse(res, [
          deltaChunk({ content: '真实总结：读取完成，无需改动。' }),
          finishChunk('stop'),
        ]);
      }
    };

    adapter.send({
      type: 'run_turn',
      reqId: 'r-empty',
      sessionId,
      providerSessionId: null,
      model: 'glm-5.3-flash',
      cwd: workspace,
      permissionLevel: 'workspace-auto',
      provider: { mode: 'sdk', baseUrl: mock.url, apiKey: 'key', customHeaders: '' },
      prompt: 'read the file',
    });

    const completed = await adapter.nextEvent((e) => e.type === 'turn_completed', 30_000);
    assert.equal(mock.requests.length, 3, 'empty stop should trigger a continuation request');
    assert.ok(Array.isArray(mock.requests[2].body.tools), 'retry should still allow tools');
    assert.match(mock.requests[2].body.messages.at(-1).content, /没有返回任何可用的回复/);
    assert.equal(completed.summary, '真实总结：读取完成，无需改动。');
    assert.notEqual(completed.summary, '本轮任务已执行完成。');
  } finally {
    await stopAdapter(adapter);
    await closeMockServer(mock);
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('run_turn asks for a text-only wrap-up when the step budget is exhausted', async () => {
  const mock = await startMockServer();
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-ds-limit-'));
  fs.writeFileSync(path.join(workspace, 'note.txt'), 'NOTE', 'utf8');
  const adapter = startAdapter({ SUPER_AGENT_DEEPSEEK_MAX_STEPS: '2' });
  const sessionId = `sess-limit-${Date.now()}`;
  try {
    mock.handler = (req, res) => {
      const hasTools = Array.isArray(req.body?.tools) && req.body.tools.length > 0;
      if (hasTools) {
        writeSse(res, [
          deltaChunk({
            tool_calls: [
              {
                index: 0,
                id: `call_${mock.requests.length}`,
                function: { name: 'read_file', arguments: JSON.stringify({ path: 'note.txt' }) },
              },
            ],
          }),
          finishChunk('tool_calls'),
        ]);
      } else {
        writeSse(res, [
          deltaChunk({ content: '步数触顶后的最终总结：已读取两轮。' }),
          finishChunk('stop'),
        ]);
      }
    };

    adapter.send({
      type: 'run_turn',
      reqId: 'r-limit',
      sessionId,
      providerSessionId: null,
      model: 'deepseek-chat',
      cwd: workspace,
      permissionLevel: 'workspace-auto',
      provider: { mode: 'sdk', baseUrl: mock.url, apiKey: 'key', customHeaders: '' },
      prompt: 'keep reading',
    });

    const completed = await adapter.nextEvent((e) => e.type === 'turn_completed', 30_000);
    assert.equal(mock.requests.length, 3, 'two tool rounds plus one text-only wrap-up');
    assert.equal(mock.requests[2].body.tools, undefined, 'wrap-up request must not offer tools');
    const lastMessage = mock.requests[2].body.messages.at(-1);
    assert.equal(lastMessage.role, 'user');
    assert.match(lastMessage.content, /上限（2 步）/);
    assert.equal(completed.summary, '步数触顶后的最终总结：已读取两轮。');
    assert.notEqual(completed.summary, '本轮任务已执行完成。');
  } finally {
    await stopAdapter(adapter);
    await closeMockServer(mock);
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('run_turn accumulates cacheReadTokens from DeepSeek and OpenAI usage shapes', async () => {
  const mock = await startMockServer();
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-ds-cache-'));
  fs.writeFileSync(path.join(workspace, 'note.txt'), 'NOTE', 'utf8');
  const adapter = startAdapter();
  const sessionId = `sess-cache-${Date.now()}`;
  try {
    mock.handler = (_req, res) => {
      const round = mock.requests.length;
      if (round === 1) {
        writeSse(res, [
          deltaChunk({
            tool_calls: [
              {
                index: 0,
                id: 'call_cache',
                function: { name: 'read_file', arguments: JSON.stringify({ path: 'note.txt' }) },
              },
            ],
          }),
          finishChunk('tool_calls'),
          deltaChunk(
            {},
            {
              prompt_tokens: 100,
              completion_tokens: 10,
              prompt_cache_hit_tokens: 40,
            },
          ),
        ]);
      } else {
        writeSse(res, [
          deltaChunk({ content: '缓存统计完成。' }),
          finishChunk('stop'),
          deltaChunk(
            {},
            {
              prompt_tokens: 50,
              completion_tokens: 5,
              prompt_tokens_details: { cached_tokens: 30 },
              prompt_cache_hit_tokens: 30,
            },
          ),
        ]);
      }
    };

    adapter.send({
      type: 'run_turn',
      reqId: 'r-cache',
      sessionId,
      providerSessionId: null,
      model: 'deepseek-chat',
      cwd: workspace,
      permissionLevel: 'workspace-auto',
      provider: { mode: 'sdk', baseUrl: mock.url, apiKey: 'key', customHeaders: '' },
      prompt: 'read and count cache',
    });

    const completed = await adapter.nextEvent((e) => e.type === 'turn_completed', 30_000);
    assert.deepEqual(completed.usage, {
      inputTokens: 150,
      outputTokens: 15,
      cacheReadTokens: 70,
      reasoningTokens: 0,
      costUsd: null,
      inputIncludesCache: true,
    });
  } finally {
    await stopAdapter(adapter);
    await closeMockServer(mock);
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('run_turn uses reasoning_content as the final summary when content is empty', async () => {
  const mock = await startMockServer();
  const adapter = startAdapter();
  const sessionId = `sess-reasoning-${Date.now()}`;
  try {
    mock.handler = (_req, res) => {
      writeSse(res, [
        deltaChunk({ reasoning_content: '推理总结：文件无需修改。' }),
        finishChunk('stop'),
      ]);
    };

    adapter.send({
      type: 'run_turn',
      reqId: 'r-reasoning',
      sessionId,
      providerSessionId: null,
      model: 'deepseek-reasoner',
      cwd: os.tmpdir(),
      permissionLevel: 'workspace-auto',
      provider: { mode: 'sdk', baseUrl: mock.url, apiKey: 'key', customHeaders: '' },
      prompt: 'think only',
    });

    const completed = await adapter.nextEvent((e) => e.type === 'turn_completed', 30_000);
    assert.equal(mock.requests.length, 1);
    assert.equal(completed.text, '推理总结：文件无需修改。');
    assert.equal(completed.summary, '推理总结：文件无需修改。');
  } finally {
    await stopAdapter(adapter);
    await closeMockServer(mock);
  }
});
test('run_turn merges custom headers case-insensitively and expands {{session_id}}', async () => {
  const mock = await startMockServer();
  const adapter = startAdapter();
  const sessionId = `sess-headers-${Date.now()}`;
  try {
    mock.handler = (_req, res) => {
      writeSse(res, [deltaChunk({ content: 'ok' })]);
    };
    adapter.send({
      type: 'run_turn',
      reqId: 'r3',
      sessionId,
      providerSessionId: null,
      model: 'deepseek-chat',
      cwd: os.tmpdir(),
      permissionLevel: 'workspace-auto',
      provider: {
        mode: 'sdk',
        baseUrl: mock.url,
        apiKey: 'key',
        customHeaders: [
          'X-Custom-Token: abc123',
          'content-type: text/plain',
          'User-Agent: MyCustomUA/2.0',
          'X-Session-Ref: {{ session_id }}',
        ].join('\n'),
      },
      prompt: 'hi',
    });

    const completed = await adapter.nextEvent((e) => e.type === 'turn_completed');
    assert.equal(completed.text, 'ok');

    assert.equal(mock.requests.length, 1);
    const headers = mock.requests[0].headers;
    assert.equal(headers['x-custom-token'], 'abc123');
    // Case-insensitive override of both defaults.
    assert.equal(headers['content-type'], 'text/plain');
    assert.equal(headers['user-agent'], 'MyCustomUA/2.0');
    // {{session_id}} expansion.
    assert.equal(headers['x-session-ref'], sessionId);
  } finally {
    await stopAdapter(adapter);
    await closeMockServer(mock);
  }
});

test('cancel aborts an in-flight streaming turn and keeps the adapter responsive', async () => {
  const mock = await startMockServer();
  const adapter = startAdapter();
  const sessionId = `sess-cancel-${Date.now()}`;
  try {
    let clientClosed = false;
    mock.handler = (req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify(deltaChunk({ content: '第一段。' }))}\n\n`);
      res.write(`data: ${JSON.stringify(deltaChunk({ content: '第二段。' }))}\n\n`);
      res.on('close', () => {
        clientClosed = true; // adapter aborted the request
      });
      // Never writes [DONE]; holds the stream open until the client aborts.
    };

    adapter.send({
      type: 'run_turn',
      reqId: 'r4',
      sessionId,
      providerSessionId: null,
      model: 'deepseek-chat',
      cwd: os.tmpdir(),
      permissionLevel: 'workspace-auto',
      provider: { mode: 'sdk', baseUrl: mock.url, apiKey: 'key', customHeaders: '' },
      prompt: 'stream slowly',
    });

    await adapter.nextEvent((e) => e.type === 'assistant_delta' && e.text === '第二段。');

    adapter.send({ type: 'cancel', sessionId });

    // The adapter should abort the HTTP request shortly after cancel.
    for (let i = 0; i < 50 && !clientClosed; i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(clientClosed, true, 'adapter should abort the SSE request on cancel');

    // No turn_completed / SDK_ERROR for a cancelled turn.
    await new Promise((r) => setTimeout(r, 800));
    const afterCancel = adapter.events.filter(
      (e) => (e.type === 'turn_completed' || e.type === 'error') && e.sessionId === sessionId,
    );
    assert.equal(afterCancel.length, 0);

    // The adapter process must remain alive and responsive afterwards.
    assert.equal(adapter.child.exitCode, null);
    adapter.send({ type: 'probe', reqId: 'probe-after-cancel' });
    const probe = await adapter.nextEvent((e) => e.type === 'probe_result', 10_000);
    assert.equal(probe.reqId, 'probe-after-cancel');
  } finally {
    await stopAdapter(adapter);
    await closeMockServer(mock);
  }
});
