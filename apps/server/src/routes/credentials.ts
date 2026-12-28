import { Hono, type Context } from 'hono';
import { z } from 'zod';
import {
  CreateSubscriptionCredentialRequestSchema,
  CredentialAdapterIdSchema,
  CredentialKindSchema,
  CredentialModelPricingSchema,
  CredentialModelSchema,
  CredentialProtocolSchema,
  CredentialSubscriptionSchema,
  isCredentialHttpUrl,
  normalizeCredentialBaseUrl,
  normalizeCustomHeaders,
  type CredentialEndpoint,
  type CredentialModel,
  type CredentialProtocol,
} from '@super-agent/protocol';
import type { CredentialStore } from '../credentials/credential-store.js';
import {
  fetchCredentialModels,
  sanitizeCredentialError,
  testCredentialProtocol,
  type CredentialModelInfo,
  type CredentialProbeResult,
} from '../credentials/credential-probe.js';

export interface SubscriptionModelDiscoveryResult {
  ok: boolean;
  models: CredentialModelInfo[];
  error: string | null;
}

export interface CredentialRouteDeps {
  store: CredentialStore;
  /** Injectable fetch used by probe / fetch-models (tests swap a fake). */
  fetchImpl?: typeof fetch;
  /**
   * Optional CLI probe callback used to refresh available models for a
   * node-scoped subscription credential (`antigravity` / `codex` / `claude-code`).
   */
  discoverSubscriptionModels?: (input: {
    adapterId: string;
    nodeId: string;
    cliPath?: string;
  }) => Promise<SubscriptionModelDiscoveryResult>;
  /**
   * Invoked after any mutation that can change which models an SDK engine may
   * dispatch (create / update / reorder / delete / saved model fetch), so the
   * host can re-broadcast `harnesses.updated`.
   */
  onCredentialsChanged?: () => void;
}

export const HttpUrlSchema = z
  .string()
  .trim()
  .min(1, 'Base URL 不能为空')
  .refine(
    (value) => isCredentialHttpUrl(value),
    'Base URL 必须是合法的 http:// 或 https:// 地址',
  );

const OptionalHttpUrlSchema = z
  .string()
  .trim()
  .refine(
    (value) => value === '' || isCredentialHttpUrl(value),
    'Base URL 必须是合法的 http:// 或 https:// 地址',
  );

const CredentialEndpointInputSchema = z.object({
  protocol: CredentialProtocolSchema,
  baseUrl: HttpUrlSchema,
  enabled: z.boolean().optional(),
});

const CredentialEndpointWithOptionalUrlSchema = z.object({
  protocol: CredentialProtocolSchema,
  baseUrl: OptionalHttpUrlSchema.optional().default(''),
  enabled: z.boolean().optional(),
});

const CustomHeadersInputSchema = z.record(z.string(), z.string());

const CredentialModelInputSchema = CredentialModelSchema.extend({
  pricing: CredentialModelPricingSchema.nullable().optional(),
});

const CreateCredentialBodySchema = z.object({
  name: z.string().trim().min(1, '凭据名称不能为空'),
  kind: CredentialKindSchema.optional().default('api'),
  apiKey: z.string().optional().default(''),
  baseUrl: OptionalHttpUrlSchema.optional().default(''),
  endpoints: z.array(CredentialEndpointWithOptionalUrlSchema).optional().default([]),
  models: z.array(CredentialModelInputSchema).optional().default([]),
  customHeaders: CustomHeadersInputSchema.optional(),
  priority: z.number().int().optional(),
  enabled: z.boolean().optional(),
  fixAnthropicUsage: z.boolean().optional(),
  enabledAdapters: z.array(CredentialAdapterIdSchema).nullable().optional(),
  nodeIds: z.array(z.string().trim().min(1)).optional(),
  subscription: CredentialSubscriptionSchema.nullable().optional(),
});

