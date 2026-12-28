import type {
  CredentialAdapterId,
  CredentialModel,
  CredentialModelPricing,
  CredentialProtocol,
  CredentialPublic,
} from '@super-agent/protocol';
import type {
  CredentialEndpointInput,
  CredentialModelInput,
} from '../../lib/credentials-api.ts';
import { t } from '../../i18n/index.ts';
import {
  filterCompatibleEnabledAdapters,
  isCredentialHttpUrl,
  normalizeCredentialBaseUrl,
} from '../../lib/credential-endpoints.ts';
import {
  HIDDEN_LEGACY_PROTOCOLS,
  PROTOCOL_META,
  parsePricingDraft,
  type EndpointRow,
  type PricingDraft,
} from './credential-ui-helpers.ts';

export interface BuildApiCredentialPayloadParams {
  credential: CredentialPublic | null;
  name: string;
  apiKey: string;
  sharedBaseUrl: string;
  endpointRows: readonly EndpointRow[];
  models: readonly CredentialModel[];
  pricingDrafts: Record<string, PricingDraft>;
  customHeaders: Record<string, string>;
  invalidHeaderLine?: number;
  fixAnthropicUsage: boolean;
  selectedAdapters: readonly CredentialAdapterId[];
  checkedProtocols: readonly CredentialProtocol[];
  nodeMode: 'all' | 'specific';
  selectedNodeIds: readonly string[];
}

export type BuildApiCredentialPayloadResult =
  | {
      ok: true;
      apiKey: string;
      payload: {
        name: string;
        baseUrl: string;
        endpoints: CredentialEndpointInput[];
        models: CredentialModelInput[];
        customHeaders: Record<string, string>;
        fixAnthropicUsage: boolean;
        enabledAdapters: CredentialAdapterId[];
        nodeIds: string[];
      };
    }
  | {
      ok: false;
      error: string;
      openHeaders?: boolean;
      openPricingModelId?: string;
    };

export function buildApiCredentialPayload(
  params: BuildApiCredentialPayloadParams,
): BuildApiCredentialPayloadResult {
  const trimmedName = params.name.trim();
  if (!trimmedName) return { ok: false, error: t('请填写凭据名称') };

  if (params.invalidHeaderLine !== undefined) {
    return {
      ok: false,
      openHeaders: true,
      error: t('自定义请求头格式有误：第 {line} 行应为「Header: Value」', {
        line: params.invalidHeaderLine,
      }),
    };
  }

  const sharedRaw = params.sharedBaseUrl.trim();
  if (sharedRaw && !isCredentialHttpUrl(sharedRaw)) {
    return { ok: false, error: t('Base URL 需为 http(s):// 开头的完整地址') };
  }

  const endpointsPayload: CredentialEndpointInput[] = [];
  for (const row of params.endpointRows) {
    const rawUrl = (row.custom ? row.overrideUrl : params.sharedBaseUrl).trim();
    if (!rawUrl) {
      if (row.enabled) return { ok: false, error: t('已启用的协议必须填写 Base URL') };
      continue;
    }
    if (!isCredentialHttpUrl(rawUrl)) {
      return {
        ok: false,
        error: t('{protocol} 的 Base URL 需为 http(s):// 地址', {
          protocol: PROTOCOL_META[row.protocol].label,
        }),
      };
    }
    endpointsPayload.push({
      protocol: row.protocol,
      baseUrl: normalizeCredentialBaseUrl(row.protocol, rawUrl),
      enabled: row.enabled,
    });
  }

  for (const ep of params.credential?.endpoints ?? []) {
    if (HIDDEN_LEGACY_PROTOCOLS.includes(ep.protocol) && ep.baseUrl.trim()) {
      endpointsPayload.push({
        protocol: ep.protocol,
        baseUrl: ep.baseUrl.trim(),
        enabled: ep.enabled !== false,
      });
    }
  }

  const modelsPayload: CredentialModelInput[] = [];
  for (const m of params.models) {
    const draft = params.pricingDrafts[m.id];
    let pricingOut: CredentialModelPricing | null | undefined;
    if (!draft || !draft.touched) pricingOut = m.pricing;
    else if (draft.cleared) pricingOut = null;
    else {
      const parsed = parsePricingDraft(draft);
      if (parsed.error) {
        return {
          ok: false,
          openPricingModelId: m.id,
          error: t('模型「{model}」单价无效：{error}', {
            model: m.name || m.id,
            error: parsed.error,
          }),
        };
      }
      pricingOut = parsed.allEmpty ? null : parsed.pricing;
    }
    const next: CredentialModelInput = { ...m, name: m.name.trim() || m.id };
    if (pricingOut === undefined) delete next.pricing;
    else next.pricing = pricingOut;
    modelsPayload.push(next);
  }

  return {
    ok: true,
    apiKey: params.apiKey.trim(),
    payload: {
      name: trimmedName,
      baseUrl: sharedRaw,
      endpoints: endpointsPayload,
      models: modelsPayload,
      customHeaders: params.customHeaders,
      fixAnthropicUsage: params.fixAnthropicUsage,
      enabledAdapters: filterCompatibleEnabledAdapters(
        [...params.selectedAdapters],
        [...params.checkedProtocols],
      ),
      nodeIds: params.nodeMode === 'all' ? [] : [...params.selectedNodeIds],
    },
  };
}
