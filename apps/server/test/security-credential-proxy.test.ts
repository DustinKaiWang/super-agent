import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, test } from 'node:test';
import {
  buildUpstreamUrl,
  createCredentialProxy,
  type CredentialProxy,
  type EphemeralProxyGrant,
  type ProxyProtocol,
} from '../src/security/credential-proxy.ts';

/**
 * 单测策略：起真实本机 `node:http` mock 上游，所有「客户端请求」都只调用
 * `proxy.handleFetchRequest(...)`（不经过网络），因此 mock 上游收到的每一次请求
 * 都必然是代理转发的结果——可以直接断言「上游收到 0 次请求」。
 */

interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

const received: RecordedRequest[] = [];
let upstreamBaseUrl = '';
let responder: (req: IncomingMessage, res: ServerResponse, body: string) => void = (_req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end('{}');
};

const mockUpstream = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8');
    received.push({
      method: req.method ?? '',
      url: req.url ?? '',
      headers: req.headers,
      body,
    });
    responder(req, res, body);
  });
});

before(async () => {
  await new Promise<void>((resolve) => mockUpstream.listen(0, '127.0.0.1', () => resolve()));
  const address = mockUpstream.address() as AddressInfo;
  upstreamBaseUrl = `http://127.0.0.1:${address.port}`;
});

beforeEach(() => {
  received.length = 0;
});

after(async () => {
  await new Promise<void>((resolve) => mockUpstream.close(() => resolve()));
});

async function errorMessage(response: Response): Promise<string> {
  const payload = (await response.json()) as { error?: { message?: string } };
  return payload.error?.message ?? '';
}

function jsonResponder(payload: unknown, status = 200): void {
  responder = (_req, res) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  };
}

function issue(
  proxy: CredentialProxy,
  overrides: Partial<EphemeralProxyGrant> = {},
): ReturnType<CredentialProxy['issueToken']> {
  return proxy.issueToken({
    credentialId: 'cred_1',
    protocol: 'anthropic',
    upstreamBaseUrl,
    upstreamApiKey: 'sk-real-anthropic-key',
    ...overrides,
  });
}

function call(
  proxy: CredentialProxy,
  headers: Record<string, string>,
  subPath = '/v1/messages',
  body = '{"model":"claude-x","messages":[]}',
): Promise<Response> {
  const request = new Request(`${upstreamBaseUrl}/internal/llm-proxy/anthropic${subPath}?beta=true`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body,
  });
  return proxy.handleFetchRequest(request, subPath);
}

test('Anthropic JSON 转发：上游收到真实 x-api-key 与替换后的 customHeaders，绝未收到 sa_ephem_', async () => {
  jsonResponder({ ok: true, id: 'msg_1' });
  const proxy = createCredentialProxy();
  const issued = issue(proxy, {
    sessionId: 'sess_123',
    customHeaders: { 'x-opencode-session': '{{session_id}}' },
  });

  assert.match(issued.token, /^sa_ephem_[A-Za-z0-9_-]{32}$/);
  assert.ok(!JSON.stringify(issued).includes('sk-real-anthropic-key'), '签发快照不得包含真实 apiKey');

  const response = await call(proxy, {
    'x-api-key': issued.token,
    'anthropic-version': '2023-06-01',
    'anthropic-beta': 'messages-2025-01-01',
    accept: 'application/json',
    'x-client-name': 'claude-code',
  });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, id: 'msg_1' });
  assert.equal(received.length, 1);

  const upstream = received[0]!;
  assert.equal(upstream.method, 'POST');
  assert.equal(upstream.url, '/v1/messages?beta=true');
  assert.equal(upstream.headers['x-api-key'], 'sk-real-anthropic-key');
  assert.equal(upstream.headers['x-opencode-session'], 'sess_123');
  assert.equal(upstream.headers['anthropic-version'], '2023-06-01');
  assert.equal(upstream.headers['anthropic-beta'], 'messages-2025-01-01');
  assert.equal(upstream.headers['content-type'], 'application/json');
  assert.equal(upstream.headers.accept, 'application/json');
  assert.equal(upstream.headers['x-client-name'], 'claude-code');
  assert.equal(upstream.headers.authorization, undefined);
  assert.deepEqual(JSON.parse(upstream.body), { model: 'claude-x', messages: [] });

  const dump = `${JSON.stringify(upstream.headers)} ${upstream.url} ${upstream.body}`;
  assert.ok(!dump.includes('sa_ephem_'), '短命票据绝不能泄漏到上游');
});

