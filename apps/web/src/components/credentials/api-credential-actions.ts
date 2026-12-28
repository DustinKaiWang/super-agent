import type {
  CredentialModel,
  CredentialProtocol,
  CredentialPublic,
} from '@super-agent/protocol';
import {
  fetchCredentialModels,
  fetchSavedCredentialModels,
  probeCredential,
  testSavedCredential,
  type CredentialModelInfo,
} from '../../lib/credentials-api.ts';
import { t } from '../../i18n/index.ts';
import {
  isCredentialHttpUrl,
  normalizeCredentialBaseUrl,
} from '../../lib/credential-endpoints.ts';
import {
  errorText,
  type EndpointRow,
  type TestState,
} from './credential-ui-helpers.ts';

export async function runCredentialProbe(params: {
  row: EndpointRow;
  sharedBaseUrl: string;
  apiKey: string;
  credential: CredentialPublic | null;
  models: readonly CredentialModel[];
  customHeaders: Record<string, string>;
  hasInvalidHeaders: boolean;
}): Promise<TestState> {
  const { row, sharedBaseUrl, apiKey, credential, models, customHeaders, hasInvalidHeaders } =
    params;
  const rawInput = (row.custom ? row.overrideUrl : sharedBaseUrl).trim();
  if (!rawInput || !isCredentialHttpUrl(rawInput)) {
    return { ok: false, error: t('Base URL 需为 http(s):// 开头的完整地址') };
  }
  if (hasInvalidHeaders) {
    return { ok: false, error: t('请先修正自定义请求头格式') };
  }
  const baseUrl = normalizeCredentialBaseUrl(row.protocol, rawInput) || rawInput;
  try {
    const enabledModels = models.filter((m) => m.enabled !== false);
    const modelId =
      enabledModels.find((m) => m.protocols.includes(row.protocol))?.id ?? enabledModels[0]?.id;
    const key = apiKey.trim();
    if (credential && key === '') {
      const results = await testSavedCredential(credential.id, {
        protocol: row.protocol,
        baseUrl,
        customHeaders,
        ...(modelId ? { modelId } : {}),
      });
      const r = results.find((item) => item.protocol === row.protocol) ?? results[0];
      if (!r) return { ok: false, error: t('未返回测试结果') };
      return {
        ok: r.ok,
        latencyMs: r.latencyMs,
        statusCode: r.statusCode,
        error: r.ok ? undefined : r.error || t('失败'),
      };
    }
    const r = await probeCredential({
      protocol: row.protocol,
      baseUrl,
      ...(key ? { apiKey: key } : {}),
      ...(modelId ? { modelId } : {}),
      customHeaders,
    });
    return {
      ok: r.ok,
      latencyMs: r.latencyMs,
      statusCode: r.statusCode,
      error: r.ok ? undefined : r.error || t('失败'),
    };
  } catch (err) {
    return { ok: false, error: errorText(err) };
  }
}

interface FetchTarget {
  protocol: CredentialProtocol;
  baseUrl: string;
  /** Saved endpoint URL matches the draft URL, so the stored key can be reused. */
  sameUrl: boolean;
}

/**
 * Pull the model catalog for every upstream protocol the credential has enabled.
 *
 * Protocol selection is no longer a per-model concern: the caller passes the
 * enabled protocols and the backend is asked to aggregate them (no `protocol`
 * field). Servers that still require a single protocol reject that request, so
 * we degrade to fetching each enabled protocol and merging by model id — the
 * frontend stays usable before and after the backend aggregation lands.
 */