const UpdateCredentialBodySchema = z.object({
  name: z.string().trim().min(1).optional(),
  kind: CredentialKindSchema.optional(),
  apiKey: z.string().optional(),
  baseUrl: OptionalHttpUrlSchema.optional(),
  endpoints: z.array(CredentialEndpointWithOptionalUrlSchema).optional(),
  models: z.array(CredentialModelInputSchema).optional(),
  customHeaders: CustomHeadersInputSchema.optional(),
  priority: z.number().int().optional(),
  enabled: z.boolean().optional(),
  fixAnthropicUsage: z.boolean().optional(),
  enabledAdapters: z.array(CredentialAdapterIdSchema).nullable().optional(),
  nodeIds: z.array(z.string().trim().min(1)).optional(),
  subscription: CredentialSubscriptionSchema.nullable().optional(),
});

const ReorderBodySchema = z.object({
  orderedIds: z.array(z.string()).default([]),
});

const ProbeBodySchema = z.object({
  protocol: CredentialProtocolSchema,
  baseUrl: HttpUrlSchema,
  apiKey: z.string().optional().default(''),
  modelId: z.string().optional(),
  credentialId: z.string().optional(),
  customHeaders: CustomHeadersInputSchema.optional(),
});

/**
 * `protocol` may be omitted or `'auto'` on the model-pull routes: every enabled
 * upstream endpoint of the credential is then queried in parallel and the
 * results are merged by model id.
 */
const AutoOrProtocolSchema = z.union([CredentialProtocolSchema, z.literal('auto')]);
type FetchModelsProtocol = z.infer<typeof AutoOrProtocolSchema>;
const isAutoProtocol = (protocol: FetchModelsProtocol | undefined): protocol is undefined | 'auto' =>
  protocol === undefined || protocol === 'auto';

/**
 * Protocols probed against a draft Base URL when no saved credential is given:
 * `anthropic` and OpenAI cover both model-list shapes (`openai-responses` shares
 * the OpenAI one).
 */
const DRAFT_AUTO_PROTOCOLS: readonly CredentialProtocol[] = ['anthropic', 'openai-chat'];

const FetchModelsBodySchema = z.object({
  protocol: AutoOrProtocolSchema.optional(),
  baseUrl: HttpUrlSchema.optional(),
  apiKey: z.string().optional().default(''),
  credentialId: z.string().optional(),
  customHeaders: CustomHeadersInputSchema.optional(),
});

const SavedTestBodySchema = z.object({
  protocol: CredentialProtocolSchema.optional(),
  /** Draft endpoint Base URL while editing a saved credential (never persisted). */
  baseUrl: HttpUrlSchema.optional(),
  modelId: z.string().optional(),
  customHeaders: CustomHeadersInputSchema.optional(),
});

const SavedFetchModelsBodySchema = z.object({
  protocol: AutoOrProtocolSchema.optional(),
  save: z.boolean().optional(),
  customHeaders: CustomHeadersInputSchema.optional(),
});

const DiscoverSubscriptionModelsBodySchema = z.object({
  adapterId: CredentialAdapterIdSchema,
  nodeId: z.string().trim().min(1, '节点 ID 不能为空'),
  credentialId: z.string().trim().optional(),
  cliPath: z.string().trim().optional(),
});

const RefreshSubscriptionModelsBodySchema = z.object({
  save: z.boolean().optional(),
  cliPath: z.string().trim().optional(),
});

type ParseResult<T> = { ok: true; data: T } | { ok: false; error: string };

function parseWithSchema<S extends z.ZodTypeAny>(
  schema: S,
  raw: unknown,
): ParseResult<z.infer<S>> {
  const parsed = schema.safeParse(raw);
  if (parsed.success) return { ok: true, data: parsed.data };
  const issue = parsed.error.issues[0];
  if (!issue) return { ok: false, error: '请求参数无效' };
  const where = issue.path.length > 0 ? issue.path.join('.') : '';
  return { ok: false, error: where ? `${where}: ${issue.message}` : issue.message };
}

async function readBody(c: { req: { json: () => Promise<unknown> } }): Promise<ParseResult<unknown>> {
  try {
    return { ok: true, data: await c.req.json() };
  } catch {
    return { ok: false, error: '请求体必须是合法 JSON' };
  }
}

async function readOptionalBody(c: { req: { json: () => Promise<unknown> } }): Promise<unknown> {
  try {
    const body = await c.req.json();
    return body ?? {};
  } catch {
    return {};
  }
}

