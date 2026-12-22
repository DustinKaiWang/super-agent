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

/** Full server-side credential record (contains the plaintext `apiKey`). */
export const CredentialSchema = z.object({
  id: z.string(),
  name: z.string(),
  apiKey: z.string().default(''),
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
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Credential = z.infer<typeof CredentialSchema>;

/** Public view of a credential: never includes the plaintext key. */
export const CredentialPublicSchema = CredentialSchema.omit({ apiKey: true }).extend({
  hasApiKey: z.boolean(),
  apiKeyMasked: z.string(),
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
    case 'deepseek':
      // The deepseek harness only ever POSTs `/chat/completions`
      // (see harnesses/deepseek/adapter.mjs), so Anthropic-protocol endpoints
      // can never serve it — matching them would dispatch a key format the
      // harness cannot speak.
      return ['openai-chat'];
    case 'feishu-asr':
      return ['openai-audio'];
    default:
      return [];
  }
}
