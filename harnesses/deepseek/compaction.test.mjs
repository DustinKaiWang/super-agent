// Unit + edge tests for DeepSeek auto-compaction (threshold resolution,
// safe message pairing, summary API success/fallback and adapter trigger).
//
// Run with: node --test harnesses/deepseek/*.test.mjs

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
  DEFAULT_AUTO_COMPACT_TOKENS,
  SUMMARY_MARKER,
  compactMessages,
  groupMessageUnits,
  resolveAutoCompactTokens,
  trimHistoryForPersistence,
} from './compaction.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ADAPTER_PATH = path.resolve(__dirname, 'adapter.mjs');

/* ============================================================
   Threshold resolution
   ============================================================ */

test('resolveAutoCompactTokens defaults to 120000 and honours env precedence', () => {
  assert.equal(DEFAULT_AUTO_COMPACT_TOKENS, 120000);
  assert.equal(resolveAutoCompactTokens({}), 120000);
  assert.equal(resolveAutoCompactTokens({ SUPER_AGENT_AUTO_COMPACT_TOKENS: '200000' }), 200000);
  assert.equal(resolveAutoCompactTokens({ DEEPSEEK_AUTO_COMPACT_TOKENS: '150000' }), 150000);
  assert.equal(
    resolveAutoCompactTokens({
      DEEPSEEK_AUTO_COMPACT_TOKENS: '150000',
      SUPER_AGENT_AUTO_COMPACT_TOKENS: '200000',
    }),
    150000,
  );
  // Empty specific key falls through to the shared key.
  assert.equal(
    resolveAutoCompactTokens({
      DEEPSEEK_AUTO_COMPACT_TOKENS: '',
      SUPER_AGENT_AUTO_COMPACT_TOKENS: '200000',
    }),
    200000,
  );
});

test('resolveAutoCompactTokens prefers a finite positive provider.autoCompactTokens', () => {
  // provider value beats both env keys and the 120000 default.
  assert.equal(resolveAutoCompactTokens({}, { autoCompactTokens: 210000 }), 210000);
  assert.equal(
    resolveAutoCompactTokens(
      { DEEPSEEK_AUTO_COMPACT_TOKENS: '150000', SUPER_AGENT_AUTO_COMPACT_TOKENS: '200000' },
      { autoCompactTokens: 210000 },
    ),
    210000,
  );
  // provider `0` is not a valid threshold -> original env logic still applies.
  assert.equal(resolveAutoCompactTokens({}, { autoCompactTokens: 0 }), 120000);
  assert.equal(
    resolveAutoCompactTokens({ DEEPSEEK_AUTO_COMPACT_TOKENS: '150000' }, { autoCompactTokens: 0 }),
    150000,
  );
  // Non-numeric / non-finite / negative provider values fall back to env logic.
  for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, '200000', null, undefined]) {
    assert.equal(resolveAutoCompactTokens({}, { autoCompactTokens: bad }), 120000);
  }
  // Fractional values are floored to whole tokens.
  assert.equal(resolveAutoCompactTokens({}, { autoCompactTokens: 130500.9 }), 130500);
  // No provider at all keeps the env/default behaviour.
  assert.equal(resolveAutoCompactTokens({}), 120000);
});

test('resolveAutoCompactTokens disables on 0 and falls back on invalid values', () => {
  assert.equal(resolveAutoCompactTokens({ DEEPSEEK_AUTO_COMPACT_TOKENS: '0' }), null);
  assert.equal(resolveAutoCompactTokens({ DEEPSEEK_AUTO_COMPACT_TOKENS: 0 }), null);
  assert.equal(resolveAutoCompactTokens({ SUPER_AGENT_AUTO_COMPACT_TOKENS: '0' }), null);
  assert.equal(resolveAutoCompactTokens({ DEEPSEEK_AUTO_COMPACT_TOKENS: 'abc' }), 120000);
  assert.equal(resolveAutoCompactTokens({ DEEPSEEK_AUTO_COMPACT_TOKENS: '-5' }), 120000);
  assert.equal(resolveAutoCompactTokens({ DEEPSEEK_AUTO_COMPACT_TOKENS: '12.5' }), 120000);
  assert.equal(resolveAutoCompactTokens({ DEEPSEEK_AUTO_COMPACT_TOKENS: 'NaN' }), 120000);
});

/* ============================================================
   Semantic units + compaction safety (pure + injected fetch)
   ============================================================ */

