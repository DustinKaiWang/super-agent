import type { DatabaseSync } from 'node:sqlite';
import {
  CredentialEndpointSchema,
  CredentialModelPricingSchema,
  CredentialModelSchema,
  CredentialProtocolSchema,
  adapterToCredentialProtocols,
  normalizeCredentialBaseUrl,
  normalizeCustomHeaders,
  type Credential,
  type CredentialEndpoint,
  type CredentialModel,
  type CredentialModelPricing,
  type CredentialProtocol,
  type CredentialPublic,
  type HarnessCredentialSource,
  type HarnessMode,
  type ModelConfig,
} from '@super-agent/protocol';

const MIGRATION_FLAG_KEY = 'credentials_migration_v1';
const CONTEXT1M_BACKFILL_FLAG_KEY = 'context1m_backfilled_v1';

function nowIso(): string {
  return new Date().toISOString();
}

function makeId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

/**
 * Mask an API key for public display: `sk-••••1234`.
 * Very short secrets are fully masked so no usable bytes leak.
 */
export function maskApiKey(apiKey: string): string {
  const s = apiKey.trim();
  if (!s) return '';
  if (s.length <= 8) return '••••••••';
  const head = s.startsWith('sk-') ? s.slice(0, 3) : s.slice(0, 4);
  return `${head}••••${s.slice(-4)}`;
}

/**
 * Create the `credentials` table (plus `app_settings` when running against a
 * standalone DB). Idempotent; never touches legacy `harnesses` / `models`.
 */
export function initCredentialsSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS credentials (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      api_key TEXT NOT NULL DEFAULT '',
      endpoints_json TEXT NOT NULL DEFAULT '[]',
      models_json TEXT NOT NULL DEFAULT '[]',
      custom_headers TEXT NOT NULL DEFAULT '{}',
      priority INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1,
      fix_anthropic_usage INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
  // Idempotent column addition for databases created before custom headers existed.
  const columns = db.prepare('PRAGMA table_info(credentials)').all() as Array<{
    name?: string;
  }>;
  if (!columns.some((column) => column.name === 'custom_headers')) {
    db.exec(`ALTER TABLE credentials ADD COLUMN custom_headers TEXT NOT NULL DEFAULT '{}'`);
  }
  if (!columns.some((column) => column.name === 'fix_anthropic_usage')) {
    db.exec(
      `ALTER TABLE credentials ADD COLUMN fix_anthropic_usage INTEGER NOT NULL DEFAULT 0`,
    );
  }
}

