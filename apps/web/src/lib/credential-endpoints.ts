import {
  isCredentialHttpUrl,
  normalizeCredentialBaseUrl,
  resolveCompatibleAdaptersForProtocols,
  resolveEffectiveAdaptersForCredential,
  type CredentialAdapterId,
  type CredentialProtocol,
} from '@super-agent/protocol';

export {
  isCredentialHttpUrl,
  normalizeCredentialBaseUrl,
  resolveCompatibleAdaptersForProtocols,
  resolveEffectiveAdaptersForCredential,
};

/** Protocols shown in the credential editor (legacy audio stays hidden). */
export const VISIBLE_ENDPOINT_PROTOCOLS: readonly CredentialProtocol[] = [
  'anthropic',
  'openai-responses',
  'openai-chat',
];

export interface CredentialEndpointLike {
  protocol: CredentialProtocol;
  baseUrl: string;
  enabled?: boolean;
}

export interface InferredCredentialEndpoints {
  baseUrl: string;
  overrides: Partial<Record<CredentialProtocol, string>>;
}

function urlOrigin(rawUrl: string): string {
  try {
    return new URL(rawUrl).origin;
  } catch {
    return '';
  }
}

/**
 * Base URLs that normalize to `rawUrl` for `protocol`.
 * Anthropic endpoints carry no `/v1`; OpenAI root `/v1` endpoints can be
 * derived from either the bare origin or the explicit `/v1` URL.
 */
function endpointBaseCandidates(protocol: CredentialProtocol, rawUrl: string): string[] {
  const canonical = normalizeCredentialBaseUrl(protocol, rawUrl);
  if (!canonical) return [];
  if (protocol === 'anthropic') return [canonical];
  try {
    const url = new URL(canonical);
    const path = url.pathname.replace(/\/+$/, '');
    if (/^\/v1$/i.test(path)) return [url.origin, canonical];
  } catch {
    // Fall through to the canonical URL.
  }
  return [canonical];
}

/**
 * Reverse-derive a unified Base URL + per-protocol custom overrides from an
 * existing credential's endpoints.
 *
 * - If every endpoint can be derived from one shared base, no overrides are
 *   produced (e.g. Anthro `https://host` + OpenAI `https://host/v1` -> base
 *   `https://host`).
 * - If endpoints diverge (different domains or custom paths), the shared base
 *   is still chosen when possible and mismatched protocols are returned as
 *   overrides so their existing URLs are never dropped or rewritten.
 */
export function inferCredentialEndpoints(
  endpoints: readonly CredentialEndpointLike[],
): InferredCredentialEndpoints {
  const entries: Array<{
    protocol: CredentialProtocol;
    canonical: string;
    candidates: string[];
  }> = [];

  for (const protocol of VISIBLE_ENDPOINT_PROTOCOLS) {
    const ep = endpoints.find(
      (item) => item.protocol === protocol && item.baseUrl.trim() !== '',
    );
    if (!ep) continue;
    const canonical = normalizeCredentialBaseUrl(protocol, ep.baseUrl);
    if (!canonical) continue;
    entries.push({
      protocol,
      canonical,
      candidates: endpointBaseCandidates(protocol, ep.baseUrl),
    });
  }

  if (entries.length === 0) return { baseUrl: '', overrides: {} };

  let common = entries[0].candidates.slice();
  for (let i = 1; i < entries.length; i += 1) {
    const next = entries[i].candidates;
    common = common.filter((candidate) => next.includes(candidate));
  }

  let sharedBase: string;
  if (common.length > 0) {
    sharedBase = common[0];
  } else {
    const origins = new Set(entries.map((entry) => urlOrigin(entry.canonical)));
    origins.delete('');
    if (origins.size === 1) {
      [sharedBase] = [...origins];
    } else {
      // Different domains: pick the candidate matching the most endpoints,
      // breaking ties in favor of earlier protocol order.
      const counts = new Map<string, number>();
      for (const entry of entries) {
        for (const candidate of entry.candidates) {
          counts.set(candidate, (counts.get(candidate) ?? 0) + 1);
        }
      }
      sharedBase = entries[0].candidates[0];
      let bestCount = counts.get(sharedBase) ?? 0;
      for (const entry of entries) {
        for (const candidate of entry.candidates) {
          const count = counts.get(candidate) ?? 0;
          if (count > bestCount) {
            sharedBase = candidate;
            bestCount = count;
          }
        }
      }
    }
  }

  const overrides: Partial<Record<CredentialProtocol, string>> = {};
  for (const entry of entries) {
    const derived = normalizeCredentialBaseUrl(entry.protocol, sharedBase);
    if (derived !== entry.canonical) overrides[entry.protocol] = entry.canonical;
  }
  return { baseUrl: sharedBase, overrides };
}

