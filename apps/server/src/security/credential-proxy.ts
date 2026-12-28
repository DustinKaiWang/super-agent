/**
 * 主控内置「短命 Token LLM 反向代理」。
 *
 * 目标：让本机 Claude Code / Codex / Pi 子进程只拿到
 * `http://127.0.0.1:<port>/internal/llm-proxy/<protocol>` + 短命随机票据 `sa_ephem_*`，
 * 真实上游 apiKey 只驻留在主控进程内存，永不写入子进程环境变量或临时 `auth.json`。
 *
 * 设计边界：
 * - 纯 Node 22（`node:crypto` + 内置 `fetch`），零原生插件、零第三方依赖；
 * - 票据校验失败一律 401 且**不触碰上游**；上游连接异常一律 502 且错误文本脱敏；
 * - 请求 / 响应按流透传（SSE 零缓冲），只剔除 hop-by-hop 头；
 * - 短命票据永远不出主控：转发前剔除 `authorization` / `x-api-key`，再注入真实上游凭据。
 */
import { randomBytes } from 'node:crypto';

/** 短命票据前缀（便于日志与审计识别）。 */
export const EPHEMERAL_TOKEN_PREFIX = 'sa_ephem_';

/** 默认票据有效期：2 小时。 */
export const DEFAULT_TOKEN_TTL_MS = 2 * 60 * 60 * 1000;

/** 票据有效期硬上限（防止调用方传入超长 TTL 把「短命」退化成「长期」）。 */
export const MAX_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

/** 同时存活票据数硬上限（防止内存无界增长）。 */
const DEFAULT_MAX_ACTIVE_TOKENS = 1024;

/** 上游协议：决定注入哪种真实认证头。 */
export type ProxyProtocol = 'anthropic' | 'openai-responses' | 'openai-chat';

/** 签发票据时一次性提交的授权信息；`upstreamApiKey` 只保存在主控内存。 */
export interface EphemeralProxyGrant {
  credentialId: string;
  protocol: ProxyProtocol;
  upstreamBaseUrl: string;
  upstreamApiKey: string;
  /** 额外注入上游的请求头；值中的 `{{session_id}}` 会被 `sessionId` 替换；不允许覆盖认证头。 */
  customHeaders?: Record<string, string>;
  sessionId?: string;
  operatorId?: string;
  /** 票据有效期（毫秒），默认 {@link DEFAULT_TOKEN_TTL_MS}。 */
  ttlMs?: number;
  /** 允许转发到上游的请求次数上限；缺省为不限。显式 0 表示一张都不允许。 */
  maxRequests?: number;
}

/** 签发结果快照（不含 `upstreamApiKey`，可安全写入日志）。 */
export interface IssuedProxyToken {
  token: string;
  protocol: ProxyProtocol;
  credentialId: string;
  sessionId: string | null;
  operatorId: string | null;
  issuedAt: number;
  expiresAt: number;
  ttlMs: number;
  maxRequests: number | null;
  requestCount: number;
}

/** 401 的具体原因（仅用于本机诊断，不回显任何凭据）。 */
export type ProxyAuthFailureReason =
  | 'missing_token'
  | 'unknown_token'
  | 'token_expired'
  | 'quota_exhausted';

export interface CredentialProxyOptions {
  /** 时钟注入，便于单测 TTL。 */
  now?: () => number;
  /** fetch 注入，便于单测；默认使用 Node 22 内置 fetch。 */
  fetchImpl?: typeof fetch;
  defaultTtlMs?: number;
  maxTtlMs?: number;
  defaultMaxRequests?: number;
  maxActiveTokens?: number;
}

export interface CredentialProxy {
  issueToken(grant: EphemeralProxyGrant): IssuedProxyToken;
  revokeToken(token: string): boolean;
  revokeBySession(sessionId: string): number;
  revokeByOperator(operatorId: string): number;
  /** 续期：把该 session 下所有未过期票据的过期时间顺延一个 TTL，返回续期张数。 */
  touchSession(sessionId: string): number;
  getActiveTokenCount(): number;
  pruneExpired(): number;
  /** 供 Hono 路由直接挂载：`c.req.raw` + 去掉路由前缀后的子路径。 */
  handleFetchRequest(request: Request, subPath: string): Promise<Response>;
}

interface TokenRecord {
  token: string;
  grant: EphemeralProxyGrant;
  protocol: ProxyProtocol;
  credentialId: string;
  sessionId: string | null;
  operatorId: string | null;
  issuedAt: number;
  expiresAt: number;
  ttlMs: number;
  maxRequests: number | null;
  requestCount: number;
}

