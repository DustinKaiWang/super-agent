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

/** A model introduced under a credential, available through `protocols`. */
export const CredentialModelSchema = z.object({
  id: z.string(),
  name: z.string(),
  protocols: z.array(CredentialProtocolSchema).default([]),
  tier: CredentialModelTierSchema.optional(),
  defaultPerm: CredentialPermissionLevelSchema.default('workspace-auto'),
  enabled: z.boolean().default(true),
});
export type CredentialModel = z.infer<typeof CredentialModelSchema>;

/** Full server-side credential record (contains the plaintext `apiKey`). */
export const CredentialSchema = z.object({
  id: z.string(),
  name: z.string(),
  apiKey: z.string().default(''),
  endpoints: z.array(CredentialEndpointSchema).default([]),
  models: z.array(CredentialModelSchema).default([]),
  /** Smaller = higher priority for same-protocol failover ordering. */
  priority: z.number().int().default(0),
  enabled: z.boolean().default(true),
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
      return ['openai-chat', 'anthropic'];
    case 'feishu-asr':
      return ['openai-audio'];
    default:
      return [];
  }
}