export interface ProbeSummaryInput {
  ok: boolean;
  latencyMs?: number;
  statusCode?: number;
  error?: string;
}

export interface ProbeSummary {
  text: string;
  title: string;
}

/**
 * Compact capsule summary + full hover title for a credential probe result.
 * Keeps HTTP status codes (and timeouts) readable even in a narrow pill.
 */
export function formatProbeSummary(result: ProbeSummaryInput): ProbeSummary {
  if (result.ok) {
    const text = `✓ ${result.latencyMs ?? 0}ms`;
    return { text, title: text };
  }
  const fullError = (result.error ?? '').trim();
  const title = fullError || '失败';
  const statusFromField =
    typeof result.statusCode === 'number' && Number.isFinite(result.statusCode)
      ? result.statusCode
      : undefined;
  const statusFieldMatch =
    fullError.match(/\bHTTP\s*(\d{3})\b/i) ??
    fullError.match(/\bstatus\s*(\d{3})\b/i) ??
    fullError.match(/\bRequest failed\s*\((\d{3})\)/i);
  const status = statusFromField ?? (statusFieldMatch ? Number(statusFieldMatch[1]) : undefined);
  if (status !== undefined) return { text: `× HTTP ${status}`, title };
  if (/超时|timeout|timed?\s*out|abort/i.test(fullError)) {
    return { text: '× 连接超时', title };
  }
  if (/网络请求失败|network|fetch failed|econnrefused|enotfound/i.test(fullError)) {
    return { text: '× 网络错误', title };
  }
  if (/API\s*Key/i.test(fullError)) {
    return { text: '× 未填 Key', title };
  }
  if (/Base\s*URL|地址|协议|protocol/i.test(fullError)) {
    return { text: '× 地址无效', title };
  }
  return { text: '× 失败', title };
}

/**
 * Per-model protocol ↔ endpoint alignment.
 *
 * A model only reaches an engine when it declares at least one protocol whose
 * credential endpoint is actually enabled. Turning an endpoint OFF (e.g. closing
 * Anthropic) therefore silently orphans every model that was bound to it, so the
 * editor needs pure helpers to detect and repair that state.
 */

/** Minimal model shape needed for protocol/endpoint alignment. */
export interface ModelProtocolLike {
  id?: string;
  protocols: readonly CredentialProtocol[];
  enabled?: boolean;
}

/** Result of a bulk model protocol rewrite. */
export interface ModelProtocolSyncResult<T extends ModelProtocolLike> {
  models: T[];
  /** How many models had their `protocols` list changed. */
  updatedCount: number;
}

function isModelEnabled(model: ModelProtocolLike): boolean {
  return model.enabled !== false;
}

function matchesEnabledProtocol(
  model: ModelProtocolLike,
  enabledProtocols: readonly CredentialProtocol[],
): boolean {
  return model.protocols.some((protocol) => enabledProtocols.includes(protocol));
}

/**
 * Models that are enabled but cannot reach any engine: their `protocols`
 * intersect `enabledProtocols` in nothing ("ghost" models). Disabled models are
 * never reported. With no enabled endpoints every enabled model is orphaned.
 */