function safeJsonArray(raw: unknown): unknown[] {
  if (raw === undefined || raw === null || raw === '') return [];
  try {
    const parsed = JSON.parse(String(raw));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function parseEndpoints(raw: unknown): CredentialEndpoint[] {
  const out: CredentialEndpoint[] = [];
  const seen = new Set<string>();
  for (const item of safeJsonArray(raw)) {
    const parsed = CredentialEndpointSchema.safeParse(item);
    if (!parsed.success) continue;
    if (seen.has(parsed.data.protocol)) continue;
    seen.add(parsed.data.protocol);
    out.push(parsed.data);
  }
  return out;
}

/** Normalize endpoint URLs on write, keeping invalid legacy strings untouched. */
function normalizeEndpointInputs(endpoints: CredentialEndpoint[]): CredentialEndpoint[] {
  return endpoints.map((ep) => {
    const trimmed = ep.baseUrl.trim();
    if (!trimmed) return ep;
    const normalized = normalizeCredentialBaseUrl(ep.protocol, trimmed) || trimmed;
    return normalized === ep.baseUrl ? ep : { ...ep, baseUrl: normalized };
  });
}

function hasAnyPricingAmount(pricing: CredentialModelPricing): boolean {
  return (
    pricing.inputPerMillion !== undefined ||
    pricing.outputPerMillion !== undefined ||
    pricing.cacheReadPerMillion !== undefined ||
    pricing.cacheCreationPerMillion !== undefined
  );
}

/**
 * Normalize a model's optional `pricing` field. Empty pricing objects and
 * explicit `null` clear the field instead of persisting a dirty empty object;
 * invalid pricing is left untouched so CredentialModelSchema rejects it.
 */
function normalizeModelPricingField(record: Record<string, unknown>): Record<string, unknown> {
  if (!Object.prototype.hasOwnProperty.call(record, 'pricing')) return record;
  const raw = record.pricing;
  if (raw === null || raw === undefined) {
    const next = { ...record };
    delete next.pricing;
    return next;
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) return record;
  const parsed = CredentialModelPricingSchema.safeParse(raw);
  if (!parsed.success) return record;
  if (!hasAnyPricingAmount(parsed.data)) {
    const next = { ...record };
    delete next.pricing;
    return next;
  }
  const {
    currency,
    inputPerMillion,
    outputPerMillion,
    cacheReadPerMillion,
    cacheCreationPerMillion,
  } = parsed.data;
  return {
    ...record,
    pricing: {
      currency,
      ...(inputPerMillion !== undefined ? { inputPerMillion } : {}),
      ...(outputPerMillion !== undefined ? { outputPerMillion } : {}),
      ...(cacheReadPerMillion !== undefined ? { cacheReadPerMillion } : {}),
      ...(cacheCreationPerMillion !== undefined ? { cacheCreationPerMillion } : {}),
    },
  };
}

/**
 * Parse models from JSON. When `existingModels` is supplied on update, an
 * incoming model that omits `pricing` preserves the previously saved pricing;
 * only `pricing: null` (or an all-empty pricing object) clears it.
 */
function parseModels(
  raw: unknown,
  existingModels: CredentialModel[] = [],
): CredentialModel[] {
  const existingById = new Map(existingModels.map((model) => [model.id, model]));
  const out: CredentialModel[] = [];
  const seen = new Set<string>();
  for (const item of safeJsonArray(raw)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const record: Record<string, unknown> = { ...(item as Record<string, unknown>) };
    const modelId = typeof record.id === 'string' ? record.id : '';
    const existingRecord = modelId ? existingById.get(modelId) : undefined;
    const existingPricing = existingRecord?.pricing;
    // Preserve the stored default reasoning effort when a save omits it
    // (mirrors `pricing` carry-over so plain model edits never wipe it).
    const effortProvided =
      Object.prototype.hasOwnProperty.call(record, 'defaultReasoningEffort') &&
      record.defaultReasoningEffort !== undefined;
    if (!effortProvided && existingRecord?.defaultReasoningEffort) {
      record.defaultReasoningEffort = existingRecord.defaultReasoningEffort;
    }
    const pricingProvided =
      Object.prototype.hasOwnProperty.call(record, 'pricing') && record.pricing !== undefined;
    if (!pricingProvided) {
      if (existingPricing) record.pricing = { ...existingPricing };
      else delete record.pricing;
    }
    const parsed = CredentialModelSchema.safeParse(normalizeModelPricingField(record));
    if (!parsed.success) continue;
    if (!parsed.data.id || seen.has(parsed.data.id)) continue;
    seen.add(parsed.data.id);
    out.push(parsed.data);
  }
  return out;
}

function parseCustomHeadersColumn(raw: unknown): Record<string, string> {
  if (raw === undefined || raw === null || raw === '') return {};
  if (typeof raw === 'string') {
    try {
      return normalizeCustomHeaders(JSON.parse(raw));
    } catch {
      return {};
    }
  }
  return normalizeCustomHeaders(raw);
}

/**
 * Parse legacy harness/model `custom_headers` text. Accepts either the
 * newline-separated `Key: Value` format used by all harnesses or a JSON object.
 */
function parseLegacyCustomHeaders(raw: unknown): Record<string, string> {
  if (typeof raw !== 'string') return {};
  const text = raw.trim();
  if (!text) return {};
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return normalizeCustomHeaders(parsed);
      }
    } catch {
      // Not JSON — fall through to line parsing.
    }
  }
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const index = line.indexOf(':');
    if (index <= 0) continue;
    const key = line.slice(0, index).trim();
    if (!key) continue;
    out[key] = line.slice(index + 1).trim();
  }
  return out;
}

function toPublic(cred: Credential): CredentialPublic {
  const { apiKey, ...rest } = cred;
  const trimmed = apiKey.trim();
  return {
    ...rest,
    hasApiKey: trimmed.length > 0,
    apiKeyMasked: maskApiKey(trimmed),
  };
}

export interface CreateCredentialInput {
  id?: string;
  name: string;
  apiKey?: string;
  endpoints?: unknown[];
  models?: unknown[];
  customHeaders?: Record<string, string>;
  priority?: number;
  enabled?: boolean;
  fixAnthropicUsage?: boolean;
}

export interface UpdateCredentialInput {
  name?: string;
  /** Empty/whitespace is ignored so the stored key is preserved. */
  apiKey?: string;
  endpoints?: unknown[];
  /** Models replace the list; omitted pricing is preserved for existing ids. */
  models?: unknown[];
  /** Passing `{}` clears headers; omitting preserves the stored value. */
  customHeaders?: Record<string, string>;
  priority?: number;
  enabled?: boolean;
  fixAnthropicUsage?: boolean;
}

export interface CredentialTestResultInput {
  ok: boolean;
  error?: string | null;
  testedAt?: string;
}

export interface MigrationResult {
  migrated: boolean;
  created: number;
  credentialIds: string[];
}

function normalizeBaseUrl(raw: string | null | undefined): string {
  return String(raw ?? '').trim().replace(/\/+$/, '');
}

/** Normalized domain (host[:port]) used to dedupe legacy credentials. */
function normalizedHost(baseUrl: string): string {
  const trimmed = baseUrl.trim();
  if (!trimmed) return '';
  try {
    return new URL(trimmed).host.toLowerCase();
  } catch {
    return trimmed.toLowerCase().replace(/\/+$/, '');
  }
}

function deriveName(baseUrl: string, fallback: string): string {
  const trimmed = baseUrl.trim();
  if (trimmed) {
    try {
      return new URL(trimmed).host || fallback;
    } catch {
      // Not a URL — fall through to fallback.
    }
  }
  return fallback.trim() || '统一凭据';
}

function parseBool(raw: unknown, fallback = true): boolean {
  if (raw === undefined || raw === null) return fallback;
  return Boolean(raw);
}

