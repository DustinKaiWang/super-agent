import type { DatabaseSync } from 'node:sqlite';
import {
  GLOBAL_PROJECT_ID,
  normalizeUsageQuad,
  type CredentialModelPricing,
  type SessionSubtreeUsage,
  type UsageBreakdownItem,
  type UsageBreakdownResponse,
  type UsageCurrencyMap,
  type UsageDailyPoint,
  type UsageGroupBy,
  type UsageLedgerChannel,
  type UsageLedgerRole,
  type UsagePrecision,
  type UsageRange,
  type UsageRawInput,
  type UsageSessionItem,
  type UsageSummaryResponse,
  type UsageTopSessionsResponse,
} from '@super-agent/protocol';
import type { SuperAgentDb } from '../db.js';

const BACKFILL_FLAG_KEY = 'usage_ledger_backfilled_v1';
const ALERT_NOTIFIED_DAY_KEY = 'usage_daily_alert_notified_day';

/* ============================================================
   SCHEMA
   ============================================================ */

const LEDGER_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS token_usage_ledger (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL,
    day_local TEXT NOT NULL,
    session_id TEXT NOT NULL,
    parent_session_id TEXT,
    project_id TEXT NOT NULL,
    role TEXT NOT NULL,
    channel TEXT NOT NULL,
    node_id TEXT NOT NULL,
    harness_id TEXT NOT NULL,
    adapter_id TEXT NOT NULL,
    credential_id TEXT,
    model_id TEXT NOT NULL,
    uncached_input_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    reasoning_tokens INTEGER NOT NULL DEFAULT 0,
    total_tokens INTEGER NOT NULL DEFAULT 0,
    reported_cost_usd REAL,
    context_tokens INTEGER,
    source TEXT NOT NULL DEFAULT 'live'
  );
  CREATE INDEX IF NOT EXISTS idx_usage_ledger_created_at ON token_usage_ledger(created_at);
  CREATE INDEX IF NOT EXISTS idx_usage_ledger_day_local ON token_usage_ledger(day_local);
  CREATE INDEX IF NOT EXISTS idx_usage_ledger_project_day ON token_usage_ledger(project_id, day_local);
  CREATE INDEX IF NOT EXISTS idx_usage_ledger_session ON token_usage_ledger(session_id);
  CREATE INDEX IF NOT EXISTS idx_usage_ledger_parent ON token_usage_ledger(parent_session_id);