function endpointsToPassThrough(
  endpoints: Array<{ protocol: CredentialProtocol; baseUrl?: string; enabled?: boolean }>,
): Array<Partial<CredentialEndpoint> & { protocol: CredentialProtocol; baseUrl: string }> {
  return endpoints.map((ep) => {
    const raw = (ep.baseUrl ?? '').trim();
    return {
      protocol: ep.protocol,
      baseUrl: raw ? normalizeCredentialBaseUrl(ep.protocol, raw) || raw : '',
      ...(ep.enabled !== undefined ? { enabled: ep.enabled } : {}),
    };
  });
}

/**
 * Merge freshly pulled models into the saved list.
 *
 * `protocol` is the single endpoint that was queried; `null` means an
 * auto-aggregated pull, where newly discovered models are stored with
 * `protocols: []` so they follow the credential's enabled upstreams. Existing
 * entries always keep their metadata and explicit protocol overrides.
 */
function buildMergedModels(
  existing: CredentialModel[],
  fetched: CredentialModelInfo[],
  protocol: CredentialProtocol | null,
): CredentialModel[] {
  const next: CredentialModel[] = existing.map((m) => ({
    ...m,
    protocols: [...m.protocols],
  }));
  const byId = new Map(next.map((m) => [m.id, m]));
  for (const info of fetched) {
    const current = byId.get(info.id);
    if (current) {
      if (protocol && !current.protocols.includes(protocol)) current.protocols.push(protocol);
      continue;
    }
    const added: CredentialModel = {
      id: info.id,
      name: info.name || info.id,
      protocols: protocol ? [protocol] : [],
      defaultPerm: 'workspace-auto',
      enabled: true,
    };
    next.push(added);
    byId.set(added.id, added);
  }
  return next;
}

interface FetchModelsTarget {
  protocol: CredentialProtocol;
  baseUrl: string;
  apiKey: string;
}

interface AggregatedModels {
  models: CredentialModelInfo[];
  warnings: string[];
  failures: Array<{ protocol: CredentialProtocol; error: string }>;
}

/**
 * Pull models from every target in parallel and merge by model id (first
 * occurrence wins, target order is stable). A failing endpoint is degraded to a
 * warning instead of failing the whole pull, so one broken upstream never hides
 * the models the others returned.
 */
async function fetchModelsFromTargets(
  deps: CredentialRouteDeps,
  targets: readonly FetchModelsTarget[],
  customHeaders?: Record<string, string>,
): Promise<AggregatedModels> {
  const settled = await Promise.allSettled(
    targets.map((target) =>
      fetchCredentialModels({
        protocol: target.protocol,
        baseUrl: target.baseUrl,
        apiKey: target.apiKey,
        customHeaders,
        fetchImpl: deps.fetchImpl,
      }),
    ),
  );
  const models: CredentialModelInfo[] = [];
  const seen = new Set<string>();
  const warnings: string[] = [];
  const failures: Array<{ protocol: CredentialProtocol; error: string }> = [];
  settled.forEach((result, index) => {
    const target = targets[index];
    if (result.status === 'rejected') {
      const raw = result.reason instanceof Error ? result.reason.message : String(result.reason);
      const error = sanitizeCredentialError(raw, target.apiKey);
      failures.push({ protocol: target.protocol, error });
      warnings.push(`${target.protocol} 端点拉取失败：${error}`);
      return;
    }
    for (const info of result.value) {
      if (seen.has(info.id)) continue;
      seen.add(info.id);
      models.push(info);
    }
  });
  return { models, warnings, failures };
}

function aggregationErrorMessage(failures: AggregatedModels['failures']): string {
  const detail = failures.map((f) => `${f.protocol}（${f.error}）`).join('；');
  return `所有协议端点拉取模型均失败：${detail}`;
}

/**
 * Incrementally merge newly discovered subscription CLI models into the saved
 * list. Existing entries ALWAYS keep their `enabled` toggle and metadata; new
 * entries are appended disabled (`enabled: false`) so refreshing never
 * unexpectedly pollutes the dispatch pool.
 */