function tableExists(db: DatabaseSync, name: string): boolean {
  try {
    const row = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
      .get(name) as { name?: string } | undefined;
    return Boolean(row?.name);
  } catch {
    return false;
  }
}

/**
 * Idempotent second-pass backfill: credentials migrated before custom headers
 * existed have an empty `custom_headers` object. If a legacy harness row with
 * the same non-empty `api_key` carries `custom_headers`, merge them into the
 * credential. Credentials that already have non-empty headers are never touched
 * (user edits always win).
 */
export function backfillCredentialCustomHeaders(db: DatabaseSync): number {
  initCredentialsSchema(db);
  if (!tableExists(db, 'harnesses')) return 0;
  const harnessColumns = db.prepare('PRAGMA table_info(harnesses)').all() as Array<{
    name?: string;
  }>;
  const harnessNames = new Set(harnessColumns.map((column) => column.name));
  if (!harnessNames.has('custom_headers') || !harnessNames.has('api_key')) return 0;

  const harnessRows = db
    .prepare('SELECT api_key, custom_headers FROM harnesses ORDER BY rowid ASC')
    .all() as Array<{ api_key?: string; custom_headers?: string }>;
  const headersByKey = new Map<string, Record<string, string>>();
  for (const row of harnessRows) {
    const apiKey = String(row.api_key ?? '').trim();
    if (!apiKey) continue;
    const parsed = parseLegacyCustomHeaders(row.custom_headers);
    if (Object.keys(parsed).length === 0) continue;
    headersByKey.set(apiKey, { ...(headersByKey.get(apiKey) ?? {}), ...parsed });
  }
  if (headersByKey.size === 0) return 0;

  const credentialRows = db
    .prepare('SELECT id, api_key, custom_headers FROM credentials')
    .all() as Array<{ id?: string; api_key?: string; custom_headers?: string }>;
  const update = db.prepare(
    'UPDATE credentials SET custom_headers = ?, updated_at = ? WHERE id = ?',
  );
  const ts = nowIso();
  let updated = 0;
  dbTransaction(db, () => {
    for (const row of credentialRows) {
      const apiKey = String(row.api_key ?? '').trim();
      if (!apiKey) continue;
      const current = parseCustomHeadersColumn(row.custom_headers);
      if (Object.keys(current).length > 0) continue;
      const incoming = headersByKey.get(apiKey);
      if (!incoming || Object.keys(incoming).length === 0) continue;
      update.run(JSON.stringify(incoming), ts, String(row.id));
      updated += 1;
    }
  });
  return updated;
}

/**
 * One-time idempotent backfill of credential-model `context1m` from the legacy
 * `models.context_1m` column. Only models that speak the `anthropic` protocol
 * (or belong to a credential exposing an anthropic endpoint) are eligible, and
 * a model that already has an explicit `context1m` value is never overwritten.
 * A persisted flag ensures user edits (e.g. turning 1M back off) survive restarts.
 */
