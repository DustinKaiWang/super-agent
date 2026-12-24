import type {
  CredentialAdapterId,
  CredentialModel,
  CredentialModelPricing,
  CredentialNodeStatus,
  CredentialProtocol,
  CredentialPublic,
  ModelPricingPreset,
} from '@super-agent/protocol';

/* ============================================================
   Unified Credential Center REST client (`/api/credentials`)
   All responses use public credential views (masked keys only).
   ============================================================ */

export interface CredentialEndpointInput {
  protocol: CredentialProtocol;
  baseUrl: string;
  enabled?: boolean;
}

/** Model payload accepting explicit `pricing: null` to clear stored pricing. */
export type CredentialModelInput = Omit<CredentialModel, 'pricing'> & {
  pricing?: CredentialModelPricing | null;
};

export interface CreateCredentialInput {
  name: string;
  apiKey?: string;
  baseUrl?: string;
  endpoints?: CredentialEndpointInput[];
  models?: CredentialModelInput[];
  /** Empty object explicitly clears stored headers. */
  customHeaders?: Record<string, string>;
  priority?: number;
  enabled?: boolean;
  fixAnthropicUsage?: boolean;
  enabledAdapters?: CredentialAdapterId[] | null;
  nodeIds?: string[];
}

export interface UpdateCredentialInput {
  name?: string;
  /** Blank/undefined keeps the stored key unchanged. */
  apiKey?: string;
  baseUrl?: string;
  endpoints?: CredentialEndpointInput[];
  models?: CredentialModelInput[];
  /** Empty object explicitly clears stored headers. */
  customHeaders?: Record<string, string>;
  priority?: number;
  enabled?: boolean;
  fixAnthropicUsage?: boolean;
  enabledAdapters?: CredentialAdapterId[] | null;
  nodeIds?: string[];
}

export interface CreateSubscriptionCredentialInput {
  name: string;
  adapterId: CredentialAdapterId;
  nodeId: string;
  nodeName?: string;
  models?: CredentialModelInput[];
  enabled?: boolean;
}

export interface CredentialProbeResult {
  ok: boolean;
  protocol: CredentialProtocol;
  latencyMs: number;
  statusCode?: number;
  error?: string;
}

export interface CredentialModelInfo {
  id: string;
  name: string;
}

export interface ProbeCredentialInput {
  protocol: CredentialProtocol;
  baseUrl: string;
  apiKey?: string;
  modelId?: string;
  customHeaders?: Record<string, string>;
}

export interface FetchCredentialModelsInput {
  protocol: CredentialProtocol;
  baseUrl: string;
  apiKey?: string;
  customHeaders?: Record<string, string>;
}

export interface SavedTestInput {
  protocol?: CredentialProtocol;
  /** Draft Base URL being tested in edit mode (server never persists it). */
  baseUrl?: string;
  modelId?: string;
  customHeaders?: Record<string, string>;
}

export interface SavedFetchModelsInput {
  protocol?: CredentialProtocol;
  save?: boolean;
  customHeaders?: Record<string, string>;
}

export interface SavedFetchModelsResult {
  models: CredentialModelInfo[];
  credential?: CredentialPublic;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api/credentials${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  });
  const text = await res.text();
  let data: Record<string, unknown> = {};
  try {
    data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    data = {};
  }
  if (!res.ok) {
    const msg =
      typeof data.error === 'string' && data.error
        ? data.error
        : typeof data.message === 'string' && data.message
          ? data.message
          : `Request failed (${res.status})`;
    throw new Error(msg);
  }
  return data as T;
}

function encodeId(id: string): string {
  return encodeURIComponent(id);
}

export async function listCredentials(): Promise<CredentialPublic[]> {
  const res = await request<{ credentials?: CredentialPublic[] }>('');
  return res.credentials ?? [];
}

export async function createCredential(
  input: CreateCredentialInput,
): Promise<CredentialPublic> {
  const res = await request<{ credential: CredentialPublic }>('', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return res.credential;
}

export async function updateCredential(
  id: string,
  patch: UpdateCredentialInput,
): Promise<CredentialPublic> {
  const res = await request<{ credential: CredentialPublic }>(`/${encodeId(id)}`, {
    method: 'PUT',
    body: JSON.stringify(patch),
  });
  return res.credential;
}

export async function deleteCredential(id: string): Promise<void> {
  await request<{ ok: boolean }>(`/${encodeId(id)}`, { method: 'DELETE' });
}

export async function reorderCredentials(
  orderedIds: string[],
): Promise<CredentialPublic[]> {
  const res = await request<{ credentials?: CredentialPublic[] }>('/reorder', {
    method: 'PUT',
    body: JSON.stringify({ orderedIds }),
  });
  return res.credentials ?? [];
}

export async function listCredentialNodeCapabilities(): Promise<CredentialNodeStatus[]> {
  const res = await request<{ nodes?: CredentialNodeStatus[] }>('/node-capabilities');
  return res.nodes ?? [];
}

export async function createSubscriptionCredential(
  input: CreateSubscriptionCredentialInput,
): Promise<CredentialPublic> {
  const res = await request<{ credential: CredentialPublic }>('/subscriptions', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return res.credential;
}

export async function removeNodeFromCredential(
  credentialId: string,
  nodeId: string,
): Promise<CredentialPublic> {
  const res = await request<{ credential: CredentialPublic }>(
    `/${encodeId(credentialId)}/nodes/${encodeId(nodeId)}`,
    { method: 'DELETE' },
  );
  return res.credential;
}

export async function probeCredential(
  input: ProbeCredentialInput,
): Promise<CredentialProbeResult> {
  return request<CredentialProbeResult>('/probe', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function fetchCredentialModels(
  input: FetchCredentialModelsInput,
): Promise<CredentialModelInfo[]> {
  const res = await request<{ models?: CredentialModelInfo[] }>('/fetch-models', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return res.models ?? [];
}

export async function testSavedCredential(
  id: string,
  input: SavedTestInput = {},
): Promise<CredentialProbeResult[]> {
  const res = await request<{ results?: CredentialProbeResult[] }>(
    `/${encodeId(id)}/test`,
    {
      method: 'POST',
      body: JSON.stringify(input),
    },
  );
  return res.results ?? [];
}

export async function fetchSavedCredentialModels(
  id: string,
  input: SavedFetchModelsInput = {},
): Promise<SavedFetchModelsResult> {
  const res = await request<{ models?: CredentialModelInfo[]; credential?: CredentialPublic }>(
    `/${encodeId(id)}/fetch-models`,
    {
      method: 'POST',
      body: JSON.stringify(input),
    },
  );
  return {
    models: res.models ?? [],
    ...(res.credential ? { credential: res.credential } : {}),
  };
}

/**
 * Fetch reference token pricing presets. Best-effort: any network/HTTP/parse
 * failure resolves to an empty array so the credential editor still works.
 */
export async function fetchPricingPresets(): Promise<ModelPricingPreset[]> {
  try {
    const res = await fetch('/api/usage/pricing-presets', {
      headers: { 'Content-Type': 'application/json' },
    });
    if (!res.ok) return [];
    const text = await res.text();
    if (!text) return [];
    const data = JSON.parse(text) as unknown;
    if (Array.isArray(data)) return data as ModelPricingPreset[];
    if (
      data &&
      typeof data === 'object' &&
      Array.isArray((data as { presets?: unknown }).presets)
    ) {
      return (data as { presets: ModelPricingPreset[] }).presets;
    }
    return [];
  } catch {
    return [];
  }
}