export function findModelsWithoutEnabledProtocol<T extends ModelProtocolLike>(
  models: readonly T[],
  enabledProtocols: readonly CredentialProtocol[],
): T[] {
  return models.filter(
    (model) => isModelEnabled(model) && !matchesEnabledProtocol(model, enabledProtocols),
  );
}

/**
 * When the user switches an endpoint `protocol` ON, rescue every orphaned model
 * by appending `protocol` to its `protocols`, keeping all previously checked
 * protocols intact (never drops history, never touches disabled models).
 *
 * `enabledProtocols` is the endpoint set in effect after turning `protocol` on.
 */
export function syncOrphanedModelsToProtocol<T extends ModelProtocolLike>(
  models: readonly T[],
  protocol: CredentialProtocol,
  enabledProtocols: readonly CredentialProtocol[],
): ModelProtocolSyncResult<T> {
  // Only a protocol that is part of the enabled endpoint set may be granted:
  // switching an endpoint on must never bind models to a closed endpoint.
  if (!enabledProtocols.includes(protocol)) return { models: [...models], updatedCount: 0 };
  const orphaned = findModelsWithoutEnabledProtocol(models, enabledProtocols);
  if (orphaned.length === 0) return { models: [...models], updatedCount: 0 };

  let updatedCount = 0;
  const next = models.map((model) => {
    if (!orphaned.includes(model)) return model;
    if (model.protocols.includes(protocol)) return model;
    updatedCount += 1;
    return { ...model, protocols: [...model.protocols, protocol] };
  });
  return { models: next, updatedCount };
}

/**
 * Check every currently enabled protocol endpoint on (a subset of) the models.
 *
 * - `onlyOrphaned` (default false): only repair models that match no enabled
 *   endpoint; otherwise every enabled model gets all enabled protocols.
 * - Disabled models are always left untouched.
 * - Existing protocol selections are preserved (appended, never replaced).
 */
export function alignModelsToEnabledProtocols<T extends ModelProtocolLike>(
  models: readonly T[],
  enabledProtocols: readonly CredentialProtocol[],
  onlyOrphaned = false,
): ModelProtocolSyncResult<T> {
  if (enabledProtocols.length === 0) return { models: [...models], updatedCount: 0 };

  const candidates = onlyOrphaned
    ? findModelsWithoutEnabledProtocol(models, enabledProtocols)
    : models.filter(isModelEnabled);
  const candidateSet = new Set<ModelProtocolLike>(candidates);

  let updatedCount = 0;
  const next = models.map((model) => {
    if (!candidateSet.has(model)) return model;
    const missing = enabledProtocols.filter((protocol) => !model.protocols.includes(protocol));
    if (missing.length === 0) return model;
    updatedCount += 1;
    return { ...model, protocols: [...model.protocols, ...missing] };
  });
  return { models: next, updatedCount };
}

/**
 * Pure helper to check whether any endpoint row overrides the shared Base URL.
 */
export function countCustomEndpointOverrides(
  rows: ReadonlyArray<{ protocol: CredentialProtocol; custom: boolean; overrideUrl: string }>,
  sharedBaseUrl: string,
): number {
  let count = 0;
  for (const row of rows) {
    if (!row.custom) continue;
    const override = row.overrideUrl.trim();
    if (!override) continue;
    const derived = normalizeCredentialBaseUrl(row.protocol, sharedBaseUrl);
    const normalized = normalizeCredentialBaseUrl(row.protocol, override);
    if (!derived || normalized !== derived) {
      count += 1;
    }
  }
  return count;
}

/**
 * Narrow user-selected adapters against the protocols currently enabled.
 * Always keeps selection inside native protocol compatibility (no translation).
 */
export function filterCompatibleEnabledAdapters(
  selected: readonly CredentialAdapterId[],
  enabledProtocols: readonly CredentialProtocol[],
): CredentialAdapterId[] {
  const compatible = resolveCompatibleAdaptersForProtocols(enabledProtocols);
  return selected.filter((id) => compatible.includes(id));
}