/**
 * 转发前必须剔除的请求头：
 * - hop-by-hop / 由传输层重算的头（host / connection / content-length / transfer-encoding ...）；
 * - 子进程携带的短命票据（`authorization` / `x-api-key`），绝不能泄漏到上游；
 * - `accept-encoding` 交给 undici 自行协商并在响应侧解码，避免客户端拿到未解码字节；
 * - `cookie` 与本机代理无关，不应转发给第三方上游。
 */
const STRIPPED_REQUEST_HEADERS = new Set([
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'authorization',
  'x-api-key',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'upgrade',
  'accept-encoding',
  'cookie',
]);

/** 响应侧剔除：hop-by-hop 头 + 由流式透传后已失效的 `content-length` / `content-encoding`。 */
const STRIPPED_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
  'content-encoding',
]);

/** `customHeaders` 中禁止出现的头：认证头（防覆盖真实凭据）+ 传输层头。 */
const FORBIDDEN_CUSTOM_HEADERS = new Set([
  'authorization',
  'x-api-key',
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'upgrade',
]);

const VALID_PROTOCOLS: ReadonlySet<ProxyProtocol> = new Set<ProxyProtocol>([
  'anthropic',
  'openai-responses',
  'openai-chat',
]);

/** 响应不允许携带 body 的状态码。 */
const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([101, 204, 205, 304]);

const SESSION_ID_PLACEHOLDER = '{{session_id}}';

/** 校验并解析上游 base URL（只允许 http/https；错误信息不含 apiKey）。 */
function parseUpstreamBaseUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new TypeError('upstreamBaseUrl 必须是绝对 http(s) URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new TypeError(`不支持的上游协议：${url.protocol}`);
  }
  return url;
}

/**
 * 纯函数：把上游 base URL、请求子路径与原始 query string 拼成最终上游 URL。
 *
 * - `https://opencode.ai/zen/go` + `/v1/messages` → `https://opencode.ai/zen/go/v1/messages`；
 * - base 路径已以 `/v1` 结尾且子路径以 `/v1` 开头时折叠成一个 `/v1`（避免 `/v1/v1`）；
 * - 保留原始 query string；base 自带 query 时按 base 在前、请求在后的顺序合并；
 * - 子路径通过 `URL.pathname` 赋值拼接，host 不会被子路径篡改。
 */
export function buildUpstreamUrl(upstreamBaseUrl: string, subPath: string, search: string): string {
  const url = parseUpstreamBaseUrl(upstreamBaseUrl);
  const basePath = url.pathname.replace(/\/+$/, '');
  let sub = subPath.startsWith('/') ? subPath : `/${subPath}`;
  if (basePath.endsWith('/v1') && (sub === '/v1' || sub.startsWith('/v1/'))) {
    sub = sub.slice(3) || '/';
  }
  const pathname = `${basePath}${sub === '/' ? '' : sub}`;
  url.pathname = pathname.length > 0 ? pathname : '/';

  const baseSearch = url.search.startsWith('?') ? url.search.slice(1) : url.search;
  const incomingSearch = search.startsWith('?') ? search.slice(1) : search;
  const merged = [baseSearch, incomingSearch].filter((part) => part.length > 0).join('&');
  url.search = merged.length > 0 ? `?${merged}` : '';
  url.hash = '';
  return url.toString();
}

/** 从 `x-api-key` 与 `authorization: Bearer <token>` 两侧提取票据候选（任一或同时携带均可）。 */
function extractTokenCandidates(request: Request): string[] {
  const candidates: string[] = [];
  const apiKey = request.headers.get('x-api-key')?.trim();
  if (apiKey) candidates.push(apiKey);
  const authorization = request.headers.get('authorization')?.trim();
  if (authorization) {
    const match = /^Bearer\s+(\S+)$/i.exec(authorization);
    if (match?.[1]) candidates.push(match[1]);
  }
  return [...new Set(candidates)];
}

/** 子路径是否含 `..` 段（含百分号编码与反斜杠形式）；命中即拒绝，防止越出上游 base 前缀。 */
function hasPathEscape(subPath: string): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(subPath);
  } catch {
    return true;
  }
  return decoded.split(/[\\/]/).some((segment) => segment === '..');
}