export async function runCredentialModelFetch(params: {
  enabledProtocols: readonly CredentialProtocol[];
  rows: readonly EndpointRow[];
  sharedBaseUrl: string;
  apiKey: string;
  credential: CredentialPublic | null;
  customHeaders: Record<string, string>;
  hasInvalidHeaders: boolean;
}): Promise<{ ok: true; models: CredentialModelInfo[] } | { ok: false; error: string }> {
  const { enabledProtocols, rows, sharedBaseUrl, apiKey, credential, customHeaders, hasInvalidHeaders } =
    params;
  if (hasInvalidHeaders) {
    return { ok: false, error: t('请先修正自定义请求头格式') };
  }

  const targets: FetchTarget[] = [];
  for (const protocol of enabledProtocols) {
    const row = rows.find((item) => item.protocol === protocol);
    const rawInput = (row?.custom ? row.overrideUrl : sharedBaseUrl).trim();
    if (!row || !row.enabled || !rawInput || !isCredentialHttpUrl(rawInput)) continue;
    const baseUrl = normalizeCredentialBaseUrl(protocol, rawInput);
    const savedEp = credential?.endpoints.find((ep) => ep.protocol === protocol);
    const sameUrl = Boolean(
      savedEp && normalizeCredentialBaseUrl(protocol, savedEp.baseUrl) === baseUrl,
    );
    targets.push({ protocol, baseUrl, sameUrl });
  }
  if (targets.length === 0) {
    return { ok: false, error: t('请先启用并填写有效的 Base URL') };
  }

  const key = apiKey.trim();
  const useSavedKey = Boolean(credential) && key === '' && targets.every((target) => target.sameUrl);

  const fetchOne = async (target: FetchTarget): Promise<CredentialModelInfo[]> => {
    if (credential && key === '' && target.sameUrl) {
      return (
        await fetchSavedCredentialModels(credential.id, {
          protocol: target.protocol,
          save: false,
          customHeaders,
        })
      ).models;
    }
    return fetchCredentialModels({
      protocol: target.protocol,
      baseUrl: target.baseUrl,
      ...(key ? { apiKey: key } : {}),
      customHeaders,
    });
  };

  // A single enabled protocol needs no aggregation: one request is enough.
  if (targets.length === 1) {
    try {
      return { ok: true, models: await fetchOne(targets[0]!) };
    } catch (err) {
      return { ok: false, error: errorText(err) };
    }
  }

  // Preferred path: let the server aggregate the credential's enabled protocols.
  try {
    const models = useSavedKey
      ? (await fetchSavedCredentialModels(credential!.id, { save: false, customHeaders })).models
      : await fetchCredentialModels({
          baseUrl: targets[0]!.baseUrl,
          ...(key ? { apiKey: key } : {}),
          customHeaders,
        });
    return { ok: true, models };
  } catch {
    // Legacy backend: no protocol-less aggregation yet — merge per protocol.
  }

  const merged = new Map<string, CredentialModelInfo>();
  let firstError: string | null = null;
  for (const target of targets) {
    try {
      for (const info of await fetchOne(target)) {
        if (!merged.has(info.id)) merged.set(info.id, info);
      }
    } catch (err) {
      firstError ??= errorText(err);
    }
  }
  if (merged.size === 0) {
    return { ok: false, error: firstError ?? t('未获取到模型') };
  }
  return { ok: true, models: [...merged.values()] };
}

/**
 * Imported models carry no per-model protocol list: an empty `protocols` array
 * means "inherit the upstream protocols enabled on the credential".
 */
export function mergeImportedModels(
  prev: readonly CredentialModel[],
  chosen: readonly CredentialModelInfo[],
): CredentialModel[] {
  const next = prev.map((m) => ({ ...m, protocols: [...m.protocols] }));
  for (const info of chosen) {
    if (next.some((m) => m.id === info.id)) continue;
    next.push({
      id: info.id,
      name: info.name || info.id,
      protocols: [],
      defaultPerm: 'workspace-auto',
      enabled: true,
    });
  }
  return next;
}

export function mergeManualModel(
  prev: readonly CredentialModel[],
  id: string,
): CredentialModel[] {
  const next = prev.map((m) => ({ ...m, protocols: [...m.protocols] }));
  if (next.some((m) => m.id === id)) return next;
  return [
    ...next,
    { id, name: id, protocols: [], defaultPerm: 'workspace-auto', enabled: true },
  ];
}