for (const protocol of ['openai-responses', 'openai-chat'] as const satisfies readonly ProxyProtocol[]) {
  const subPath = protocol === 'openai-responses' ? '/v1/responses' : '/v1/chat/completions';

  test(`${protocol} SSE 流式透传：逐块收到完整事件流，上游拿到 Bearer 真实 key`, async () => {
    const firstChunk = 'event: response.output_text.delta\ndata: {"delta":"Hel"}\n\n';
    const secondChunk = 'event: response.output_text.delta\ndata: {"delta":"lo"}\n\n';
    const finalChunk = 'event: response.completed\ndata: {"done":true}\n\n';
    responder = (_req, res) => {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
      });
      res.write(firstChunk);
      setTimeout(() => {
        res.write(secondChunk);
        res.end(finalChunk);
      }, 60);
    };

    const proxy = createCredentialProxy();
    const issued = issue(proxy, { protocol, upstreamApiKey: 'sk-real-openai-key' });

    const response = await call(
      proxy,
      { authorization: `Bearer ${issued.token}`, accept: 'text/event-stream' },
      subPath,
      '{"model":"gpt-x","stream":true}',
    );

    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/);
    assert.equal(response.headers.get('content-length'), null, '流式响应不应带 content-length');

    const chunks: string[] = [];
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());

    assert.equal(chunks.join(''), `${firstChunk}${secondChunk}${finalChunk}`);
    assert.ok(chunks.length >= 2, `SSE 应分块到达而非一次性缓冲，实际块数 ${chunks.length}`);

    assert.equal(received.length, 1);
    const upstream = received[0]!;
    assert.equal(upstream.url, `${subPath}?beta=true`);
    assert.equal(upstream.headers.authorization, 'Bearer sk-real-openai-key');
    assert.equal(upstream.headers['x-api-key'], undefined);
    assert.equal(upstream.headers.accept, 'text/event-stream');
    assert.ok(!JSON.stringify(upstream.headers).includes('sa_ephem_'));
  });
}

test('buildUpstreamUrl：拼接、/v1/v1 折叠与 query 保留', () => {
  assert.equal(
    buildUpstreamUrl('https://opencode.ai/zen/go', '/v1/messages', ''),
    'https://opencode.ai/zen/go/v1/messages',
  );
  assert.equal(
    buildUpstreamUrl('https://api.example.com/v1', '/v1/messages', ''),
    'https://api.example.com/v1/messages',
  );
  assert.equal(
    buildUpstreamUrl('https://api.example.com/v1/', '/v1/messages', '?beta=true'),
    'https://api.example.com/v1/messages?beta=true',
  );
  assert.equal(buildUpstreamUrl('https://api.example.com/v1', '/v1', ''), 'https://api.example.com/v1');
  assert.equal(
    buildUpstreamUrl('https://api.example.com', 'v1/chat/completions', '?stream=true'),
    'https://api.example.com/v1/chat/completions?stream=true',
  );
  // base 自带 query：base 在前、请求在后
  assert.equal(
    buildUpstreamUrl('https://api.example.com/v1?api-version=2024-02-01', '/v1/messages', '?beta=true'),
    'https://api.example.com/v1/messages?api-version=2024-02-01&beta=true',
  );
  // 只有 /v1 折叠，其他版本段不折叠
  assert.equal(
    buildUpstreamUrl('https://api.example.com/v1', '/v2/messages', ''),
    'https://api.example.com/v1/v2/messages',
  );
  // 非 /v1 结尾的 base 不折叠
  assert.equal(
    buildUpstreamUrl('https://api.example.com/v1beta', '/v1/messages', ''),
    'https://api.example.com/v1beta/v1/messages',
  );
  // 子路径无法篡改 host
  assert.equal(
    buildUpstreamUrl('https://api.example.com/zen', '//evil.example.com/x', ''),
    'https://api.example.com/zen//evil.example.com/x',
  );
  assert.throws(() => buildUpstreamUrl('not-a-url', '/v1/messages', ''), TypeError);
  assert.throws(() => buildUpstreamUrl('ftp://api.example.com', '/v1/messages', ''), TypeError);
});

test('安全拦截：无 token / 假 token / revokeToken / revokeBySession 均 401 且上游 0 请求', async () => {
  jsonResponder({ ok: true });
  const proxy = createCredentialProxy();
  const issued = issue(proxy);

  // 无 token
  let response = await call(proxy, {});
  assert.equal(response.status, 401);
  assert.match(await errorMessage(response), /missing_token/);

  // 假 token
  response = await call(proxy, { 'x-api-key': `sa_ephem_${'f'.repeat(32)}` });
  assert.equal(response.status, 401);
  assert.match(await errorMessage(response), /unknown_token/);

  // 非 Bearer 形式的 authorization 不被接受
  response = await call(proxy, { authorization: issued.token });
  assert.equal(response.status, 401);
  await response.text();

  assert.equal(received.length, 0, '校验失败不得打上游');

  // revokeToken
  assert.equal(proxy.revokeToken(issued.token), true);
  assert.equal(proxy.revokeToken(issued.token), false);
  response = await call(proxy, { 'x-api-key': issued.token });
  assert.equal(response.status, 401);
  assert.match(await errorMessage(response), /unknown_token/);

  // revokeBySession
  const a1 = issue(proxy, { sessionId: 'sess_a' });
  const a2 = issue(proxy, { sessionId: 'sess_a' });
  const b1 = issue(proxy, { sessionId: 'sess_b' });
  assert.equal(proxy.revokeBySession('sess_a'), 2);
  assert.equal((await call(proxy, { 'x-api-key': a1.token })).status, 401);
  assert.equal((await call(proxy, { 'x-api-key': a2.token })).status, 401);
  assert.equal(received.length, 0);

  const alive = await call(proxy, { 'x-api-key': b1.token });
  assert.equal(alive.status, 200);
  await alive.text();
  assert.equal(received.length, 1, '仅未被吊销的票据可以打上游');
});

