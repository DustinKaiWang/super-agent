import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { SuperAgentDb } from '../src/db.ts';
import {
  collectDecryptedApiKeys,
  setCredentialVault,
} from '../src/credentials/credential-store.ts';
import { createCredentialRoutes } from '../src/routes/credentials.ts';
import { boundErrorDetail, redactErrorSecrets } from '../src/error-format.ts';
import { createServerSecretVault } from '../src/security/vault-bootstrap.ts';
import { syncSharedSecretRedactor } from '../src/security/shared-redactor.ts';
import { createCredentialProxy, buildUpstreamUrl } from '../src/security/credential-proxy.ts';
import {
  LLM_PROXY_PREFIX,
  corsOriginResolver,
  createLlmProxyHandler,
  createOriginGuardMiddleware,
  resolveExtraAllowedOrigins,
} from '../src/security/http-wiring.ts';
import {
  isProxyPathEquivalent,
  localProxyBaseUrl,
  parseCustomHeadersRecord,
  toProxyProtocol,
} from '../src/security/proxy-provider.ts';

/** Masked form of `REAL_KEY` — must survive redaction untouched. */
const REAL_KEY = 'oc_sREALKEY0123456789ok1Y';
const REAL_KEY_MASKED = 'oc_s••••ok1Y';
const LEGACY_KEY = 'oc_sLEGACYKEY9876543abcd';
const LEGACY_KEY_MASKED = 'oc_s••••abcd';
const UPSTREAM_BASE = 'https://opencode.ai/zen/go';

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sa-security-wiring-'));
  tempDirs.push(dir);
  return dir;
}

interface RecordedUpstreamRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

const upstreamReceived: RecordedUpstreamRequest[] = [];
const mockUpstream = createServer((req: IncomingMessage, res: ServerResponse) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    upstreamReceived.push({
      method: req.method ?? '',
      url: req.url ?? '',
      headers: req.headers,
      body: Buffer.concat(chunks).toString('utf8'),
    });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
});

let upstreamBaseUrl = '';
let baseUrl = '';
let closeServer: (() => Promise<void>) | null = null;
let db: SuperAgentDb | null = null;
let proxyToken = '';
let mainVault: ReturnType<typeof createServerSecretVault> | null = null;

function buildApp(target: SuperAgentDb, proxy: ReturnType<typeof createCredentialProxy>): Hono {
  const extraAllowedOrigins = resolveExtraAllowedOrigins({ SUPER_AGENT_ALLOWED_ORIGINS: '' });
  const app = new Hono();
  app.use('*', createOriginGuardMiddleware(extraAllowedOrigins));
  app.use('/api/*', cors({ origin: corsOriginResolver(extraAllowedOrigins) }));
  app.route('/api/credentials', createCredentialRoutes({ store: target.getCredentialStore() }));
  const handler = createLlmProxyHandler(proxy);
  app.all(LLM_PROXY_PREFIX, handler);
  app.all(`${LLM_PROXY_PREFIX}/*`, handler);
  return app;
}

before(async () => {
  await new Promise<void>((resolve) => mockUpstream.listen(0, '127.0.0.1', () => resolve()));
  upstreamBaseUrl = `http://127.0.0.1:${(mockUpstream.address() as AddressInfo).port}`;

  const dir = makeTempDir();
  const dbPath = join(dir, 'super-agent.db');
  mainVault = createServerSecretVault({ dbPath, dataDir: dir });
  setCredentialVault(mainVault);
  db = new SuperAgentDb(dbPath);

  const proxy = createCredentialProxy();
  const issued = proxy.issueToken({
    credentialId: 'cred_test',
    protocol: 'anthropic',
    upstreamBaseUrl,
    upstreamApiKey: REAL_KEY,
    customHeaders: { 'x-session': '{{session_id}}' },
    sessionId: 'sess_1',
  });
  proxyToken = issued.token;

  const app = buildApp(db, proxy);
  const server = serve({ fetch: app.fetch, port: 0 });
  await new Promise<void>((resolve) => {
    const address = server.address();
    if (address && typeof address === 'object') {
      baseUrl = `http://127.0.0.1:${address.port}`;
      resolve();
      return;
    }
    server.on('listening', () => {
      baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      resolve();
    });
  });
  closeServer = () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
    });

  // Expose the proxy for the revoke assertion without re-issuing a ticket.
  (globalThis as { __testProxy?: ReturnType<typeof createCredentialProxy> }).__testProxy = proxy;
});