export function backfillCredentialModelContext1m(db: DatabaseSync): number {
  initCredentialsSchema(db);
  const flag = db
    .prepare('SELECT value FROM app_settings WHERE key = ?')
    .get(CONTEXT1M_BACKFILL_FLAG_KEY) as { value?: string } | undefined;
  if (flag?.value === '1') return 0;

  let updated = 0;
  const legacyIds = new Set<string>();
  if (tableExists(db, 'models')) {
    const modelColumns = db.prepare('PRAGMA table_info(models)').all() as Array<{ name?: string }>;
    if (modelColumns.some((column) => column.name === 'context_1m')) {
      const rows = db
        .prepare('SELECT id FROM models WHERE context_1m = 1')
        .all() as Array<{ id?: string }>;
      for (const row of rows) {
        const id = String(row.id ?? '').trim();
        if (id) legacyIds.add(id);
      }
    }
  }

  if (legacyIds.size > 0) {
    const credRows = db
      .prepare('SELECT id, endpoints_json, models_json FROM credentials')
      .all() as Array<{ id?: string; endpoints_json?: string; models_json?: string }>;
    const update = db.prepare('UPDATE credentials SET models_json = ?, updated_at = ? WHERE id = ?');
    const ts = nowIso();
    dbTransaction(db, () => {
      for (const row of credRows) {
        let rawModels: unknown[];
        try {
          const parsed = JSON.parse(String(row.models_json ?? '[]'));
          if (!Array.isArray(parsed)) continue;
          rawModels = parsed;
        } catch {
          continue;
        }
        const endpoints = parseEndpoints(row.endpoints_json);
        const hasAnthropicEndpoint = endpoints.some((ep) => ep.protocol === 'anthropic');
        let changed = false;
        const nextModels = rawModels.map((item) => {
          if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
          const record = item as Record<string, unknown>;
          const modelId = typeof record.id === 'string' ? record.id.trim() : '';
          if (!modelId || !legacyIds.has(modelId)) return item;
          if (record.context1m !== undefined) return item;
          const protocols = Array.isArray(record.protocols)
            ? record.protocols.map((p) => String(p))
            : [];
          const eligible = protocols.includes('anthropic') || hasAnthropicEndpoint;
          if (!eligible) return item;
          changed = true;
          return { ...record, context1m: true };
        });
        if (!changed) continue;
        update.run(JSON.stringify(nextModels), ts, String(row.id));
        updated += 1;
      }
    });
  }

  db.prepare(
    `INSERT INTO app_settings (key, value) VALUES (?, '1')
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(CONTEXT1M_BACKFILL_FLAG_KEY);
  return updated;
}

/**
 * One-time, non-destructive migration of legacy per-node / per-engine SDK
 * credentials into unified multi-protocol credentials.
 *
 * Legacy `harnesses` (only `mode = 'sdk'` rows with a non-empty `api_key`) and
 * `models` (including model-scoped key/baseUrl overrides) are grouped by
 * `(apiKey, normalized baseUrl host)`. Protocols are derived from the adapter
 * id; duplicate endpoints collapse into one and duplicate models merge their
 * protocol lists. Idempotent via an `app_settings` flag; legacy tables are
 * only read, never modified.
 */
export function migrateLegacyHarnessCredentials(db: DatabaseSync): MigrationResult {
  initCredentialsSchema(db);
  // Always run the idempotent header backfill, even when the main migration
  // already ran on an older version that had no `custom_headers` column.
  backfillCredentialCustomHeaders(db);
  const finish = (result: MigrationResult): MigrationResult => {
    backfillCredentialModelContext1m(db);
    return result;
  };

  const flag = db
    .prepare('SELECT value FROM app_settings WHERE key = ?')
    .get(MIGRATION_FLAG_KEY) as { value?: string } | undefined;
  if (flag?.value === '1') {
    return finish({ migrated: false, created: 0, credentialIds: [] });
  }

  const existing = db.prepare('SELECT COUNT(*) AS cnt FROM credentials').get() as
    | { cnt?: number }
    | undefined;
  if (Number(existing?.cnt ?? 0) > 0) {
    // Credentials already exist (e.g. created manually) — never overwrite them.
    db.prepare(
      `INSERT INTO app_settings (key, value) VALUES (?, '1')
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run(MIGRATION_FLAG_KEY);
    return finish({ migrated: false, created: 0, credentialIds: [] });
  }

  const hasHarnesses = tableExists(db, 'harnesses');
  const hasModels = tableExists(db, 'models');
  if (!hasHarnesses && !hasModels) {
    db.prepare(
      `INSERT INTO app_settings (key, value) VALUES (?, '1')
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run(MIGRATION_FLAG_KEY);
    return finish({ migrated: false, created: 0, credentialIds: [] });
  }

  type HarnessRow = {
    id: string;
    adapter_id?: string;
    name?: string;
    mode?: string;
    enabled?: number;
    base_url?: string;
    api_key?: string;
    custom_headers?: string;
  };
  type ModelRow = {
    harness_id: string;
    id: string;
    name?: string;
    enabled?: number;
    default_perm?: string;
    tier?: string | null;
    base_url?: string;
    api_key?: string;
    custom_headers?: string;
  };

  const harnessById = new Map<string, HarnessRow>();
  if (hasHarnesses) {
    const allHarnesses = db
      .prepare('SELECT * FROM harnesses ORDER BY rowid ASC')
      .all() as unknown as HarnessRow[];
    for (const h of allHarnesses) {
      harnessById.set(String(h.id), h);
    }
  }
  const modelRows: ModelRow[] = hasModels
    ? (db.prepare('SELECT * FROM models ORDER BY rowid ASC').all() as unknown as ModelRow[])
    : [];

  interface Group {
    apiKey: string;
    host: string;
    baseUrl: string;
    name: string;
    enabled: boolean;
    endpoints: Map<CredentialProtocol, CredentialEndpoint>;
    models: Map<string, CredentialModel>;
    customHeaders: Record<string, string>;
  }
  const groups = new Map<string, Group>();

  const getGroup = (apiKey: string, baseUrl: string, fallbackName: string): Group => {
    const normalized = normalizeBaseUrl(baseUrl);
    const host = normalizedHost(normalized);
    const key = `${apiKey}\u0000${host}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        apiKey,
        host,
        baseUrl: normalized,
        name: deriveName(normalized, fallbackName),
        enabled: false,
        endpoints: new Map(),
        models: new Map(),
        customHeaders: {},
      };
      groups.set(key, group);
    }
    return group;
  };

  const addEndpoint = (
    group: Group,
    protocol: CredentialProtocol,
    baseUrl: string,
    enabled: boolean,
  ): void => {
    const existingEndpoint = group.endpoints.get(protocol);
    if (!existingEndpoint) {
      group.endpoints.set(
        protocol,
        CredentialEndpointSchema.parse({
          protocol,
          baseUrl,
          enabled,
        }),
      );
      return;
    }
    if (!existingEndpoint.baseUrl && baseUrl) existingEndpoint.baseUrl = baseUrl;
    existingEndpoint.enabled = existingEndpoint.enabled || enabled;
  };

  const addModel = (
    group: Group,
    row: ModelRow,
    protocols: CredentialProtocol[],
  ): void => {
    const id = String(row.id ?? '').trim();
    if (!id) return;
    const name = String(row.name ?? '').trim() || id;
    const rawTier = String(row.tier ?? '').trim();
    const tier =
      rawTier === 'fast' || rawTier === 'balanced' || rawTier === 'strong' ? rawTier : undefined;
    const rawPerm = String(row.default_perm ?? '').trim();
    const defaultPerm =
      rawPerm === 'read-only' || rawPerm === 'workspace-auto' || rawPerm === 'full-auto'
        ? rawPerm
        : 'workspace-auto';
    const enabled = parseBool(row.enabled, true);
    const existingModel = group.models.get(id);
    if (!existingModel) {
      const model: CredentialModel = {
        id,
        name,
        protocols: [...new Set(protocols)],
        ...(tier ? { tier } : {}),
        defaultPerm,
        enabled,
      };
      group.models.set(id, model);
      return;
    }
    for (const p of protocols) {
      if (!existingModel.protocols.includes(p)) existingModel.protocols.push(p);
    }
    existingModel.enabled = existingModel.enabled || enabled;
    if (!existingModel.tier && tier) existingModel.tier = tier;
  };

  // 1) Legacy SDK harnesses with keys.
  for (const h of harnessById.values()) {
    if (String(h.mode ?? 'sdk') !== 'sdk') continue;
    const apiKey = String(h.api_key ?? '').trim();
    if (!apiKey) continue;
    const adapterId = String(h.adapter_id ?? '').trim() || String(h.id);
    const protocols = adapterToCredentialProtocols(adapterId);
    if (protocols.length === 0) continue;
    const baseUrl = normalizeBaseUrl(h.base_url);
    const group = getGroup(apiKey, baseUrl, String(h.name ?? adapterId));
    const enabled = parseBool(h.enabled, true);
    if (enabled) group.enabled = true;
    const harnessHeaders = parseLegacyCustomHeaders(h.custom_headers);
    if (Object.keys(harnessHeaders).length > 0) {
      group.customHeaders = { ...group.customHeaders, ...harnessHeaders };
    }
    for (const p of protocols) addEndpoint(group, p, baseUrl, enabled);

    for (const m of modelRows) {
      if (String(m.harness_id) !== String(h.id)) continue;
      addModel(group, m, protocols);
    }
  }

  // 2) Models carrying their own key/baseUrl (or living under non-SDK cards).
  for (const m of modelRows) {
    const harness = harnessById.get(String(m.harness_id));
    const adapterId =
      String(harness?.adapter_id ?? '').trim() || String(m.harness_id ?? '').trim();
    const protocols = adapterToCredentialProtocols(adapterId);
    if (protocols.length === 0) continue;
    const apiKey = String(m.api_key ?? '').trim() || String(harness?.api_key ?? '').trim();
    if (!apiKey) continue;
    const baseUrl = normalizeBaseUrl(
      String(m.base_url ?? '').trim() ? String(m.base_url) : String(harness?.base_url ?? ''),
    );
    const group = getGroup(apiKey, baseUrl, String(harness?.name ?? m.name ?? adapterId));
    const harnessEnabled = parseBool(harness?.enabled, true);
    if (harnessEnabled) group.enabled = true;
    const legacyHeaders = {
      ...parseLegacyCustomHeaders(harness?.custom_headers),
      ...parseLegacyCustomHeaders(m.custom_headers),
    };
    if (Object.keys(legacyHeaders).length > 0) {
      group.customHeaders = { ...group.customHeaders, ...legacyHeaders };
    }
    for (const p of protocols) addEndpoint(group, p, baseUrl, harnessEnabled);
    addModel(group, m, protocols);
  }

  const result: MigrationResult = { migrated: false, created: 0, credentialIds: [] };
  const orderedGroups = [...groups.values()];
  if (orderedGroups.length === 0) {
    db.prepare(
      `INSERT INTO app_settings (key, value) VALUES (?, '1')
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run(MIGRATION_FLAG_KEY);
    return finish(result);
  }

  const insert = db.prepare(
    `INSERT INTO credentials (id, name, api_key, endpoints_json, models_json, custom_headers, priority, enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const ts = nowIso();
  db.exec('BEGIN');
  try {
    orderedGroups.forEach((group, index) => {
      const id = makeId('cred');
      insert.run(
        id,
        group.name,
        group.apiKey,
        JSON.stringify([...group.endpoints.values()]),
        JSON.stringify([...group.models.values()]),
        JSON.stringify(group.customHeaders ?? {}),
        index,
        group.enabled ? 1 : 0,
        ts,
        ts,
      );
      result.credentialIds.push(id);
    });
    db.prepare(
      `INSERT INTO app_settings (key, value) VALUES (?, '1')
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run(MIGRATION_FLAG_KEY);
    db.exec('COMMIT');
    result.migrated = true;
    result.created = result.credentialIds.length;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return finish(result);
}

/** SQLite-backed credential store with public masking and failover ordering. */
export class CredentialStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    initCredentialsSchema(db);
    backfillCredentialCustomHeaders(db);
    backfillCredentialModelContext1m(db);
  }

  private mapRow(r: Record<string, unknown>): Credential {
    const priorityRaw = Number(r.priority ?? 0);
    return {
      id: String(r.id),
      name: String(r.name ?? ''),
      apiKey: String(r.api_key ?? ''),
      endpoints: parseEndpoints(r.endpoints_json),
      models: parseModels(r.models_json),
      customHeaders: parseCustomHeadersColumn(r.custom_headers),
      priority: Number.isFinite(priorityRaw) ? Math.trunc(priorityRaw) : 0,
      enabled: r.enabled === undefined || r.enabled === null ? true : Boolean(r.enabled),
      fixAnthropicUsage: Boolean(r.fix_anthropic_usage),
      createdAt: String(r.created_at ?? ''),
      updatedAt: String(r.updated_at ?? ''),
    };
  }

  private rows(): Credential[] {
    const rows = this.db
      .prepare('SELECT * FROM credentials ORDER BY priority ASC, rowid ASC')
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.mapRow(r));
  }

  /** Public list — masked keys only, never plaintext secrets. */
  listCredentials(): CredentialPublic[] {
    return this.rows().map(toPublic);
  }

  /** Internal list including plaintext keys for server-side probing/dispatch. */
  listCredentialsInternal(): Credential[] {
    return this.rows();
  }

  getCredential(id: string): CredentialPublic | null {
    const internal = this.getCredentialInternal(id);
    return internal ? toPublic(internal) : null;
  }

  getCredentialInternal(id: string): Credential | null {
    const row = this.db
      .prepare('SELECT * FROM credentials WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapRow(row) : null;
  }

  createCredential(input: CreateCredentialInput): CredentialPublic {
    const id = input.id?.trim() || makeId('cred');
    const endpoints = normalizeEndpointInputs(
      parseEndpoints(JSON.stringify(input.endpoints ?? [])),
    );
    const models = parseModels(JSON.stringify(input.models ?? []));
    const customHeaders = normalizeCustomHeaders(input.customHeaders ?? {});
    let priority = input.priority;
    if (priority === undefined) {
      const maxRow = this.db
        .prepare('SELECT COALESCE(MAX(priority), -1) AS max_priority FROM credentials')
        .get() as { max_priority?: number } | undefined;
      priority = Number(maxRow?.max_priority ?? -1) + 1;
    }
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO credentials (id, name, api_key, endpoints_json, models_json, custom_headers, priority, enabled, fix_anthropic_usage, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.name.trim() || '统一凭据',
        input.apiKey?.trim() ?? '',
        JSON.stringify(endpoints),
        JSON.stringify(models),
        JSON.stringify(customHeaders),
        Math.trunc(priority),
        input.enabled === false ? 0 : 1,
        input.fixAnthropicUsage === true ? 1 : 0,
        ts,
        ts,
      );
    return toPublic(this.getCredentialInternal(id)!);
  }

  updateCredential(id: string, patch: UpdateCredentialInput): CredentialPublic | null {
    const cur = this.getCredentialInternal(id);
    if (!cur) return null;
    const nextApiKey =
      patch.apiKey !== undefined && patch.apiKey.trim() !== ''
        ? patch.apiKey.trim()
        : cur.apiKey;
    const nextEndpoints =
      patch.endpoints !== undefined
        ? normalizeEndpointInputs(parseEndpoints(JSON.stringify(patch.endpoints)))
        : cur.endpoints;
    const nextModels =
      patch.models !== undefined
        ? parseModels(JSON.stringify(patch.models), cur.models)
        : cur.models;
    const nextCustomHeaders =
      patch.customHeaders !== undefined
        ? normalizeCustomHeaders(patch.customHeaders)
        : cur.customHeaders;
    const nextPriority =
      patch.priority !== undefined ? Math.trunc(patch.priority) : cur.priority;
    const nextEnabled = patch.enabled !== undefined ? patch.enabled : cur.enabled;
    const nextFixAnthropicUsage =
      patch.fixAnthropicUsage !== undefined ? patch.fixAnthropicUsage : cur.fixAnthropicUsage;
    this.db
      .prepare(
        `UPDATE credentials
         SET name = ?, api_key = ?, endpoints_json = ?, models_json = ?, custom_headers = ?, priority = ?, enabled = ?, fix_anthropic_usage = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.name !== undefined ? patch.name.trim() || cur.name : cur.name,
        nextApiKey,
        JSON.stringify(nextEndpoints),
        JSON.stringify(nextModels),
        JSON.stringify(nextCustomHeaders ?? {}),
        nextPriority,
        nextEnabled ? 1 : 0,
        nextFixAnthropicUsage ? 1 : 0,
        nowIso(),
        id,
      );
    return this.getCredential(id);
  }

  deleteCredential(id: string): boolean {
    const res = this.db.prepare('DELETE FROM credentials WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  /** Persist the latest connectivity probe status on one protocol endpoint. */
  recordEndpointTestResult(
    id: string,
    protocol: CredentialProtocol,
    result: CredentialTestResultInput,
  ): CredentialPublic | null {
    const cur = this.getCredentialInternal(id);
    if (!cur) return null;
    const testedAt = result.testedAt ?? nowIso();
    const endpoints = cur.endpoints.map((ep) =>
      ep.protocol === protocol
        ? {
            ...ep,
            lastTestedAt: testedAt,
            lastTestOk: result.ok,
            lastTestError: result.ok ? null : (result.error ?? null),
          }
        : ep,
    );
    this.db
      .prepare('UPDATE credentials SET endpoints_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(endpoints), nowIso(), id);
    return this.getCredential(id);
  }

  /**
   * Drag-and-drop reorder: listed ids receive priorities `0..n-1` in order;
   * any remaining credentials keep their relative order and follow afterwards.
   */
  reorderCredentials(ids: string[]): CredentialPublic[] {
    const current = this.rows();
    const byId = new Map(current.map((c) => [c.id, c]));
    const ordered: string[] = [];
    const used = new Set<string>();
    for (const id of ids) {
      if (!byId.has(id) || used.has(id)) continue;
      used.add(id);
      ordered.push(id);
    }
    for (const c of current) {
      if (!used.has(c.id)) ordered.push(c.id);
    }
    const update = this.db.prepare('UPDATE credentials SET priority = ?, updated_at = ? WHERE id = ?');
    const ts = nowIso();
    dbTransaction(this.db, () => {
      ordered.forEach((id, index) => update.run(index, ts, id));
    });
    return this.listCredentials();
  }

  /** Idempotent one-time migration of legacy harness/model SDK keys. */
  migrateLegacyHarnessCredentials(): MigrationResult {
    return migrateLegacyHarnessCredentials(this.db);
  }

  /**
   * Ensure `protocol` is one of the known protocol enum values (useful for
   * validating inbound endpoints before persisting).
   */
  static isProtocol(value: string): value is CredentialProtocol {
    return CredentialProtocolSchema.safeParse(value).success;
  }
}

const AUTO_CREDENTIAL_NOTE_PATTERN = /^凭据[：:]\s*\S+$/;

/**
 * True only for the legacy auto-generated pure credential label (`凭据：<name>`).
 * Notes carrying any extra user-written text never match and must stay intact.
 */
export function isAutoCredentialNote(note: string | null | undefined): boolean {
  return typeof note === 'string' && AUTO_CREDENTIAL_NOTE_PATTERN.test(note.trim());
}

/**
 * Strip legacy auto-prefilled credential notes. User-written routing notes are
 * returned verbatim.
 */
export function stripAutoCredentialNote(note: string | null | undefined): string {
  if (typeof note !== 'string') return '';
  return isAutoCredentialNote(note) ? '' : note;
}

/** Minimal harness shape needed to derive its effective SDK model list. */
export interface SdkModelDerivationHarness {
  id: string;
  adapterId: string;
  mode: HarnessMode;
  preferredCredentialId?: string | null;
  /**
   * Whether the legacy `harnesses` row still carries its own directly
   * configured API key. Only such engines may keep their legacy model list
   * when the credential center has credentials but none covering this
   * adapter's protocols.
   */
  hasDirectLegacyApiKey?: boolean;
}

/**
 * Single source of truth for an engine's effective model list.
 *
 * - CLI mode (or any adapter without unified-credential protocols) returns the
 *   legacy models untouched.
 * - SDK mode derives models from enabled unified credentials exposing at least
 *   one enabled endpoint matching the adapter's protocols, ordered with the
 *   harness's `preferredCredentialId` promoted first, then priority / createdAt.
 *   Only enabled credential models whose protocols intersect the adapter's
 *   protocols are included, deduped by model id (first credential's metadata
 *   wins). `context1m` is only ever surfaced for `claude-code`.
 * - Fallback rules (strictly three-way):
 *   - no enabled credential at all -> legacy models (pure legacy installs);
 *   - an enabled credential covers one of the adapter protocols -> derived is
 *     authoritative, even when empty;
 *   - credentials exist but none covers the adapter protocols -> legacy models
 *     only when the harness itself still has a direct legacy API key.
 */
export function deriveModelsForSdkHarness(
  db: DatabaseSync,
  harness: SdkModelDerivationHarness,
  legacyModels: ModelConfig[],
): ModelConfig[] {
  if (harness.mode !== 'sdk') return legacyModels;
  const supportedProtocols = adapterToCredentialProtocols(harness.adapterId);
  if (supportedProtocols.length === 0) return legacyModels;
  if (!tableExists(db, 'credentials')) return legacyModels;

  const rows = db
    .prepare('SELECT * FROM credentials ORDER BY priority ASC, created_at ASC, rowid ASC')
    .all() as Record<string, unknown>[];
  interface DerivationCredential {
    id: string;
    name: string;
    enabled: boolean;
    priority: number;
    createdAt: string;
    endpoints: CredentialEndpoint[];
    models: CredentialModel[];
    /**
     * Protocols this credential can actually serve for this adapter: the
     * intersection of the adapter's protocols and the credential's enabled
     * endpoints with a non-empty Base URL. Model protocols are matched against
     * this set (not against the adapter protocols alone) so a credential whose
     * enabled endpoints and model protocols never overlap can never be
     * dispatched.
     */
    usableProtocols: CredentialProtocol[];
  }
  const eligible: DerivationCredential[] = [];
  // True when at least one enabled credential exists at all (pure-legacy
  // zero-credential installs keep their legacy model list untouched).
  let hasEnabledCredential = false;
  // True when an enabled credential actually exposes an enabled endpoint (with
  // a non-empty Base URL) for one of this adapter's protocols. Once covered,
  // derived models are the sole authority — even when the result is `[]`.
  let adapterCoveredByCredential = false;
  for (const row of rows) {
    const enabled =
      row.enabled === undefined || row.enabled === null ? true : Boolean(row.enabled);
    if (!enabled) continue;
    hasEnabledCredential = true;
    const endpoints = parseEndpoints(row.endpoints_json);
    const usableProtocols = supportedProtocols.filter((protocol) =>
      endpoints.some(
        (ep) =>
          ep.protocol === protocol &&
          ep.enabled !== false &&
          ep.baseUrl.trim() !== '',
      ),
    );
    if (usableProtocols.length === 0) continue;
    adapterCoveredByCredential = true;
    // A credential without an API key can never be dispatched: it contributes
    // no models and must not keep the legacy list alive either.
    if (!String(row.api_key ?? '').trim()) continue;
    const priorityRaw = Number(row.priority ?? 0);
    eligible.push({
      id: String(row.id),
      name: String(row.name ?? ''),
      enabled,
      priority: Number.isFinite(priorityRaw) ? Math.trunc(priorityRaw) : 0,
      createdAt: String(row.created_at ?? ''),
      endpoints,
      models: parseModels(row.models_json),
      usableProtocols,
    });
  }

  // Stable ordering: priority ASC, createdAt ASC (SQL already applied, but sort
  // defensively in case callers construct rows differently).
  eligible.sort(
    (a, b) =>
      a.priority - b.priority ||
      a.createdAt.localeCompare(b.createdAt) ||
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

  const seenModelIds = new Set<string>();
  const derived: ModelConfig[] = [];
  for (const cred of eligible) {
    for (const model of cred.models) {
      if (model.enabled === false) continue;
      if (seenModelIds.has(model.id)) continue;
      if (!model.protocols.some((protocol) => cred.usableProtocols.includes(protocol))) continue;
      seenModelIds.add(model.id);
      derived.push({
        id: model.id,
        harnessId: harness.id,
        name: model.name || model.id,
        requestModel: model.id,
        context1m: harness.adapterId === 'claude-code' ? Boolean(model.context1m) : false,
        source: 'custom',
        enabled: true,
        defaultPerm: model.defaultPerm ?? 'workspace-auto',
        // Routing notes are user-authored only — never prefill credential labels.
        note: '',
        ...(model.tier ? { tier: model.tier } : {}),
        ...(model.defaultReasoningEffort && model.defaultReasoningEffort !== 'auto'
          ? { defaultReasoningEffort: model.defaultReasoningEffort }
          : {}),
        baseUrl: '',
        hasApiKey: false,
        apiKeyMasked: '',
        customHeaders: '',
      });
    }
  }
  if (!hasEnabledCredential) return legacyModels;
  if (adapterCoveredByCredential) return derived;
  return harness.hasDirectLegacyApiKey ? legacyModels : derived;
}

/**
 * Describe the effective credential-center sources an SDK harness adapter would
 * dispatch to right now, ordered by priority / createdAt / id.
 *
 * Strictly isolated per adapter protocol (mirrors `deriveModelsForSdkHarness`):
 * only enabled credentials with a non-empty API key and at least one enabled
 * endpoint for an adapter protocol (with a non-empty Base URL) qualify. Each
 * credential appears at most once.
 */
export function describeCredentialSourcesForSdkHarness(
  db: DatabaseSync,
  adapterId: string,
): HarnessCredentialSource[] {
  const supportedProtocols = adapterToCredentialProtocols(adapterId);
  if (supportedProtocols.length === 0) return [];
  if (!tableExists(db, 'credentials')) return [];

  const rows = db
    .prepare('SELECT * FROM credentials ORDER BY priority ASC, created_at ASC, rowid ASC')
    .all() as Record<string, unknown>[];
  const sources: HarnessCredentialSource[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const enabled =
      row.enabled === undefined || row.enabled === null ? true : Boolean(row.enabled);
    if (!enabled) continue;
    const credentialId = String(row.id);
    if (seen.has(credentialId)) continue;
    const apiKey = String(row.api_key ?? '').trim();
    if (!apiKey) continue;
    const endpoints = parseEndpoints(row.endpoints_json);
    let match: CredentialEndpoint | undefined;
    for (const protocol of supportedProtocols) {
      const endpoint = endpoints.find(
        (ep) =>
          ep.protocol === protocol &&
          ep.enabled !== false &&
          ep.baseUrl.trim() !== '',
      );
      if (endpoint) {
        match = endpoint;
        break;
      }
    }
    if (!match) continue;
    seen.add(credentialId);
    const baseUrl =
      normalizeCredentialBaseUrl(match.protocol, match.baseUrl) || match.baseUrl.trim();
    sources.push({
      credentialId,
      credentialName: String(row.name ?? '').trim() || credentialId,
      protocol: match.protocol,
      baseUrl,
      maskedKey: maskApiKey(apiKey),
    });
  }
  return sources;
}

function dbTransaction(db: DatabaseSync, fn: () => void): void {
  db.exec('BEGIN');
  try {
    fn();
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