test('安全拦截：revokeByOperator / TTL 过期 / maxRequests 耗尽', async () => {
  jsonResponder({ ok: true });
  let clock = 1_700_000_000_000;
  const proxy = createCredentialProxy({ now: () => clock });

  // revokeByOperator
  const op1 = issue(proxy, { operatorId: 'op_1' });
  const op2 = issue(proxy, { operatorId: 'op_1' });
  const other = issue(proxy, { operatorId: 'op_2' });
  assert.equal(proxy.revokeByOperator('op_1'), 2);
  assert.equal(proxy.revokeByOperator('op_1'), 0);
  assert.equal((await call(proxy, { 'x-api-key': op1.token })).status, 401);
  assert.equal((await call(proxy, { 'x-api-key': op2.token })).status, 401);
  assert.equal(received.length, 0);

  // TTL 过期
  const shortLived = issue(proxy, { ttlMs: 1000 });
  assert.equal(shortLived.expiresAt - shortLived.issuedAt, 1000);
  clock += 1001;
  const expired = await call(proxy, { 'x-api-key': shortLived.token });
  assert.equal(expired.status, 401);
  assert.match(await errorMessage(expired), /token_expired/);
  assert.equal(received.length, 0);

  // maxRequests 耗尽
  const limited = issue(proxy, { maxRequests: 1 });
  const first = await call(proxy, { 'x-api-key': limited.token });
  assert.equal(first.status, 200);
  await first.text();
  assert.equal(received.length, 1);
  const second = await call(proxy, { 'x-api-key': limited.token });
  assert.equal(second.status, 401);
  assert.match(await errorMessage(second), /quota_exhausted/);
  assert.equal(received.length, 1, '配额耗尽后不得再打上游');

  // 显式 maxRequests: 0 —— 一张都不允许
  const none = issue(proxy, { maxRequests: 0 });
  const denied = await call(proxy, { 'x-api-key': none.token });
  assert.equal(denied.status, 401);
  assert.equal(received.length, 1);

  // 计数与清理
  assert.equal(proxy.getActiveTokenCount(), 3, 'other / limited / none 仍活跃，shortLived 已过期');
  assert.equal(proxy.pruneExpired(), 1);
  assert.equal(proxy.getActiveTokenCount(), 3);
  assert.equal(proxy.revokeToken(other.token), true);
  assert.equal(proxy.revokeToken(limited.token), true);
  assert.equal(proxy.revokeToken(none.token), true);
  assert.equal(proxy.getActiveTokenCount(), 0);
});

test('touchSession 续期：原 TTL 已过但续期后仍可用', async () => {
  jsonResponder({ ok: true });
  let clock = 1_700_000_000_000;
  const proxy = createCredentialProxy({ now: () => clock });
  const issued = issue(proxy, { ttlMs: 1000, sessionId: 'sess_ttl' });

  clock += 900;
  assert.equal(proxy.touchSession('sess_ttl'), 1);
  assert.equal(proxy.touchSession('sess_other'), 0);

  clock += 500; // 距签发 1400ms > 原 TTL，但续期后仍在有效期内
  const response = await call(proxy, { 'x-api-key': issued.token });
  assert.equal(response.status, 200);
  await response.text();
  assert.equal(received.length, 1);
});

