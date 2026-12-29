import type { DatabaseSync } from 'node:sqlite';
import {
  CredentialAdapterIdSchema,
  CredentialEndpointSchema,
  CredentialKindSchema,
  CredentialModelPricingSchema,
  CredentialModelSchema,
  CredentialProtocolSchema,
  CredentialSubscriptionSchema,
  adapterToCredentialProtocols,
  deriveProtocolEndpointUrl,
  normalizeCredentialBaseUrl,
  normalizeCustomHeaders,
  resolveEffectiveAdaptersForCredential,
  type Credential,
  type CredentialAdapterId,
  type CredentialEndpoint,
  type CredentialKind,
  type CredentialModel,
  type CredentialModelPricing,
  type CredentialNodeStatus,
  type CredentialProtocol,
  type CredentialPublic,
  type CredentialSubscription,
  type HarnessCredentialSource,
  type HarnessMode,
  type ModelConfig,
} from '@super-agent/protocol';
import {
  enabledCredentialEndpointProtocols,
  resolveEffectiveModelProtocols,
} from './model-protocols.js';
import type { SecretVault } from '../security/secret-vault.js';

const MIGRATION_FLAG_KEY = 'credentials_migration_v1';
const CLI_SUBSCRIPTION_MIGRATION_FLAG_KEY = 'cli_subscription_migration_v1';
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
 * Vault used to seal API keys at rest. Until the server wires a real
 * `SecretVault` (`setCredentialVault`) every value passes through untouched so
 * standalone unit tests and legacy databases keep working.
 */
const PASSTHROUGH_VAULT: SecretVault = {
  encrypt: (value) => value,
  decrypt: (value) => value,
  isEncrypted: () => false,
  keySource: 'file',
};

let activeVault: SecretVault = PASSTHROUGH_VAULT;

/** Bind the process-wide vault used for every credential read / write. */
export function setCredentialVault(vault: SecretVault | null): void {
  activeVault = vault ?? PASSTHROUGH_VAULT;
}

export function getCredentialVault(): SecretVault {
  return activeVault;
}

/** Seal a plaintext key right before it is persisted (`enc:v1:...`). */
export function sealApiKey(value: string): string {
  return activeVault.encrypt(value);
}