function sampleHistory() {
  return [
    { role: 'system', content: 'SYS-PROMPT' },
    { role: 'user', content: 'first question' },
    {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } }],
    },
    { role: 'tool', tool_call_id: 'c1', content: 'A-CONTENT' },
    { role: 'assistant', content: 'first answer' },
    { role: 'user', content: 'second question' },
    {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'c2', type: 'function', function: { name: 'read_file', arguments: '{"path":"b.txt"}' } }],
    },
    { role: 'tool', tool_call_id: 'c2', content: 'B-CONTENT' },
    { role: 'user', content: 'latest question' },
  ];
}

function assertToolPairsIntact(messages) {
  const pending = new Set();
  for (const msg of messages) {
    if (msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      assert.equal(pending.size, 0, 'previous assistant tool_calls must be followed by tool responses');
      for (const tc of msg.tool_calls) pending.add(tc.id);
    } else if (msg.role === 'tool') {
      assert.ok(pending.has(msg.tool_call_id), `orphan tool message ${msg.tool_call_id}`);
      pending.delete(msg.tool_call_id);
    } else {
      assert.equal(pending.size, 0, 'assistant tool_calls and tool responses must be contiguous');
    }
  }
  assert.equal(pending.size, 0, 'dangling assistant tool_calls without tool responses');
}

test('groupMessageUnits keeps assistant(tool_calls) bundled with its tool responses', () => {
  const units = groupMessageUnits(sampleHistory().slice(1));
  const toolUnit = units.find((u) => u[0].role === 'assistant' && u[0].tool_calls);
  assert.ok(toolUnit);
  assert.equal(toolUnit.length, 2);
  assert.equal(toolUnit[1].role, 'tool');
});

test('trimHistoryForPersistence keeps the newest message and never orphans tool messages', () => {
  // Leading system is retained and the most recent message is never dropped.
  const many = [{ role: 'system', content: 'SYS' }];
  for (let i = 0; i < 50; i += 1) many.push({ role: 'user', content: `m${i}` });
  const trimmed = trimHistoryForPersistence(many, 40);
  assert.equal(trimmed.length, 40);
  assert.equal(trimmed[0].role, 'system');
  assert.equal(trimmed.at(-1).content, 'm49');

  // A raw tail cut here would begin at a `tool` message; unit trimming must
  // instead drop that whole assistant+tool pair and start at the preceding user.
  const history = [
    { role: 'system', content: 'SYS' },
    { role: 'user', content: 'u1' },
    {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{}' } }],
    },
    { role: 'tool', tool_call_id: 'c1', content: 'T1' },
    { role: 'user', content: 'u2' },
    {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'c2', type: 'function', function: { name: 'read_file', arguments: '{}' } }],
    },
    { role: 'tool', tool_call_id: 'c2', content: 'T2' },
    { role: 'user', content: 'u3' },
  ];
  const bounded = trimHistoryForPersistence(history, 6);
  assert.equal(bounded.at(-1).content, 'u3');
  assert.equal(bounded[0].role, 'system');
  assert.ok(bounded[1].role !== 'tool', 'cut must not start with an orphan tool message');
  assert.ok(!bounded.some((m) => m.role === 'tool' && m.tool_call_id === 'c1'), 'split pair must be dropped together');
  assertToolPairsIntact(bounded);
});

test('compactMessages preserves system and never splits assistant(tool_calls) + tool pairs', async () => {
  const history = sampleHistory();
  let capturedMiddle = null;
  const result = await compactMessages(history, {
    keepTailUnits: 2,
    summarize: async (middle) => {
      capturedMiddle = middle;
      return 'INJECTED-SUMMARY';
    },
  });
  assert.equal(result.compacted, true);
  assert.equal(result.usedFallback, false);
  assert.equal(result.messages[0].role, 'system');
  assert.equal(result.messages[0].content, 'SYS-PROMPT');
  assert.equal(result.messages[1].role, 'user');
  assert.ok(result.messages[1].content.startsWith(SUMMARY_MARKER));
  assert.match(result.messages[1].content, /INJECTED-SUMMARY/);
  assertToolPairsIntact(result.messages);
  assertToolPairsIntact(capturedMiddle);
  assert.ok(result.postTokens < result.preTokens, 'compacted history must shrink token estimate');
});

test('compactMessages returns uncompacted when history has nothing to trim', async () => {
  const history = [
    { role: 'system', content: 'SYS' },
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'hello' },
  ];
  let called = false;
  const result = await compactMessages(history, {
    keepTailUnits: 2,
    summarize: async () => {
      called = true;
      return 'should not be used';
    },
  });
  assert.equal(result.compacted, false);
  assert.equal(called, false);
  assert.equal(result.messages, history);
});

