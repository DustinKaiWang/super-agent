import { z } from 'zod';

/* ============================================================
   UNIFIED CREDENTIAL CENTER
   One credential stores a single API key plus per-protocol
   endpoints and a model catalog usable across engines.
   ============================================================ */

/**
 * API interface style spoken by an endpoint.
 * One credential may expose several of these simultaneously (e.g. a relay
 * supporting both Anthropic and OpenAI styles) so engines never need duplicate
 * keys per node/engine. New styles can be appended here later.
 */
export const CredentialProtocolSchema = z.enum([
  'anthropic',
  'openai-responses',
  'openai-chat',
  'openai-audio',
]);
export type CredentialProtocol = z.infer<typeof CredentialProtocolSchema>;

/**
 * Top-level kind of a credential unit.
 * - `api`: relay / API key credential (single `baseUrl` + `apiKey` + per-protocol endpoints).
 * - `subscription`: node-local CLI subscription login (no API key, no base URL; the
 *   node's own CLI session provides the auth).
 */
export const CredentialKindSchema = z.enum(['api', 'subscription']);
export type CredentialKind = z.infer<typeof CredentialKindSchema>;

/** Harness adapters a credential can be bound to or matched against. */
export const CredentialAdapterIdSchema = z.enum([
  'claude-code',
  'codex',
  'pi',
  'antigravity',
  'grok-build',
]);
export type CredentialAdapterId = z.infer<typeof CredentialAdapterIdSchema>;

/** Stable ordering used whenever adapter ids are derived from protocols. */
const CREDENTIAL_ADAPTER_ORDER: readonly CredentialAdapterId[] = [
  'claude-code',
  'codex',
  'pi',
  'antigravity',
  'grok-build',
];

// Local copies keep this module free of runtime circular imports from `index.ts`
// (index re-exports this file). Values must stay in sync with the ones defined there.
const CredentialModelTierSchema = z.enum(['fast', 'balanced', 'strong']);
export type CredentialModelTier = z.infer<typeof CredentialModelTierSchema>;

const CredentialPermissionLevelSchema = z.enum([
  'read-only',
  'workspace-auto',
  'full-auto',
]);
export type CredentialPermissionLevel = z.infer<typeof CredentialPermissionLevelSchema>;

/**
 * Extra HTTP request headers sent alongside credential requests.
 * Values may embed `{{session_id}}` which harnesses expand per session.
 */
export const CustomHeadersSchema = z.record(z.string(), z.string()).default({});
export type CustomHeaders = Record<string, string>;

