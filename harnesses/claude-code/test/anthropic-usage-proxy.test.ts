import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import {
  normalizeAnthropicUsage,
  startAnthropicUsageProxy,
} from '../src/anthropic-usage-proxy.ts';

test('normalizeAnthropicUsage 修正中转将缓存重复计入 input_tokens 的双计', () => {
  const result = normalizeAnthropicUsage(
    { input_tokens: 93673, cache_read_input_tokens: 85376, output_tokens: 100 },
    undefined,
  );
  assert.equal(result.adjusted, true);
  assert.equal(result.usage.input_tokens, 8297);
  assert.equal(result.usage.cache_read_input_tokens, 85376);
  assert.equal(result.usage.output_tokens, 100);
});

test('normalizeAnthropicUsage 对压缩后假缓存残留按请求体物理上限封顶', () => {
  // 25KB request body -> maxPlausibleTotal = ceil(25600/1.6)+12000 = 28000
  const result = normalizeAnthropicUsage(
    { input_tokens: 115000, cache_read_input_tokens: 108000 },
    25 * 1024,
  );
  assert.equal(result.adjusted, true);
  const total = (result.usage.input_tokens as number) + (result.usage.cache_read_input_tokens as number);
  assert.ok(total <= 28000, `expected total <= 28000, got ${total}`);
  // Real input tokens preserved where possible, excess deducted from stale cache.
  assert.equal(result.usage.input_tokens, 7000);
  assert.equal(result.usage.cache_read_input_tokens, 21000);
});

test('normalizeAnthropicUsage 原样透传规范 Anthropic 响应且 adjusted=false', () => {
  const usage = {
    input_tokens: 420,
    cache_read_input_tokens: 60000,
    cache_creation_input_tokens: 100,
    output_tokens: 50,
  };
  const result = normalizeAnthropicUsage(usage, 100000);
  assert.equal(result.adjusted, false);
  assert.deepEqual(result.usage, usage);
  assert.equal(result.usage, usage);
});

test('startAnthropicUsageProxy 严格拒绝非 http/https 上游地址', async () => {
  await assert.rejects(() => startAnthropicUsageProxy({ upstreamBaseUrl: 'file:///etc/passwd' }), /protocol/i);
  await assert.rejects(() => startAnthropicUsageProxy({ upstreamBaseUrl: 'ftp://example.com/api' }), /protocol/i);
  await assert.rejects(() => startAnthropicUsageProxy({ upstreamBaseUrl: 'not a url' }), /Invalid/i);
});

test('startAnthropicUsageProxy 端到端流式转发并改写 SSE message_start / message_delta', async () => {
  const receivedPaths: string[] = [];
  const upstream = http.createServer((req, res) => {
    receivedPaths.push(`${req.method} ${req.url}`);
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
      });
      const messageStart = {
        type: 'message_start',
        message: {
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          content: [],
          usage: { input_tokens: 93673, cache_read_input_tokens: 85376, output_tokens: 1 },
        },
      };
      const delta = {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' },
        usage: { input_tokens: 45000, cache_read_input_tokens: 40000, output_tokens: 20 },
      };
      res.write(`event: message_start\ndata: ${JSON.stringify(messageStart)}\n\n`);
      res.write(`event: message_delta\ndata: ${JSON.stringify(delta)}\n\n`);
      // Unparseable frame must pass through untouched.
      res.write(`event: ping\ndata: not-json\n\n`);
      res.end();
    });
  });

  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upAddr = upstream.address() as { port: number };
  const adjustedEvents: Array<{ kind: string; before: unknown; after: unknown }> = [];
  const proxy = await startAnthropicUsageProxy({
    upstreamBaseUrl: `http://127.0.0.1:${upAddr.port}`,
    onAdjusted: (info) => adjustedEvents.push({ kind: info.kind, before: info.before, after: info.after }),
  });

  try {
    assert.match(proxy.baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
    const body = JSON.stringify({
      model: 'claude-test',
      stream: true,
      messages: [{ role: 'user', content: 'x'.repeat(140_000) }],
    });

    const responseText = await new Promise<string>((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: Number(new URL(proxy.baseUrl).port),
          path: '/v1/messages?beta=true',
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(body),
          },
        },
        (res) => {
          assert.equal(res.statusCode, 200);
          assert.match(String(res.headers['content-type']), /text\/event-stream/);
          const parts: string[] = [];
          res.setEncoding('utf8');
          res.on('data', (c: string) => parts.push(c));
          res.on('end', () => resolve(parts.join('')));
          res.on('error', reject);
        },
      );
      req.on('error', reject);
      req.end(body);
    });

    assert.deepEqual(receivedPaths, ['POST /v1/messages?beta=true']);
    const frames = responseText.split('\n\n').filter((f) => f.trim());
    const startFrame = frames.find((f) => f.includes('message_start'))!;
    const deltaFrame = frames.find((f) => f.includes('message_delta'))!;
    const pingFrame = frames.find((f) => f.includes('event: ping'))!;

    const startPayload = JSON.parse(startFrame.match(/^data:\s*(.*)$/m)![1]);
    assert.equal(startPayload.message.usage.input_tokens, 8297);
    assert.equal(startPayload.message.usage.cache_read_input_tokens, 85376);

    const deltaPayload = JSON.parse(deltaFrame.match(/^data:\s*(.*)$/m)![1]);
    assert.equal(deltaPayload.usage.input_tokens, 5000);
    assert.equal(deltaPayload.usage.cache_read_input_tokens, 40000);

    assert.match(pingFrame, /data: not-json/);
    assert.equal(adjustedEvents.length, 2);
    assert.deepEqual(
      adjustedEvents.map((e) => e.kind),
      ['message_start', 'message_delta'],
    );
  } finally {
    await proxy.close();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

test('startAnthropicUsageProxy 非流式 JSON 响应改写顶层 usage', async () => {
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'msg_1',
          type: 'message',
          usage: { input_tokens: 50000, cache_read_input_tokens: 40000, output_tokens: 10 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upAddr = upstream.address() as { port: number };
  const proxy = await startAnthropicUsageProxy({ upstreamBaseUrl: `http://127.0.0.1:${upAddr.port}` });
  try {
    const body = JSON.stringify({ messages: [{ role: 'user', content: 'x'.repeat(100_000) }] });
    const payload = await new Promise<string>((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: Number(new URL(proxy.baseUrl).port),
          path: '/v1/messages',
          method: 'POST',
          headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
        },
        (res) => {
          const parts: string[] = [];
          res.setEncoding('utf8');
          res.on('data', (c: string) => parts.push(c));
          res.on('end', () => resolve(parts.join('')));
          res.on('error', reject);
        },
      );
      req.on('error', reject);
      req.end(body);
    });
    const parsed = JSON.parse(payload);
    assert.equal(parsed.usage.input_tokens, 10000);
    assert.equal(parsed.usage.cache_read_input_tokens, 40000);
  } finally {
    await proxy.close();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});
