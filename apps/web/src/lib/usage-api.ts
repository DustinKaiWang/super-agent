import type {
  SessionSubtreeUsage,
  UsageAlertSettings,
  UsageBreakdownResponse,
  UsageCurrencyMap,
  UsageGroupBy,
  UsageRange,
  UsageSummaryResponse,
  UsageTopSessionsResponse,
} from '@super-agent/protocol';

/* ============================================================
   Token Usage REST client (`/api/usage/*`) + display helpers
   ============================================================ */

export interface UsageAlertSettingsPatch {
  dailyTokenLimit?: number | null;
  feishuCompletionFooter?: boolean;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api/usage${path}`, {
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

function buildQuery(
  params: Record<string, string | number | null | undefined>,
): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === null || value === undefined) continue;
    if (typeof value === 'string' && value.trim() === '') continue;
    search.set(key, String(value));
  }
  const query = search.toString();
  return query ? `?${query}` : '';
}

export async function fetchUsageSummary(
  range: UsageRange,
  projectId?: string | null,
): Promise<UsageSummaryResponse> {
  return request<UsageSummaryResponse>(
    `/summary${buildQuery({ range, projectId })}`,
  );
}

export async function fetchUsageBreakdown(
  range: UsageRange,
  groupBy: UsageGroupBy,
  projectId?: string | null,
): Promise<UsageBreakdownResponse> {
  return request<UsageBreakdownResponse>(
    `/breakdown${buildQuery({ range, groupBy, projectId })}`,
  );
}

export async function fetchUsageSessions(
  range: UsageRange,
  projectId?: string | null,
  limit?: number,
): Promise<UsageTopSessionsResponse> {
  return request<UsageTopSessionsResponse>(
    `/sessions${buildQuery({ range, projectId, limit })}`,
  );
}

export async function fetchUsageSessionSubtree(
  sessionId: string,
): Promise<SessionSubtreeUsage> {
  return request<SessionSubtreeUsage>(
    `/sessions/${encodeURIComponent(sessionId)}/subtree`,
  );
}

export async function fetchUsageAlertSettings(): Promise<UsageAlertSettings> {
  return request<UsageAlertSettings>('/alerts');
}

export async function updateUsageAlertSettings(
  patch: UsageAlertSettingsPatch,
): Promise<UsageAlertSettings> {
  return request<UsageAlertSettings>('/alerts', {
    method: 'PUT',
    body: JSON.stringify(patch),
  });
}

export function getUsageExportCsvUrl(
  range: UsageRange,
  projectId?: string | null,
): string {
  return `/api/usage/export.csv${buildQuery({ range, projectId })}`;
}

/* ============================================================
   Formatting helpers (tokens / percentage / dual-currency cost)
   ============================================================ */

function trimDecimals(value: string): string {
  return value.includes('.') ? value.replace(/0+$/, '').replace(/\.$/, '') : value;
}

/** Compact token count: `1.28M` / `45.2K` / `820`. */
export function formatTokens(value: number): string {
  const n = Number.isFinite(value) ? Math.max(0, value) : 0;
  if (n >= 999_500) return `${trimDecimals((n / 1_000_000).toFixed(2))}M`;
  if (n >= 999.5) return `${trimDecimals((n / 1_000).toFixed(1))}K`;
  return String(Math.round(n));
}

/** Ratio (0–1) formatted as a percentage, trimming redundant trailing zeros. */
export function formatPercent(rate: number, digits = 1): string {
  const pct = Number.isFinite(rate) ? Math.max(0, rate) * 100 : 0;
  return `${trimDecimals(pct.toFixed(digits))}%`;
}

export function formatUsd(amount: number): string {
  const n = Number.isFinite(amount) ? Math.max(0, amount) : 0;
  return `$${n.toFixed(2)}`;
}

export function formatCny(amount: number): string {
  const n = Number.isFinite(amount) ? Math.max(0, amount) : 0;
  return `¥${n.toFixed(2)}`;
}

/**
 * Render both currency buckets independently. Never converts between currencies:
 * a USD estimate stays USD and a CNY estimate stays CNY.
 */
export function formatCostMap(
  map: UsageCurrencyMap | null | undefined,
): string {
  return `${formatUsd(map?.USD ?? 0)} · ${formatCny(map?.CNY ?? 0)}`;
}