/** Open a stored key for runtime use; legacy plaintext rows pass through. */
export function openApiKey(value: unknown): string {
  const raw = String(value ?? '');
  if (raw === '') return '';
  return activeVault.decrypt(raw);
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
  if (!columns.some((column) => column.name === 'kind')) {
    db.exec(`ALTER TABLE credentials ADD COLUMN kind TEXT NOT NULL DEFAULT 'api'`);
  }
  if (!columns.some((column) => column.name === 'base_url')) {
    db.exec(`ALTER TABLE credentials ADD COLUMN base_url TEXT NOT NULL DEFAULT ''`);
  }
  if (!columns.some((column) => column.name === 'enabled_adapters_json')) {
    db.exec(`ALTER TABLE credentials ADD COLUMN enabled_adapters_json TEXT`);
  }
  if (!columns.some((column) => column.name === 'node_ids_json')) {
    db.exec(`ALTER TABLE credentials ADD COLUMN node_ids_json TEXT NOT NULL DEFAULT '[]'`);
  }
  if (!columns.some((column) => column.name === 'subscription_json')) {
    db.exec(`ALTER TABLE credentials ADD COLUMN subscription_json TEXT`);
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

function parseKind(raw: unknown): CredentialKind {
  const parsed = CredentialKindSchema.safeParse(raw);
  return parsed.success ? parsed.data : 'api';
}

function parseEnabledAdapters(raw: unknown): CredentialAdapterId[] | null {
  if (raw === undefined || raw === null || raw === '') return null;
  let arr: unknown;
  if (Array.isArray(raw)) {
    arr = raw;
  } else {
    try {
      arr = JSON.parse(String(raw));
    } catch {
      return null;
    }
  }
  if (!Array.isArray(arr)) return null;
  const out: CredentialAdapterId[] = [];
  const seen = new Set<CredentialAdapterId>();
  for (const item of arr) {
    const parsed = CredentialAdapterIdSchema.safeParse(item);
    if (!parsed.success || seen.has(parsed.data)) continue;
    seen.add(parsed.data);
    out.push(parsed.data);
  }
  return out;
}

function parseNodeIds(raw: unknown): string[] {
  const arr = Array.isArray(raw) ? raw : safeJsonArray(raw);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of arr) {
    const id = typeof item === 'string' ? item.trim() : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function parseSubscription(raw: unknown): CredentialSubscription | null {
  if (raw === undefined || raw === null || raw === '') return null;
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  const parsed = CredentialSubscriptionSchema.safeParse(obj);
  return parsed.success ? parsed.data : null;
}

/**
 * Derive a reasonable top-level `baseUrl` for legacy API credentials that only
 * have per-protocol `endpoints[i].baseUrl`. Never mutates `endpoints`.
 */
function deriveTopLevelBaseUrl(
  rawBaseUrl: unknown,
  endpoints: readonly CredentialEndpoint[],
  kind: CredentialKind,
): string {
  if (kind === 'subscription') return '';
  const explicit = String(rawBaseUrl ?? '').trim();
  if (explicit) return explicit;
  const candidate =
    endpoints.find((ep) => ep.enabled !== false && ep.baseUrl.trim() !== '') ??
    endpoints.find((ep) => ep.baseUrl.trim() !== '');
  if (!candidate) return '';
  const raw = candidate.baseUrl.trim();
  try {
    const url = new URL(raw);
    let path = url.pathname.replace(/\/+$/, '');
    if (/\/v1$/i.test(path)) path = path.replace(/\/v1$/i, '').replace(/\/+$/, '');
    return `${url.origin}${path}`;
  } catch {
    return raw;
  }
}

/**
 * Combine top-level `baseUrl` with per-protocol endpoints: explicit non-empty
 * `ep.baseUrl` overrides always win; empty `ep.baseUrl` derives from `baseUrl`.
 */
function resolveEndpointsWithBaseUrl(
  baseUrl: string,
  endpoints: CredentialEndpoint[],
): CredentialEndpoint[] {
  const trimmedBase = baseUrl.trim();
  return endpoints.map((ep) => {
    const rawOverride = ep.baseUrl.trim();
    if (rawOverride) {
      const normalized = normalizeCredentialBaseUrl(ep.protocol, rawOverride) || rawOverride;
      return normalized === ep.baseUrl ? ep : { ...ep, baseUrl: normalized };
    }
    if (!trimmedBase) return ep;
    const derived = deriveProtocolEndpointUrl(trimmedBase, ep.protocol);
    return derived ? { ...ep, baseUrl: derived } : ep;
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
  kind?: CredentialKind;
  apiKey?: string;
  baseUrl?: string;
  endpoints?: unknown[];
  models?: unknown[];
  customHeaders?: Record<string, string>;
  priority?: number;
  enabled?: boolean;
  fixAnthropicUsage?: boolean;
  enabledAdapters?: CredentialAdapterId[] | null;
  nodeIds?: string[];
  subscription?: CredentialSubscription | null;
}

export interface UpdateCredentialInput {
  name?: string;
  kind?: CredentialKind;
  /** Empty/whitespace is ignored so the stored key is preserved. */
  apiKey?: string;
  baseUrl?: string;
  endpoints?: unknown[];
  /** Models replace the list; omitted pricing is preserved for existing ids. */
  models?: unknown[];
  /** Passing `{}` clears headers; omitting preserves the stored value. */
  customHeaders?: Record<string, string>;
  priority?: number;
  enabled?: boolean;
  fixAnthropicUsage?: boolean;
  enabledAdapters?: CredentialAdapterId[] | null;
  nodeIds?: string[];
  subscription?: CredentialSubscription | null;
}

export interface CliSubscriptionMigrationResult {
  created: number;
  linked: number;
  credentialIds: string[];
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
/**
 * Decrypt one stored API key without letting a single corrupted / wrong-key
 * ciphertext abort startup migrations. Logs only row identity + error message
 * (never the ciphertext or any key material) and returns `null` on failure.
 */
function openApiKeyForMigration(
  value: unknown,
  context: { id?: unknown; name?: unknown },
): string | null {
  try {
    return openApiKey(value);
  } catch (error) {
    const id = String(context.id ?? '').trim() || '(unknown)';
    const name = String(context.name ?? '').trim();
    const message = error instanceof Error ? error.message : String(error);
    console.warn(
      `[credentials] skipped unreadable API key (id=${id}${name ? `, name=${name}` : ''}): ${message}`,
    );
    return null;
  }
}

export function backfillCredentialCustomHeaders(db: DatabaseSync): number {
  initCredentialsSchema(db);
  if (!tableExists(db, 'harnesses')) return 0;
  const harnessColumns = db.prepare('PRAGMA table_info(harnesses)').all() as Array<{
    name?: string;
  }>;
  const harnessNames = new Set(harnessColumns.map((column) => column.name));
  if (!harnessNames.has('custom_headers') || !harnessNames.has('api_key')) return 0;

  const harnessRows = db
    .prepare('SELECT id, name, api_key, custom_headers FROM harnesses ORDER BY rowid ASC')
    .all() as Array<{ id?: string; name?: string; api_key?: string; custom_headers?: string }>;
  const headersByKey = new Map<string, Record<string, string>>();
  for (const row of harnessRows) {
    const opened = openApiKeyForMigration(row.api_key, { id: row.id, name: row.name });
    if (opened === null) continue;
    const apiKey = opened.trim();
    if (!apiKey) continue;
    const parsed = parseLegacyCustomHeaders(row.custom_headers);
    if (Object.keys(parsed).length === 0) continue;
    headersByKey.set(apiKey, { ...(headersByKey.get(apiKey) ?? {}), ...parsed });
  }
  if (headersByKey.size === 0) return 0;

  const credentialRows = db
    .prepare('SELECT id, name, api_key, custom_headers FROM credentials')
    .all() as Array<{
    id?: string;
    name?: string;
    api_key?: string;
    custom_headers?: string;
  }>;
  const update = db.prepare(
    'UPDATE credentials SET custom_headers = ?, updated_at = ? WHERE id = ?',
  );
  const ts = nowIso();
  let updated = 0;
  dbTransaction(db, () => {
    for (const row of credentialRows) {
      const opened = openApiKeyForMigration(row.api_key, { id: row.id, name: row.name });
      if (opened === null) continue;
      const apiKey = opened.trim();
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
          // One-time legacy backfill keeps its lenient rule (model declares
          // anthropic OR the credential exposes an anthropic endpoint) so no
          // legacy `context_1m = 1` flag is lost; dispatch-time resolution uses
          // `resolveEffectiveModelProtocols` instead.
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
    const opened = openApiKeyForMigration(h.api_key, { id: h.id, name: h.name });
    if (opened === null) continue;
    const apiKey = opened.trim();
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
    const modelKey = openApiKeyForMigration(m.api_key, {
      id: m.id,
      name: m.name ?? harness?.name,
    });
    const harnessKey = openApiKeyForMigration(harness?.api_key, {
      id: harness?.id,
      name: harness?.name,
    });
    const apiKey = (modelKey ?? '').trim() || (harnessKey ?? '').trim();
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
        sealApiKey(group.apiKey),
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

/**
 * Backfill `base_url` for legacy API credentials whose `base_url` column is
 * empty while `endpoints_json` already has URLs. Never modifies `endpoints_json`.
 */
export function backfillCredentialBaseUrl(db: DatabaseSync): number {
  initCredentialsSchema(db);
  const rows = db
    .prepare(`SELECT id, kind, base_url, endpoints_json FROM credentials WHERE (kind = 'api' OR kind IS NULL OR kind = '') AND (base_url IS NULL OR base_url = '')`)
    .all() as Array<{ id?: string; kind?: string; base_url?: string; endpoints_json?: string }>;
  if (rows.length === 0) return 0;
  const update = db.prepare('UPDATE credentials SET base_url = ?, updated_at = ? WHERE id = ?');
  const ts = nowIso();
  let updated = 0;
  dbTransaction(db, () => {
    for (const row of rows) {
      const endpoints = parseEndpoints(row.endpoints_json);
      const derived = deriveTopLevelBaseUrl('', endpoints, 'api');
      if (!derived) continue;
      update.run(derived, ts, String(row.id));
      updated += 1;
    }
  });
  return updated;
}

/**
 * Query online state + per-adapter CLI readiness badges across all known nodes
 * (including offline/disabled nodes).
 */
export function listCredentialNodeCapabilities(db: DatabaseSync): CredentialNodeStatus[] {
  if (!tableExists(db, 'nodes')) return [];
  const nodeRows = db
    .prepare('SELECT id, name, status, enabled FROM nodes ORDER BY id ASC')
    .all() as Array<{ id?: string; name?: string; status?: string; enabled?: number }>;

  const cliReadyByNode = new Map<string, Record<string, boolean>>();
  if (tableExists(db, 'node_harnesses')) {
    const nhRows = db
      .prepare('SELECT node_id, harness_id, available FROM node_harnesses')
      .all() as Array<{ node_id?: string; harness_id?: string; available?: number }>;
    for (const row of nhRows) {
      const nodeId = String(row.node_id ?? '').trim();
      const harnessId = String(row.harness_id ?? '').trim();
      if (!nodeId || !harnessId) continue;
      let map = cliReadyByNode.get(nodeId);
      if (!map) {
        map = {};
        cliReadyByNode.set(nodeId, map);
      }
      map[harnessId] = Boolean(row.available);
    }
  }

  return nodeRows.map((row) => {
    const nodeId = String(row.id ?? '').trim();
    const enabled = row.enabled === undefined || row.enabled === null ? true : Boolean(row.enabled);
    const rawStatus = String(row.status ?? '').trim().toLowerCase();
    const status: CredentialNodeStatus['status'] = !enabled
      ? 'disabled'
      : rawStatus === 'offline'
        ? 'offline'
        : rawStatus === 'online'
          ? 'online'
          : 'unknown';
    const cliReady = cliReadyByNode.get(nodeId);
    return {
      nodeId,
      nodeName: String(row.name ?? '').trim() || nodeId,
      status,
      enabled,
      ...(cliReady ? { cliReady } : {}),
    };
  });
}

function attachNodeStatusesToPublic(
  cred: Credential,
  nodeMap: Map<string, CredentialNodeStatus>,
): CredentialPublic {
  const pub = toPublic(cred);
  if (cred.kind === 'subscription' && cred.subscription) {
    const sub = cred.subscription;
    const node = nodeMap.get(sub.nodeId);
    const nodeStatus: CredentialNodeStatus = node ?? {
      nodeId: sub.nodeId,
      nodeName: sub.nodeName ?? sub.nodeId,
      status: 'offline',
      enabled: false,
    };
    const isOffline = nodeStatus.status === 'offline' || nodeStatus.status === 'disabled';
    const cliReady = nodeStatus.cliReady?.[sub.adapterId];
    const effectiveAuthStatus: CredentialSubscription['authStatus'] = isOffline
      ? 'offline'
      : cliReady === true
        ? 'ready'
        : cliReady === false
          ? 'missing'
          : sub.authStatus === 'offline'
            ? 'ready'
            : sub.authStatus;
    return {
      ...pub,
      subscription: {
        ...sub,
        nodeName: nodeStatus.nodeName || sub.nodeName,
        authStatus: effectiveAuthStatus,
      },
      nodeStatuses: [nodeStatus],
    };
  }

  const nodeStatuses: CredentialNodeStatus[] =
    cred.nodeIds.length > 0
      ? cred.nodeIds.map(
          (nid) =>
            nodeMap.get(nid) ?? {
              nodeId: nid,
              nodeName: nid,
              status: 'offline' as const,
              enabled: false,
            },
        )
      : [...nodeMap.values()];
  return {
    ...pub,
    nodeStatuses,
  };
}

function setCliSubscriptionMigrationFlag(db: DatabaseSync): void {
  db.prepare(
    `INSERT INTO app_settings (key, value) VALUES (?, '1')
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(CLI_SUBSCRIPTION_MIGRATION_FLAG_KEY);
}

/**
 * One-time idempotent migration of legacy `mode = 'cli'` harnesses into
 * `kind = 'subscription'` credentials. Reuses the original harness row ID
 * (setting `preferred_credential_id`) so historical `sessions` and
 * `usage_ledger` references remain intact.
 *
 * Persists `cli_subscription_migration_v1` in `app_settings` so deleted
 * subscription credentials are never resurrected on subsequent restarts.
 */
export function migrateLegacyCliHarnessesToSubscriptions(
  db: DatabaseSync,
): CliSubscriptionMigrationResult {
  initCredentialsSchema(db);
  const result: CliSubscriptionMigrationResult = { created: 0, linked: 0, credentialIds: [] };

  const flag = db
    .prepare('SELECT value FROM app_settings WHERE key = ?')
    .get(CLI_SUBSCRIPTION_MIGRATION_FLAG_KEY) as { value?: string } | undefined;
  if (flag?.value === '1') {
    return result;
  }

  if (!tableExists(db, 'harnesses')) {
    setCliSubscriptionMigrationFlag(db);
    return result;
  }

  const hCols = db.prepare('PRAGMA table_info(harnesses)').all() as Array<{ name?: string }>;
  const colNames = new Set(hCols.map((c) => c.name));
  if (!colNames.has('mode') || !colNames.has('preferred_credential_id')) {
    setCliSubscriptionMigrationFlag(db);
    return result;
  }

  const hasModels = tableExists(db, 'models');
  const hasNodes = tableExists(db, 'nodes');
  const hasNodeHarnesses = tableExists(db, 'node_harnesses');

  const nodeById = new Map<string, { id: string; name: string; status: string; enabled: number }>();
  let fallbackLocalNodeId = 'local';
  if (hasNodes) {
    const nRows = db
      .prepare('SELECT id, name, status, enabled, kind FROM nodes ORDER BY id ASC')
      .all() as Array<{ id?: string; name?: string; status?: string; enabled?: number; kind?: string }>;
    for (const n of nRows) {
      const id = String(n.id ?? '').trim();
      if (!id) continue;
      nodeById.set(id, {
        id,
        name: String(n.name ?? '').trim() || id,
        status: String(n.status ?? 'online'),
        enabled: n.enabled === undefined || n.enabled === null ? 1 : Number(n.enabled),
      });
      if (String(n.kind ?? '') === 'local') fallbackLocalNodeId = id;
    }
    if (!nodeById.has(fallbackLocalNodeId) && nRows[0]?.id) {
      fallbackLocalNodeId = String(nRows[0].id).trim();
    }
  }

  const probeInfo = new Map<string, { available: boolean; version: string | null; detectedAt: string | null }>();
  if (hasNodeHarnesses) {
    const nhRows = db
      .prepare('SELECT node_id, harness_id, available, version, last_probed_at FROM node_harnesses')
      .all() as Array<{
        node_id?: string;
        harness_id?: string;
        available?: number;
        version?: string | null;
        last_probed_at?: string | null;
      }>;
    for (const row of nhRows) {
      const key = `${String(row.node_id ?? '').trim()}\u0000${String(row.harness_id ?? '').trim()}`;
      probeInfo.set(key, {
        available: Boolean(row.available),
        version: row.version ? String(row.version) : null,
        detectedAt: row.last_probed_at ? String(row.last_probed_at) : null,
      });
    }
  }

  // Index existing subscription credentials by id and by (adapterId, nodeId).
  const existingSubRows = db
    .prepare(`SELECT id, subscription_json FROM credentials WHERE kind = 'subscription'`)
    .all() as Array<{ id?: string; subscription_json?: string | null }>;
  const existingSubIds = new Set<string>();
  const existingSubByKey = new Map<string, string>();
  for (const row of existingSubRows) {
    const cid = String(row.id ?? '').trim();
    if (!cid) continue;
    existingSubIds.add(cid);
    const sub = parseSubscription(row.subscription_json);
    if (sub) {
      existingSubByKey.set(`${sub.adapterId}\u0000${sub.nodeId}`, cid);
    }
  }

  const cliHarnesses = db
    .prepare(`SELECT * FROM harnesses WHERE LOWER(COALESCE(mode, '')) = 'cli' ORDER BY rowid ASC`)
    .all() as Array<Record<string, unknown>>;
  if (cliHarnesses.length === 0) {
    setCliSubscriptionMigrationFlag(db);
    return result;
  }

  const maxPriorityRow = db
    .prepare('SELECT COALESCE(MAX(priority), -1) AS max_priority FROM credentials')
    .get() as { max_priority?: number } | undefined;
  let nextPriority = Number(maxPriorityRow?.max_priority ?? -1) + 1;

  const insertCred = db.prepare(
    `INSERT INTO credentials (
      id, name, api_key, kind, base_url, endpoints_json, models_json,
      custom_headers, priority, enabled, fix_anthropic_usage,
      enabled_adapters_json, node_ids_json, subscription_json,
      created_at, updated_at
    ) VALUES (?, ?, '', 'subscription', '', '[]', ?, '{}', ?, ?, 0, NULL, ?, ?, ?, ?)`,
  );
  const linkHarness = db.prepare(
    'UPDATE harnesses SET preferred_credential_id = ? WHERE id = ?',
  );

  const ts = nowIso();
  dbTransaction(db, () => {
    for (const h of cliHarnesses) {
      const harnessId = String(h.id ?? '').trim();
      if (!harnessId) continue;
      // Never migrate disabled harnesses (prevents reviving deleted/offline legacy entries).
      if (!parseBool(h.enabled, true)) {
        continue;
      }
      const currentPreferred = String(h.preferred_credential_id ?? '').trim();
      // If the harness already carries any preferred_credential_id (either valid
      // or dangling after a credential deletion), do not mint a new credential.
      if (currentPreferred) {
        continue;
      }

      const rawAdapterId = String(h.adapter_id ?? '').trim() || harnessId;
      const adapterParsed = CredentialAdapterIdSchema.safeParse(rawAdapterId);
      if (!adapterParsed.success) continue;
      const adapterId = adapterParsed.data;

      const nodeId = String(h.node_id ?? '').trim() || fallbackLocalNodeId;
      const subKey = `${adapterId}\u0000${nodeId}`;
      const existingCredId = existingSubByKey.get(subKey);
      if (existingCredId) {
        linkHarness.run(existingCredId, harnessId);
        result.linked += 1;
        continue;
      }

      const modelRows = hasModels
        ? (db
            .prepare('SELECT * FROM models WHERE harness_id = ? ORDER BY source ASC, id ASC')
            .all(harnessId) as Array<Record<string, unknown>>)
        : [];
      const protocols = adapterToCredentialProtocols(adapterId);
      const models: CredentialModel[] = [];
      const seenModelIds = new Set<string>();
      for (const m of modelRows) {
        const mid = String(m.id ?? '').trim();
        if (!mid || seenModelIds.has(mid)) continue;
        seenModelIds.add(mid);
        const rawTier = String(m.tier ?? '').trim();
        const tier =
          rawTier === 'fast' || rawTier === 'balanced' || rawTier === 'strong'
            ? rawTier
            : undefined;
        const rawPerm = String(m.default_perm ?? '').trim();
        const defaultPerm =
          rawPerm === 'read-only' || rawPerm === 'workspace-auto' || rawPerm === 'full-auto'
            ? rawPerm
            : 'workspace-auto';
        const rawEffort = String(m.default_reasoning_effort ?? '').trim();
        const defaultReasoningEffort =
          rawEffort === 'low' || rawEffort === 'medium' || rawEffort === 'high' || rawEffort === 'max'
            ? rawEffort
            : undefined;
        models.push({
          id: mid,
          name: String(m.name ?? '').trim() || mid,
          protocols: [...protocols],
          ...(tier ? { tier } : {}),
          ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
          defaultPerm,
          enabled: parseBool(m.enabled, true),
        });
      }

      const node = nodeById.get(nodeId);
      const probe = probeInfo.get(`${nodeId}\u0000${adapterId}`);
      const isOnline = node ? Boolean(node.enabled) && node.status !== 'offline' : false;
      const authStatus: CredentialSubscription['authStatus'] = !isOnline
        ? 'offline'
        : probe?.available === true
          ? 'ready'
          : probe?.available === false
            ? 'missing'
            : 'unknown';

      const subscription: CredentialSubscription = {
        adapterId,
        nodeId,
        nodeName: node?.name ?? nodeId,
        authStatus,
        cliVersion: probe?.version ?? null,
        detectedAt: probe?.detectedAt ?? null,
      };

      const credId = makeId('cred_sub');
      const credName = String(h.name ?? '').trim() || `${adapterId} 订阅`;
      const enabled = parseBool(h.enabled, true) ? 1 : 0;

      insertCred.run(
        credId,
        credName,
        JSON.stringify(models),
        nextPriority++,
        enabled,
        JSON.stringify([nodeId]),
        JSON.stringify(subscription),
        ts,
        ts,
      );
      linkHarness.run(credId, harnessId);

      existingSubIds.add(credId);
      existingSubByKey.set(subKey, credId);
      result.created += 1;
      result.linked += 1;
      result.credentialIds.push(credId);
    }
    setCliSubscriptionMigrationFlag(db);
  });

  return result;
}

/** SQLite-backed credential store with public masking and failover ordering. */
export class CredentialStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    initCredentialsSchema(db);
    backfillCredentialCustomHeaders(db);
    backfillCredentialModelContext1m(db);
    backfillCredentialBaseUrl(db);
    migrateLegacyCliHarnessesToSubscriptions(db);
  }

  private mapRow(r: Record<string, unknown>): Credential {
    const priorityRaw = Number(r.priority ?? 0);
    const kind = parseKind(r.kind);
    const endpoints = parseEndpoints(r.endpoints_json);
    const baseUrl = deriveTopLevelBaseUrl(r.base_url, endpoints, kind);
    return {
      id: String(r.id),
      name: String(r.name ?? ''),
      // Stored ciphertext never leaves the DB layer: every consumer (masking,
      // dispatch, probes) sees the decrypted key. A single undecryptable row
      // must not take down startup or listing of healthy credentials.
      apiKey: openApiKeyForMigration(r.api_key, { id: r.id, name: r.name }) ?? '',
      kind,
      baseUrl,
      endpoints,
      models: parseModels(r.models_json),
      customHeaders: parseCustomHeadersColumn(r.custom_headers),
      priority: Number.isFinite(priorityRaw) ? Math.trunc(priorityRaw) : 0,
      enabled: r.enabled === undefined || r.enabled === null ? true : Boolean(r.enabled),
      fixAnthropicUsage: Boolean(r.fix_anthropic_usage),
      enabledAdapters: parseEnabledAdapters(r.enabled_adapters_json),
      nodeIds: parseNodeIds(r.node_ids_json),
      subscription: parseSubscription(r.subscription_json),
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

  /** Public list with live `nodeStatuses` and offline subscription auth mapping. */
  listCredentialsWithNodeStatuses(): CredentialPublic[] {
    const nodeCapabilities = listCredentialNodeCapabilities(this.db);
    const nodeMap = new Map(nodeCapabilities.map((n) => [n.nodeId, n]));
    return this.rows().map((cred) => attachNodeStatusesToPublic(cred, nodeMap));
  }

  /** Return all known nodes (including offline/disabled) with CLI readiness badges. */
  listNodeCapabilities(): CredentialNodeStatus[] {
    return listCredentialNodeCapabilities(this.db);
  }

  /** Internal list including plaintext keys for server-side probing/dispatch. */
  listCredentialsInternal(): Credential[] {
    return this.rows();
  }

  getCredential(id: string): CredentialPublic | null {
    const internal = this.getCredentialInternal(id);
    return internal ? toPublic(internal) : null;
  }

  getCredentialWithNodeStatuses(id: string): CredentialPublic | null {
    const internal = this.getCredentialInternal(id);
    if (!internal) return null;
    const nodeCapabilities = listCredentialNodeCapabilities(this.db);
    const nodeMap = new Map(nodeCapabilities.map((n) => [n.nodeId, n]));
    return attachNodeStatusesToPublic(internal, nodeMap);
  }

  getCredentialInternal(id: string): Credential | null {
    const row = this.db
      .prepare('SELECT * FROM credentials WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapRow(row) : null;
  }

  createCredential(input: CreateCredentialInput): CredentialPublic {
    const id = input.id?.trim() || makeId('cred');
    const kind: CredentialKind = input.kind === 'subscription' ? 'subscription' : 'api';
    const rawBaseUrl = kind === 'subscription' ? '' : (input.baseUrl?.trim() ?? '');
    const parsedEndpoints = parseEndpoints(JSON.stringify(input.endpoints ?? []));
    const endpoints =
      kind === 'subscription'
        ? []
        : rawBaseUrl
          ? resolveEndpointsWithBaseUrl(rawBaseUrl, parsedEndpoints)
          : normalizeEndpointInputs(parsedEndpoints);
    const baseUrl = kind === 'subscription' ? '' : deriveTopLevelBaseUrl(rawBaseUrl, endpoints, kind);
    const models = parseModels(JSON.stringify(input.models ?? []));
    const customHeaders = normalizeCustomHeaders(input.customHeaders ?? {});
    const enabledAdapters =
      input.enabledAdapters === undefined
        ? null
        : input.enabledAdapters === null
          ? null
          : parseEnabledAdapters(input.enabledAdapters);
    const subscription =
      kind === 'subscription' ? parseSubscription(input.subscription) : null;
    const nodeIds =
      input.nodeIds !== undefined
        ? parseNodeIds(input.nodeIds)
        : subscription
          ? [subscription.nodeId]
          : [];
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
        `INSERT INTO credentials (
          id, name, api_key, kind, base_url, endpoints_json, models_json,
          custom_headers, priority, enabled, fix_anthropic_usage,
          enabled_adapters_json, node_ids_json, subscription_json,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.name.trim() || '统一凭据',
        kind === 'subscription' ? '' : sealApiKey(input.apiKey?.trim() ?? ''),
        kind,
        baseUrl,
        JSON.stringify(endpoints),
        JSON.stringify(models),
        JSON.stringify(customHeaders),
        Math.trunc(priority),
        input.enabled === false ? 0 : 1,
        input.fixAnthropicUsage === true ? 1 : 0,
        enabledAdapters === null ? null : JSON.stringify(enabledAdapters),
        JSON.stringify(nodeIds),
        subscription === null ? null : JSON.stringify(subscription),
        ts,
        ts,
      );
    return toPublic(this.getCredentialInternal(id)!);
  }

  updateCredential(id: string, patch: UpdateCredentialInput): CredentialPublic | null {
    const cur = this.getCredentialInternal(id);
    if (!cur) return null;
    const nextKind: CredentialKind = patch.kind ?? cur.kind;
    const nextApiKey =
      nextKind === 'subscription'
        ? ''
        : patch.apiKey !== undefined && patch.apiKey.trim() !== ''
          ? patch.apiKey.trim()
          : cur.apiKey;
    const nextRawBaseUrl =
      nextKind === 'subscription'
        ? ''
        : patch.baseUrl !== undefined
          ? patch.baseUrl.trim()
          : cur.baseUrl;
    const incomingEndpoints =
      patch.endpoints !== undefined
        ? parseEndpoints(JSON.stringify(patch.endpoints))
        : cur.endpoints;
    const nextEndpoints =
      nextKind === 'subscription'
        ? []
        : nextRawBaseUrl && patch.endpoints !== undefined
          ? resolveEndpointsWithBaseUrl(nextRawBaseUrl, incomingEndpoints)
          : patch.endpoints !== undefined
            ? normalizeEndpointInputs(incomingEndpoints)
            : cur.endpoints;
    const nextBaseUrl =
      nextKind === 'subscription'
        ? ''
        : deriveTopLevelBaseUrl(nextRawBaseUrl, nextEndpoints, nextKind);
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
    const nextEnabledAdapters =
      patch.enabledAdapters === undefined
        ? (cur.enabledAdapters ?? null)
        : patch.enabledAdapters === null
          ? null
          : parseEnabledAdapters(patch.enabledAdapters);
    const nextSubscription =
      nextKind === 'subscription'
        ? patch.subscription !== undefined
          ? parseSubscription(patch.subscription)
          : cur.subscription
        : null;
    const nextNodeIds =
      patch.nodeIds !== undefined ? parseNodeIds(patch.nodeIds) : cur.nodeIds;
    this.db
      .prepare(
        `UPDATE credentials
         SET name = ?, api_key = ?, kind = ?, base_url = ?, endpoints_json = ?, models_json = ?,
             custom_headers = ?, priority = ?, enabled = ?, fix_anthropic_usage = ?,
             enabled_adapters_json = ?, node_ids_json = ?, subscription_json = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.name !== undefined ? patch.name.trim() || cur.name : cur.name,
        sealApiKey(nextApiKey),
        nextKind,
        nextBaseUrl,
        JSON.stringify(nextEndpoints),
        JSON.stringify(nextModels),
        JSON.stringify(nextCustomHeaders ?? {}),
        nextPriority,
        nextEnabled ? 1 : 0,
        nextFixAnthropicUsage ? 1 : 0,
        nextEnabledAdapters === null ? null : JSON.stringify(nextEnabledAdapters),
        JSON.stringify(nextNodeIds),
        nextSubscription === null ? null : JSON.stringify(nextSubscription),
        nowIso(),
        id,
      );
    return this.getCredential(id);
  }

  /** Remove a bound node id from an API credential (e.g. cleaning up an offline node). */
  removeNodeFromCredential(id: string, nodeId: string): CredentialPublic | null {
    const cur = this.getCredentialInternal(id);
    if (!cur) return null;
    const target = nodeId.trim();
    const nextNodeIds = cur.nodeIds.filter((nid) => nid !== target);
    this.db
      .prepare('UPDATE credentials SET node_ids_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(nextNodeIds), nowIso(), id);
    return this.getCredentialWithNodeStatuses(id);
  }

  deleteCredential(id: string): boolean {
    const targetId = id.trim();
    if (!targetId) return false;
    let deleted = false;
    dbTransaction(this.db, () => {
      const res = this.db.prepare('DELETE FROM credentials WHERE id = ?').run(targetId);
      if (Number(res.changes) === 0) return;
      deleted = true;

      const detachedHarnessIds = new Set<string>();
      if (tableExists(this.db, 'harnesses')) {
        const hCols = this.db
          .prepare('PRAGMA table_info(harnesses)')
          .all() as Array<{ name?: string }>;
        const colNames = new Set(hCols.map((c) => c.name));
        if (colNames.has('preferred_credential_id')) {
          const rows = this.db
            .prepare('SELECT id FROM harnesses WHERE preferred_credential_id = ?')
            .all(targetId) as Array<{ id?: string }>;
          for (const row of rows) {
            const hid = String(row.id ?? '').trim();
            if (hid) detachedHarnessIds.add(hid);
          }
          if (detachedHarnessIds.size > 0) {
            if (colNames.has('enabled')) {
              this.db
                .prepare(
                  'UPDATE harnesses SET enabled = 0, preferred_credential_id = NULL WHERE preferred_credential_id = ?',
                )
                .run(targetId);
            } else {
              this.db
                .prepare(
                  'UPDATE harnesses SET preferred_credential_id = NULL WHERE preferred_credential_id = ?',
                )
                .run(targetId);
            }
          }
        }
      }

      if (tableExists(this.db, 'app_settings')) {
        const poolRow = this.db
          .prepare('SELECT value FROM app_settings WHERE key = ?')
          .get('operator_pool') as { value?: string } | undefined;
        const rawPool = typeof poolRow?.value === 'string' ? poolRow.value.trim() : '';
        if (rawPool) {
          try {
            const parsed = JSON.parse(rawPool) as { entries?: unknown[] } & Record<string, unknown>;
            if (Array.isArray(parsed.entries)) {
              const filtered = parsed.entries.filter((item) => {
                if (!item || typeof item !== 'object') return false;
                const rec = item as { credentialId?: unknown; harnessId?: unknown };
                const entryCredId =
                  typeof rec.credentialId === 'string' ? rec.credentialId.trim() : '';
                const entryHarnessId =
                  typeof rec.harnessId === 'string' ? rec.harnessId.trim() : '';
                if (entryCredId === targetId) return false;
                if (entryHarnessId && detachedHarnessIds.has(entryHarnessId)) return false;
                return true;
              });
              if (filtered.length !== parsed.entries.length) {
                const nextPool = {
                  ...parsed,
                  entries: filtered,
                  updatedAt: nowIso(),
                };
                this.db
                  .prepare(
                    `INSERT INTO app_settings (key, value) VALUES ('operator_pool', ?)
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
                  )
                  .run(JSON.stringify(nextPool));
              }
            }
          } catch {
            // Leave malformed settings untouched.
          }
        }
      }
    });
    return deleted;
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
  nodeId?: string | null;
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
 * CLI-only adapters that can also be synthesized from and derive models from
 * `kind === 'api'` credentials (keyed by `preferredCredentialId`).
 */
export const CLI_API_SYNTHESIS_ADAPTERS: ReadonlySet<string> = new Set(['grok-build']);

/**
 * Derive models for a harness from the unified credential center.
 *
 * - `kind === 'subscription'` (when `preferredCredentialId` references a
 *   subscription credential): returns that subscription's models tagged with
 *   `credentialId` / `credentialName` / `credentialKind: 'subscription'`.
 * - CLI mode without a linked subscription credential returns `legacyModels`,
 *   except for `CLI_API_SYNTHESIS_ADAPTERS` pinned to an API credential via
 *   `preferredCredentialId`.
 * - SDK mode (and API-pinned `CLI_API_SYNTHESIS_ADAPTERS`) strictly considers
 *   `kind === 'api'` credentials only, honors `enabledAdapters` and `nodeIds`,
 *   and tags each model with its owning `credentialId` / `credentialName` /
 *   `credentialKind: 'api'`.
 * - When `preferredCredentialId` is pinned on an SDK harness (or API-pinned
 *   CLI synthesis harness), **only that credential's** enabled compatible
 *   models are returned (1-credential-per-harness isolation — never merges
 *   another credential's models).
 */
export function deriveModelsForSdkHarness(
  db: DatabaseSync,
  harness: SdkModelDerivationHarness,
  legacyModels: ModelConfig[],
): ModelConfig[] {
  const isCliApiUnified =
    harness.mode === 'cli' &&
    CLI_API_SYNTHESIS_ADAPTERS.has(harness.adapterId) &&
    Boolean(harness.preferredCredentialId?.trim());
  if (harness.mode !== 'sdk' && !isCliApiUnified) return legacyModels;
  const supportedProtocols = adapterToCredentialProtocols(harness.adapterId);
  if (supportedProtocols.length === 0) return legacyModels;
  if (!tableExists(db, 'credentials')) return legacyModels;

  const preferred = harness.preferredCredentialId?.trim() || '';
  const boundNodeId = harness.nodeId?.trim() || '';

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
    usableProtocols: CredentialProtocol[];
  }
  const eligible: DerivationCredential[] = [];
  let hasEnabledCredential = false;
  let adapterCoveredByCredential = false;

  for (const row of rows) {
    const kind = parseKind(row.kind);
    if (kind !== 'api') continue;
    const enabled =
      row.enabled === undefined || row.enabled === null ? true : Boolean(row.enabled);
    if (!enabled) continue;
    hasEnabledCredential = true;

    const credId = String(row.id);
    if (preferred && credId !== preferred) continue;

    const nodeIds = parseNodeIds(row.node_ids_json);
    if (boundNodeId && nodeIds.length > 0 && !nodeIds.includes(boundNodeId)) continue;

    const endpoints = parseEndpoints(row.endpoints_json);
    const enabledAdapters = parseEnabledAdapters(row.enabled_adapters_json);
    const effectiveAdapters = resolveEffectiveAdaptersForCredential({
      kind: 'api',
      endpoints,
      enabledAdapters,
      subscription: null,
    });
    if (!effectiveAdapters.includes(harness.adapterId as CredentialAdapterId)) continue;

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
    if (!(openApiKeyForMigration(row.api_key, { id: credId, name: row.name }) ?? '').trim()) continue;
    const priorityRaw = Number(row.priority ?? 0);
    eligible.push({
      id: credId,
      name: String(row.name ?? ''),
      enabled,
      priority: Number.isFinite(priorityRaw) ? Math.trunc(priorityRaw) : 0,
      createdAt: String(row.created_at ?? ''),
      endpoints,
      models: parseModels(row.models_json),
      usableProtocols,
    });
  }

  // If pinned to a specific credential, return strictly that credential's
  // models (even if empty/disabled) so routes never cross-contaminate.
  if (preferred) {
    const cred = eligible[0];
    if (!cred) return [];
    const pinnedModels: ModelConfig[] = [];
    for (const model of cred.models) {
      if (model.enabled === false) continue;
      const effectiveProtocols = resolveEffectiveModelProtocols(
        model.protocols,
        enabledCredentialEndpointProtocols(cred.endpoints),
      );
      if (!effectiveProtocols.some((protocol) => cred.usableProtocols.includes(protocol))) continue;
      pinnedModels.push({
        id: model.id,
        harnessId: harness.id,
        name: model.name || model.id,
        requestModel: model.id,
        context1m: harness.adapterId === 'claude-code' ? Boolean(model.context1m) : false,
        source: 'custom',
        enabled: true,
        defaultPerm: model.defaultPerm ?? 'workspace-auto',
        note: '',
        ...(model.tier ? { tier: model.tier } : {}),
        ...(model.defaultReasoningEffort && model.defaultReasoningEffort !== 'auto'
          ? { defaultReasoningEffort: model.defaultReasoningEffort }
          : {}),
        baseUrl: '',
        hasApiKey: false,
        apiKeyMasked: '',
        customHeaders: '',
        credentialId: cred.id,
        credentialName: cred.name || cred.id,
        credentialKind: 'api',
      });
    }
    return pinnedModels;
  }

  // Stable ordering: priority ASC, createdAt ASC.
  eligible.sort(
    (a, b) =>
      a.priority - b.priority ||
      a.createdAt.localeCompare(b.createdAt) ||
      a.id.localeCompare(b.id),
  );

  const seenModelIds = new Set<string>();
  const derived: ModelConfig[] = [];
  for (const cred of eligible) {
    for (const model of cred.models) {
      if (model.enabled === false) continue;
      if (seenModelIds.has(model.id)) continue;
      const effectiveProtocols = resolveEffectiveModelProtocols(
        model.protocols,
        enabledCredentialEndpointProtocols(cred.endpoints),
      );
      if (!effectiveProtocols.some((protocol) => cred.usableProtocols.includes(protocol))) continue;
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
        note: '',
        ...(model.tier ? { tier: model.tier } : {}),
        ...(model.defaultReasoningEffort && model.defaultReasoningEffort !== 'auto'
          ? { defaultReasoningEffort: model.defaultReasoningEffort }
          : {}),
        baseUrl: '',
        hasApiKey: false,
        apiKeyMasked: '',
        customHeaders: '',
        credentialId: cred.id,
        credentialName: cred.name || cred.id,
        credentialKind: 'api',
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
 * Strictly isolated to `kind === 'api'` credentials (subscriptions never leak
 * into SDK sources). When `options.preferredCredentialId` is supplied, only
 * that credential is included.
 */
export function describeCredentialSourcesForSdkHarness(
  db: DatabaseSync,
  adapterId: string,
  options?: { preferredCredentialId?: string | null; nodeId?: string | null },
): HarnessCredentialSource[] {
  const supportedProtocols = adapterToCredentialProtocols(adapterId);
  if (supportedProtocols.length === 0) return [];
  if (!tableExists(db, 'credentials')) return [];

  const preferred = options?.preferredCredentialId?.trim() || '';
  const boundNodeId = options?.nodeId?.trim() || '';

  const rows = db
    .prepare('SELECT * FROM credentials ORDER BY priority ASC, created_at ASC, rowid ASC')
    .all() as Record<string, unknown>[];
  const sources: HarnessCredentialSource[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (parseKind(row.kind) !== 'api') continue;
    const enabled =
      row.enabled === undefined || row.enabled === null ? true : Boolean(row.enabled);
    if (!enabled) continue;
    const credentialId = String(row.id);
    if (preferred && credentialId !== preferred) continue;
    if (seen.has(credentialId)) continue;
    const apiKey = (openApiKeyForMigration(row.api_key, { id: credentialId, name: row.name }) ?? '').trim();
    if (!apiKey) continue;
    const nodeIds = parseNodeIds(row.node_ids_json);
    if (boundNodeId && nodeIds.length > 0 && !nodeIds.includes(boundNodeId)) continue;
    const endpoints = parseEndpoints(row.endpoints_json);
    const enabledAdapters = parseEnabledAdapters(row.enabled_adapters_json);
    const effectiveAdapters = resolveEffectiveAdaptersForCredential({
      kind: 'api',
      endpoints,
      enabledAdapters,
      subscription: null,
    });
    if (!effectiveAdapters.includes(adapterId as CredentialAdapterId)) continue;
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

/** Tables that may still hold a legacy plaintext API key. */
const API_KEY_TABLES = ['credentials', 'harnesses', 'models'] as const;

function tableHasApiKeyColumn(db: DatabaseSync, table: string): boolean {
  if (!tableExists(db, table)) return false;
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>;
  return columns.some((column) => column.name === 'api_key');
}

/**
 * Idempotent startup migration: seal every non-empty plaintext API key still
 * stored in `credentials` plus the legacy `harnesses` / `models` tables.
 * Already-sealed rows (`enc:v1:...`) are never rewritten, so restarts are
 * cheap and a half-migrated database converges on the next boot.
 */
export function encryptStoredApiKeys(db: DatabaseSync): number {
  if (activeVault === PASSTHROUGH_VAULT) return 0;
  let updated = 0;
  dbTransaction(db, () => {
    for (const table of API_KEY_TABLES) {
      if (!tableHasApiKeyColumn(db, table)) continue;
      const rows = db
        .prepare(`SELECT rowid AS __rowid, api_key FROM ${table} WHERE api_key IS NOT NULL AND api_key != ''`)
        .all() as Array<{ __rowid: number; api_key: string }>;
      if (rows.length === 0) continue;
      const update = db.prepare(`UPDATE ${table} SET api_key = ? WHERE rowid = ?`);
      for (const row of rows) {
        if (activeVault.isEncrypted(row.api_key)) continue;
        update.run(activeVault.encrypt(row.api_key), row.__rowid);
        updated += 1;
      }
    }
  });
  return updated;
}

/**
 * Every currently usable (decrypted) API key, for seeding the process-wide
 * `SecretRedactor`. Values stay inside the control-plane process.
 */
export function collectDecryptedApiKeys(db: DatabaseSync): string[] {
  const keys = new Set<string>();
  for (const table of API_KEY_TABLES) {
    if (!tableHasApiKeyColumn(db, table)) continue;
    const rows = db
      .prepare(
        `SELECT rowid AS __rowid, id, api_key FROM ${table} WHERE api_key IS NOT NULL AND api_key != ''`,
      )
      .all() as Array<{ __rowid: number; id?: string; api_key: string }>;
    for (const row of rows) {
      const key = (
        openApiKeyForMigration(row.api_key, { id: row.id ?? `rowid=${row.__rowid}` }) ?? ''
      ).trim();
      if (key) keys.add(key);
    }
  }
  return [...keys];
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