test('compactMessages calls the summary API without tools on success', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body), headers: init.headers });
    return {
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: 'API-SUMMARY-OK' } }] }),
    };
  };
  const result = await compactMessages(sampleHistory(), {
    keepTailUnits: 2,
    endpoint: 'http://localhost/v1/chat/completions',
    headers: { Authorization: 'Bearer test' },
    model: 'deepseek-chat',
    fetchImpl,
  });
  assert.equal(result.compacted, true);
  assert.equal(result.usedFallback, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://localhost/v1/chat/completions');
  assert.equal(calls[0].body.stream, false);
  assert.equal(Object.prototype.hasOwnProperty.call(calls[0].body, 'tools'), false);
  assert.equal(calls[0].body.model, 'deepseek-chat');
  assert.equal(calls[0].headers.Authorization, 'Bearer test');
  assert.match(result.messages[1].content, /API-SUMMARY-OK/);
  assertToolPairsIntact(result.messages);
});

test('compactMessages degrades to deterministic summary when the summary API fails', async () => {
  const fetchImpl = async () => ({ ok: false, status: 500, json: async () => ({}) });
  const result = await compactMessages(sampleHistory(), {
    keepTailUnits: 2,
    endpoint: 'http://localhost/v1/chat/completions',
    headers: {},
    model: 'deepseek-chat',
    fetchImpl,
  });
  assert.equal(result.compacted, true);
  assert.equal(result.usedFallback, true);
  assert.match(result.summary, /deterministic truncation summary/i);
  assert.match(result.messages[1].content, /Summary API unavailable/);
  assertToolPairsIntact(result.messages);

  // A thrown network error takes the same graceful fallback (never rejects).
  const throwing = await compactMessages(sampleHistory(), {
    keepTailUnits: 2,
    endpoint: 'http://localhost/v1/chat/completions',
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED');
    },
  });
  assert.equal(throwing.compacted, true);
  assert.equal(throwing.usedFallback, true);
});

/* ============================================================
   Adapter end-to-end: trigger timing + compacted event
   ============================================================ */

function startMockServer() {
  const mock = { url: '', requests: [], handler: () => {}, server: null };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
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
      mock.handler(captured, res);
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
    try {
      events.push(JSON.parse(trimmed));
    } catch {
      return;
    }
    for (const wake of waiters.splice(0, waiters.length)) wake();
  });
  child.stderr.on('data', (c) => stderr.push(c.toString('utf8')));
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