function errorResponse(status: number, type: string, message: string): Response {
  return new Response(JSON.stringify({ type: 'error', error: { type, message } }), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

/** 错误文本脱敏：抹掉真实 apiKey 与短命票据，并做长度截断。 */
function sanitizeErrorText(error: unknown, secrets: readonly string[]): string {
  let text: string;
  if (error instanceof Error) {
    const cause = error.cause instanceof Error ? error.cause.message : '';
    text = cause ? `${error.message} (${cause})` : error.message;
  } else {
    text = String(error);
  }
  for (const secret of secrets) {
    if (secret && secret.length >= 4) text = text.split(secret).join('[REDACTED]');
  }
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

function resolveTtlMs(raw: number | undefined, fallback: number, max: number): number {
  const value = raw ?? fallback;
  if (!Number.isFinite(value) || value <= 0) {
    throw new TypeError('ttlMs 必须是正有限数');
  }
  return Math.min(Math.floor(value), max);
}

function resolveMaxRequests(raw: number | undefined, fallback: number | undefined): number | null {
  const value = raw ?? fallback;
  if (value === undefined) return null;
  if (!Number.isInteger(value) || value < 0) {
    throw new TypeError('maxRequests 必须是非负整数');
  }
  return value;
}

function toIssuedToken(record: TokenRecord): IssuedProxyToken {
  return {
    token: record.token,
    protocol: record.protocol,
    credentialId: record.credentialId,
    sessionId: record.sessionId,
    operatorId: record.operatorId,
    issuedAt: record.issuedAt,
    expiresAt: record.expiresAt,
    ttlMs: record.ttlMs,
    maxRequests: record.maxRequests,
    requestCount: record.requestCount,
  };
}

export function createCredentialProxy(options: CredentialProxyOptions = {}): CredentialProxy {
  const now = options.now ?? (() => Date.now());
  const fetchImpl = options.fetchImpl ?? fetch;
  const defaultTtlMs = options.defaultTtlMs ?? DEFAULT_TOKEN_TTL_MS;
  const maxTtlMs = options.maxTtlMs ?? MAX_TOKEN_TTL_MS;
  const maxActiveTokens = options.maxActiveTokens ?? DEFAULT_MAX_ACTIVE_TOKENS;
  const records = new Map<string, TokenRecord>();

  function pruneExpired(): number {
    const current = now();
    let removed = 0;
    for (const [token, record] of records) {
      if (current >= record.expiresAt) {
        records.delete(token);
        removed += 1;
      }
    }
    return removed;
  }

  function issueToken(grant: EphemeralProxyGrant): IssuedProxyToken {
    parseUpstreamBaseUrl(grant.upstreamBaseUrl);
    if (!grant.credentialId) throw new TypeError('credentialId 不能为空');
    if (!grant.upstreamApiKey) throw new TypeError('upstreamApiKey 不能为空');
    if (!VALID_PROTOCOLS.has(grant.protocol)) {
      throw new TypeError(`不支持的协议：${String(grant.protocol)}`);
    }
    const ttlMs = resolveTtlMs(grant.ttlMs, defaultTtlMs, maxTtlMs);
    const maxRequests = resolveMaxRequests(grant.maxRequests, options.defaultMaxRequests);

    if (records.size >= maxActiveTokens) {
      pruneExpired();
      if (records.size >= maxActiveTokens) {
        throw new Error(`活跃短命票据数已达上限（${maxActiveTokens}）`);
      }
    }

    let token = `${EPHEMERAL_TOKEN_PREFIX}${randomBytes(24).toString('base64url')}`;
    while (records.has(token)) {
      token = `${EPHEMERAL_TOKEN_PREFIX}${randomBytes(24).toString('base64url')}`;
    }

    const issuedAt = now();
    const record: TokenRecord = {
      token,
      grant: {
        ...grant,
        customHeaders: grant.customHeaders ? { ...grant.customHeaders } : undefined,
      },
      protocol: grant.protocol,
      credentialId: grant.credentialId,
      sessionId: grant.sessionId ?? null,
      operatorId: grant.operatorId ?? null,
      issuedAt,
      expiresAt: issuedAt + ttlMs,
      ttlMs,
      maxRequests,
      requestCount: 0,
    };
    records.set(token, record);
    return toIssuedToken(record);
  }

  function revokeToken(token: string): boolean {
    return records.delete(token);
  }

  function revokeWhere(predicate: (record: TokenRecord) => boolean): number {
    let revoked = 0;
    for (const [token, record] of records) {
      if (predicate(record)) {
        records.delete(token);
        revoked += 1;
      }
    }
    return revoked;
  }

  function revokeBySession(sessionId: string): number {
    return revokeWhere((record) => record.sessionId === sessionId);
  }

  function revokeByOperator(operatorId: string): number {
    return revokeWhere((record) => record.operatorId === operatorId);
  }

  function touchSession(sessionId: string): number {
    const current = now();
    let touched = 0;
    for (const record of records.values()) {
      if (record.sessionId !== sessionId || current >= record.expiresAt) continue;
      record.expiresAt = current + record.ttlMs;
      touched += 1;
    }
    return touched;
  }

  function getActiveTokenCount(): number {
    const current = now();
    let active = 0;
    for (const record of records.values()) {
      if (current < record.expiresAt) active += 1;
    }
    return active;
  }

  function authenticate(
    candidates: readonly string[],
    current: number,
  ): { record: TokenRecord; reason?: undefined } | { record?: undefined; reason: ProxyAuthFailureReason } {
    let reason: ProxyAuthFailureReason = 'unknown_token';
    for (const candidate of candidates) {
      const record = records.get(candidate);
      if (!record) continue;
      if (current >= record.expiresAt) {
        reason = 'token_expired';
        continue;
      }
      if (record.maxRequests !== null && record.requestCount >= record.maxRequests) {
        reason = 'quota_exhausted';
        continue;
      }
      return { record };
    }
    return { reason };
  }

  async function handleFetchRequest(request: Request, subPath: string): Promise<Response> {
    const current = now();
    const candidates = extractTokenCandidates(request);
    if (candidates.length === 0) {
      return errorResponse(401, 'proxy_unauthorized', '缺少短命代理票据（missing_token）');
    }
    const auth = authenticate(candidates, current);
    if (!auth.record) {
      return errorResponse(401, 'proxy_unauthorized', `短命代理票据无效（${auth.reason}）`);
    }
    if (hasPathEscape(subPath)) {
      return errorResponse(400, 'proxy_bad_request', '子路径不允许包含 .. 段');
    }

    const record = auth.record;
    const grant = record.grant;

    let upstreamUrl: string;
    try {
      upstreamUrl = buildUpstreamUrl(grant.upstreamBaseUrl, subPath, new URL(request.url).search);
    } catch (error) {
      return errorResponse(
        502,
        'proxy_upstream_unreachable',
        `上游地址不可用：${sanitizeErrorText(error, [grant.upstreamApiKey, record.token])}`,
      );
    }

    const headers = new Headers();
    for (const [name, value] of request.headers) {
      if (STRIPPED_REQUEST_HEADERS.has(name.toLowerCase())) continue;
      headers.append(name, value);
    }
    for (const [rawName, rawValue] of Object.entries(grant.customHeaders ?? {})) {
      const name = rawName.trim().toLowerCase();
      if (!name || FORBIDDEN_CUSTOM_HEADERS.has(name)) continue;
      const value = rawValue.includes(SESSION_ID_PLACEHOLDER)
        ? rawValue.split(SESSION_ID_PLACEHOLDER).join(grant.sessionId ?? '')
        : rawValue;
      try {
        headers.set(name, value);
      } catch {
        // 非法头名 / 头值不应让整条请求 500：跳过该条自定义头。
      }
    }
    // 真实凭据最后注入，确保 customHeaders 无法覆盖。
    if (record.protocol === 'anthropic') {
      headers.delete('authorization');
      headers.set('x-api-key', grant.upstreamApiKey);
    } else {
      headers.delete('x-api-key');
      headers.set('authorization', `Bearer ${grant.upstreamApiKey}`);
    }

    const method = request.method.toUpperCase();
    const hasBody = method !== 'GET' && method !== 'HEAD' && request.body !== null;
    const init: RequestInit & { duplex?: 'half' } = {
      method,
      headers,
      // 不跟随重定向：避免真实凭据被 30x 带到第三方 host。
      redirect: 'manual',
      signal: request.signal,
    };
    if (hasBody) {
      init.body = request.body;
      init.duplex = 'half';
    }

    let upstream: Response;
    try {
      upstream = await fetchImpl(upstreamUrl, init);
    } catch (error) {
      return errorResponse(
        502,
        'proxy_upstream_unreachable',
        `上游请求失败：${sanitizeErrorText(error, [grant.upstreamApiKey, record.token])}`,
      );
    }

    record.requestCount += 1;

    const responseHeaders = new Headers();
    for (const [name, value] of upstream.headers) {
      if (STRIPPED_RESPONSE_HEADERS.has(name.toLowerCase())) continue;
      responseHeaders.append(name, value);
    }
    const setCookies =
      typeof upstream.headers.getSetCookie === 'function' ? upstream.headers.getSetCookie() : [];
    if (setCookies.length > 0) {
      responseHeaders.delete('set-cookie');
      for (const cookie of setCookies) responseHeaders.append('set-cookie', cookie);
    }

    let body: ReadableStream<Uint8Array> | null = upstream.body;
    if (NULL_BODY_STATUSES.has(upstream.status)) {
      // 这些状态码不允许携带 body：主动释放上游流，避免连接悬挂。
      void upstream.body?.cancel().catch(() => undefined);
      body = null;
    }

    try {
      return new Response(body, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers: responseHeaders,
      });
    } catch (error) {
      void body?.cancel().catch(() => undefined);
      return errorResponse(
        502,
        'proxy_upstream_unreachable',
        `上游响应不可转发：${sanitizeErrorText(error, [grant.upstreamApiKey, record.token])}`,
      );
    }
  }

  return {
    issueToken,
    revokeToken,
    revokeBySession,
    revokeByOperator,
    touchSession,
    getActiveTokenCount,
    pruneExpired,
    handleFetchRequest,
  };
}
