import {
  isCredentialHttpUrl,
  normalizeCredentialBaseUrl,
  normalizeCustomHeaders,
  type Credential,
  type CredentialCandidate,
  type CredentialProtocol,
} from '@super-agent/protocol';
import { maskApiKey } from './credential-store.js';
import {
  enabledCredentialEndpointProtocols,
  resolveEffectiveModelProtocols,
} from './model-protocols.js';

const DEFAULT_TIMEOUT_MS = 10_000;

export interface CredentialModelInfo {
  id: string;
  name: string;
}

export interface CredentialProbeResult {
  ok: boolean;
  protocol: CredentialProtocol;
  latencyMs: number;
  statusCode?: number;
  error?: string;
}

export interface FetchCredentialModelsParams {
  protocol: CredentialProtocol;
  baseUrl: string;
  apiKey: string;
  customHeaders?: Record<string, string>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface TestCredentialProtocolParams {
  protocol: CredentialProtocol;
  baseUrl: string;
  apiKey: string;
  modelId?: string;
  customHeaders?: Record<string, string>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface ResolveCredentialCandidatesOptions {
  protocol: CredentialProtocol;
  modelId?: string;
  /** Target node id. When set, API credentials with non-empty `nodeIds` must include it. */
  nodeId?: string;
  /**
   * Optional preferred credential id.
   * - If it points to a `kind === 'subscription'` credential, returns `[]`
   *   immediately so subscription auth never leaks into the API failover pool.
   * - If it points to an eligible `kind === 'api'` credential, promotes it to
   *   the front of the returned failover list.
   */
  preferredCredentialId?: string | null;
}

/** Strip any embedded secret before surfacing an error message. */
export function sanitizeCredentialError(message: string, apiKey: string): string {
  const trimmedKey = apiKey.trim();
  let out = message;
  if (trimmedKey) {
    out = out.split(trimmedKey).join(maskApiKey(trimmedKey) || '••••••••');
  }
  out = out.replace(/sk-[A-Za-z0-9_-]{8,}/g, (m) => maskApiKey(m));
  return out.length > 240 ? `${out.slice(0, 240)}…` : out;
}

function friendlyStatusError(status: number): string {
  if (status === 401 || status === 403) {
    return `鉴权失败：API Key 无效或无权限（HTTP ${status}）`;
  }
  if (status === 404) return '接口地址不存在（HTTP 404），请检查 Base URL';
  if (status === 429) return '请求过于频繁（HTTP 429）';
  if (status >= 500) return `服务端异常（HTTP ${status}）`;
  return `请求失败（HTTP ${status}）`;
}

function networkErrorMessage(err: unknown, apiKey: string, timeoutMs: number): string {
  const name = (err as { name?: string })?.name ?? '';
  if (name === 'TimeoutError' || name === 'AbortError') {
    return `请求超时（${timeoutMs}ms）`;
  }
  const raw = err instanceof Error ? err.message : String(err ?? '');
  return `网络请求失败：${sanitizeCredentialError(raw || '未知错误', apiKey)}`;
}

function authHeaders(protocol: CredentialProtocol, apiKey: string): Record<string, string> {
  if (protocol === 'anthropic') {
    return {
      accept: 'application/json',
      'content-type': 'application/json',
      'user-agent': 'OpenAI/JS 4.86.0',
      'x-api-key': apiKey,
      authorization: `Bearer ${apiKey}`,
      'anthropic-version': '2023-06-01',
    };
  }
  return {
    accept: 'application/json',
    'content-type': 'application/json',
    'user-agent': 'OpenAI/JS 4.86.0',
    authorization: `Bearer ${apiKey}`,
  };
}

/** Placeholder session id used to expand `{{session_id}}` during probes. */
function probeSessionId(): string {
  return `sa-probe-${Date.now()}`;
}

/**
 * Merge custom headers into the protocol's base auth headers.
 * Custom values expand `{{session_id}}`; essential auth/JSON headers always win
 * (case-insensitively) so custom headers can never clobber credentials.
 */
export function mergeCredentialRequestHeaders(
  protocol: CredentialProtocol,
  apiKey: string,
  customHeaders?: Record<string, string>,
  sessionId: string = probeSessionId(),
): Record<string, string> {
  const merged = new Map<string, [string, string]>();
  for (const [key, rawValue] of Object.entries(normalizeCustomHeaders(customHeaders ?? {}))) {
    const value = rawValue.replace(/\{\{\s*session_id\s*\}\}/g, sessionId);
    merged.set(key.toLowerCase(), [key, value]);
  }
  for (const [key, value] of Object.entries(authHeaders(protocol, apiKey))) {
    merged.set(key.toLowerCase(), [key, value]);
  }
  const out: Record<string, string> = {};
  for (const [key, value] of merged.values()) out[key] = value;
  return out;
}

/** Candidate URLs for model listing, avoiding a duplicated `/v1`. */
export function buildModelListUrls(protocol: CredentialProtocol, baseUrl: string): string[] {
  const base = normalizeCredentialBaseUrl(protocol, baseUrl);
  if (!base) return [];
  if (protocol === 'anthropic') {
    return [`${base}/v1/models`, `${base}/models`];
  }
  const hasV1 = /\/v1$/i.test(base);
  return hasV1 ? [`${base}/models`] : [`${base}/models`, `${base}/v1/models`];
}

function buildActionUrls(
  protocol: CredentialProtocol,
  baseUrl: string,
  suffix: string,
  preferV1 = false,
): string[] {
  const base = normalizeCredentialBaseUrl(protocol, baseUrl);
  if (!base) return [];
  const hasV1 = /\/v1$/i.test(base);
  if (hasV1) return [`${base}${suffix}`];
  return preferV1
    ? [`${base}/v1${suffix}`, `${base}${suffix}`]
    : [`${base}${suffix}`, `${base}/v1${suffix}`];
}

function parseModelList(json: unknown): CredentialModelInfo[] {
  const root = json as {
    data?: unknown;
    models?: unknown;
  };
  const rawList = Array.isArray(root?.data)
    ? root.data
    : Array.isArray(root?.models)
      ? root.models
      : [];
  const seen = new Set<string>();
  const out: CredentialModelInfo[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as Record<string, unknown>;
    const rawId = String(entry.id ?? entry.name ?? '').trim();
    const id = rawId.replace(/^models\//, '');
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const rawName = String(
      entry.display_name ?? entry.displayName ?? entry.name ?? id,
    ).trim();
    out.push({ id, name: rawName || id });
  }
  return out;
}

async function fetchModelsWithImpl(
  params: FetchCredentialModelsParams,
): Promise<{ statusCode: number; models: CredentialModelInfo[] }> {
  const { protocol, apiKey } = params;
  const fetchImpl = params.fetchImpl ?? fetch;
  const timeoutMs = params.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const urls = buildModelListUrls(protocol, params.baseUrl);
  if (urls.length === 0) {
    throw new Error('Base URL 不能为空');
  }
  const headers = mergeCredentialRequestHeaders(protocol, apiKey, params.customHeaders);
  let lastStatus = 0;
  let lastError = '';
  for (const url of urls) {
    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new Error(networkErrorMessage(err, apiKey, timeoutMs));
    }
    if (res.ok) {
      let json: unknown = null;
      try {
        json = await res.json();
      } catch {
        json = null;
      }
      return { statusCode: res.status, models: parseModelList(json) };
    }
    lastStatus = res.status;
    if (res.status === 404) {
      lastError = friendlyStatusError(res.status);
      continue;
    }
    throw new Error(friendlyStatusError(res.status));
  }
  throw new Error(lastError || friendlyStatusError(lastStatus || 404));
}

/**
 * Fetch models from a credential endpoint.
 * - Anthropic style: `GET {baseUrl}/v1/models` (dedupes trailing `/v1`).
 * - OpenAI style: `GET {baseUrl}/models` (falls back to `/v1/models` on 404).
 */
export async function fetchCredentialModels(
  params: FetchCredentialModelsParams,
): Promise<CredentialModelInfo[]> {
  const apiKey = params.apiKey?.trim() ?? '';
  if (!apiKey) throw new Error('未填写 API Key');
  if (!params.baseUrl?.trim()) throw new Error('Base URL 不能为空');
  if (!isCredentialHttpUrl(params.baseUrl)) {
    throw new Error('Base URL 需为 http(s):// 开头的完整地址');
  }
  try {
    const { models } = await fetchModelsWithImpl({ ...params, apiKey });
    return models;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(sanitizeCredentialError(message, apiKey));
  }
}

/**
 * Lightweight real connectivity/auth probe for one protocol endpoint.
 * Never throws and never leaks the API key in `error`.
 */
export async function testCredentialProtocol(
  params: TestCredentialProtocolParams,
): Promise<CredentialProbeResult> {
  const { protocol } = params;
  const apiKey = params.apiKey?.trim() ?? '';
  const timeoutMs = params.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchImpl = params.fetchImpl ?? fetch;
  const start = Date.now();
  const elapsed = () => Math.max(0, Date.now() - start);
  const fail = (error: string, statusCode?: number): CredentialProbeResult => ({
    ok: false,
    protocol,
    latencyMs: elapsed(),
    ...(statusCode !== undefined ? { statusCode } : {}),
    error: sanitizeCredentialError(error, apiKey),
  });

  if (!params.baseUrl?.trim()) return fail('Base URL 不能为空');
  if (!isCredentialHttpUrl(params.baseUrl)) {
    return fail('Base URL 需为 http(s):// 开头的完整地址');
  }
  if (!apiKey) return fail('未填写 API Key');

  const sessionId = probeSessionId();
  const runGetModels = async (): Promise<CredentialProbeResult> => {
    const urls = buildModelListUrls(protocol, params.baseUrl);
    const headers = mergeCredentialRequestHeaders(protocol, apiKey, params.customHeaders, sessionId);
    let lastError = '接口地址不存在（HTTP 404）';
    let lastStatus = 404;
    for (const url of urls) {
      let res: Response;
      try {
        res = await fetchImpl(url, {
          method: 'GET',
          headers,
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        return fail(networkErrorMessage(err, apiKey, timeoutMs));
      }
      if (res.ok) {
        return { ok: true, protocol, latencyMs: elapsed(), statusCode: res.status };
      }
      lastStatus = res.status;
      lastError = friendlyStatusError(res.status);
      if (res.status === 404) continue;
      return fail(lastError, res.status);
    }
    return fail(lastError, lastStatus);
  };

  const runPost = async (
    suffix: string,
    body: Record<string, unknown>,
    preferV1 = false,
  ): Promise<CredentialProbeResult> => {
    const urls = buildActionUrls(protocol, params.baseUrl, suffix, preferV1);
    const headers = mergeCredentialRequestHeaders(protocol, apiKey, params.customHeaders, sessionId);
    let lastError = '接口地址不存在（HTTP 404）';
    let lastStatus = 404;
    for (const url of urls) {
      let res: Response;
      try {
        res = await fetchImpl(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        return fail(networkErrorMessage(err, apiKey, timeoutMs));
      }
      if (res.ok) {
        return { ok: true, protocol, latencyMs: elapsed(), statusCode: res.status };
      }
      lastStatus = res.status;
      lastError = friendlyStatusError(res.status);
      if (res.status === 404) continue;
      return fail(lastError, res.status);
    }
    return fail(lastError, lastStatus);
  };

  const modelId = params.modelId?.trim() ?? '';

  // Audio has no cheap chat-style probe — verify endpoint + auth via `/models`.
  if (protocol === 'openai-audio' || !modelId) {
    return runGetModels();
  }

  switch (protocol) {
    case 'anthropic':
      return runPost(
        '/messages',
        {
          model: modelId,
          max_tokens: 1,
          messages: [{ role: 'user', content: 'ping' }],
        },
        true,
      );
    case 'openai-chat':
      return runPost('/chat/completions', {
        model: modelId,
        max_tokens: 1,
        messages: [{ role: 'user', content: 'ping' }],
      });
    case 'openai-responses':
      return runPost('/responses', {
        model: modelId,
        input: 'ping',
        max_output_tokens: 16,
      });
    default:
      return runGetModels();
  }
}

/**
 * Resolve ordered failover candidates for a protocol (and optional modelId / nodeId).
 * Strictly filters to enabled `kind === 'api'` credentials so failover never
 * crosses into node-local CLI subscription quotas.
 *
 * When `preferredCredentialId` refers to a `kind === 'subscription'` credential,
 * returns `[]`. When it refers to an eligible `kind === 'api'` credential, that
 * credential is promoted to index 0 followed by remaining same-protocol API
 * candidates in ascending `priority` order.
 */
export function resolveCredentialCandidates(
  credentials: readonly Credential[],
  options: ResolveCredentialCandidatesOptions,
): CredentialCandidate[] {
  const { protocol, modelId, nodeId } = options;
  const preferredId = String(options.preferredCredentialId ?? '').trim();

  if (preferredId) {
    const preferred = credentials.find((cred) => cred.id === preferredId);
    if (preferred && (preferred.kind ?? 'api') === 'subscription') {
      return [];
    }
  }

  const normalizedNodeId = String(nodeId ?? '').trim();
  const candidates: CredentialCandidate[] = [];
  for (const cred of credentials) {
    const kind = cred.kind ?? 'api';
    if (kind !== 'api') continue;
    if (!cred.enabled) continue;
    if (
      normalizedNodeId &&
      Array.isArray(cred.nodeIds) &&
      cred.nodeIds.length > 0 &&
      !cred.nodeIds.includes(normalizedNodeId)
    ) {
      continue;
    }
    const endpoint = cred.endpoints.find(
      (ep) => ep.protocol === protocol && ep.enabled !== false && ep.baseUrl.trim().length > 0,
    );
    if (!endpoint) continue;
    const baseUrl = normalizeCredentialBaseUrl(protocol, endpoint.baseUrl);
    if (!baseUrl) continue;
    if (modelId) {
      const model = cred.models.find((m) => m.id === modelId);
      if (!model || model.enabled === false) continue;
      // Empty `protocols` inherits the credential's enabled upstreams; an
      // explicit list must overlap them (and the requested protocol).
      const effectiveProtocols = resolveEffectiveModelProtocols(
        model.protocols,
        enabledCredentialEndpointProtocols(cred.endpoints),
      );
      if (!effectiveProtocols.includes(protocol)) continue;
    }
    candidates.push({
      credentialId: cred.id,
      credentialName: cred.name,
      protocol,
      baseUrl,
      apiKey: cred.apiKey,
      customHeaders: normalizeCustomHeaders(cred.customHeaders ?? {}),
      priority: cred.priority ?? 0,
      credentialKind: 'api',
    });
  }
  candidates.sort(
    (a, b) =>
      a.priority - b.priority ||
      a.credentialName.localeCompare(b.credentialName) ||
      a.credentialId.localeCompare(b.credentialId),
  );
  if (preferredId) {
    const preferredIndex = candidates.findIndex((item) => item.credentialId === preferredId);
    if (preferredIndex > 0) {
      const [preferred] = candidates.splice(preferredIndex, 1);
      candidates.unshift(preferred);
    }
  }
  return candidates;
}