test('票据两侧同时或任一携带均可；customHeaders 不能覆盖认证头', async () => {
  jsonResponder({ ok: true });
  const proxy = createCredentialProxy();
  const issued = issue(proxy, {
    sessionId: 'sess_123',
    customHeaders: {
      authorization: 'Bearer evil-token',
      'x-api-key': 'evil-key',
      'x-opencode-session': '{{session_id}}',
      'x-session-note': 'sid={{session_id}}',
      'x-static': 'plain',
    },
  });

  const onlyApiKey = await call(proxy, { 'x-api-key': issued.token });
  assert.equal(onlyApiKey.status, 200);
  await onlyApiKey.text();

  const onlyBearer = await call(proxy, { authorization: `Bearer ${issued.token}` });
  assert.equal(onlyBearer.status, 200);
  await onlyBearer.text();

  const both = await call(proxy, {
    'x-api-key': issued.token,
    authorization: `Bearer ${issued.token}`,
  });
  assert.equal(both.status, 200);
  await both.text();

  const mixed = await call(proxy, {
    'x-api-key': `sa_ephem_${'0'.repeat(32)}`,
    authorization: `Bearer ${issued.token}`,
  });
  assert.equal(mixed.status, 200);
  await mixed.text();

  assert.equal(received.length, 4);
  for (const upstream of received) {
    assert.equal(upstream.headers['x-api-key'], 'sk-real-anthropic-key');
    assert.equal(upstream.headers.authorization, undefined);
    assert.equal(upstream.headers['x-opencode-session'], 'sess_123');
    assert.equal(upstream.headers['x-session-note'], 'sid=sess_123');
    assert.equal(upstream.headers['x-static'], 'plain');
  }
});

test('子路径含 .. 段（含编码形式）返回 400 且不打上游', async () => {
  jsonResponder({ ok: true });
  const proxy = createCredentialProxy();
  const issued = issue(proxy);
  const headers = { 'x-api-key': issued.token, 'content-type': 'application/json' };

  const raw = await proxy.handleFetchRequest(
    new Request(`${upstreamBaseUrl}/internal/llm-proxy/anthropic/v1/messages`, {
      method: 'POST',
      headers,
      body: '{}',
    }),
    '/../../admin',
  );
  assert.equal(raw.status, 400);
  await raw.text();

  const encoded = await proxy.handleFetchRequest(
    new Request(`${upstreamBaseUrl}/internal/llm-proxy/anthropic/v1/messages`, {
      method: 'POST',
      headers,
      body: '{}',
    }),
    '/%2e%2e/admin',
  );
  assert.equal(encoded.status, 400);
  await encoded.text();

  assert.equal(received.length, 0);
});

test('上游 gzip 响应：客户端拿到已解码正文且不残留 content-encoding / content-length', async () => {
  responder = (_req, res) => {
    const payload = gzipSync(JSON.stringify({ ok: true, text: '压缩内容' }));
    res.writeHead(200, {
      'content-type': 'application/json',
      'content-encoding': 'gzip',
      'content-length': String(payload.byteLength),
    });
    res.end(payload);
  };
  const proxy = createCredentialProxy();
  const issued = issue(proxy);

  const response = await call(proxy, { 'x-api-key': issued.token });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-encoding'), null);
  assert.equal(response.headers.get('content-length'), null);
  assert.deepEqual(await response.json(), { ok: true, text: '压缩内容' });
});

test('上游不可达返回 502，错误文本不含真实 apiKey 与短命票据', async () => {
  const dead = createServer();
  await new Promise<void>((resolve) => dead.listen(0, '127.0.0.1', () => resolve()));
  const deadPort = (dead.address() as AddressInfo).port;
  await new Promise<void>((resolve) => dead.close(() => resolve()));

  const proxy = createCredentialProxy();
  const issued = issue(proxy, {
    upstreamBaseUrl: `http://127.0.0.1:${deadPort}`,
    upstreamApiKey: 'sk-real-secret-key',
  });

  const response = await call(proxy, { 'x-api-key': issued.token });
  assert.equal(response.status, 502);
  const text = await response.text();
  assert.ok(!text.includes('sk-real-secret-key'), '502 错误文本不得包含真实 apiKey');
  assert.ok(!text.includes(issued.token), '502 错误文本不得包含短命票据');
});

test('issueToken 参数校验与票据唯一性', () => {
  const proxy = createCredentialProxy();
  const first = issue(proxy);
  const second = issue(proxy);
  assert.notEqual(first.token, second.token);
  assert.equal(proxy.getActiveTokenCount(), 2);
  assert.equal(first.maxRequests, null);
  assert.equal(first.requestCount, 0);
  assert.equal(first.sessionId, null);

  assert.throws(() => issue(proxy, { upstreamBaseUrl: 'not-a-url' }), TypeError);
  assert.throws(() => issue(proxy, { upstreamApiKey: '' }), TypeError);
  assert.throws(() => issue(proxy, { credentialId: '' }), TypeError);
  assert.throws(() => issue(proxy, { protocol: 'gemini' as unknown as ProxyProtocol }), TypeError);
  assert.throws(() => issue(proxy, { ttlMs: 0 }), TypeError);
  assert.throws(() => issue(proxy, { maxRequests: -1 }), TypeError);

  // TTL 硬上限
  const capped = issue(proxy, { ttlMs: 10 * 24 * 60 * 60 * 1000 });
  assert.equal(capped.ttlMs, 24 * 60 * 60 * 1000);
});
