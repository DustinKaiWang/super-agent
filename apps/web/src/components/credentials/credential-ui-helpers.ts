import type {
  CredentialAdapterId,
  CredentialModelPricing,
  CredentialNodeStatus,
  CredentialProtocol,
  CredentialPublic,
  ModelPricingPreset,
} from '@super-agent/protocol';
import { t } from '../../i18n/index.ts';
import {
  VISIBLE_ENDPOINT_PROTOCOLS,
  normalizeCredentialBaseUrl,
} from '../../lib/credential-endpoints.ts';

export const PROTOCOL_ORDER: CredentialProtocol[] = [...VISIBLE_ENDPOINT_PROTOCOLS];

/** Legacy protocol kept for backward compatibility, hidden from the UI. */
export const HIDDEN_LEGACY_PROTOCOLS: CredentialProtocol[] = ['openai-audio'];

/** Pure upstream protocol labels — zero engine/SDK/CLI coupling. */
export const PROTOCOL_META: Record<CredentialProtocol, { label: string; short: string }> = {
  anthropic: { label: 'Anthropic', short: 'Anthropic' },
  'openai-responses': { label: 'OpenAI Responses', short: 'Responses' },
  'openai-chat': { label: 'OpenAI Chat', short: 'Chat' },
  'openai-audio': { label: 'OpenAI Audio', short: 'Audio' },
};

export const ALL_ADAPTER_IDS: readonly CredentialAdapterId[] = [
  'claude-code',
  'codex',
  'pi',
  'antigravity',
  'grok-build',
];

export const ADAPTER_META: Record<
  CredentialAdapterId,
  { label: string; requiredProtocolsLabel: string; subscriptionOnly?: boolean }
> = {
  'claude-code': {
    label: 'Claude Code',
    requiredProtocolsLabel: 'Anthropic',
  },
  codex: {
    label: 'Codex',
    requiredProtocolsLabel: 'OpenAI Responses',
  },
  pi: {
    label: 'Pi',
    requiredProtocolsLabel: 'Anthropic / OpenAI Responses / OpenAI Chat',
  },
  antigravity: {
    label: 'Antigravity',
    requiredProtocolsLabel: '仅节点订阅',
    subscriptionOnly: true,
  },
  'grok-build': {
    label: 'Grok Build',
    requiredProtocolsLabel: 'OpenAI Chat / OpenAI Responses',
  },
};

export const SUBSCRIPTION_AUTH_LABEL: Record<string, string> = {
  ready: '已认证',
  missing: '未检测到 CLI / 未登录',
  offline: '节点离线',
  unknown: '待检测',
};

export interface TestState {
  testing?: boolean;
  ok?: boolean;
  latencyMs?: number;
  statusCode?: number;
  error?: string;
}

export type CardTestStates = Record<string, Record<string, TestState>>;

export interface EndpointRow {
  protocol: CredentialProtocol;
  enabled: boolean;
  custom: boolean;
  overrideUrl: string;
}

export function effectiveRowUrl(row: EndpointRow, sharedBaseUrl: string): string {
  return normalizeCredentialBaseUrl(
    row.protocol,
    row.custom ? row.overrideUrl : sharedBaseUrl,
  );
}

export interface ParsedHeaders {
  headers: Record<string, string>;
  invalidLines: number[];
}

const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

export function formatCustomHeaders(headers: Record<string, string>): string {
  return Object.entries(headers)
    .map(([key, value]) => `${key}: ${value}`)
    .join('\n');
}

export function parseCustomHeadersText(text: string): ParsedHeaders {
  const headers: Record<string, string> = {};
  const invalidLines: number[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    const colon = line.indexOf(':');
    if (colon <= 0) {
      invalidLines.push(i + 1);
      continue;
    }
    const key = line.slice(0, colon).trim();
    if (!key || !HEADER_NAME_RE.test(key)) {
      invalidLines.push(i + 1);
      continue;
    }
    headers[key] = line.slice(colon + 1).trim();
  }
  return { headers, invalidLines };
}

export function enabledProtocolsOf(cred: CredentialPublic): CredentialProtocol[] {
  return cred.endpoints
    .filter((ep) => ep.enabled !== false && PROTOCOL_ORDER.includes(ep.protocol))
    .map((ep) => ep.protocol);
}

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function isNodeOffline(status: CredentialNodeStatus | undefined): boolean {
  if (!status) return true;
  return status.status === 'offline' || status.status === 'disabled';
}

export function summarizeAdapterCliReadiness(
  adapterId: CredentialAdapterId,
  nodes: readonly CredentialNodeStatus[],
  selectedNodeIds: readonly string[],
): { ready: number; total: number; label: string } {
  const scope =
    selectedNodeIds.length > 0
      ? nodes.filter((n) => selectedNodeIds.includes(n.nodeId))
      : nodes.filter((n) => n.status === 'online' && n.enabled !== false);
  const total = scope.length;
  if (total === 0) return { ready: 0, total: 0, label: t('无匹配节点') };
  const ready = scope.filter((n) => n.cliReady?.[adapterId] === true).length;
  return { ready, total, label: `CLI ${ready}/${total}` };
}