async function runCompactionScenario({ summaryFails = false, env, providerAutoCompactTokens } = {}) {
  const mock = await startMockServer();
  const adapter = startAdapter(
    env ?? { DEEPSEEK_AUTO_COMPACT_TOKENS: '1000', SUPER_AGENT_AUTO_COMPACT_TOKENS: '' },
  );
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-ds-compact-'));
  fs.writeFileSync(path.join(workspace, 'note.txt'), 'NOTE-CONTENT', 'utf8');
  const sessionId = `sess-compact-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  try {
    const summaryRequests = [];
    const chatRequests = [];
    mock.handler = (req, res) => {
      const body = req.body ?? {};
      if (body.stream === false) {
        summaryRequests.push(body);
        if (summaryFails) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'summary backend down' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: 'API-COMPACT-SUMMARY' } }] }));
        return;
      }
      chatRequests.push(body);
      const toolCount = (body.messages ?? []).filter((m) => m.role === 'tool').length;
      if (toolCount === 0) {
        writeSse(res, [
          deltaChunk(
            {
              tool_calls: [
                { index: 0, id: 'call_1', function: { name: 'read_file', arguments: JSON.stringify({ path: 'note.txt' }) } },
              ],
            },
            { prompt_tokens: 50000 },
          ),
          finishChunk('tool_calls'),
        ]);
      } else if (toolCount === 1) {
        writeSse(res, [
          deltaChunk(
            {
              tool_calls: [
                { index: 0, id: 'call_2', function: { name: 'read_file', arguments: JSON.stringify({ path: 'note.txt' }) } },
              ],
            },
            { prompt_tokens: 50000 },
          ),
          finishChunk('tool_calls'),
        ]);
      } else {
        writeSse(res, [deltaChunk({ content: '全部完成。' }, { prompt_tokens: 2000 }), finishChunk('stop')]);
      }
    };

    adapter.send({
      type: 'run_turn',
      reqId: `req-${sessionId}`,
      sessionId,
      providerSessionId: null,
      model: 'deepseek-chat',
      cwd: workspace,
      permissionLevel: 'workspace-auto',
      systemAppend: 'SYSTEM-RULES-COMPACT',
      provider: {
        mode: 'sdk',
        baseUrl: mock.url,
        apiKey: 'test-key',
        customHeaders: '',
        ...(providerAutoCompactTokens !== undefined
          ? { autoCompactTokens: providerAutoCompactTokens }
          : {}),
      },
      prompt: 'do the work',
    });

    const compacted = await adapter.nextEvent(
      (e) => e.type === 'compacted' && e.sessionId === sessionId,
    );
    const completed = await adapter.nextEvent((e) => e.type === 'turn_completed' && e.sessionId === sessionId);

    return { compacted, completed, summaryRequests, chatRequests };
  } finally {
    await adapter.stop();
    await closeMockServer(mock);
    fs.rmSync(workspace, { recursive: true, force: true });
  }
}

test('adapter auto-compacts before a tool-call round once real prompt_tokens cross the threshold', async () => {
  const { compacted, completed, summaryRequests, chatRequests } = await runCompactionScenario();
  assert.equal(completed.summary, '全部完成。');
  assert.equal(compacted.trigger, 'auto');
  assert.equal(compacted.providerSessionId !== undefined, true);
  assert.equal(typeof compacted.preTokens, 'number');
  assert.equal(typeof compacted.postTokens, 'number');
  assert.ok(compacted.preTokens > compacted.postTokens);

  // Turn usage stays the cumulative sum across all model requests, while
  // contextTokens reports only the last request's real prompt occupancy.
  assert.equal(completed.usage.inputTokens, 102000);
  assert.equal(completed.contextTokens, 2000);
  assert.equal(completed.contextTokensScope, 'last-request');

  assert.equal(summaryRequests.length, 1);
  assert.equal(Object.prototype.hasOwnProperty.call(summaryRequests[0], 'tools'), false);
  assert.equal(summaryRequests[0].stream, false);

  // Round 1 + round 2 + final round; summary is posted separately (stream:false).
  assert.equal(chatRequests.length, 3);
  const finalMessages = chatRequests[2].messages;
  assert.equal(finalMessages[0].role, 'system');
  assert.match(finalMessages[0].content, /SYSTEM-RULES-COMPACT/);
  assert.equal(finalMessages[1].role, 'user');
  assert.ok(finalMessages[1].content.startsWith(SUMMARY_MARKER));
  assert.match(finalMessages[1].content, /API-COMPACT-SUMMARY/);
  assertToolPairsIntact(finalMessages);
});

test('adapter falls back to deterministic summary when the summary API fails', async () => {
  const { compacted, completed, summaryRequests, chatRequests } = await runCompactionScenario({
    summaryFails: true,
  });
  assert.equal(completed.summary, '全部完成。');
  assert.equal(compacted.trigger, 'auto');
  assert.equal(summaryRequests.length, 1);
  assert.match(compacted.summary, /Summary API unavailable/);

  const finalMessages = chatRequests.at(-1).messages;
  assert.equal(finalMessages[0].role, 'system');
  assert.ok(finalMessages[1].content.startsWith(SUMMARY_MARKER));
  assert.match(finalMessages[1].content, /Summary API unavailable/);
  assertToolPairsIntact(finalMessages);
});

test('adapter does not compact below the threshold or when explicitly disabled', async () => {
  const scenarios = [
    { env: { DEEPSEEK_AUTO_COMPACT_TOKENS: '', SUPER_AGENT_AUTO_COMPACT_TOKENS: '' }, usage: 500 },
    { env: { DEEPSEEK_AUTO_COMPACT_TOKENS: '0', SUPER_AGENT_AUTO_COMPACT_TOKENS: '100' }, usage: 50000 },
  ];
  for (const scenario of scenarios) {
    const mock = await startMockServer();
    const adapter = startAdapter(scenario.env);
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-ds-nocompact-'));
    const sessionId = `sess-nocompact-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    try {
      mock.handler = (_req, res) => {
        writeSse(res, [
          deltaChunk({ content: 'done' }, { prompt_tokens: scenario.usage }),
          finishChunk('stop'),
        ]);
      };
      adapter.send({
        type: 'run_turn',
        reqId: `req-${sessionId}`,
        sessionId,
        providerSessionId: null,
        model: 'deepseek-chat',
        cwd: workspace,
        permissionLevel: 'workspace-auto',
        provider: { mode: 'sdk', baseUrl: mock.url, apiKey: 'test-key', customHeaders: '' },
        prompt: 'quick',
      });
      await adapter.nextEvent((e) => e.type === 'turn_completed' && e.sessionId === sessionId);
      assert.equal(mock.requests.length, 1, 'single normal chat request only');
      assert.equal(mock.requests[0].body.stream, true);
      await assert.rejects(
        adapter.nextEvent((e) => e.type === 'compacted' && e.sessionId === sessionId, 200),
      );
    } finally {
      await adapter.stop();
      await closeMockServer(mock);
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  }
});

