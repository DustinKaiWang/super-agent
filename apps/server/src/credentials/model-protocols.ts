import type { CredentialEndpoint, CredentialProtocol } from '@super-agent/protocol';

type EndpointLike = Pick<CredentialEndpoint, 'protocol' | 'baseUrl'> & {
  enabled?: boolean | null;
};

function dedupeProtocols(list: readonly CredentialProtocol[]): CredentialProtocol[] {
  const seen = new Set<CredentialProtocol>();
  const out: CredentialProtocol[] = [];
  for (const protocol of list) {
    if (seen.has(protocol)) continue;
    seen.add(protocol);
    out.push(protocol);
  }
  return out;
}

/**
 * Protocols of the credential endpoints that can actually serve a request right
 * now: enabled and carrying a non-empty Base URL. Declaration order is kept and
 * duplicates collapse, so every consumer sees the same "usable upstream" list.
 */
export function enabledCredentialEndpointProtocols(
  endpoints: readonly EndpointLike[] | null | undefined,
): CredentialProtocol[] {
  if (!Array.isArray(endpoints)) return [];
  const out: CredentialProtocol[] = [];
  for (const endpoint of endpoints) {
    if (!endpoint || endpoint.enabled === false) continue;
    if (!String(endpoint.baseUrl ?? '').trim()) continue;
    out.push(endpoint.protocol);
  }
  return dedupeProtocols(out);
}

/**
 * Effective upstream protocols of one credential model.
 *
 * - `modelProtocols` empty / undefined → **inherit** every enabled upstream
 *   protocol of the credential (models pulled in "auto" mode are stored with
 *   `protocols: []` precisely so they follow the credential).
 * - `modelProtocols` non-empty → explicit declaration ∩ enabled upstreams, which
 *   keeps legacy rows and deliberate per-model overrides working while never
 *   resolving a protocol the credential no longer exposes.
 *
 * Pure function: no I/O, no mutation of the inputs.
 */
export function resolveEffectiveModelProtocols(
  modelProtocols: readonly CredentialProtocol[] | undefined,
  enabledEndpointProtocols: readonly CredentialProtocol[],
): CredentialProtocol[] {
  const enabled = dedupeProtocols(enabledEndpointProtocols ?? []);
  if (!Array.isArray(modelProtocols) || modelProtocols.length === 0) return enabled;
  const enabledSet = new Set<CredentialProtocol>(enabled);
  return dedupeProtocols(modelProtocols).filter((protocol) => enabledSet.has(protocol));
}