export function mergeSubscriptionModels(
  existing: CredentialModel[],
  fetched: CredentialModelInfo[],
): { models: CredentialModel[]; added: number } {
  const next: CredentialModel[] = existing.map((m) => ({
    ...m,
    protocols: [...m.protocols],
  }));
  const seen = new Set(next.map((m) => m.id));
  let added = 0;
  for (const info of fetched) {
    const id = info.id?.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    next.push({
      id,
      name: info.name?.trim() || id,
      protocols: [],
      defaultPerm: 'workspace-auto',
      enabled: false,
    });
    added += 1;
  }
  return { models: next, added };
}

async function runProbe(
  deps: CredentialRouteDeps,
  params: {
    protocol: CredentialProtocol;
    baseUrl: string;
    apiKey: string;
    modelId?: string;
    customHeaders?: Record<string, string>;
  },
): Promise<CredentialProbeResult> {
  try {
    return await testCredentialProtocol({
      ...params,
      fetchImpl: deps.fetchImpl,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      protocol: params.protocol,
      latencyMs: 0,
      error: sanitizeCredentialError(message, params.apiKey),
    };
  }
}

/**
 * Body headers win (unsaved form edits); otherwise fall back to the saved
 * credential's headers when a credential id is supplied.
 */
function resolveUnsavedCustomHeaders(
  deps: CredentialRouteDeps,
  bodyHeaders: Record<string, string> | undefined,
  credentialId?: string,
): Record<string, string> | undefined {
  if (bodyHeaders !== undefined) return normalizeCustomHeaders(bodyHeaders);
  const id = credentialId?.trim();
  if (!id) return undefined;
  const credential = deps.store.getCredentialInternal(id);
  if (!credential) return undefined;
  const headers = normalizeCustomHeaders(credential.customHeaders);
  return Object.keys(headers).length > 0 ? headers : undefined;
}

/**
 * Unified credential center REST routes. Mount at `/api/credentials`.
 * Plaintext API keys never leave the server: only masked public views are
 * returned, and all probe/fetch error strings are sanitized.
 */
export function createCredentialRoutes(deps: CredentialRouteDeps): Hono {
  const app = new Hono();
  const notifyChanged = (): void => {
    deps.onCredentialsChanged?.();
  };

  app.get('/', (c) => {
    return c.json({ credentials: deps.store.listCredentialsWithNodeStatuses() });
  });

  // Static paths MUST be registered before `/:id` so they are never captured
  // as a credential id.
  app.get('/node-capabilities', (c) => {
    return c.json({ nodes: deps.store.listNodeCapabilities() });
  });

  app.post('/subscriptions/discover-models', async (c) => {
    const raw = await readBody(c);
    if (!raw.ok) return c.json({ error: raw.error }, 400);
    const parsed = parseWithSchema(DiscoverSubscriptionModelsBodySchema, raw.data);
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    const body = parsed.data;
    if (!deps.discoverSubscriptionModels) {
      return c.json({
        ok: false,
        models: [],
        added: 0,
        error: '当前引擎暂不支持自动发现模型列表，仍可手动输入添加',
      });
    }
    const discovery = await deps.discoverSubscriptionModels({
      adapterId: body.adapterId,
      nodeId: body.nodeId,
      ...(body.cliPath ? { cliPath: body.cliPath } : {}),
    });
    if (!discovery.ok) {
      return c.json({
        ok: false,
        models: [],
        added: 0,
        error: discovery.error || '节点离线或暂不支持自动探测模型列表，仍可手动输入添加',
      });
    }
    const existing = body.credentialId
      ? (deps.store.getCredentialInternal(body.credentialId)?.models ?? [])
      : [];
    const merged = mergeSubscriptionModels(existing, discovery.models);
    return c.json({
      ok: true,
      models: discovery.models,
      mergedModels: merged.models,
      added: merged.added,
      error: null,
    });
  });

  app.post('/subscriptions', async (c) => {
    const raw = await readBody(c);
    if (!raw.ok) return c.json({ error: raw.error }, 400);
    const parsed = parseWithSchema(CreateSubscriptionCredentialRequestSchema, raw.data);
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    const body = parsed.data;
    const nodeCaps = deps.store.listNodeCapabilities();
    const matchedNode = nodeCaps.find((n) => n.nodeId === body.nodeId);
    const isOffline =
      !matchedNode || matchedNode.status === 'offline' || matchedNode.status === 'disabled';
    const cliReady = matchedNode?.cliReady?.[body.adapterId];
    const authStatus = isOffline
      ? 'offline'
      : cliReady === true
        ? 'ready'
        : cliReady === false
          ? 'missing'
          : 'unknown';
    const created = deps.store.createCredential({
      name: body.name,
      kind: 'subscription',
      apiKey: '',
      baseUrl: '',
      endpoints: [],
      models: body.models ?? [],
      enabled: body.enabled ?? true,
      nodeIds: [body.nodeId],
      subscription: {
        adapterId: body.adapterId,
        nodeId: body.nodeId,
        nodeName: body.nodeName ?? matchedNode?.nodeName ?? body.nodeId,
        authStatus,
        cliVersion: null,
        detectedAt: new Date().toISOString(),
      },
    });
    notifyChanged();
    const credential = deps.store.getCredentialWithNodeStatuses(created.id) ?? created;
    return c.json({ credential }, 201);
  });

  app.post('/', async (c) => {
    const raw = await readBody(c);
    if (!raw.ok) return c.json({ error: raw.error }, 400);
    const parsed = parseWithSchema(CreateCredentialBodySchema, raw.data);
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    const body = parsed.data;
    if (body.kind === 'subscription' && !body.subscription) {
      return c.json({ error: 'subscription 凭据必须提供 subscription 对象' }, 400);
    }
    if (body.kind !== 'subscription') {
      const hasMissingUrl = body.endpoints.some(
        (ep) => !ep.baseUrl.trim() && !body.baseUrl.trim(),
      );
      if (hasMissingUrl) {
        return c.json({ error: 'Base URL 不能为空（请填写顶层 baseUrl 或对应协议端点 baseUrl）' }, 400);
      }
    }
    const created = deps.store.createCredential({
      name: body.name,
      kind: body.kind,
      apiKey: body.apiKey,
      baseUrl: body.baseUrl,
      endpoints: endpointsToPassThrough(body.endpoints),
      models: body.models,
      customHeaders: body.customHeaders ?? {},
      priority: body.priority,
      enabled: body.enabled,
      fixAnthropicUsage: body.fixAnthropicUsage,
      enabledAdapters: body.enabledAdapters,
      nodeIds: body.nodeIds,
      subscription: body.subscription,
    });
    notifyChanged();
    const credential = deps.store.getCredentialWithNodeStatuses(created.id) ?? created;
    return c.json({ credential }, 201);
  });
  app.put('/reorder', async (c) => {
    const raw = await readBody(c);
    if (!raw.ok) return c.json({ error: raw.error }, 400);
    const parsed = parseWithSchema(ReorderBodySchema, raw.data);
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    const credentials = deps.store.reorderCredentials(parsed.data.orderedIds);
    notifyChanged();
    return c.json({ credentials });
  });

  const probeHandler = async (c: Context) => {
    const raw = await readBody(c);
    if (!raw.ok) return c.json({ error: raw.error }, 400);
    const parsed = parseWithSchema(ProbeBodySchema, raw.data);
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    const body = parsed.data;
    const result = await runProbe(deps, {
      protocol: body.protocol,
      baseUrl: body.baseUrl,
      apiKey: body.apiKey,
      modelId: body.modelId,
      customHeaders: resolveUnsavedCustomHeaders(deps, body.customHeaders, body.credentialId),
    });
    return c.json(result);
  };
  app.post('/probe', probeHandler);

  const fetchModelsHandler = async (c: Context) => {
    const raw = await readBody(c);
    if (!raw.ok) return c.json({ error: raw.error }, 400);
    const parsed = parseWithSchema(FetchModelsBodySchema, raw.data);
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    const body = parsed.data;
    const customHeaders = resolveUnsavedCustomHeaders(deps, body.customHeaders, body.credentialId);

    if (!isAutoProtocol(body.protocol)) {
      if (!body.baseUrl) return c.json({ error: 'baseUrl: Base URL 不能为空' }, 400);
      try {
        const models = await fetchCredentialModels({
          protocol: body.protocol,
          baseUrl: body.baseUrl,
          apiKey: body.apiKey,
          customHeaders,
          fetchImpl: deps.fetchImpl,
        });
        return c.json({ models });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return c.json({ error: sanitizeCredentialError(message, body.apiKey) }, 400);
      }
    }

    // Auto: aggregate every enabled upstream of the saved credential. Without a
    // credentialId there is no endpoint inventory, so both model-list shapes are
    // probed against the draft Base URL instead.
    const credentialId = body.credentialId?.trim() ?? '';
    const credential = credentialId ? deps.store.getCredentialInternal(credentialId) : undefined;
    if (credentialId && !credential) return c.json({ error: '凭据不存在' }, 404);
    let targets: FetchModelsTarget[];
    if (credential) {
      const apiKey = body.apiKey.trim() || credential.apiKey;
      targets = credential.endpoints
        .filter((ep) => ep.enabled !== false && ep.baseUrl.trim() !== '')
        .map((ep) => ({ protocol: ep.protocol, baseUrl: ep.baseUrl.trim(), apiKey }));
    } else {
      if (!body.baseUrl) {
        return c.json(
          { error: '自动聚合拉取需要提供 credentialId（按凭据已启用端点聚合），或显式指定 protocol 与 baseUrl' },
          400,
        );
      }
      targets = DRAFT_AUTO_PROTOCOLS.map((protocol) => ({
        protocol,
        baseUrl: body.baseUrl as string,
        apiKey: body.apiKey,
      }));
    }
    if (targets.length === 0) {
      return c.json({ error: '该凭据尚未配置可用的协议端点（需启用并填写 Base URL）' }, 400);
    }
    const aggregated = await fetchModelsFromTargets(deps, targets, customHeaders);
    if (aggregated.failures.length === targets.length) {
      return c.json(
        { error: aggregationErrorMessage(aggregated.failures), failures: aggregated.failures },
        400,
      );
    }
    return c.json({
      models: aggregated.models,
      warnings: aggregated.warnings,
      failures: aggregated.failures,
    });
  };
  app.post('/fetch-models', fetchModelsHandler);
  app.post('/models', fetchModelsHandler);

  app.put('/:id', async (c) => {
    const id = c.req.param('id') ?? '';
    const existing = deps.store.getCredentialInternal(id);
    if (!existing) return c.json({ error: '凭据不存在' }, 404);
    const raw = await readBody(c);
    if (!raw.ok) return c.json({ error: raw.error }, 400);
    const parsed = parseWithSchema(UpdateCredentialBodySchema, raw.data);
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    const body = parsed.data;
    const updated = deps.store.updateCredential(id, {
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.kind !== undefined ? { kind: body.kind } : {}),
      ...(body.apiKey !== undefined ? { apiKey: body.apiKey } : {}),
      ...(body.baseUrl !== undefined ? { baseUrl: body.baseUrl } : {}),
      ...(body.endpoints !== undefined
        ? { endpoints: endpointsToPassThrough(body.endpoints) }
        : {}),
      ...(body.models !== undefined ? { models: body.models } : {}),
      ...(body.customHeaders !== undefined ? { customHeaders: body.customHeaders } : {}),
      ...(body.priority !== undefined ? { priority: body.priority } : {}),
      ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
      ...(body.fixAnthropicUsage !== undefined
        ? { fixAnthropicUsage: body.fixAnthropicUsage }
        : {}),
      ...(body.enabledAdapters !== undefined
        ? { enabledAdapters: body.enabledAdapters }
        : {}),
      ...(body.nodeIds !== undefined ? { nodeIds: body.nodeIds } : {}),
      ...(body.subscription !== undefined ? { subscription: body.subscription } : {}),
    });
    if (!updated) return c.json({ error: '凭据不存在' }, 404);
    notifyChanged();
    const credential = deps.store.getCredentialWithNodeStatuses(id) ?? updated;
    return c.json({ credential });
  });

  app.delete('/:id/nodes/:nodeId', (c) => {
    const id = c.req.param('id') ?? '';
    const nodeId = c.req.param('nodeId') ?? '';
    const existing = deps.store.getCredentialInternal(id);
    if (!existing) return c.json({ error: '凭据不存在' }, 404);
    if (existing.kind === 'subscription') {
      return c.json({ error: '订阅凭据不支持解绑节点，请直接删除该订阅凭据' }, 400);
    }
    const credential = deps.store.removeNodeFromCredential(id, nodeId);
    if (!credential) return c.json({ error: '凭据不存在' }, 404);
    notifyChanged();
    return c.json({ credential });
  });

  app.delete('/:id', (c) => {
    const removed = deps.store.deleteCredential(c.req.param('id'));
    if (!removed) return c.json({ error: '凭据不存在' }, 404);
    notifyChanged();
    return c.json({ ok: true });
  });

  const savedTestHandler = async (c: Context) => {
    const id = c.req.param('id') ?? '';
    const credential = deps.store.getCredentialInternal(id);
    if (!credential) return c.json({ error: '凭据不存在' }, 404);
    const raw = await readOptionalBody(c);
    const parsed = parseWithSchema(SavedTestBodySchema, raw);
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    const { protocol, baseUrl, modelId, customHeaders: bodyHeaders } = parsed.data;
    const customHeaders =
      bodyHeaders !== undefined
        ? normalizeCustomHeaders(bodyHeaders)
        : normalizeCustomHeaders(credential.customHeaders);

    // Draft-override test: probe the unsaved form state (new protocol / edited
    // Base URL / headers / model) using the stored API key. Read-only: the
    // credential record (endpoints, lastTestOk/error, timestamps) is untouched.
    if (baseUrl !== undefined) {
      if (!protocol) {
        return c.json({ error: '使用草稿 Base URL 测试时必须指定协议' }, 400);
      }
      const result = await runProbe(deps, {
        protocol,
        baseUrl,
        apiKey: credential.apiKey,
        modelId,
        customHeaders,
      });
      return c.json({ results: [result] });
    }

    let targets: CredentialEndpoint[];
    if (protocol) {
      targets = credential.endpoints.filter((ep) => ep.protocol === protocol);
      if (targets.length === 0) {
        return c.json({ error: '该凭据未配置对应协议的端点' }, 400);
      }
    } else {
      targets = credential.endpoints.filter((ep) => ep.enabled !== false);
    }

    const results: CredentialProbeResult[] = [];
    for (const endpoint of targets) {
      const result = await runProbe(deps, {
        protocol: endpoint.protocol,
        baseUrl: endpoint.baseUrl.trim(),
        apiKey: credential.apiKey,
        modelId,
        customHeaders,
      });
      deps.store.recordEndpointTestResult(id, endpoint.protocol, {
        ok: result.ok,
        error: result.error ?? null,
      });
      results.push(result);
    }
    return c.json({ results });
  };
  app.post('/:id/test', savedTestHandler);
  app.post('/:id/probe', savedTestHandler);

  const savedFetchModelsHandler = async (c: Context) => {
    const id = c.req.param('id') ?? '';
    const credential = deps.store.getCredentialInternal(id);
    if (!credential) return c.json({ error: '凭据不存在' }, 404);
    const raw = await readOptionalBody(c);
    const parsed = parseWithSchema(SavedFetchModelsBodySchema, raw);
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    const { protocol, save, customHeaders: bodyHeaders } = parsed.data;
    const customHeaders =
      bodyHeaders !== undefined
        ? normalizeCustomHeaders(bodyHeaders)
        : normalizeCustomHeaders(credential.customHeaders);

    if (!isAutoProtocol(protocol)) {
      const endpoint = credential.endpoints.find((ep) => ep.protocol === protocol);
      if (!endpoint) {
        return c.json({ error: '该凭据未配置对应协议的端点' }, 400);
      }

      let models: CredentialModelInfo[];
      try {
        models = await fetchCredentialModels({
          protocol: endpoint.protocol,
          baseUrl: endpoint.baseUrl.trim(),
          apiKey: credential.apiKey,
          customHeaders,
          fetchImpl: deps.fetchImpl,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return c.json({ error: sanitizeCredentialError(message, credential.apiKey) }, 400);
      }

      if (!save) return c.json({ models });

      const mergedModels = buildMergedModels(credential.models, models, endpoint.protocol);
      const updated = deps.store.updateCredential(id, { models: mergedModels });
      if (!updated) return c.json({ error: '凭据不存在' }, 404);
      notifyChanged();
      return c.json({ models, credential: updated });
    }

    // Auto: query every enabled endpoint that carries a Base URL in parallel and
    // merge by model id; a single failing endpoint degrades to a warning.
    const targets: FetchModelsTarget[] = credential.endpoints
      .filter((ep) => ep.enabled !== false && ep.baseUrl.trim() !== '')
      .map((ep) => ({
        protocol: ep.protocol,
        baseUrl: ep.baseUrl.trim(),
        apiKey: credential.apiKey,
      }));
    if (targets.length === 0) {
      return c.json({ error: '该凭据尚未配置可用的协议端点（需启用并填写 Base URL）' }, 400);
    }
    const aggregated = await fetchModelsFromTargets(deps, targets, customHeaders);
    if (aggregated.failures.length === targets.length) {
      return c.json(
        { error: aggregationErrorMessage(aggregated.failures), failures: aggregated.failures },
        400,
      );
    }
    // Auto-pulled models follow the credential: new entries keep `protocols: []`.
    const mergedModels = buildMergedModels(credential.models, aggregated.models, null);
    if (!save) {
      return c.json({
        models: aggregated.models,
        warnings: aggregated.warnings,
        failures: aggregated.failures,
        mergedModels,
      });
    }
    const updated = deps.store.updateCredential(id, { models: mergedModels });
    if (!updated) return c.json({ error: '凭据不存在' }, 404);
    notifyChanged();
    return c.json({
      models: aggregated.models,
      warnings: aggregated.warnings,
      failures: aggregated.failures,
      mergedModels,
      credential: updated,
    });
  };
  app.post('/:id/fetch-models', savedFetchModelsHandler);
  app.post('/:id/models', savedFetchModelsHandler);

  app.post('/:id/refresh-models', async (c) => {
    const id = c.req.param('id') ?? '';
    const credential = deps.store.getCredentialInternal(id);
    if (!credential) return c.json({ error: '凭据不存在' }, 404);
    if (credential.kind !== 'subscription' || !credential.subscription) {
      return c.json({ error: '仅节点订阅凭据支持刷新 CLI 模型列表' }, 400);
    }
    const raw = await readOptionalBody(c);
    const parsed = parseWithSchema(RefreshSubscriptionModelsBodySchema, raw);
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    if (!deps.discoverSubscriptionModels) {
      return c.json({
        ok: false,
        models: [],
        added: 0,
        error: '当前引擎暂不支持自动发现模型列表，仍可手动输入添加',
      });
    }
    const discovery = await deps.discoverSubscriptionModels({
      adapterId: credential.subscription.adapterId,
      nodeId: credential.subscription.nodeId,
      ...(parsed.data.cliPath ? { cliPath: parsed.data.cliPath } : {}),
    });
    if (!discovery.ok) {
      return c.json({
        ok: false,
        models: [],
        added: 0,
        error: discovery.error || '节点离线或暂不支持自动探测模型列表，仍可手动输入添加',
      });
    }
    const merged = mergeSubscriptionModels(credential.models, discovery.models);
    if (parsed.data.save === false) {
      return c.json({
        ok: true,
        models: discovery.models,
        mergedModels: merged.models,
        added: merged.added,
        total: merged.models.length,
        error: null,
      });
    }
    const updated = deps.store.updateCredential(id, { models: merged.models });
    if (!updated) return c.json({ error: '凭据不存在' }, 404);
    notifyChanged();
    return c.json({
      ok: true,
      models: discovery.models,
      mergedModels: merged.models,
      added: merged.added,
      total: merged.models.length,
      credential: deps.store.getCredentialWithNodeStatuses(id) ?? updated,
      error: null,
    });
  });

  return app;
}