test('adapter uses provider.autoCompactTokens as this turn threshold', async () => {
  // Env is blank (so the fallback would be 120000 and never trigger at 50k),
  // but the provider threshold of 30000 must trigger auto-compaction.
  const { compacted, completed, summaryRequests } = await runCompactionScenario({
    env: { DEEPSEEK_AUTO_COMPACT_TOKENS: '', SUPER_AGENT_AUTO_COMPACT_TOKENS: '' },
    providerAutoCompactTokens: 30000,
  });
  assert.equal(compacted.trigger, 'auto');
  assert.equal(summaryRequests.length, 1);
  assert.ok(compacted.preTokens >= 30000);
  assert.equal(completed.summary, '全部完成。');
});

test('adapter falls back to the 120000 default when provider.autoCompactTokens is invalid', async () => {
  const mock = await startMockServer();
  const adapter = startAdapter({ DEEPSEEK_AUTO_COMPACT_TOKENS: '', SUPER_AGENT_AUTO_COMPACT_TOKENS: '' });
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-ds-providerinvalid-'));
  const sessionId = `sess-provider-invalid-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  try {
    mock.handler = (_req, res) => {
      writeSse(res, [deltaChunk({ content: 'done' }, { prompt_tokens: 50000 }), finishChunk('stop')]);
    };
    adapter.send({
      type: 'run_turn',
      reqId: `req-${sessionId}`,
      sessionId,
      providerSessionId: null,
      model: 'deepseek-chat',
      cwd: workspace,
      permissionLevel: 'workspace-auto',
      provider: {
        mode: 'sdk',
        baseUrl: mock.url,
        apiKey: 'test-key',
        customHeaders: '',
        autoCompactTokens: -5,
      },
      prompt: 'quick',
    });
    await adapter.nextEvent((e) => e.type === 'turn_completed' && e.sessionId === sessionId);
    assert.equal(mock.requests.length, 1, 'single normal chat request only (below 120k default)');
    await assert.rejects(adapter.nextEvent((e) => e.type === 'compacted' && e.sessionId === sessionId, 200));
  } finally {
    await adapter.stop();
    await closeMockServer(mock);
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('turn_completed contextTokens reports single-request prompt occupancy without double-counting cache', async () => {
  const mock = await startMockServer();
  const adapter = startAdapter({ DEEPSEEK_AUTO_COMPACT_TOKENS: '0' });
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-ds-context-'));
  const sessionId = `sess-context-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  try {
    mock.handler = (_req, res) => {
      writeSse(res, [
        deltaChunk(
          { content: 'done' },
          {
            prompt_tokens: 800,
            completion_tokens: 20,
            prompt_tokens_details: { cached_tokens: 300 },
            prompt_cache_hit_tokens: 300,
          },
        ),
        finishChunk('stop'),
      ]);
    };
    adapter.send({
      type: 'run_turn',
      reqId: `req-${sessionId}`,
      sessionId,
      providerSessionId: null,
      model: 'deepseek-chat',
      cwd: workspace,
      permissionLevel: 'workspace-auto',
      provider: { mode: 'sdk', baseUrl: mock.url, apiKey: 'test-key', customHeaders: '' },
      prompt: 'quick',
    });
    const completed = await adapter.nextEvent(
      (e) => e.type === 'turn_completed' && e.sessionId === sessionId,
    );
    assert.deepEqual(completed.usage, {
      inputTokens: 800,
      outputTokens: 20,
      cacheReadTokens: 300,
      reasoningTokens: 0,
      costUsd: null,
      inputIncludesCache: true,
    });
    // prompt_tokens already includes cached_tokens; contextTokens must be 800,
    // not 800 + 300 = 1100.
    assert.equal(completed.contextTokens, 800);
    assert.equal(completed.contextTokensScope, 'last-request');
  } finally {
    await adapter.stop();
    await closeMockServer(mock);
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});
