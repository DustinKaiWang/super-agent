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

export async function runCredentialModelFetch(params: {
  protocol: CredentialProtocol;
  row: EndpointRow | undefined;
  sharedBaseUrl: string;
  apiKey: string;
  credential: CredentialPublic | null;
  customHeaders: Record<string, string>;
  hasInvalidHeaders: boolean;
}): Promise<{ ok: true; models: CredentialModelInfo[] } | { ok: false; error: string }> {
  const { protocol, row, sharedBaseUrl, apiKey, credential, customHeaders, hasInvalidHeaders } =
    params;
  const rawInput = (row?.custom ? row.overrideUrl : sharedBaseUrl).trim();
  if (!row || !row.enabled || !rawInput || !isCredentialHttpUrl(rawInput)) {
    return { ok: false, error: t('请先启用并填写有效的 Base URL') };
  }
  if (hasInvalidHeaders) {
    return { ok: false, error: t('请先修正自定义请求头格式') };
  }
  const baseUrl = normalizeCredentialBaseUrl(protocol, rawInput);
  try {
    const savedEp = credential?.endpoints.find((ep) => ep.protocol === protocol);
    const sameUrl = Boolean(
      savedEp && normalizeCredentialBaseUrl(protocol, savedEp.baseUrl) === baseUrl,
    );
    const key = apiKey.trim();
    const list =
      credential && key === '' && sameUrl
        ? (
            await fetchSavedCredentialModels(credential.id, {
              protocol,
              save: false,
              customHeaders,
            })
          ).models
        : await fetchCredentialModels({
            protocol,
            baseUrl,
            ...(key ? { apiKey: key } : {}),
            customHeaders,
          });
    return { ok: true, models: list };
  } catch (err) {
    return { ok: false, error: errorText(err) };
  }
}

export function mergeImportedModels(
  prev: readonly CredentialModel[],
  chosen: readonly CredentialModelInfo[],
  protocol: CredentialProtocol,
): CredentialModel[] {
  const next = prev.map((m) => ({ ...m, protocols: [...m.protocols] }));
  for (const info of chosen) {
    const found = next.find((m) => m.id === info.id);
    if (found) {
      if (!found.protocols.includes(protocol)) found.protocols.push(protocol);
    } else {
      next.push({
        id: info.id,
        name: info.name || info.id,
        protocols: [protocol],
        defaultPerm: 'workspace-auto',
        enabled: true,
      });
    }
  }
  return next;
}

export function mergeManualModel(
  prev: readonly CredentialModel[],
  id: string,
  defaults: readonly CredentialProtocol[],
): CredentialModel[] {
  const next = prev.map((m) => ({ ...m, protocols: [...m.protocols] }));
  const found = next.find((m) => m.id === id);
  if (found) {
    for (const p of defaults) {
      if (!found.protocols.includes(p)) found.protocols.push(p);
    }
    return next;
  }
  return [
    ...next,
    { id, name: id, protocols: [...defaults], defaultPerm: 'workspace-auto', enabled: true },
  ];
}