/* ---------- Inline model pricing draft helpers ---------- */

export type PricingCurrency = 'USD' | 'CNY';

const CURRENCY_SYMBOL: Record<PricingCurrency, string> = {
  USD: '$',
  CNY: '¥',
};

export interface PricingDraft {
  currency: PricingCurrency;
  input: string;
  output: string;
  cacheRead: string;
  cacheCreation: string;
  touched: boolean;
  cleared: boolean;
}

function numberToInput(value: number | undefined): string {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : '';
}

export function draftFromPricing(pricing: CredentialModelPricing | undefined): PricingDraft {
  return {
    currency: pricing?.currency === 'CNY' ? 'CNY' : 'USD',
    input: numberToInput(pricing?.inputPerMillion),
    output: numberToInput(pricing?.outputPerMillion),
    cacheRead: numberToInput(pricing?.cacheReadPerMillion),
    cacheCreation: numberToInput(pricing?.cacheCreationPerMillion),
    touched: false,
    cleared: false,
  };
}

export function draftFromPreset(preset: ModelPricingPreset): PricingDraft {
  return {
    ...draftFromPricing(preset.pricing),
    touched: true,
    cleared: false,
  };
}

export interface ParsedPricingDraft {
  pricing?: CredentialModelPricing;
  allEmpty: boolean;
  error?: string;
}

export function parsePricingDraft(draft: PricingDraft): ParsedPricingDraft {
  const entries: Array<{
    label: string;
    raw: string;
    key:
      | 'inputPerMillion'
      | 'outputPerMillion'
      | 'cacheReadPerMillion'
      | 'cacheCreationPerMillion';
  }> = [
    { label: t('输入 / 1M'), raw: draft.input, key: 'inputPerMillion' },
    { label: t('输出 / 1M'), raw: draft.output, key: 'outputPerMillion' },
    { label: t('缓存读 / 1M'), raw: draft.cacheRead, key: 'cacheReadPerMillion' },
    { label: t('缓存写 / 1M'), raw: draft.cacheCreation, key: 'cacheCreationPerMillion' },
  ];
  const pricing: CredentialModelPricing = { currency: draft.currency };
  let allEmpty = true;
  for (const entry of entries) {
    const trimmed = entry.raw.trim();
    if (trimmed === '') continue;
    const num = Number(trimmed);
    if (!Number.isFinite(num)) {
      return {
        allEmpty: false,
        error: t('{field} 请输入有效数字', { field: entry.label }),
      };
    }
    if (num < 0) {
      return {
        allEmpty: false,
        error: t('{field} 不能为负数', { field: entry.label }),
      };
    }
    pricing[entry.key] = num;
    allEmpty = false;
  }
  if (allEmpty) return { allEmpty: true };
  return { allEmpty: false, pricing };
}

function formatCompactPrice(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '—';
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0) return trimmed;
  return Number.isInteger(num) ? String(num) : String(Number(num.toFixed(4)));
}

export function pricingSummary(draft: PricingDraft): string | null {
  const hasAny =
    draft.input.trim() !== '' ||
    draft.output.trim() !== '' ||
    draft.cacheRead.trim() !== '' ||
    draft.cacheCreation.trim() !== '';
  if (!hasAny) return null;
  const sym = CURRENCY_SYMBOL[draft.currency];
  return `${sym}${formatCompactPrice(draft.input)}/${formatCompactPrice(draft.output)}`;
}

export function pricingFullTitle(draft: PricingDraft): string {
  const sym = CURRENCY_SYMBOL[draft.currency];
  const part = (value: string) => (value.trim() ? `${sym}${formatCompactPrice(value)}` : '—');
  return t('每 1M Tokens：输入 {input} · 输出 {output} · 缓存读 {cacheRead} · 缓存写 {cacheCreation}', {
    input: part(draft.input),
    output: part(draft.output),
    cacheRead: part(draft.cacheRead),
    cacheCreation: part(draft.cacheCreation),
  });
}

export function isInvalidPriceValue(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const num = Number(trimmed);
  return !Number.isFinite(num) || num < 0;
}

export function presetMatchesModelId(pattern: string, modelId: string): boolean {
  const trimmed = pattern.trim();
  if (!trimmed) return false;
  if (trimmed.includes('*')) {
    const escaped = trimmed.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    try {
      if (new RegExp(`^${escaped}$`, 'i').test(modelId)) return true;
    } catch {
      /* fall through */
    }
  }
  try {
    return new RegExp(trimmed, 'i').test(modelId);
  } catch {
    return modelId.toLowerCase().includes(trimmed.toLowerCase());
  }
}