after(async () => {
  setCredentialVault(null);
  syncSharedSecretRedactor([]);
  db?.close();
  if (closeServer) await closeServer();
  await new Promise<void>((resolve) => mockUpstream.close(() => resolve()));
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

/* -------------------------------------------------------------------------
 * 1. 落盘加密 + 对外掩码
 * ---------------------------------------------------------------------- */

test('凭据写入后 SQLite 原始行为 enc:v1: 密文，API 只返回掩码', async () => {
  assert.ok(db);
  const store = db.getCredentialStore();
  const created = store.createCredential({
    name: 'test-test',
    apiKey: REAL_KEY,
    baseUrl: UPSTREAM_BASE,
    endpoints: [{ protocol: 'anthropic', baseUrl: UPSTREAM_BASE, enabled: true }],
  });

  const raw = db
    .getRawDb()
    .prepare('SELECT api_key FROM credentials WHERE id = ?')
    .get(created.id) as { api_key: string };
  assert.ok(raw.api_key.startsWith('enc:v1:'), `原始行应为密文，实际: ${raw.api_key.slice(0, 24)}`);
  assert.ok(!raw.api_key.includes(REAL_KEY), '原始行不得包含明文 Key');
  assert.ok(!raw.api_key.includes('REALKEY'));

  // 运行态读取一律先解密。
  assert.equal(store.getCredentialInternal(created.id)?.apiKey, REAL_KEY);
  assert.equal(store.getCredential(created.id)?.apiKeyMasked, REAL_KEY_MASKED);

  const res = await fetch(`${baseUrl}/api/credentials`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { credentials: Array<{ apiKeyMasked: string }> };
  assert.equal(body.credentials[0]?.apiKeyMasked, REAL_KEY_MASKED);
  assert.ok(!JSON.stringify(body).includes(REAL_KEY), 'HTTP 响应不得出现明文真 Key');

  // 更新同样加密落库。
  store.updateCredential(created.id, { apiKey: `${REAL_KEY}-v2` });
  const rawAfter = db
    .getRawDb()
    .prepare('SELECT api_key FROM credentials WHERE id = ?')
    .get(created.id) as { api_key: string };
  assert.ok(rawAfter.api_key.startsWith('enc:v1:'));
  assert.equal(store.getCredentialInternal(created.id)?.apiKey, `${REAL_KEY}-v2`);
});

test('老明文库重启后自动加密（credentials + 旧 harnesses/models）', () => {
  const dir = makeTempDir();
  const dbPath = join(dir, 'legacy.db');

  // 第一次启动：未接线 vault（等价于历史版本），落库为明文。
  setCredentialVault(null);
  const legacyDb = new SuperAgentDb(dbPath);
  const legacyStore = legacyDb.getCredentialStore();
  const created = legacyStore.createCredential({
    name: 'legacy',
    apiKey: LEGACY_KEY,
    baseUrl: UPSTREAM_BASE,
    endpoints: [{ protocol: 'anthropic', baseUrl: UPSTREAM_BASE, enabled: true }],
  });
  const harness = legacyDb.createHarness({
    adapterId: 'claude-code',
    name: 'legacy engine',
    mode: 'sdk',
    baseUrl: UPSTREAM_BASE,
    apiKey: LEGACY_KEY,
  });
  legacyDb.addCustomModel({
    harnessId: harness.id,
    id: 'legacy-model',
    name: 'legacy-model',
    apiKey: LEGACY_KEY,
    enabled: true,
  });
  const legacyRaw = legacyDb
    .getRawDb()
    .prepare('SELECT api_key FROM credentials WHERE id = ?')
    .get(created.id) as { api_key: string };
  assert.equal(legacyRaw.api_key, LEGACY_KEY, '前置条件：历史库为明文');
  legacyDb.close();

  // 第二次启动：接线 vault → 启动迁移原地加密。
  setCredentialVault(createServerSecretVault({ dbPath, dataDir: dir }));
  const migrated = new SuperAgentDb(dbPath);
  try {
    const rawDb = migrated.getRawDb();
    const credentialRow = rawDb
      .prepare('SELECT api_key FROM credentials WHERE id = ?')
      .get(created.id) as { api_key: string };
    assert.ok(credentialRow.api_key.startsWith('enc:v1:'));
    assert.ok(!credentialRow.api_key.includes(LEGACY_KEY));

    const harnessRow = rawDb
      .prepare('SELECT api_key FROM harnesses WHERE id = ?')
      .get(harness.id) as { api_key: string };
    assert.ok(harnessRow.api_key.startsWith('enc:v1:'));

    const modelRow = rawDb
      .prepare('SELECT api_key FROM models WHERE harness_id = ? AND id = ?')
      .get(harness.id, 'legacy-model') as { api_key: string };
    assert.ok(modelRow.api_key.startsWith('enc:v1:'));

    // 运行态仍然是明文可用，掩码不变。
    const store = migrated.getCredentialStore();
    assert.equal(store.getCredentialInternal(created.id)?.apiKey, LEGACY_KEY);
    assert.equal(store.getCredential(created.id)?.apiKeyMasked, LEGACY_KEY_MASKED);
    const provider = migrated.resolveProviderConfig(harness.id);
    assert.equal(provider.apiKey, LEGACY_KEY);
    assert.equal(
      migrated.listHarnesses().find((h) => h.id === harness.id)?.apiKeyMasked,
      LEGACY_KEY_MASKED,
    );

    // 幂等：再次启动不再改写。
    const before = credentialRow.api_key;
    const again = new SuperAgentDb(dbPath);
    try {
      const row = again
        .getRawDb()
        .prepare('SELECT api_key FROM credentials WHERE id = ?')
        .get(created.id) as { api_key: string };
      assert.equal(row.api_key, before);
    } finally {
      again.close();
    }

    assert.ok(collectDecryptedApiKeys(rawDb).includes(LEGACY_KEY));
  } finally {
    migrated.close();
    // 恢复主库 vault：模块级 vault 是进程级单例，后续用例仍要读主库。
    setCredentialVault(mainVault);
  }
});

/* -------------------------------------------------------------------------
 * 2. Origin / CORS
 * ---------------------------------------------------------------------- */

test('非法 Origin 返回 403；本机回环 Origin 与无 Origin 放行', async () => {
  const evil = await fetch(`${baseUrl}/api/credentials`, {
    headers: { Origin: 'https://evil.com' },
  });
  assert.equal(evil.status, 403);
  const evilBody = (await evil.json()) as { error?: string };
  assert.match(String(evilBody.error ?? ''), /origin/i);
  assert.equal(evil.headers.get('access-control-allow-origin'), null);

  const loopback = await fetch(`${baseUrl}/api/credentials`, {
    headers: { Origin: 'http://127.0.0.1:15173' },
  });
  assert.equal(loopback.status, 200);
  assert.equal(loopback.headers.get('access-control-allow-origin'), 'http://127.0.0.1:15173');

  const noOrigin = await fetch(`${baseUrl}/api/credentials`);
  assert.equal(noOrigin.status, 200);

  const fileOrigin = await fetch(`${baseUrl}/api/credentials`, {
    headers: { Origin: 'file://' },
  });
  assert.equal(fileOrigin.status, 200);

  // 伪造的 userinfo 形式不得绕过。
  const tricked = await fetch(`${baseUrl}/api/credentials`, {
    headers: { Origin: 'http://localhost@evil.com' },
  });
  assert.equal(tricked.status, 403);

  // 白名单扩展（SUPER_AGENT_ALLOWED_ORIGINS）可放行。
  assert.deepEqual(
    resolveExtraAllowedOrigins({ SUPER_AGENT_ALLOWED_ORIGINS: 'https://a.example, https://b.example' }),
    ['https://a.example', 'https://b.example'],
  );
});

/* -------------------------------------------------------------------------
 * 3. 真 Key 脱敏
 * ---------------------------------------------------------------------- */

test('错误消息 / 事件详情中的注册真 Key 脱敏为 [REDACTED]，掩码不受影响', () => {
  syncSharedSecretRedactor([REAL_KEY]);
  const raw = `上游返回 401：invalid x-api-key ${REAL_KEY}（掩码 ${REAL_KEY_MASKED}）`;
  const redacted = redactErrorSecrets(raw);
  assert.ok(!redacted.includes(REAL_KEY), '不得残留明文真 Key');
  assert.ok(redacted.includes('[REDACTED]'));
  assert.ok(redacted.includes(REAL_KEY_MASKED), '已掩码值必须保持原样');

  // session_events error 详情落库路径同样脱敏。
  const detail = boundErrorDetail(`执行异常 (API_ERROR): ${raw}`, 4096);
  assert.ok(!detail.includes(REAL_KEY));
  assert.ok(detail.includes(REAL_KEY_MASKED));
});

/* -------------------------------------------------------------------------
 * 4. 本机短命票据代理
 * ---------------------------------------------------------------------- */

test('/internal/llm-proxy 转发到真实 mock 上游，吊销后立即 401', async () => {
  upstreamReceived.length = 0;
  const ok = await fetch(`${baseUrl}${LLM_PROXY_PREFIX}/v1/messages`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': proxyToken,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({ model: 'claude', messages: [] }),
  });
  assert.equal(ok.status, 200);
  const payload = (await ok.json()) as { ok?: boolean };
  assert.equal(payload.ok, true);

  assert.equal(upstreamReceived.length, 1);
  const forwarded = upstreamReceived[0]!;
  assert.equal(forwarded.method, 'POST');
  assert.equal(forwarded.url, '/v1/messages');
  // 真实 Key 由代理在服务端注入；短命票据绝不外泄。
  assert.equal(forwarded.headers['x-api-key'], REAL_KEY);
  assert.ok(!JSON.stringify(forwarded.headers).includes(proxyToken));
  assert.equal(forwarded.headers['x-session'], 'sess_1');
  assert.equal(forwarded.headers['anthropic-version'], '2023-06-01');
  assert.deepEqual(JSON.parse(forwarded.body), { model: 'claude', messages: [] });

  // 无票据 / 错票据一律 401 且不触碰上游。
  upstreamReceived.length = 0;
  const missing = await fetch(`${baseUrl}${LLM_PROXY_PREFIX}/v1/messages`, { method: 'POST' });
  assert.equal(missing.status, 401);
  assert.equal(upstreamReceived.length, 0);

  // 吊销后立即 401。
  const proxy = (globalThis as { __testProxy?: ReturnType<typeof createCredentialProxy> })
    .__testProxy;
  assert.ok(proxy);
  assert.equal(proxy.revokeToken(proxyToken), true);
  const revoked = await fetch(`${baseUrl}${LLM_PROXY_PREFIX}/v1/messages`, {
    method: 'POST',
    headers: { 'x-api-key': proxyToken },
    body: '{}',
  });
  assert.equal(revoked.status, 401);
  assert.equal(upstreamReceived.length, 0);
});

test('代理路径与三引擎直连逐字节等价', () => {
  // Claude Agent SDK：ANTHROPIC_BASE_URL + `/v1/messages`
  assert.equal(
    buildUpstreamUrl(UPSTREAM_BASE, '/v1/messages', ''),
    'https://opencode.ai/zen/go/v1/messages',
  );
  // Codex：`wire_api = "responses"` → base_url + `/responses`
  assert.equal(
    buildUpstreamUrl(UPSTREAM_BASE, '/responses', ''),
    'https://opencode.ai/zen/go/responses',
  );
  // Pi openai-chat：baseUrl + `/chat/completions`
  assert.equal(
    buildUpstreamUrl(UPSTREAM_BASE, '/chat/completions', ''),
    'https://opencode.ai/zen/go/chat/completions',
  );

  assert.equal(toProxyProtocol('anthropic'), 'anthropic');
  assert.equal(toProxyProtocol('openai-responses'), 'openai-responses');
  assert.equal(toProxyProtocol('openai-chat'), 'openai-chat');
  assert.equal(toProxyProtocol(undefined), null);

  // base 以 /v1 结尾且引擎再追加 /v1/... 时，代理会折叠路径 → 保持直连。
  assert.equal(isProxyPathEquivalent('https://relay.example/v1', 'anthropic'), false);
  assert.equal(isProxyPathEquivalent('https://relay.example/v1', 'openai-chat'), true);
  assert.equal(isProxyPathEquivalent(UPSTREAM_BASE, 'anthropic'), true);

  assert.equal(localProxyBaseUrl(4310), 'http://127.0.0.1:4310/internal/llm-proxy');
  assert.deepEqual(
    parseCustomHeadersRecord('X-A: 1\nX-Session: {{ session_id }}\n\nbad-line'),
    { 'X-A': '1', 'X-Session': '{{session_id}}' },
  );
});
