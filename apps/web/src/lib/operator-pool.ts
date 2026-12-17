import { adapterToCredentialProtocols } from '@super-agent/protocol';

export interface PoolCredentialModelLike {
  id: string;
  enabled?: boolean;
  protocols: readonly string[];
}

export interface PoolCredentialLike {
  id: string;
  name: string;
  enabled?: boolean;
  priority?: number;
  createdAt?: string;
  endpoints: ReadonlyArray<{ protocol: string; enabled?: boolean }>;
  models: readonly PoolCredentialModelLike[];
}

export interface PoolEntryLike {
  harness: {
    id: string;
    adapterId: string;
    mode?: string;
    preferredCredentialId?: string | null;
  };
  model: {
    id: string;
    requestModel?: string;
  };
}

function modelIdentity(model: { id: string; requestModel?: string }): string {
  return (model.requestModel?.trim() || model.id).trim().toLowerCase();
}

/**
 * Protocols a credential can actually serve for this adapter: adapter protocols
 * ∩ enabled endpoints. Model protocols are matched against this set so a
 * credential whose endpoints and model protocols never overlap is skipped
 * (mirrors `deriveModelsForSdkHarness` on the server).
 */
function usableProtocols(
  cred: PoolCredentialLike,
  supportedProtocols: readonly string[],
): string[] {
  return supportedProtocols.filter((protocol) =>
    cred.endpoints.some((ep) => ep.enabled !== false && ep.protocol === protocol),
  );
}

function eligibleCredentials(
  harness: PoolEntryLike['harness'],
  credentials: readonly PoolCredentialLike[],
  supportedProtocols: readonly string[],
): PoolCredentialLike[] {
  const eligible = credentials.filter(
    (cred) =>
      cred.enabled !== false && usableProtocols(cred, supportedProtocols).length > 0,
  );
  eligible.sort(
    (a, b) =>
      (a.priority ?? 0) - (b.priority ?? 0) ||
      String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')) ||
      a.id.localeCompare(b.id),
  );
  const preferred = harness.preferredCredentialId?.trim() || '';
  if (preferred) {
    const index = eligible.findIndex((cred) => cred.id === preferred);
    if (index > 0) {
      const [pinned] = eligible.splice(index, 1);
      eligible.unshift(pinned);
    }
  }
  return eligible;
}

/**
 * Resolve the effective credential label for each Operator pool entry.
 *
 * Mirrors the server's SDK derivation order (preferred credential first, then
 * priority/createdAt/id, deduped by model id). A label is returned only when
 * the pool contains the same model id backed by two or more distinct credential
 * sources; when every entry shares a single source, all labels are omitted.
 */
export function resolvePoolCredentialLabels(
  entries: readonly PoolEntryLike[],
  credentials: readonly PoolCredentialLike[],
): Map<string, string> {
  const entrySource = new Map<
    string,
    { modelKey: string; credentialId: string; credentialLabel: string }
  >();
  const sourcesByModel = new Map<string, Map<string, string>>();

  for (const entry of entries) {
    if (entry.harness.mode !== 'sdk') continue;
    const supportedProtocols: readonly string[] = adapterToCredentialProtocols(
      entry.harness.adapterId,
    );
    if (supportedProtocols.length === 0) continue;
    const ordered = eligibleCredentials(entry.harness, credentials, supportedProtocols);
    for (const cred of ordered) {
      const usable = usableProtocols(cred, supportedProtocols);
      const matched = cred.models.some(
        (model) =>
          model.enabled !== false &&
          model.id === entry.model.id &&
          model.protocols.some((protocol) => usable.includes(protocol)),
      );
      if (!matched) continue;
      const modelKey = modelIdentity(entry.model);
      const credentialLabel = cred.name.trim() || cred.id;
      entrySource.set(`${entry.harness.id}::${entry.model.id}`, {
        modelKey,
        credentialId: cred.id,
        credentialLabel,
      });
      const group = sourcesByModel.get(modelKey) ?? new Map<string, string>();
      group.set(cred.id, credentialLabel);
      sourcesByModel.set(modelKey, group);
      break;
    }
  }

  const labels = new Map<string, string>();
  for (const [entryKey, source] of entrySource) {
    const group = sourcesByModel.get(source.modelKey);
    if (group && group.size >= 2) labels.set(entryKey, source.credentialLabel);
  }
  return labels;
}