/** True only for syntactically valid `http://` / `https://` URLs. */
export function isCredentialHttpUrl(raw: string): boolean {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return false;
  try {
    const url = new URL(trimmed);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function trimTrailingPathSlashes(pathname: string): string {
  let path = pathname;
  while (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
  return path === '/' ? '' : path;
}

/**
 * Normalize a credential endpoint base URL for its protocol.
 *
 * - Only valid `http://` / `https://` URLs are accepted; invalid input yields
 *   an empty string so callers can reject it.
 * - Anthropic: trailing slashes and any trailing `/v1` segment are stripped
 *   (`https://host`, `https://host/`, `https://host/v1` all become
 *   `https://host`), because the SDK/probe append `/v1/messages` themselves.
 *   Explicit subpaths such as `/api/anthropic` are preserved.
 * - OpenAI (Responses / Chat / Audio): a bare root becomes `.../v1`; trailing
 *   `/v1` segments are collapsed to one; explicit non-root paths such as
 *   `/api/paas/v4`, `/compatible-mode/v1` or `/v1beta/openai` are preserved
 *   with only trailing slashes removed.
 */
export function normalizeCredentialBaseUrl(
  protocol: CredentialProtocol,
  raw: string,
): string {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return '';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';

  let path = trimTrailingPathSlashes(url.pathname);
  if (protocol === 'anthropic') {
    while (/\/v1$/i.test(path)) {
      path = trimTrailingPathSlashes(path.replace(/\/v1$/i, ''));
    }
    return `${url.origin}${path}`;
  }

  if (!path) {
    path = '/v1';
  } else {
    // Collapse repeated trailing `/v1` segments into a single one.
    let stripped = path;
    let hadTrailingV1 = false;
    while (/\/v1$/i.test(stripped)) {
      hadTrailingV1 = true;
      stripped = trimTrailingPathSlashes(stripped.replace(/\/v1$/i, ''));
    }
    if (hadTrailingV1) path = stripped ? `${stripped}/v1` : '/v1';
  }
  return `${url.origin}${path}`;
}

/** Trim header keys/values and drop entries whose key is empty. */
export function normalizeCustomHeaders(input: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
  for (const [rawKey, rawValue] of Object.entries(input as Record<string, unknown>)) {
    if (typeof rawValue !== 'string') continue;
    const key = rawKey.trim();
    if (!key) continue;
    out[key] = rawValue.trim();
  }
  return out;
}

/** Per-protocol endpoint declared on a credential. */
export const CredentialEndpointSchema = z.object({
  protocol: CredentialProtocolSchema,
  baseUrl: z.string().default(''),
  enabled: z.boolean().default(true),
  lastTestedAt: z.string().nullable().default(null),
  lastTestOk: z.boolean().nullable().default(null),
  lastTestError: z.string().nullable().default(null),
});
export type CredentialEndpoint = z.infer<typeof CredentialEndpointSchema>;

/** Optional per-model token pricing used for cost estimation. */
export const CredentialModelPricingSchema = z.object({
  currency: z.enum(['USD', 'CNY']).default('USD'),
  inputPerMillion: z.number().nonnegative().optional(),
  outputPerMillion: z.number().nonnegative().optional(),
  cacheReadPerMillion: z.number().nonnegative().optional(),
  cacheCreationPerMillion: z.number().nonnegative().optional(),
});
export type CredentialModelPricing = z.infer<typeof CredentialModelPricingSchema>;

/** A model introduced under a credential, available through `protocols`. */
export const CredentialModelSchema = z.object({
  id: z.string(),
  name: z.string(),
  protocols: z.array(CredentialProtocolSchema).default([]),
  tier: CredentialModelTierSchema.optional(),
  /** Default reasoning effort hint for dispatches using this model (`'auto'` = no override). */
  defaultReasoningEffort: z.enum(['auto', 'low', 'medium', 'high', 'max']).optional(),
  defaultPerm: CredentialPermissionLevelSchema.default('workspace-auto'),
  enabled: z.boolean().default(true),
  /** Enable the 1M context window for Anthropic / Claude Code SDK models. */
  context1m: z.boolean().optional(),
  /** Optional token pricing for cost estimation. */
  pricing: CredentialModelPricingSchema.optional(),
});
export type CredentialModel = z.infer<typeof CredentialModelSchema>;

/**
 * Node-local CLI subscription attached to a credential (`kind === 'subscription'`).
 * `nodeName` is a snapshot kept even when the node goes offline so the UI can still
 * render the (greyed out) subscription instead of an anonymous node id.
 */
export const CredentialSubscriptionSchema = z.object({
  adapterId: CredentialAdapterIdSchema,
  nodeId: z.string().min(1),
  nodeName: z.string().optional(),
  authStatus: z.enum(['ready', 'missing', 'offline', 'unknown']).default('unknown'),
  cliVersion: z.string().nullable().default(null),
  detectedAt: z.string().nullable().default(null),
});
export type CredentialSubscription = z.infer<typeof CredentialSubscriptionSchema>;

/** Node online state + per-adapter CLI readiness badge shipped alongside a credential. */
export const CredentialNodeStatusSchema = z.object({
  nodeId: z.string().min(1),
  nodeName: z.string(),
  status: z.enum(['online', 'offline', 'disabled', 'unknown']),
  enabled: z.boolean().default(true),
  /** Per-adapter CLI readiness on this node (`{ 'claude-code': true }`). */
  cliReady: z.record(z.string(), z.boolean()).optional(),
});
export type CredentialNodeStatus = z.infer<typeof CredentialNodeStatusSchema>;

/** Full server-side credential record (contains the plaintext `apiKey`). */
export const CredentialSchema = z.object({
  id: z.string(),
  name: z.string(),
  /**
   * Plaintext API key. Empty for `kind === 'subscription'`; API credentials are
   * validated as "non-empty key" at the request-schema layer, not here.
   */
  apiKey: z.string().default(''),
  /** Credential unit kind; legacy records without it stay `api`. */
  kind: CredentialKindSchema.default('api'),
  /**
   * Single top-level base URL for API credentials. Advanced per-protocol path
   * overrides keep living in `endpoints[i].baseUrl`.
   */
  baseUrl: z.string().default(''),
  endpoints: z.array(CredentialEndpointSchema).default([]),
  models: z.array(CredentialModelSchema).default([]),
  /** Extra request headers (e.g. `{ "x-opencode-session": "{{session_id}}" }`). */
  customHeaders: CustomHeadersSchema,
  /** Smaller = higher priority for same-protocol failover ordering. */
  priority: z.number().int().default(0),
  enabled: z.boolean().default(true),
  /**
   * Apply the relay Usage correction (cache tokens double-counted in
   * `input_tokens`). Only honored for the `anthropic` protocol.
   */
  fixAnthropicUsage: z.boolean().default(false),
  /**
   * Adapters the user explicitly ticked inside this credential.
   * `undefined` / `null` = no explicit restriction, so every natively compatible
   * harness matches (legacy behaviour). A concrete array (including `[]`) means
   * "only these adapters".
   */
  enabledAdapters: z.array(CredentialAdapterIdSchema).nullable().optional(),
  /**
   * Nodes this credential applies to. Empty = "every online node"; non-empty =
   * "only these nodes". Offline nodes stay listed (greyed out, restored on
   * reconnect) until the user removes them.
   */
  nodeIds: z.array(z.string().min(1)).default([]),
  /** Node-local CLI subscription; only used when `kind === 'subscription'`. */
  subscription: CredentialSubscriptionSchema.nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Credential = z.infer<typeof CredentialSchema>;

/** Public view of a credential: never includes the plaintext key. */
export const CredentialPublicSchema = CredentialSchema.omit({ apiKey: true }).extend({
  hasApiKey: z.boolean(),
  apiKeyMasked: z.string(),
  /** Optional node online state / CLI readiness badges attached by the server. */
  nodeStatuses: z.array(CredentialNodeStatusSchema).optional(),
});
export type CredentialPublic = z.infer<typeof CredentialPublicSchema>;

/** Ordered failover candidate returned for dispatch / L1 failover. */
export const CredentialCandidateSchema = z.object({
  credentialId: z.string(),
  credentialName: z.string(),
  protocol: CredentialProtocolSchema,
  baseUrl: z.string(),
  apiKey: z.string(),
  customHeaders: CustomHeadersSchema,
  priority: z.number().int(),
  /** Kind of the credential this candidate came from (runtime confirms `api`). */
  credentialKind: CredentialKindSchema.optional(),
});
export type CredentialCandidate = z.infer<typeof CredentialCandidateSchema>;

/**
 * Map a legacy engine adapter id to the credential protocols it can speak.
 * Unknown adapters yield an empty list.
 */
export function adapterToCredentialProtocols(adapterId: string): CredentialProtocol[] {
  switch (adapterId) {
    case 'claude-code':
      return ['anthropic'];
    case 'codex':
      // The codex harness pins `wire_api = "responses"` in its generated
      // config.toml, so only credentials exposing `/v1/responses` can serve it.
      // Matching `openai-chat`-only credentials here would dispatch a key that
      // can never complete a codex turn.
      return ['openai-responses'];
    case 'pi':
      // Pi is a pure-Node multi-protocol SDK adapter supporting Anthropic,
      // OpenAI Chat Completions, and OpenAI Responses endpoints.
      return ['anthropic', 'openai-chat', 'openai-responses'];
    case 'grok-build':
      // Grok Build CLI accepts OpenAI-compatible Chat Completions and Responses
      // API credentials; subscription credentials still bind directly by adapterId.
      return ['openai-chat', 'openai-responses'];
    case 'feishu-asr':
      return ['openai-audio'];
    default:
      return [];
  }
}

/* ============================================================
   PURE HELPERS (shared by server routes and web; no side effects)
   ============================================================ */

/**
 * Derive the default per-protocol endpoint URL from a credential's single
 * top-level `baseUrl`.
 *
 * Delegates to {@link normalizeCredentialBaseUrl} so the normalization rules
 * stay in one place: invalid / empty input yields `''`; `anthropic` keeps the
 * normalized base (trailing `/v1` stripped); `openai-responses` /
 * `openai-chat` / `openai-audio` gain `/v1` on a bare root while explicit
 * versioned paths (`/api/paas/v4`, `/compatible-mode/v1`) are preserved.
 */
export function deriveProtocolEndpointUrl(baseUrl: string, protocol: CredentialProtocol): string {
  return normalizeCredentialBaseUrl(protocol, baseUrl);
}

/**
 * Adapters that natively speak at least one of `protocols`.
 *
 * Matching is native-only — no cross-protocol translation — and reuses
 * {@link adapterToCredentialProtocols} so the two directions cannot drift.
 * The result is de-duplicated and returned in the stable order
 * `['claude-code', 'codex', 'pi', 'grok-build']` (plus `antigravity` if it ever
 * maps to a protocol; today it speaks none).
 */
export function resolveCompatibleAdaptersForProtocols(
  protocols: readonly CredentialProtocol[],
): CredentialAdapterId[] {
  const wanted = new Set<CredentialProtocol>(protocols);
  if (wanted.size === 0) return [];
  return CREDENTIAL_ADAPTER_ORDER.filter((adapterId) =>
    adapterToCredentialProtocols(adapterId).some((protocol) => wanted.has(protocol)),
  );
}

/**
 * Adapters a credential effectively serves.
 *
 * - `kind === 'subscription'`: exactly the subscription's `adapterId` (or `[]`
 *   when no subscription is attached).
 * - `kind === 'api'`: adapters compatible with the credential's **enabled**
 *   endpoints, narrowed by an explicit `enabledAdapters` selection when present
 *   (`undefined` / `null` = no restriction, `[]` = none). Explicit selections
 *   never widen compatibility and are de-duplicated in user order.
 */
export function resolveEffectiveAdaptersForCredential(
  cred: Pick<Credential, 'kind' | 'endpoints' | 'enabledAdapters' | 'subscription'>,
): CredentialAdapterId[] {
  if (cred.kind === 'subscription') {
    return cred.subscription?.adapterId ? [cred.subscription.adapterId] : [];
  }
  const compatible = resolveCompatibleAdaptersForProtocols(
    (cred.endpoints ?? []).filter((endpoint) => endpoint.enabled).map((endpoint) => endpoint.protocol),
  );
  const explicit = cred.enabledAdapters;
  if (explicit == null) return compatible;
  const seen = new Set<CredentialAdapterId>();
  const out: CredentialAdapterId[] = [];
  for (const adapterId of explicit) {
    if (!compatible.includes(adapterId) || seen.has(adapterId)) continue;
    seen.add(adapterId);
    out.push(adapterId);
  }
  return out;
}

/* ============================================================
   SHARED REQUEST SCHEMAS (server routes + web)
   ============================================================ */

/** Create a node-local CLI subscription credential (no API key, no base URL). */
export const CreateSubscriptionCredentialRequestSchema = z.object({
  name: z.string().min(1),
  adapterId: CredentialAdapterIdSchema,
  nodeId: z.string().min(1),
  nodeName: z.string().optional(),
  models: z.array(CredentialModelSchema).optional(),
  enabled: z.boolean().optional(),
});
export type CreateSubscriptionCredentialRequest = z.infer<
  typeof CreateSubscriptionCredentialRequestSchema
>;

/** Replace the node scope of a credential (`[]` = every online node). */
export const UpdateCredentialNodesRequestSchema = z.object({
  nodeIds: z.array(z.string().min(1)),
});
export type UpdateCredentialNodesRequest = z.infer<typeof UpdateCredentialNodesRequestSchema>;

/** Optional per-protocol base URL overrides on top of the single top-level `baseUrl`. */
export const CredentialEndpointsOverrideSchema = z
  .object({
    anthropic: z.string().optional(),
    'openai-responses': z.string().optional(),
    'openai-chat': z.string().optional(),
    'openai-audio': z.string().optional(),
  })
  .default({});
export type CredentialEndpointsOverride = z.infer<typeof CredentialEndpointsOverrideSchema>;

/** Minimal helpers turning "single base URL + optional overrides" into endpoint rows. */
export const CredentialEndpointsOverrideHelper = {
  schema: CredentialEndpointsOverrideSchema,
  /** Effective URL for one protocol: an explicit override wins, else derive from `baseUrl`. */
  resolve(
    protocol: CredentialProtocol,
    baseUrl: string,
    overrides?: CredentialEndpointsOverride | null,
  ): string {
    const override = overrides?.[protocol];
    const raw = typeof override === 'string' && override.trim() ? override : baseUrl;
    return deriveProtocolEndpointUrl(raw, protocol);
  },
  /** Endpoint rows for `protocols`; empty URLs mean "not configured" for that protocol. */
  build(
    baseUrl: string,
    protocols: readonly CredentialProtocol[],
    overrides?: CredentialEndpointsOverride | null,
  ): CredentialEndpoint[] {
    return protocols.map((protocol) => ({
      protocol,
      baseUrl: CredentialEndpointsOverrideHelper.resolve(protocol, baseUrl, overrides),
      enabled: true,
      lastTestedAt: null,
      lastTestOk: null,
      lastTestError: null,
    }));
  },
} as const;