`;

/* ============================================================
   HELPERS
   ============================================================ */

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** Local calendar day (`YYYY-MM-DD`) for a date, avoiding UTC day drift. */
export function localDayString(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function parseLocalDay(day: string): Date {
  const [y, m, d] = day.split('-').map((part) => Number(part));
  return new Date(y || 1970, (m || 1) - 1, d || 1);
}

function addLocalDays(day: string, delta: number): string {
  const date = parseLocalDay(day);
  date.setDate(date.getDate() + delta);
  return localDayString(date);
}

function enumerateLocalDays(start: string, end: string): string[] {
  const out: string[] = [];
  let cursor = start;
  // Guard against pathological/cyclic ranges.
  for (let i = 0; i < 400; i++) {
    out.push(cursor);
    if (cursor === end) break;
    cursor = addLocalDays(cursor, 1);
  }
  return out;
}

function toNumber(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function emptyCurrencyMap(): UsageCurrencyMap {
  return { USD: 0, CNY: 0 };
}

function addCurrency(
  target: UsageCurrencyMap,
  currency: 'USD' | 'CNY',
  amount: number,
): void {
  target[currency] = (target[currency] ?? 0) + amount;
}

interface RangeFilter {
  clause: string;
  params: string[];
  /** Explicit chronological days to fill (today/7d/30d); null for `all`. */
  explicitDays: string[] | null;
}

function buildRangeFilter(
  range: UsageRange,
  projectId: string | null | undefined,
  today: string,
): RangeFilter {
  const clauses = ['1 = 1'];
  const params: string[] = [];
  let explicitDays: string[] | null = null;

  if (range === 'today') {
    explicitDays = [today];
    clauses.push('day_local >= ? AND day_local <= ?');
    params.push(today, today);
  } else if (range === '7d') {
    const start = addLocalDays(today, -6);
    explicitDays = enumerateLocalDays(start, today);
    clauses.push('day_local >= ? AND day_local <= ?');
    params.push(start, today);
  } else if (range === '30d') {
    const start = addLocalDays(today, -29);
    explicitDays = enumerateLocalDays(start, today);
    clauses.push('day_local >= ? AND day_local <= ?');
    params.push(start, today);
  }
  // `all`: no date restriction.

  const pid = (projectId ?? '').trim();
  if (pid) {
    clauses.push('project_id = ?');
    params.push(pid);
  }
  return { clause: `WHERE ${clauses.join(' AND ')}`, params, explicitDays };
}

/* ============================================================
   COST ESTIMATION
   ============================================================ */

interface PricingIndex {
  byCredentialModel: Map<string, CredentialModelPricing>;
  byModel: Map<string, CredentialModelPricing[]>;
}

interface TokenQuadSums {
  uncachedInputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  outputTokens: number;
}

/**
 * Estimate cost for one token quad using explicit credential pricing.
 * Returns `null` when neither input nor output unit price is configured.
 */
export function estimateUsageCost(
  tokens: TokenQuadSums,
  pricing: CredentialModelPricing,
): { currency: 'USD' | 'CNY'; amount: number } | null {
  const inputRate = pricing.inputPerMillion;
  const outputRate = pricing.outputPerMillion;
  if (inputRate === undefined && outputRate === undefined) return null;
  const inRate = inputRate ?? 0;
  const outRate = outputRate ?? 0;
  const cacheReadRate = pricing.cacheReadPerMillion ?? inRate;
  const cacheCreationRate = pricing.cacheCreationPerMillion ?? inRate;
  const amount =
    (tokens.uncachedInputTokens * inRate +
      tokens.cacheReadTokens * cacheReadRate +
      tokens.cacheCreationTokens * cacheCreationRate +
      tokens.outputTokens * outRate) /
    1_000_000;
  return { currency: pricing.currency ?? 'USD', amount };
}

/* ============================================================
   CSV ESCAPING
   ============================================================ */

/** Escape one CSV cell, neutralizing spreadsheet formula injection. */
export function escapeCsvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  let text = String(value);
  // Prefix risky leading characters (=, +, -, @, tab, CR) so spreadsheets treat
  // the cell as literal text rather than a formula.
  if (/^[\s]*[=+\-@]/.test(text) || /^[\t\r]/.test(text)) {
    text = `'${text}`;
  }
  if (/[",\r\n]/.test(text)) {
    text = `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

/* ============================================================
   LEDGER
   ============================================================ */

export interface UsageLedgerOptions {
  /** Injectable clock for tests. */
  now?: () => Date;
}

export interface UsageLedgerTurnInput {
  createdAt?: string;
  sessionId: string;
  parentSessionId?: string | null;
  projectId: string;
  role: UsageLedgerRole;
  channel: UsageLedgerChannel;
  nodeId: string;
  harnessId: string;
  adapterId: string;
  credentialId?: string | null;
  modelId: string;
  usage: UsageRawInput;
  reportedCostUsd?: number | null;
  contextTokens?: number | null;
  source?: 'live' | 'backfill';
}

export interface UsageLedgerRecordResult {
  id: number;
  dayLocal: string;
  totalTokens: number;
}

export interface DailyAlertCheckResult {
  dayLocal: string;
  todayTokens: number;
  dailyTokenLimit: number | null;
  exceeded: boolean;
  /** True only the first check on a day that crosses the configured limit. */
  shouldNotify: boolean;
}

export interface UsageQueryParams {
  range: UsageRange;
  projectId?: string | null;
}

export interface UsageBreakdownParams extends UsageQueryParams {
  groupBy: UsageGroupBy;
}

export interface UsageTopSessionsParams extends UsageQueryParams {
  limit?: number;
}

interface LedgerRow {
  id: number;
  created_at: string;
  day_local: string;
  session_id: string;
  parent_session_id: string | null;
  project_id: string;
  role: string;
  channel: string;
  node_id: string;
  harness_id: string;
  adapter_id: string;
  credential_id: string | null;
  model_id: string;
  uncached_input_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  total_tokens: number;
  reported_cost_usd: number | null;
  context_tokens: number | null;
  source: string;
}

interface GroupRow {
  project_id: string;
  model_id: string;
  role: string;
  harness_id: string;
  node_id: string;
  credential_id: string;
  uncached_input_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  output_tokens: number;
  total_tokens: number;
  turn_count: number;
  cost_count: number;
  cost_sum: number | null;
}

const ROLE_LABELS: Record<string, string> = {
  pelican: '鹈鹕总管',
  commander: 'Commander 指挥官',
  operator: 'Operator 执行者',
};

function normalizeRole(raw: string): UsageLedgerRole {
  return raw === 'pelican' || raw === 'operator' ? raw : 'commander';
}

export class UsageLedger {
  private readonly raw: DatabaseSync;
  private readonly now: () => Date;
  /** In-memory mirror of the per-day budget alert dedupe (settings is the durable truth). */
  private readonly alertedDays = new Set<string>();

  constructor(private readonly db: SuperAgentDb, options: UsageLedgerOptions = {}) {
    this.raw = db.getRawDb();
    this.now = options.now ?? (() => new Date());
    this.ensureSchema();
  }

  ensureSchema(): void {
    this.raw.exec(LEDGER_SCHEMA_SQL);
  }

  /* ==================== WRITES ==================== */

  recordTurn(input: UsageLedgerTurnInput): UsageLedgerRecordResult {
    const createdAtRaw = (input.createdAt ?? '').trim();
    let createdDate = createdAtRaw ? new Date(createdAtRaw) : this.now();
    if (Number.isNaN(createdDate.getTime())) createdDate = this.now();
    const createdAt = createdAtRaw && !Number.isNaN(new Date(createdAtRaw).getTime())
      ? createdAtRaw
      : createdDate.toISOString();
    const dayLocal = localDayString(createdDate);

    const quad = normalizeUsageQuad(input.usage, input.adapterId);
    const reported =
      typeof input.reportedCostUsd === 'number' &&
      Number.isFinite(input.reportedCostUsd) &&
      input.reportedCostUsd >= 0
        ? input.reportedCostUsd
        : null;
    const contextTokens =
      typeof input.contextTokens === 'number' &&
      Number.isFinite(input.contextTokens) &&
      input.contextTokens >= 0
        ? Math.round(input.contextTokens)
        : null;
    const credentialId = input.credentialId?.trim() || null;

    const result = this.raw
      .prepare(
        `INSERT INTO token_usage_ledger (
           created_at, day_local, session_id, parent_session_id, project_id,
           role, channel, node_id, harness_id, adapter_id, credential_id, model_id,
           uncached_input_tokens, cache_read_tokens, cache_creation_tokens, output_tokens,
           reasoning_tokens, total_tokens, reported_cost_usd, context_tokens, source
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        createdAt,
        dayLocal,
        input.sessionId,
        input.parentSessionId ?? null,
        input.projectId,
        input.role,
        input.channel,
        input.nodeId,
        input.harnessId,
        input.adapterId,
        credentialId,
        input.modelId,
        quad.uncachedInputTokens,
        quad.cacheReadTokens,
        quad.cacheCreationTokens,
        quad.outputTokens,
        quad.reasoningTokens,
        quad.totalTokens,
        reported,
        contextTokens,
        input.source ?? 'live',
      );

    return {
      id: Number(result.lastInsertRowid),
      dayLocal,
      totalTokens: quad.totalTokens,
    };
  }

  /**
   * One-time idempotent backfill of legacy `sessions.usage_json` rows into the
   * ledger as `source='backfill'` baseline entries. Returns the inserted count.
   */
  backfillFromLegacySessions(): number {
    if (this.db.getSetting(BACKFILL_FLAG_KEY) === '1') return 0;

    const rows = this.raw
      .prepare(
        `SELECT id, project_id, parent_session_id, role, node_id, harness_id, model_id,
                usage_json, created_at, updated_at
         FROM sessions ORDER BY rowid ASC`,
      )
      .all() as Array<Record<string, unknown>>;

    const insert = this.raw.prepare(
      `INSERT INTO token_usage_ledger (
         created_at, day_local, session_id, parent_session_id, project_id,
         role, channel, node_id, harness_id, adapter_id, credential_id, model_id,
         uncached_input_tokens, cache_read_tokens, cache_creation_tokens, output_tokens,
         reasoning_tokens, total_tokens, reported_cost_usd, context_tokens, source
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    let inserted = 0;
    this.raw.exec('BEGIN');
    try {
      for (const row of rows) {
        let usage: Record<string, unknown>;
        try {
          const parsed = JSON.parse(String(row.usage_json ?? '{}'));
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
          usage = parsed as Record<string, unknown>;
        } catch {
          continue;
        }
        const inputTokens = toNumber(usage.inputTokens);
        const outputTokens = toNumber(usage.outputTokens);
        const cacheReadTokens = toNumber(usage.cacheReadTokens);
        const cacheCreationTokens = toNumber(usage.cacheCreationTokens);
        const reasoningTokens = toNumber(usage.reasoningTokens);
        if (
          inputTokens === 0 &&
          outputTokens === 0 &&
          cacheReadTokens === 0 &&
          cacheCreationTokens === 0 &&
          reasoningTokens === 0
        ) {
          continue;
        }

        const harnessId = String(row.harness_id ?? '');
        const adapterId = this.db.getHarnessAdapterId(harnessId) || harnessId;
        const quad = normalizeUsageQuad(
          {
            inputTokens,
            outputTokens,
            cacheReadTokens,
            cacheCreationTokens,
            reasoningTokens,
            ...(typeof usage.inputIncludesCache === 'boolean'
              ? { inputIncludesCache: usage.inputIncludesCache }
              : {}),
          },
          adapterId,
        );
        if (quad.totalTokens <= 0) continue;

        const updatedAt = String(row.updated_at ?? '').trim();
        const createdAtRaw = updatedAt || String(row.created_at ?? '').trim();
        const parsedDate = createdAtRaw ? new Date(createdAtRaw) : this.now();
        const createdAt = Number.isNaN(parsedDate.getTime())
          ? this.now().toISOString()
          : createdAtRaw;
        const dayLocal = localDayString(
          Number.isNaN(parsedDate.getTime()) ? this.now() : parsedDate,
        );

        const projectId = String(row.project_id ?? '');
        // Match live attribution order: operator wins even under GLOBAL_PROJECT_ID.
        const role: UsageLedgerRole =
          row.role === 'operator'
            ? 'operator'
            : projectId === GLOBAL_PROJECT_ID
              ? 'pelican'
              : 'commander';
        const reportedCost =
          typeof usage.costUsd === 'number' &&
          Number.isFinite(usage.costUsd) &&
          usage.costUsd >= 0
            ? usage.costUsd
            : null;

        insert.run(
          createdAt,
          dayLocal,
          String(row.id),
          row.parent_session_id ? String(row.parent_session_id) : null,
          projectId,
          role,
          'web',
          String(row.node_id ?? ''),
          harnessId,
          adapterId,
          this.db.getHarnessPreferredCredentialId(harnessId) ?? null,
          String(row.model_id ?? ''),
          quad.uncachedInputTokens,
          quad.cacheReadTokens,
          quad.cacheCreationTokens,
          quad.outputTokens,
          quad.reasoningTokens,
          quad.totalTokens,
          reportedCost,
          null,
          'backfill',
        );
        inserted += 1;
      }
      this.db.setSetting(BACKFILL_FLAG_KEY, '1');
      this.raw.exec('COMMIT');
    } catch (err) {
      this.raw.exec('ROLLBACK');
      throw err;
    }
    return inserted;
  }

  /* ==================== PRICING ==================== */

  private buildPricingIndex(): PricingIndex {
    const byCredentialModel = new Map<string, CredentialModelPricing>();
    const byModel = new Map<string, CredentialModelPricing[]>();
    let credentials: Array<{
      id: string;
      models: Array<{ id: string; pricing?: CredentialModelPricing }>;
    }>;
    try {
      credentials = this.db.getCredentialStore().listCredentials();
    } catch {
      credentials = [];
    }
    for (const cred of credentials) {
      for (const model of cred.models ?? []) {
        const pricing = model.pricing;
        if (!pricing) continue;
        if (pricing.inputPerMillion === undefined && pricing.outputPerMillion === undefined) {
          continue;
        }
        byCredentialModel.set(`${cred.id}::${model.id}`, pricing);
        const list = byModel.get(model.id) ?? [];
        list.push(pricing);
        byModel.set(model.id, list);
      }
    }
    return { byCredentialModel, byModel };
  }

  private resolvePricing(
    index: PricingIndex,
    credentialId: string | null | undefined,
    modelId: string,
  ): CredentialModelPricing | null {
    const cred = (credentialId ?? '').trim();
    if (cred) {
      return index.byCredentialModel.get(`${cred}::${modelId}`) ?? null;
    }
    const list = index.byModel.get(modelId);
    return list && list.length === 1 ? (list[0] ?? null) : null;
  }

  /* ==================== LABEL LOOKUPS ==================== */

  private loadLabels(): {
    projectNames: Map<string, string>;
    harnesses: Map<string, { name: string; adapterId: string }>;
    nodeNames: Map<string, string>;
    credentialNames: Map<string, string>;
  } {
    const projectNames = new Map<string, string>();
    const projectRows = this.raw
      .prepare('SELECT id, name FROM projects')
      .all() as Array<{ id?: string; name?: string }>;
    for (const row of projectRows) {
      if (row.id) projectNames.set(String(row.id), String(row.name ?? row.id));
    }

    const harnesses = new Map<string, { name: string; adapterId: string }>();
    try {
      for (const harness of this.db.listHarnesses()) {
        harnesses.set(harness.id, {
          name: harness.name || harness.adapterId || harness.id,
          adapterId: harness.adapterId,
        });
      }
    } catch {
      // Labels degrade to raw ids when the harness table is unavailable.
    }

    const nodeNames = new Map<string, string>();
    try {
      for (const node of this.db.listNodes()) {
        nodeNames.set(node.id, node.name || node.id);
      }
    } catch {
      // Ignore.
    }

    const credentialNames = new Map<string, string>();
    try {
      for (const credential of this.db.getCredentialStore().listCredentials()) {
        credentialNames.set(credential.id, credential.name || credential.id);
      }
    } catch {
      // Ignore.
    }

    return { projectNames, harnesses, nodeNames, credentialNames };
  }

  private loadSessionTitles(): Map<string, string> {
    const titles = new Map<string, string>();
    const rows = this.raw
      .prepare('SELECT id, title FROM sessions')
      .all() as Array<{ id?: string; title?: string }>;
    for (const row of rows) {
      if (row.id) titles.set(String(row.id), String(row.title ?? row.id));
    }
    return titles;
  }

  /* ==================== PRECISION ==================== */

  private computePrecision(filter: RangeFilter): UsagePrecision {
    const row = this.raw
      .prepare(
        `SELECT COUNT(*) AS cnt FROM token_usage_ledger ${filter.clause}
         AND (
           source != 'live'
           OR (uncached_input_tokens + cache_read_tokens + cache_creation_tokens + output_tokens) != total_tokens
           OR (total_tokens > 0 AND (uncached_input_tokens + cache_read_tokens + cache_creation_tokens + output_tokens) = 0)
         )`,
      )
      .get(...filter.params) as { cnt?: number } | undefined;
    return toNumber(row?.cnt) > 0 ? 'partial' : 'exact';
  }

  /* ==================== AGGREGATION ==================== */

  getSummary(params: UsageQueryParams): UsageSummaryResponse {
    const now = this.now();
    const today = localDayString(now);
    const filter = buildRangeFilter(params.range, params.projectId, today);

    const totalsRow = this.raw
      .prepare(
        `SELECT
           COALESCE(SUM(uncached_input_tokens), 0) AS uncached,
           COALESCE(SUM(cache_read_tokens), 0) AS cache_read,
           COALESCE(SUM(cache_creation_tokens), 0) AS cache_creation,
           COALESCE(SUM(output_tokens), 0) AS output,
           COALESCE(SUM(reasoning_tokens), 0) AS reasoning,
           COALESCE(SUM(total_tokens), 0) AS total,
           COUNT(*) AS turns,
           COALESCE(SUM(CASE WHEN reported_cost_usd IS NOT NULL THEN 1 ELSE 0 END), 0) AS cost_count,
           SUM(reported_cost_usd) AS cost_sum
         FROM token_usage_ledger ${filter.clause}`,
      )
      .get(...filter.params) as Record<string, unknown> | undefined;

    const uncached = toNumber(totalsRow?.uncached);
    const cacheRead = toNumber(totalsRow?.cache_read);
    const cacheCreation = toNumber(totalsRow?.cache_creation);
    const output = toNumber(totalsRow?.output);
    const reasoning = toNumber(totalsRow?.reasoning);
    const totalTokens = toNumber(totalsRow?.total);
    const turnCount = toNumber(totalsRow?.turns);
    const totalInput = uncached + cacheRead + cacheCreation;
    const cacheHitRate = totalInput > 0 ? cacheRead / totalInput : 0;
    const costCount = toNumber(totalsRow?.cost_count);
    const reportedCostUsd = costCount > 0 ? toNumber(totalsRow?.cost_sum) : null;

    const roleRows = this.raw
      .prepare(
        `SELECT role, COALESCE(SUM(total_tokens), 0) AS tokens
         FROM token_usage_ledger ${filter.clause}
         GROUP BY role`,
      )
      .all(...filter.params) as Array<{ role?: string; tokens?: number }>;
    let pelicanTokens = 0;
    let commanderTokens = 0;
    let operatorTokens = 0;
    for (const row of roleRows) {
      const tokens = toNumber(row.tokens);
      if (row.role === 'pelican') pelicanTokens += tokens;
      else if (row.role === 'operator') operatorTokens += tokens;
      else commanderTokens += tokens;
    }
    const strongTokens = pelicanTokens + commanderTokens;
    const weakTokens = operatorTokens;
    const weakRatio = totalTokens > 0 ? weakTokens / totalTokens : 0;

    const pricingIndex = this.buildPricingIndex();
    const costRows = this.raw
      .prepare(
        `SELECT COALESCE(credential_id, '') AS credential_id, model_id,
           COALESCE(SUM(uncached_input_tokens), 0) AS uncached,
           COALESCE(SUM(cache_read_tokens), 0) AS cache_read,
           COALESCE(SUM(cache_creation_tokens), 0) AS cache_creation,
           COALESCE(SUM(output_tokens), 0) AS output
         FROM token_usage_ledger ${filter.clause}
         GROUP BY COALESCE(credential_id, ''), model_id`,
      )
      .all(...filter.params) as Array<Record<string, unknown>>;
    const estimatedByCurrency = emptyCurrencyMap();
    for (const row of costRows) {
      const pricing = this.resolvePricing(
        pricingIndex,
        String(row.credential_id ?? ''),
        String(row.model_id ?? ''),
      );
      if (!pricing) continue;
      const estimated = estimateUsageCost(
        {
          uncachedInputTokens: toNumber(row.uncached),
          cacheReadTokens: toNumber(row.cache_read),
          cacheCreationTokens: toNumber(row.cache_creation),
          outputTokens: toNumber(row.output),
        },
        pricing,
      );
      if (estimated) addCurrency(estimatedByCurrency, estimated.currency, estimated.amount);
    }

    const trendRows = this.raw
      .prepare(
        `SELECT day_local, role,
           COALESCE(SUM(total_tokens), 0) AS total,
           COALESCE(SUM(uncached_input_tokens), 0) AS uncached,
           COALESCE(SUM(cache_read_tokens), 0) AS cache_read,
           COALESCE(SUM(cache_creation_tokens), 0) AS cache_creation,
           COALESCE(SUM(output_tokens), 0) AS output,
           COUNT(*) AS turns
         FROM token_usage_ledger ${filter.clause}
         GROUP BY day_local, role
         ORDER BY day_local ASC`,
      )
      .all(...filter.params) as Array<Record<string, unknown>>;

    const dayMap = new Map<string, UsageDailyPoint>();
    const ensureDay = (day: string): UsageDailyPoint => {
      let point = dayMap.get(day);
      if (!point) {
        point = {
          date: day,
          strongTokens: 0,
          weakTokens: 0,
          totalTokens: 0,
          uncachedInputTokens: 0,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 0,
          turnCount: 0,
        };
        dayMap.set(day, point);
      }
      return point;
    };
    for (const row of trendRows) {
      const day = String(row.day_local ?? '');
      if (!day) continue;
      const point = ensureDay(day);
      const tokens = toNumber(row.total);
      if (row.role === 'operator') point.weakTokens += tokens;
      else point.strongTokens += tokens;
      point.totalTokens += tokens;
      point.uncachedInputTokens += toNumber(row.uncached);
      point.cacheReadTokens += toNumber(row.cache_read);
      point.cacheCreationTokens += toNumber(row.cache_creation);
      point.outputTokens += toNumber(row.output);
      point.turnCount += toNumber(row.turns);
    }

    const trend: UsageDailyPoint[] = filter.explicitDays
      ? filter.explicitDays.map((day) => dayMap.get(day) ?? ensureEmptyDay(day))
      : [...dayMap.values()].sort((a, b) => a.date.localeCompare(b.date));

    const alertSettings = this.db.getUsageAlertSettings();
    const dailyTokenLimit = alertSettings.dailyTokenLimit ?? null;
    const todayTokens = this.sumTokensForDay(today);
    const exceeded =
      dailyTokenLimit !== null && dailyTokenLimit > 0 && todayTokens >= dailyTokenLimit;

    return {
      range: params.range,
      projectId: (params.projectId ?? '').trim() || null,
      totals: {
        totalTokens,
        totalInputTokens: totalInput,
        uncachedInputTokens: uncached,
        cacheReadTokens: cacheRead,
        cacheCreationTokens: cacheCreation,
        outputTokens: output,
        reasoningTokens: reasoning,
        cacheHitRate,
        cacheSavedTokens: cacheRead,
        turnCount,
      },
      roleSplit: {
        strongTokens,
        weakTokens,
        pelicanTokens,
        commanderTokens,
        operatorTokens,
        weakRatio,
      },
      costs: {
        reportedCostUsd,
        estimatedByCurrency,
      },
      alert: {
        dailyTokenLimit,
        todayTokens,
        exceeded,
      },
      trend,
    };
  }

  getBreakdown(params: UsageBreakdownParams): UsageBreakdownResponse {
    const today = localDayString(this.now());
    const filter = buildRangeFilter(params.range, params.projectId, today);
    const precision = this.computePrecision(filter);

    const rows = this.raw
      .prepare(
        `SELECT project_id, model_id, role, harness_id, node_id,
           COALESCE(credential_id, '') AS credential_id,
           COALESCE(SUM(uncached_input_tokens), 0) AS uncached_input_tokens,
           COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
           COALESCE(SUM(cache_creation_tokens), 0) AS cache_creation_tokens,
           COALESCE(SUM(output_tokens), 0) AS output_tokens,
           COALESCE(SUM(total_tokens), 0) AS total_tokens,
           COUNT(*) AS turn_count,
           COALESCE(SUM(CASE WHEN reported_cost_usd IS NOT NULL THEN 1 ELSE 0 END), 0) AS cost_count,
           SUM(reported_cost_usd) AS cost_sum
         FROM token_usage_ledger ${filter.clause}
         GROUP BY project_id, model_id, role, harness_id, node_id, COALESCE(credential_id, '')`,
      )
      .all(...filter.params) as unknown as GroupRow[];

    const pricingIndex = this.buildPricingIndex();
    interface Acc {
      key: string;
      totalTokens: number;
      uncached: number;
      cacheRead: number;
      cacheCreation: number;
      output: number;
      turnCount: number;
      costCount: number;
      costSum: number;
      estimated: UsageCurrencyMap;
    }
    const accMap = new Map<string, Acc>();
    for (const row of rows) {
      const key =
        params.groupBy === 'project'
          ? String(row.project_id ?? '')
          : params.groupBy === 'model'
            ? String(row.model_id ?? '')
            : params.groupBy === 'role'
              ? String(row.role ?? '')
              : params.groupBy === 'harness'
                ? String(row.harness_id ?? '')
                : params.groupBy === 'node'
                  ? String(row.node_id ?? '')
                  : String(row.credential_id ?? '');
      let acc = accMap.get(key);
      if (!acc) {
        acc = {
          key,
          totalTokens: 0,
          uncached: 0,
          cacheRead: 0,
          cacheCreation: 0,
          output: 0,
          turnCount: 0,
          costCount: 0,
          costSum: 0,
          estimated: emptyCurrencyMap(),
        };
        accMap.set(key, acc);
      }
      const uncached = toNumber(row.uncached_input_tokens);
      const cacheRead = toNumber(row.cache_read_tokens);
      const cacheCreation = toNumber(row.cache_creation_tokens);
      const output = toNumber(row.output_tokens);
      acc.uncached += uncached;
      acc.cacheRead += cacheRead;
      acc.cacheCreation += cacheCreation;
      acc.output += output;
      acc.totalTokens += toNumber(row.total_tokens);
      acc.turnCount += toNumber(row.turn_count);
      const rowCostCount = toNumber(row.cost_count);
      acc.costCount += rowCostCount;
      if (rowCostCount > 0) acc.costSum += toNumber(row.cost_sum);

      const pricing = this.resolvePricing(
        pricingIndex,
        String(row.credential_id ?? ''),
        String(row.model_id ?? ''),
      );
      if (pricing) {
        const estimated = estimateUsageCost(
          {
            uncachedInputTokens: uncached,
            cacheReadTokens: cacheRead,
            cacheCreationTokens: cacheCreation,
            outputTokens: output,
          },
          pricing,
        );
        if (estimated) addCurrency(acc.estimated, estimated.currency, estimated.amount);
      }
    }

    const labels = this.loadLabels();
    const items: UsageBreakdownItem[] = [];
    for (const acc of accMap.values()) {
      let label = acc.key || '—';
      let sublabel: string | undefined;
      if (params.groupBy === 'project') {
        label = labels.projectNames.get(acc.key) ?? (acc.key || '未知项目');
      } else if (params.groupBy === 'model') {
        label = acc.key || '未知模型';
      } else if (params.groupBy === 'role') {
        label = ROLE_LABELS[acc.key] ?? (acc.key || '未知角色');
        sublabel = acc.key || undefined;
      } else if (params.groupBy === 'harness') {
        const harness = labels.harnesses.get(acc.key);
        label = harness?.name ?? (acc.key || '未知引擎');
        if (harness?.adapterId && harness.adapterId !== harness.name) sublabel = harness.adapterId;
      } else if (params.groupBy === 'node') {
        label = labels.nodeNames.get(acc.key) ?? (acc.key || '未知节点');
      } else if (params.groupBy === 'credential') {
        if (!acc.key) label = '未绑定凭据';
        else label = labels.credentialNames.get(acc.key) ?? acc.key;
      }
      const inputTotal = acc.uncached + acc.cacheRead + acc.cacheCreation;
      items.push({
        key: acc.key,
        label,
        ...(sublabel ? { sublabel } : {}),
        totalTokens: acc.totalTokens,
        uncachedInputTokens: acc.uncached,
        cacheReadTokens: acc.cacheRead,
        cacheCreationTokens: acc.cacheCreation,
        outputTokens: acc.output,
        cacheHitRate: inputTotal > 0 ? acc.cacheRead / inputTotal : 0,
        turnCount: acc.turnCount,
        reportedCostUsd: acc.costCount > 0 ? acc.costSum : null,
        estimatedByCurrency: acc.estimated,
      });
    }
    items.sort(
      (a, b) => b.totalTokens - a.totalTokens || a.key.localeCompare(b.key),
    );

    return {
      range: params.range,
      projectId: (params.projectId ?? '').trim() || null,
      groupBy: params.groupBy,
      precision,
      items,
    };
  }

  getTopSessions(params: UsageTopSessionsParams): UsageTopSessionsResponse {
    const today = localDayString(this.now());
    const filter = buildRangeFilter(params.range, params.projectId, today);
    const precision = this.computePrecision(filter);
    const rawLimit = params.limit === undefined ? 20 : params.limit;
    const limit = Math.max(1, Math.min(100, Math.trunc(Number.isFinite(rawLimit) ? rawLimit : 20)));

    const rows = this.raw
      .prepare(
        `SELECT session_id, role, project_id, harness_id, model_id,
           COALESCE(credential_id, '') AS credential_id,
           COALESCE(SUM(uncached_input_tokens), 0) AS uncached_input_tokens,
           COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
           COALESCE(SUM(cache_creation_tokens), 0) AS cache_creation_tokens,
           COALESCE(SUM(output_tokens), 0) AS output_tokens,
           COALESCE(SUM(total_tokens), 0) AS total_tokens,
           COUNT(*) AS turn_count,
           MAX(created_at) AS last_used_at,
           COALESCE(SUM(CASE WHEN reported_cost_usd IS NOT NULL THEN 1 ELSE 0 END), 0) AS cost_count,
           SUM(reported_cost_usd) AS cost_sum
         FROM token_usage_ledger ${filter.clause}
         GROUP BY session_id, role, project_id, harness_id, model_id, COALESCE(credential_id, '')`,
      )
      .all(...filter.params) as Array<Record<string, unknown>>;

    const pricingIndex = this.buildPricingIndex();
    interface SessionAcc {
      sessionId: string;
      role: UsageLedgerRole;
      projectId: string;
      modelId: string;
      harnessId: string;
      dominantTokens: number;
      totalTokens: number;
      uncached: number;
      cacheRead: number;
      cacheCreation: number;
      output: number;
      turnCount: number;
      costCount: number;
      costSum: number;
      estimated: UsageCurrencyMap;
      lastUsedAt: string;
    }
    const accMap = new Map<string, SessionAcc>();
    for (const row of rows) {
      const sessionId = String(row.session_id ?? '');
      if (!sessionId) continue;
      const rowTotal = toNumber(row.total_tokens);
      const lastUsedAt = String(row.last_used_at ?? '');
      let acc = accMap.get(sessionId);
      if (!acc) {
        acc = {
          sessionId,
          role: normalizeRole(String(row.role ?? '')),
          projectId: String(row.project_id ?? ''),
          modelId: String(row.model_id ?? ''),
          harnessId: String(row.harness_id ?? ''),
          dominantTokens: -1,
          totalTokens: 0,
          uncached: 0,
          cacheRead: 0,
          cacheCreation: 0,
          output: 0,
          turnCount: 0,
          costCount: 0,
          costSum: 0,
          estimated: emptyCurrencyMap(),
          lastUsedAt: '',
        };
        accMap.set(sessionId, acc);
      }
      const uncached = toNumber(row.uncached_input_tokens);
      const cacheRead = toNumber(row.cache_read_tokens);
      const cacheCreation = toNumber(row.cache_creation_tokens);
      const output = toNumber(row.output_tokens);
      acc.totalTokens += rowTotal;
      acc.uncached += uncached;
      acc.cacheRead += cacheRead;
      acc.cacheCreation += cacheCreation;
      acc.output += output;
      acc.turnCount += toNumber(row.turn_count);
      if (lastUsedAt > acc.lastUsedAt) acc.lastUsedAt = lastUsedAt;
      const rowCostCount = toNumber(row.cost_count);
      acc.costCount += rowCostCount;
      if (rowCostCount > 0) acc.costSum += toNumber(row.cost_sum);

      if (rowTotal > acc.dominantTokens) {
        acc.dominantTokens = rowTotal;
        acc.role = normalizeRole(String(row.role ?? ''));
        acc.projectId = String(row.project_id ?? '');
        acc.modelId = String(row.model_id ?? '');
        acc.harnessId = String(row.harness_id ?? '');
      }

      const pricing = this.resolvePricing(
        pricingIndex,
        String(row.credential_id ?? ''),
        String(row.model_id ?? ''),
      );
      if (pricing) {
        const estimated = estimateUsageCost(
          {
            uncachedInputTokens: uncached,
            cacheReadTokens: cacheRead,
            cacheCreationTokens: cacheCreation,
            outputTokens: output,
          },
          pricing,
        );
        if (estimated) addCurrency(acc.estimated, estimated.currency, estimated.amount);
      }
    }

    const labels = this.loadLabels();
    const sessionTitles = this.loadSessionTitles();
    const items: UsageSessionItem[] = [...accMap.values()].map((acc) => {
      const inputTotal = acc.uncached + acc.cacheRead + acc.cacheCreation;
      return {
        sessionId: acc.sessionId,
        title: sessionTitles.get(acc.sessionId) ?? acc.sessionId,
        role: acc.role,
        projectId: acc.projectId,
        projectName: labels.projectNames.get(acc.projectId) ?? acc.projectId,
        modelId: acc.modelId,
        harnessId: acc.harnessId,
        totalTokens: acc.totalTokens,
        uncachedInputTokens: acc.uncached,
        cacheReadTokens: acc.cacheRead,
        outputTokens: acc.output,
        cacheHitRate: inputTotal > 0 ? acc.cacheRead / inputTotal : 0,
        turnCount: acc.turnCount,
        reportedCostUsd: acc.costCount > 0 ? acc.costSum : null,
        estimatedByCurrency: acc.estimated,
        lastUsedAt: acc.lastUsedAt || new Date(0).toISOString(),
      };
    });
    items.sort(
      (a, b) =>
        b.totalTokens - a.totalTokens ||
        b.lastUsedAt.localeCompare(a.lastUsedAt) ||
        a.sessionId.localeCompare(b.sessionId),
    );

    return {
      range: params.range,
      projectId: (params.projectId ?? '').trim() || null,
      precision,
      items: items.slice(0, limit),
    };
  }

  getSessionSubtree(sessionId: string): SessionSubtreeUsage {
    const ownRow = this.raw
      .prepare(
        `SELECT COALESCE(SUM(total_tokens), 0) AS total,
                COUNT(*) AS turns,
                COALESCE(SUM(uncached_input_tokens), 0) AS uncached,
                COALESCE(SUM(cache_read_tokens), 0) AS cache_read,
                COALESCE(SUM(cache_creation_tokens), 0) AS cache_creation
         FROM token_usage_ledger WHERE session_id = ?`,
      )
      .get(sessionId) as Record<string, unknown> | undefined;
    const ownTotalTokens = toNumber(ownRow?.total);
    const ownTurnCount = toNumber(ownRow?.turns);
    const ownUncached = toNumber(ownRow?.uncached);
    const ownCacheRead = toNumber(ownRow?.cache_read);
    const ownCacheCreation = toNumber(ownRow?.cache_creation);

    const childRow = this.raw
      .prepare(
        `WITH RECURSIVE child_sessions(sid) AS (
           SELECT DISTINCT session_id FROM token_usage_ledger WHERE parent_session_id = ?
           UNION
           SELECT DISTINCT l.session_id FROM token_usage_ledger l
             JOIN child_sessions cs ON l.parent_session_id = cs.sid
         )
         SELECT
           (SELECT COUNT(*) FROM child_sessions) AS children_count,
           COALESCE(SUM(l.total_tokens), 0) AS total,
           COALESCE(SUM(l.uncached_input_tokens), 0) AS uncached,
           COALESCE(SUM(l.cache_read_tokens), 0) AS cache_read,
           COALESCE(SUM(l.cache_creation_tokens), 0) AS cache_creation
         FROM token_usage_ledger l
         WHERE l.session_id IN (SELECT sid FROM child_sessions)`,
      )
      .get(sessionId) as Record<string, unknown> | undefined;
    const childrenTotalTokens = toNumber(childRow?.total);
    const childrenCount = toNumber(childRow?.children_count);
    const childUncached = toNumber(childRow?.uncached);
    const childCacheRead = toNumber(childRow?.cache_read);
    const childCacheCreation = toNumber(childRow?.cache_creation);

    const combinedInput = ownUncached + ownCacheRead + ownCacheCreation + childUncached + childCacheRead + childCacheCreation;
    const combinedCacheRead = ownCacheRead + childCacheRead;

    return {
      sessionId,
      ownTotalTokens,
      childrenTotalTokens,
      combinedTotalTokens: ownTotalTokens + childrenTotalTokens,
      ownTurnCount,
      childrenCount,
      cacheHitRate: combinedInput > 0 ? combinedCacheRead / combinedInput : 0,
    };
  }

  csvExport(params: UsageQueryParams): string {
    const today = localDayString(this.now());
    const filter = buildRangeFilter(params.range, params.projectId, today);
    const rows = this.raw
      .prepare(
        `SELECT * FROM token_usage_ledger ${filter.clause} ORDER BY created_at ASC, id ASC`,
      )
      .all(...filter.params) as unknown as LedgerRow[];

    const labels = this.loadLabels();
    const sessionTitles = this.loadSessionTitles();
    const pricingIndex = this.buildPricingIndex();

    const header = [
      'createdAt',
      'dayLocal',
      'sessionId',
      'sessionTitle',
      'projectId',
      'projectName',
      'role',
      'channel',
      'nodeId',
      'harnessId',
      'adapterId',
      'credentialId',
      'modelId',
      'uncachedInputTokens',
      'cacheReadTokens',
      'cacheCreationTokens',
      'outputTokens',
      'reasoningTokens',
      'totalTokens',
      'reportedCostUsd',
      'estimatedCost',
      'estimatedCurrency',
      'contextTokens',
      'source',
    ];

    const lines = [header.map(escapeCsvCell).join(',')];
    for (const row of rows) {
      const pricing = this.resolvePricing(pricingIndex, row.credential_id, row.model_id);
      const estimated = pricing
        ? estimateUsageCost(
            {
              uncachedInputTokens: toNumber(row.uncached_input_tokens),
              cacheReadTokens: toNumber(row.cache_read_tokens),
              cacheCreationTokens: toNumber(row.cache_creation_tokens),
              outputTokens: toNumber(row.output_tokens),
            },
            pricing,
          )
        : null;
      const cells: Array<string | number | null | undefined> = [
        row.created_at,
        row.day_local,
        row.session_id,
        sessionTitles.get(row.session_id) ?? '',
        row.project_id,
        labels.projectNames.get(row.project_id) ?? row.project_id,
        row.role,
        row.channel,
        row.node_id,
        labels.harnesses.get(row.harness_id)?.name ?? row.harness_id,
        row.adapter_id,
        row.credential_id ?? '',
        row.model_id,
        toNumber(row.uncached_input_tokens),
        toNumber(row.cache_read_tokens),
        toNumber(row.cache_creation_tokens),
        toNumber(row.output_tokens),
        toNumber(row.reasoning_tokens),
        toNumber(row.total_tokens),
        row.reported_cost_usd === null || row.reported_cost_usd === undefined
          ? ''
          : toNumber(row.reported_cost_usd),
        estimated ? estimated.amount : '',
        estimated ? estimated.currency : '',
        row.context_tokens === null || row.context_tokens === undefined
          ? ''
          : toNumber(row.context_tokens),
        row.source,
      ];
      lines.push(cells.map(escapeCsvCell).join(','));
    }
    return `\uFEFF${lines.join('\r\n')}\r\n`;
  }

  /** Alias matching the aggregation contract name. */
  exportCsv(params: UsageQueryParams): string {
    return this.csvExport(params);
  }

  /* ==================== DAILY ALERT ==================== */

  private sumTokensForDay(dayLocal: string): number {
    const row = this.raw
      .prepare(
        'SELECT COALESCE(SUM(total_tokens), 0) AS tokens FROM token_usage_ledger WHERE day_local = ?',
      )
      .get(dayLocal) as { tokens?: number } | undefined;
    return toNumber(row?.tokens);
  }

  /**
   * Evaluate the daily token budget for the current (or supplied) local day.
   * `shouldNotify` is true at most once per day (deduped in memory + settings).
   */
  dailyAlertCheck(nowDate?: Date): DailyAlertCheckResult {
    const now = nowDate ?? this.now();
    const dayLocal = localDayString(now);
    const todayTokens = this.sumTokensForDay(dayLocal);
    const settings = this.db.getUsageAlertSettings();
    const dailyTokenLimit = settings.dailyTokenLimit ?? null;
    const exceeded =
      dailyTokenLimit !== null && dailyTokenLimit > 0 && todayTokens >= dailyTokenLimit;

    let shouldNotify = false;
    if (exceeded) {
      const alreadyNotified =
        this.alertedDays.has(dayLocal) ||
        this.db.getSetting(ALERT_NOTIFIED_DAY_KEY) === dayLocal;
      if (!alreadyNotified) {
        shouldNotify = true;
        this.alertedDays.add(dayLocal);
        this.db.setSetting(ALERT_NOTIFIED_DAY_KEY, dayLocal);
      }
    }

    return {
      dayLocal,
      todayTokens,
      dailyTokenLimit,
      exceeded,
      shouldNotify,
    };
  }
}

function ensureEmptyDay(date: string): UsageDailyPoint {
  return {
    date,
    strongTokens: 0,
    weakTokens: 0,
    totalTokens: 0,
    uncachedInputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 0,
    turnCount: 0,
  };
}
