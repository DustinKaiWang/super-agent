import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  GLOBAL_PROJECT_ID,
  COMMANDER_FAILOVER_DEFAULT_STICKY_COOLDOWN_MS,
  ContextStatsSchema,
  UsageAlertSettingsSchema,
  computeEngineAvailability,
  engineCompactCapability,
  normalizeOperatorPoolWeight,
  type CommanderCompactLevel,
  type CommanderFailoverConfig,
  type CommanderPoolEntry,
  type CommanderHandoverTimelineMeta,
  type OperatorPoolConfig,
  type OperatorPoolEntry,
  type OperatorPoolSource,
  type RoleRouteConfig,
  type RoutingPolicy,
  WSL_CONTAINER_CLI_ORDER,
  type WslContainerCliId,
  type UsageAlertSettings,
} from '@super-agent/protocol';
import {
  CredentialStore,
  deriveModelsForSdkHarness,
  describeCredentialSourcesForSdkHarness,
  encryptStoredApiKeys,
  initCredentialsSchema,
  isAutoCredentialNote,
  migrateLegacyHarnessCredentials,
  openApiKey,
  sealApiKey,
  stripAutoCredentialNote,
} from './credentials/credential-store.js';
import {
  collectDecryptedFeishuSecrets,
  encryptStoredFeishuConfig,
} from './channels/channel-manager.js';
import { initGoalSchema } from './goals/goal-schema.js';
import { GoalStore } from './goals/goal-store.js';
import {
  listExternalSkillSources,
  materializeSkillFolder,
  scanAllSkills,
  writeSkillMarkdownBody,
} from './skills-service.js';
import type { ExternalSkillDirs } from './skills-service.js';
import type { SkillPref } from './skills-service.js';
import { resolveAppPaths } from './paths.js';
import { parseRoutingPolicy } from './routing-policy.js';
import { parseCommanderCompactLevel } from './context-compact.js';
import { normalizeCommanderFailoverConfig as normalizeRuntimeCommanderFailoverConfig } from './commander-resilience.js';
import { HandoverCacheStore } from './commander-handover.js';
import type {
  ApprovalRecord,
  ApprovalStatus,
  DetectedModel,
  DiffFile,
  DividerKind,
  HarnessConfig,
  HarnessMode,
  MergeRecord,
  MergeTarget,
  ModelConfig,
  ModelTier,
  NodeAvailabilityInput,
  NodeInfo,
  NodeMetrics,
  NodeSpecs,
  PermissionLevel,
  Project,
  ReasoningEffort,
  Session,
  SessionEvent,
  SessionEventType,
  SessionRole,
  SessionStatus,
  SkillExternalSourceInfo,
  SkillExternalSources,
  SkillRecord,
  SkillScope,
  UsageStats,
  ContextStats,
  WorkspaceRepo,
  WorkspaceType,
} from '@super-agent/protocol';

/**
 * Node record augmented with the optional work directory reported by a remote
 * node-daemon. Declared locally (not in protocol yet) so this branch stays
 * type-safe and aligns seamlessly once `workDir` lands in the protocol schema.
 */
export type NodeInfoRecord = NodeInfo & { workDir?: string | null };

const WORKSPACE_TYPES: WorkspaceType[] = ['single-git', 'multi-git', 'no-git'];

/** Tolerate missing / legacy `workspace_type` values by falling back to `single-git`. */
function normalizeWorkspaceType(raw: string | null | undefined): WorkspaceType {
  const value = (raw ?? '').trim() as WorkspaceType;
  return WORKSPACE_TYPES.includes(value) ? value : 'single-git';
}

/** Keep only well-formed sub-repo entries; ordering is preserved. */
function normalizeRepos(raw: WorkspaceRepo[] | null | undefined): WorkspaceRepo[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (repo): repo is WorkspaceRepo =>
        Boolean(repo) &&
        typeof repo === 'object' &&
        typeof repo.repoId === 'string' &&
        repo.repoId.length > 0 &&
        typeof repo.name === 'string' &&
        repo.name.length > 0,
    )
    .map((repo) => ({
      repoId: repo.repoId,
      name: repo.name,
      relPath: typeof repo.relPath === 'string' ? repo.relPath : '',
      defaultBranch:
        typeof repo.defaultBranch === 'string' && repo.defaultBranch ? repo.defaultBranch : 'main',
      ...(repo.isSubmodule !== undefined ? { isSubmodule: Boolean(repo.isSubmodule) } : {}),
    }));
}

/** Parse `projects.repos_json` without ever throwing (null / invalid / non-array => []). */
function parseRepos(raw: unknown): WorkspaceRepo[] {
  if (raw === undefined || raw === null || raw === '') return [];
  try {
    return normalizeRepos(JSON.parse(String(raw)) as WorkspaceRepo[]);
  } catch {
    return [];
  }
}

/** Sessions projection that bubbles up the owning Goal's title (NULL when unlinked). */
const SESSION_SELECT =
  'SELECT s.*, g.title AS goal_title FROM sessions s LEFT JOIN goals g ON s.goal_id = g.id';

const EMPTY_USAGE: UsageStats = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  costUsd: null,
};

function parseContextStats(raw: unknown): ContextStats | undefined {
  if (raw === null || raw === undefined || raw === '') return undefined;
  try {
    const parsed = ContextStatsSchema.safeParse(JSON.parse(String(raw)));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function nowIso(): string {
  return new Date().toISOString();
}

/** Coerce a persisted reasoning-effort value to a valid enum member (defaults to 'auto'). */
function normalizeReasoningEffort(raw: unknown): ReasoningEffort {
  return raw === 'low' || raw === 'medium' || raw === 'high' || raw === 'max' ? raw : 'auto';
}

function makeId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function maskSecret(secret: string): string {
  const s = secret.trim();
  if (!s) return '';
  if (s.length <= 8) return '••••••••';
  return `${s.slice(0, 4)}••••${s.slice(-4)}`;
}

/**
 * Engines restricted to a single mode.
 * - Pi is SDK-only (built-in pure-Node multi-protocol SDK); there is no local
 *   CLI mode, so any persisted `pi` + `cli` row must be read/written as `sdk`.
 * - Antigravity is CLI-only (local logged-in `agy` CLI); the legacy Gemini API
 *   SDK mode has been retired, so any persisted `antigravity` + `sdk` row must
 *   be read/written as `cli`.
 * - Grok Build is CLI-only (local `grok` CLI).
 */
export const SDK_ONLY_ADAPTERS: ReadonlySet<string> = new Set(['pi']);
export const CLI_ONLY_ADAPTERS: ReadonlySet<string> = new Set(['antigravity', 'grok-build']);

/**
 * Adapters that still ship an execution engine. Any `harnesses` row whose
 * `adapter_id` is outside this list is retired: it can no longer be dispatched
 * to (e.g. the removed `deepseek` adapter) and must never keep a project /
 * Commander session bound to it.
 */
export const KNOWN_ADAPTER_IDS: readonly string[] = [
  'claude-code',
  'codex',
  'pi',
  'antigravity',
  'grok-build',
];

/** True when the adapter id still maps to a shipped engine. */
export function isKnownAdapterId(adapterId: string | null | undefined): boolean {
  return KNOWN_ADAPTER_IDS.includes(String(adapterId ?? '').trim());
}

/**
 * Normalize the persisted mode for an adapter: single-mode engines always
 * resolve to their only mode (legacy rows included), other engines keep
 * `'sdk' | 'cli'`.
 */
export function normalizeHarnessMode(
  adapterId: string,
  mode: HarnessMode | string | undefined | null,
): HarnessMode {
  if (SDK_ONLY_ADAPTERS.has(adapterId)) return 'sdk';
  if (CLI_ONLY_ADAPTERS.has(adapterId)) return 'cli';
  return mode === 'cli' ? 'cli' : 'sdk';
}

const SKILL_PREFS_KEY = 'skill_prefs';
/** Toggles for the read-only host skill directories (~/.agents, ~/.claude). */
const SKILL_EXTERNAL_SOURCES_KEY = 'skill_external_sources';
const COMMANDER_FAILOVER_SETTING_KEY = 'commander_failover_config';
const COMMANDER_ALLOWED_ROUTES_KEY = 'commander_allowed_routes';
const COMMANDER_STICKY_COOLDOWN_MAX_MS = 3_600_000;

/** Stable dedupe key for a Commander/Pelican route entry. */
function roleRouteKey(route: RoleRouteConfig): string {
  return `${route.credentialId ?? ''}::${route.harnessId}::${route.modelId}`;
}

/**
 * Normalize persisted Commander failover settings through the runtime engine
 * normalizer (single source of truth for defaults / clamping / chain dedupe),
 * then project into the public protocol config shape.
 */
function normalizeCommanderFailoverSettings(raw: unknown): CommanderFailoverConfig {
  const record =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const runtime = normalizeRuntimeCommanderFailoverConfig({
    enabled: record.enabled,
    autoHandoverOnSwitch: record.autoHandoverOnSwitch,
    handoverTimeoutMs: record.handoverTimeoutMs,
    fallbackChain: record.fallbackChain !== undefined ? record.fallbackChain : record.chain,
    summarizerCredentialId: record.summarizerCredentialId,
    summarizerModelId: record.summarizerModelId,
  });
  const rawSticky = record.stickyCooldownMs;
  const stickyCooldownMs =
    typeof rawSticky === 'number' && Number.isFinite(rawSticky)
      ? Math.min(COMMANDER_STICKY_COOLDOWN_MAX_MS, Math.max(0, Math.trunc(rawSticky)))
      : COMMANDER_FAILOVER_DEFAULT_STICKY_COOLDOWN_MS;
  return {
    enabled: runtime.enabled,
    autoHandoverOnSwitch: runtime.autoHandoverOnSwitch,
    handoverTimeoutMs: runtime.handoverTimeoutMs,
    fallbackChain: runtime.chain.map((entry) => ({ ...entry })),
    summarizerCredentialId: runtime.summarizerCredentialId,
    summarizerModelId: runtime.summarizerModelId,
    stickyCooldownMs,
  };
}

function parseCommanderHandoverMeta(payload: Record<string, unknown>): CommanderHandoverTimelineMeta | undefined {
  if (payload.kind !== 'commander_handover') return undefined;
  const nested = payload.commanderHandover;
  const source =
    nested && typeof nested === 'object' && !Array.isArray(nested)
      ? (nested as Record<string, unknown>)
      : payload;
  const reason = source.reason === 'failover' ? 'failover' : 'manual_switch';
  const fromHarnessId = typeof source.fromHarnessId === 'string' ? source.fromHarnessId : '';
  const toHarnessId = typeof source.toHarnessId === 'string' ? source.toHarnessId : '';
  if (!fromHarnessId && !toHarnessId) return undefined;
  return {
    kind: 'commander_handover',
    fromHarnessId,
    toHarnessId,
    fromHarnessName: typeof source.fromHarnessName === 'string' ? source.fromHarnessName : '',
    toHarnessName: typeof source.toHarnessName === 'string' ? source.toHarnessName : '',
    reason,
    briefMarkdown: typeof source.briefMarkdown === 'string' ? source.briefMarkdown : '',
    degraded: source.degraded === true,
    usedFallback: source.usedFallback === true || source.degraded === true,
    elapsedMs:
      typeof source.elapsedMs === 'number' && Number.isFinite(source.elapsedMs)
        ? Math.max(0, Math.trunc(source.elapsedMs))
        : typeof source.durationMs === 'number' && Number.isFinite(source.durationMs)
          ? Math.max(0, Math.trunc(source.durationMs))
          : 0,
    createdAt: typeof source.createdAt === 'string' && source.createdAt ? source.createdAt : nowIso(),
  };
}

/**
 * Normalize a stored per-model default reasoning effort.
 *
 * `'auto'` (explicitly chosen or absent) is persisted as `''` so that legacy
 * rows and "no override" behave identically and round-trip cleanly.
 */
export function normalizeStoredReasoningEffort(
  value: ReasoningEffort | string | null | undefined,
): '' | 'low' | 'medium' | 'high' | 'max' {
  const raw = String(value ?? '').trim();
  return raw === 'low' || raw === 'medium' || raw === 'high' || raw === 'max' ? raw : '';
}

/** Typed variant for object fields: returns `undefined` instead of `''`. */
function reasoningEffortOverride(
  value: ReasoningEffort | string | null | undefined,
): 'low' | 'medium' | 'high' | 'max' | undefined {
  const normalized = normalizeStoredReasoningEffort(value);
  return normalized === '' ? undefined : normalized;
}

export class SuperAgentDb {
  private readonly db: DatabaseSync;
  private readonly credentialStore: CredentialStore;
  private readonly handoverCache: HandoverCacheStore;

  /**
   * Optional platform `skills/` root. When bound, the directory is the single
   * source of truth for skill content (`folder-as-source-of-truth`) and SQLite
   * only stores lightweight `enabled` / `scope` preferences. Left `null` for
   * legacy DB-only mode so existing tests and call sites keep working.
   */
  private skillsDir: string | null = null;
  /** Read-only bundled platform skills root (shipped with the app, versioned). */
  private bundledSkillsDir: string | null = null;
  /** Test/DI override for the host skill directories (defaults to $HOME based). */
  private skillExternalDirs: Partial<ExternalSkillDirs> = {};

  constructor(dbPath: string) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.migrate();
    // Unified credential center: ensure schema exists, migrate legacy SDK keys
    // idempotently, then mount the store. Legacy tables are never modified.
    initCredentialsSchema(this.db);
    migrateLegacyHarnessCredentials(this.db);
    this.credentialStore = new CredentialStore(this.db);
    this.deduplicateHarnesses();
    this.healRetiredEngineBindings();
    // Seal any plaintext API key left over from older databases (idempotent).
    const sealed = encryptStoredApiKeys(this.db);
    if (sealed > 0) {
      console.log(`[super-agent] Encrypted ${sealed} legacy plaintext API key(s) at rest`);
    }
    const sealedNodeTokens = encryptStoredNodeAuthTokens(this.db);
    if (sealedNodeTokens > 0) {
      console.log(`[super-agent] Encrypted ${sealedNodeTokens} legacy plaintext node auth token(s) at rest`);
    }
    const sealedFeishuFields = encryptStoredFeishuConfig(this.db);
    if (sealedFeishuFields > 0) {
      console.log(`[super-agent] Encrypted ${sealedFeishuFields} legacy plaintext Feishu secret field(s) at rest`);
    }
    this.handoverCache = new HandoverCacheStore(this.db);
  }

  /** Unified credential store mounted on this database. */
  getCredentialStore(): CredentialStore {
    return this.credentialStore;
  }

  /** SQLite-backed incremental handover cache (commander_handover_cache). */
  getHandoverCacheStore(): HandoverCacheStore {
    return this.handoverCache;
  }

  /** Raw sqlite handle for auxiliary stores (e.g. usage ledger) mounted on this DB. */
  getRawDb(): DatabaseSync {
    return this.db;
  }

  /** Release the sqlite file handle (Windows keeps the db locked otherwise). */
  close(): void {
    this.db.close();
  }

  /** Bind the platform skills directory that should act as the source of truth. */
  setSkillsDir(dir: string): void {
    const trimmed = dir?.trim();
    this.skillsDir = trimmed ? path.resolve(trimmed) : null;
  }

  /** Currently bound skills directory, or `null` when running in DB-only mode. */
  getSkillsDir(): string | null {
    return this.skillsDir;
  }

  /** Bind the read-only bundled builtin skills directory shipped with the app. */
  setBundledSkillsDir(dir: string): void {
    const trimmed = dir?.trim();
    this.bundledSkillsDir = trimmed ? path.resolve(trimmed) : null;
  }

  /** Currently bound bundled builtin skills directory, or `null` when unbound. */
  getBundledSkillsDir(): string | null {
    return this.bundledSkillsDir;
  }

  /**
   * Override the two host skill directories (~/.agents/skills, ~/.claude/skills).
   * Exists so tests never depend on the real $HOME; empty strings reset.
   */
  setSkillExternalDirs(override: Partial<ExternalSkillDirs>): void {
    const next: Partial<ExternalSkillDirs> = {};
    if (override.agents?.trim()) next.agents = override.agents.trim();
    if (override.claude?.trim()) next.claude = override.claude.trim();
    this.skillExternalDirs = next;
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        repo_path TEXT NOT NULL,
        default_branch TEXT NOT NULL DEFAULT 'main',
        commander_harness_id TEXT DEFAULT 'claude-code',
        commander_model_id TEXT NOT NULL DEFAULT 'claude-opus-4-6',
        auto_merge INTEGER NOT NULL DEFAULT 1,
        memory_snapshot TEXT NOT NULL DEFAULT '',
        protect_main_branch INTEGER NOT NULL DEFAULT 1,
        pinned INTEGER NOT NULL DEFAULT 0,
        hidden INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS nodes (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'online',
        enabled INTEGER NOT NULL DEFAULT 1,
        max_concurrency INTEGER NOT NULL DEFAULT 3,
        note TEXT NOT NULL DEFAULT '',
        specs_json TEXT NOT NULL,
        metrics_json TEXT NOT NULL,
        last_heartbeat_at TEXT NOT NULL,
        work_dir TEXT,
        name_custom INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS harnesses (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        protocol TEXT NOT NULL DEFAULT 'stdio',
        enabled INTEGER NOT NULL DEFAULT 1,
        note TEXT NOT NULL DEFAULT '',
        base_url TEXT NOT NULL DEFAULT '',
        api_key TEXT NOT NULL DEFAULT '',
        last_synced_at TEXT
      );

      CREATE TABLE IF NOT EXISTS node_harnesses (
        node_id TEXT NOT NULL,
        harness_id TEXT NOT NULL,
        available INTEGER NOT NULL DEFAULT 1,
        version TEXT NOT NULL DEFAULT '0.1.0',
        detected_models_json TEXT NOT NULL DEFAULT '[]',
        last_probed_at TEXT NOT NULL,
        PRIMARY KEY (node_id, harness_id)
      );

      CREATE TABLE IF NOT EXISTS models (
        harness_id TEXT NOT NULL,
        id TEXT NOT NULL,
        name TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'detected',
        enabled INTEGER NOT NULL DEFAULT 1,
        default_perm TEXT NOT NULL DEFAULT 'workspace-auto',
        note TEXT NOT NULL DEFAULT '',
        tier TEXT,
        base_url TEXT NOT NULL DEFAULT '',
        api_key TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (harness_id, id)
      );

      CREATE TABLE IF NOT EXISTS project_model_overrides (
        project_id TEXT NOT NULL,
        harness_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        enabled INTEGER,
        note_override TEXT,
        PRIMARY KEY (project_id, harness_id, model_id)
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        role TEXT NOT NULL,
        parent_session_id TEXT,
        title TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'idle',
        node_id TEXT NOT NULL,
        harness_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        provider_session_id TEXT,
        branch TEXT NOT NULL DEFAULT 'main',
        base_branch TEXT NOT NULL DEFAULT 'main',
        worktree_path TEXT,
        permission_level TEXT NOT NULL DEFAULT 'workspace-auto',
        reasoning_effort TEXT NOT NULL DEFAULT 'auto',
        summary TEXT NOT NULL DEFAULT '',
        diff_snapshot_json TEXT NOT NULL DEFAULT '[]',
        usage_json TEXT NOT NULL DEFAULT '{"inputTokens":0,"outputTokens":0,"cacheReadTokens":0,"costUsd":null}',
        pinned INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_project_status ON sessions(project_id, status);

      CREATE TABLE IF NOT EXISTS session_events (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        usage_json TEXT,
        created_at TEXT NOT NULL,
        UNIQUE(session_id, seq)
      );
      CREATE INDEX IF NOT EXISTS idx_session_events_session_seq ON session_events(session_id, seq);

      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        tool TEXT NOT NULL,
        command TEXT NOT NULL,
        reason TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at TEXT NOT NULL,
        resolved_at TEXT
      );

      CREATE TABLE IF NOT EXISTS merges (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        operator_session_id TEXT NOT NULL,
        source_branch TEXT NOT NULL,
        target_branch TEXT NOT NULL,
        commit_sha TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'merged',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS event_queue (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        source TEXT NOT NULL,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS skills (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        content TEXT NOT NULL,
        source_dir TEXT,
        files_json TEXT NOT NULL DEFAULT '[]',
        enabled INTEGER NOT NULL DEFAULT 1,
        scope TEXT NOT NULL DEFAULT 'all',
        project_ids_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS wsl_managed_containers (
        node_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        wsl_distro TEXT NOT NULL,
        container_name TEXT NOT NULL,
        container_id TEXT,
        image_tag TEXT NOT NULL,
        clis_json TEXT NOT NULL,
        mounted_project_ids_json TEXT NOT NULL DEFAULT '[]',
        port INTEGER NOT NULL,
        endpoint TEXT NOT NULL,
        recreate_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_recreated_at TEXT
      );
    `);

    // Smooth column migrations for existing databases
    const safeAlter = (sql: string) => {
      try {
        this.db.exec(sql);
      } catch {
        // Column already exists
      }
    };
    safeAlter(`ALTER TABLE projects ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0`);
    safeAlter(`ALTER TABLE projects ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0`);
    safeAlter(`ALTER TABLE projects ADD COLUMN protect_main_branch INTEGER NOT NULL DEFAULT 1`);
    safeAlter(`ALTER TABLE projects ADD COLUMN summary TEXT`);
    safeAlter(`ALTER TABLE projects ADD COLUMN aliases TEXT`);
    safeAlter(`ALTER TABLE projects ADD COLUMN is_global INTEGER NOT NULL DEFAULT 0`);
    // Unified workspace topology (single-git / multi-git / no-git); legacy rows
    // read back as a plain single-git project with no sub-repo inventory.
    safeAlter(`ALTER TABLE projects ADD COLUMN workspace_type TEXT NOT NULL DEFAULT 'single-git'`);
    safeAlter(`ALTER TABLE projects ADD COLUMN repos_json TEXT NOT NULL DEFAULT '[]'`);
    safeAlter(`ALTER TABLE projects ADD COLUMN write_lock_holder TEXT`);
    safeAlter(`ALTER TABLE projects ADD COLUMN shadow_git_dir TEXT`);
    safeAlter(`ALTER TABLE nodes ADD COLUMN kind TEXT NOT NULL DEFAULT 'local'`);
    safeAlter(`ALTER TABLE nodes ADD COLUMN endpoint TEXT NOT NULL DEFAULT ''`);
    safeAlter(`ALTER TABLE nodes ADD COLUMN auth_token TEXT NOT NULL DEFAULT ''`);
    safeAlter(`ALTER TABLE nodes ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1`);
    safeAlter(`ALTER TABLE nodes ADD COLUMN work_dir TEXT`);
    safeAlter(`ALTER TABLE nodes ADD COLUMN name_custom INTEGER NOT NULL DEFAULT 0`);
    safeAlter(`ALTER TABLE harnesses ADD COLUMN adapter_id TEXT NOT NULL DEFAULT ''`);
    safeAlter(`ALTER TABLE harnesses ADD COLUMN node_id TEXT NOT NULL DEFAULT ''`);
    safeAlter(`ALTER TABLE harnesses ADD COLUMN base_url TEXT NOT NULL DEFAULT ''`);
    safeAlter(`ALTER TABLE harnesses ADD COLUMN api_key TEXT NOT NULL DEFAULT ''`);
    safeAlter(`ALTER TABLE harnesses ADD COLUMN custom_headers TEXT NOT NULL DEFAULT ''`);
    safeAlter(`ALTER TABLE harnesses ADD COLUMN mode TEXT NOT NULL DEFAULT 'sdk'`);
    safeAlter(`ALTER TABLE harnesses ADD COLUMN cli_path TEXT NOT NULL DEFAULT ''`);
    safeAlter(`ALTER TABLE harnesses ADD COLUMN preferred_credential_id TEXT`);
    this.db.exec(`UPDATE harnesses SET adapter_id = id WHERE adapter_id = ''`);
    // Single-mode engines: smooth-migrate retired-mode rows.
    // - `pi` + `cli` → `sdk` (Pi is a built-in pure-Node SDK with no CLI mode).
    // - `antigravity` + `sdk` → `cli` (the Gemini API SDK mode has been retired).
    // - `grok-build` + `sdk` → `cli` (Grok Build is CLI-only).
    this.db.exec(`UPDATE harnesses SET mode = 'sdk' WHERE adapter_id = 'pi' AND mode = 'cli'`);
    this.db.exec(
      `UPDATE harnesses SET mode = 'cli' WHERE adapter_id IN ('antigravity', 'grok-build') AND mode = 'sdk'`,
    );
    this.migrateLegacyDeepseekHarnesses();
    safeAlter(`ALTER TABLE models ADD COLUMN base_url TEXT NOT NULL DEFAULT ''`);
    safeAlter(`ALTER TABLE models ADD COLUMN api_key TEXT NOT NULL DEFAULT ''`);
    safeAlter(`ALTER TABLE models ADD COLUMN custom_headers TEXT NOT NULL DEFAULT ''`);
    safeAlter(`ALTER TABLE models ADD COLUMN request_model TEXT NOT NULL DEFAULT ''`);
    safeAlter(`ALTER TABLE models ADD COLUMN context_1m INTEGER NOT NULL DEFAULT 0`);
    safeAlter(`ALTER TABLE models ADD COLUMN tier TEXT`);
    // Per-model default reasoning effort ('' = no override, mirrors `'auto'`).
    safeAlter(`ALTER TABLE models ADD COLUMN default_reasoning_effort TEXT NOT NULL DEFAULT ''`);
    safeAlter(`ALTER TABLE sessions ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0`);
    safeAlter(`ALTER TABLE sessions ADD COLUMN reasoning_effort TEXT NOT NULL DEFAULT 'auto'`);
    safeAlter(`ALTER TABLE sessions ADD COLUMN context_stats_json TEXT`);
    safeAlter(`ALTER TABLE sessions ADD COLUMN goal_id TEXT`);
    safeAlter(`ALTER TABLE sessions ADD COLUMN repo_id TEXT`);
    safeAlter(`ALTER TABLE sessions ADD COLUMN repo_root TEXT`);
    safeAlter(`ALTER TABLE sessions ADD COLUMN context_compact_level TEXT`);
    safeAlter(`ALTER TABLE sessions ADD COLUMN frozen_system_append TEXT`);
    safeAlter(`ALTER TABLE sessions ADD COLUMN frozen_prompt_meta_json TEXT`);
    safeAlter(`ALTER TABLE merges ADD COLUMN repo_id TEXT`);
    safeAlter(`ALTER TABLE merges ADD COLUMN merge_target TEXT`);
    safeAlter(
      `ALTER TABLE wsl_managed_containers ADD COLUMN mounted_project_ids_json TEXT NOT NULL DEFAULT '[]'`,
    );
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_sessions_goal_id ON sessions(goal_id)`);
    initGoalSchema(this.db);

    // Scrub legacy auto-prefilled credential notes (`凭据：xxx`) while leaving
    // any user-written routing notes byte-for-byte intact.
    const legacyModelNotes = this.db
      .prepare('SELECT harness_id, id, note FROM models')
      .all() as Array<{ harness_id: string; id: string; note: string | null }>;
    const clearModelNote = this.db.prepare(
      'UPDATE models SET note = ? WHERE harness_id = ? AND id = ?',
    );
    for (const row of legacyModelNotes) {
      if (isAutoCredentialNote(row.note)) clearModelNote.run('', row.harness_id, row.id);
    }
    const legacyOverrideNotes = this.db
      .prepare(
        'SELECT project_id, harness_id, model_id, note_override FROM project_model_overrides WHERE note_override IS NOT NULL',
      )
      .all() as Array<{
      project_id: string;
      harness_id: string;
      model_id: string;
      note_override: string;
    }>;
    const clearOverrideNote = this.db.prepare(
      'UPDATE project_model_overrides SET note_override = ? WHERE project_id = ? AND harness_id = ? AND model_id = ?',
    );
    for (const row of legacyOverrideNotes) {
      if (isAutoCredentialNote(row.note_override)) {
        clearOverrideNote.run(null, row.project_id, row.harness_id, row.model_id);
      }
    }
  }

  /**
   * Idempotent cleanup of retired `deepseek` adapter records from legacy DBs.
   * - Removes `node_harnesses`, `models`, and `project_model_overrides` rows
   *   attached to `deepseek` harness IDs.
   * - Scrubs retired IDs from `app_settings` (`commander_pool_harness_ids`,
   *   `commander_pool`, `commander_default_harness`, `commander_failover_config`).
   * - Nulls out `projects.commander_harness_id` pointing to retired IDs (falling
   *   back to `''` on legacy schemas where the column is still `NOT NULL`).
   * - Deletes `harnesses` rows with `adapter_id = 'deepseek'` when no sessions
   *   reference them; disables them (`enabled = 0`) when historical sessions
   *   still exist so history reads never fail.
   */
  private migrateLegacyDeepseekHarnesses(): void {
    const legacyRows = this.db
      .prepare(`SELECT id FROM harnesses WHERE adapter_id = 'deepseek'`)
      .all() as Array<{ id: string }>;
    const legacyIds = legacyRows.map((r) => String(r.id)).filter(Boolean);
    const legacyIdSet = new Set<string>(['deepseek', ...legacyIds]);

    const delNodeHarness = this.db.prepare('DELETE FROM node_harnesses WHERE harness_id = ?');
    const delModels = this.db.prepare('DELETE FROM models WHERE harness_id = ?');
    const delOverrides = this.db.prepare('DELETE FROM project_model_overrides WHERE harness_id = ?');
    for (const hid of legacyIdSet) {
      delNodeHarness.run(hid);
      delModels.run(hid);
      delOverrides.run(hid);
    }

    const poolIdsRaw = this.db
      .prepare('SELECT value FROM app_settings WHERE key = ?')
      .get('commander_pool_harness_ids') as { value: string } | undefined;
    if (poolIdsRaw?.value) {
      const parsed = this.parseStringArray(poolIdsRaw.value);
      const filtered = parsed.filter((id) => !legacyIdSet.has(id));
      if (filtered.length !== parsed.length) {
        if (filtered.length === 0) {
          this.db.prepare('DELETE FROM app_settings WHERE key = ?').run('commander_pool_harness_ids');
        } else {
          this.db
            .prepare('UPDATE app_settings SET value = ? WHERE key = ?')
            .run(JSON.stringify(filtered), 'commander_pool_harness_ids');
        }
      }
    }

    const poolRaw = this.db
      .prepare('SELECT value FROM app_settings WHERE key = ?')
      .get('commander_pool') as { value: string } | undefined;
    if (poolRaw?.value) {
      const parsed = this.parseCommanderPool(poolRaw.value);
      const filtered = parsed.filter((entry) => !legacyIdSet.has(entry.harnessId));
      if (filtered.length !== parsed.length) {
        if (filtered.length === 0) {
          this.db.prepare('DELETE FROM app_settings WHERE key = ?').run('commander_pool');
        } else {
          this.db
            .prepare('UPDATE app_settings SET value = ? WHERE key = ?')
            .run(JSON.stringify(filtered), 'commander_pool');
        }
      }
    }

    const defaultHarnessRaw = this.db
      .prepare('SELECT value FROM app_settings WHERE key = ?')
      .get('commander_default_harness') as { value: string } | undefined;
    if (defaultHarnessRaw?.value && legacyIdSet.has(defaultHarnessRaw.value.trim())) {
      this.db.prepare('DELETE FROM app_settings WHERE key = ?').run('commander_default_harness');
      this.db.prepare('DELETE FROM app_settings WHERE key = ?').run('commander_default_model');
    }

    const failoverRaw = this.db
      .prepare('SELECT value FROM app_settings WHERE key = ?')
      .get(COMMANDER_FAILOVER_SETTING_KEY) as { value: string } | undefined;
    if (failoverRaw?.value) {
      try {
        const parsed = JSON.parse(failoverRaw.value) as Record<string, unknown>;
        if (Array.isArray(parsed.fallbackChain)) {
          const filtered = parsed.fallbackChain.filter((entry) => {
            if (!entry || typeof entry !== 'object') return true;
            const hid = (entry as { harnessId?: unknown }).harnessId;
            return typeof hid !== 'string' || !legacyIdSet.has(hid.trim());
          });
          if (filtered.length !== parsed.fallbackChain.length) {
            parsed.fallbackChain = filtered;
            this.db
              .prepare('UPDATE app_settings SET value = ? WHERE key = ?')
              .run(JSON.stringify(parsed), COMMANDER_FAILOVER_SETTING_KEY);
          }
        }
      } catch {
        // Ignore malformed legacy settings JSON.
      }
    }

    const projectCols = this.db.prepare('PRAGMA table_info(projects)').all() as Array<{
      name: string;
      notnull: number;
    }>;
    const commanderColNotNull = projectCols.some(
      (c) => c.name === 'commander_harness_id' && c.notnull === 1,
    );
    const updateProjectCmd = commanderColNotNull
      ? this.db.prepare(`UPDATE projects SET commander_harness_id = '' WHERE commander_harness_id = ?`)
      : this.db.prepare(`UPDATE projects SET commander_harness_id = NULL WHERE commander_harness_id = ?`);
    for (const hid of legacyIdSet) {
      updateProjectCmd.run(hid);
    }

    const countSessions = this.db.prepare('SELECT COUNT(*) AS cnt FROM sessions WHERE harness_id = ?');
    const delHarness = this.db.prepare('DELETE FROM harnesses WHERE id = ?');
    const disableHarness = this.db.prepare('UPDATE harnesses SET enabled = 0 WHERE id = ?');
    for (const hid of legacyIds) {
      const row = countSessions.get(hid) as { cnt: number } | undefined;
      if ((row?.cnt ?? 0) === 0) {
        delHarness.run(hid);
      } else {
        disableHarness.run(hid);
      }
    }
  }

  /**
   * Startup self-heal for bindings that point at an engine which no longer
   * exists, has been disabled, or belongs to a retired adapter (e.g. the removed
   * `deepseek` adapter left behind as `deepseek-gzmxkb` with `enabled = 0`).
   *
   * Scans `app_settings` (`commander_default_harness` / `pelican_model_config`),
   * `projects.commander_harness_id` and Commander / Pelican
   * `sessions.harness_id`, and rebinds every broken reference onto a currently
   * valid route (global default → first enabled known engine; the global project
   * prefers a valid Pelican route). A session that changes engine also loses its
   * `provider_session_id` so the new engine never resumes the old engine's
   * conversation. When no valid engine exists at all nothing is touched — the
   * runtime guard then reports an explicit error instead of guessing.
   *
   * Idempotent: a healed database has no broken reference left to rewrite.
   */
  private healRetiredEngineBindings(): void {
    const harnessRows = this.db
      .prepare('SELECT id, adapter_id, enabled FROM harnesses ORDER BY rowid ASC')
      .all() as Array<{ id?: string; adapter_id?: string; enabled?: number | null }>;
    const validIds = new Set<string>();
    for (const row of harnessRows) {
      const id = String(row.id ?? '').trim();
      if (!id) continue;
      const adapterId = String(row.adapter_id ?? '').trim() || id;
      if (!isKnownAdapterId(adapterId)) continue;
      if (!row.enabled) continue;
      validIds.add(id);
    }
    // Nothing valid to rebind onto: leave every binding untouched.
    if (validIds.size === 0) return;
    const isValid = (id: unknown): id is string => validIds.has(String(id ?? '').trim());

    const configs = this.listHarnesses();
    const byId = new Map(configs.map((h) => [h.id, h] as const));
    const firstValidId =
      configs.find((h) => isValid(h.id) && h.availability === 'available')?.id ??
      configs.find((h) => isValid(h.id))?.id ??
      '';
    const pickModel = (harnessId: string, current?: unknown): string => {
      const models = byId.get(harnessId)?.models ?? [];
      const cur = String(current ?? '').trim();
      if (cur && models.some((m) => m.id === cur && m.enabled)) return cur;
      return models.find((m) => m.enabled)?.id ?? models[0]?.id ?? cur;
    };

    // 1) Global Commander default.
    const savedDefault = this.getSetting('commander_default_harness').trim();
    const globalTargetId = isValid(savedDefault) ? savedDefault : firstValidId;
    // A missing default is healed too: `getCommanderDefaults()` would otherwise fall
    // back to "first enabled card", which may itself be a retired adapter.
    if (!isValid(savedDefault) && globalTargetId) {
      this.setSetting('commander_default_harness', globalTargetId);
      this.setSetting('commander_default_model', pickModel(globalTargetId, this.getSetting('commander_default_model')));
      // A pinned credential belonged to the retired engine's route.
      this.db.prepare('DELETE FROM app_settings WHERE key = ?').run('commander_default_credential_id');
    }

    // 2) Independent Pelican route.
    const pelicanRaw = this.getSetting('pelican_model_config').trim();
    if (pelicanRaw) {
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(pelicanRaw);
      } catch {
        parsed = null;
      }
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        if (!isValid(record.harnessId) && globalTargetId) {
          this.setSetting(
            'pelican_model_config',
            JSON.stringify({
              credentialId: null,
              harnessId: globalTargetId,
              modelId: pickModel(globalTargetId, record.modelId),
            }),
          );
        }
      }
    }

    // 3) Project Commander bindings.
    const projectRows = this.db
      .prepare('SELECT id, commander_harness_id, commander_model_id FROM projects')
      .all() as Array<{ id?: string; commander_harness_id?: string | null; commander_model_id?: string | null }>;
    const updateProject = this.db.prepare(
      'UPDATE projects SET commander_harness_id = ?, commander_model_id = ? WHERE id = ?',
    );
    const projectRoutes = new Map<string, string>();
    for (const row of projectRows) {
      const projectId = String(row.id ?? '').trim();
      if (!projectId) continue;
      const harnessId = String(row.commander_harness_id ?? '').trim();
      if (isValid(harnessId)) {
        projectRoutes.set(projectId, harnessId);
        continue;
      }
      const pelican = projectId === GLOBAL_PROJECT_ID ? this.getPelicanModelConfig() : null;
      const targetId = pelican && isValid(pelican.harnessId) ? pelican.harnessId : globalTargetId;
      if (!isValid(targetId)) continue;
      updateProject.run(targetId, pickModel(targetId, row.commander_model_id), projectId);
      projectRoutes.set(projectId, targetId);
    }

    // 4) Active Commander / Pelican sessions.
    const sessionRows = this.db
      .prepare(
        `SELECT id, project_id, harness_id, model_id, node_id
         FROM sessions WHERE role IN ('commander', 'pelican')`,
      )
      .all() as Array<{
      id?: string;
      project_id?: string;
      harness_id?: string | null;
      model_id?: string | null;
      node_id?: string | null;
    }>;
    const updateSession = this.db.prepare(
      `UPDATE sessions
       SET harness_id = ?, model_id = ?, provider_session_id = NULL, node_id = ?
       WHERE id = ?`,
    );
    for (const row of sessionRows) {
      const sessionId = String(row.id ?? '').trim();
      if (!sessionId) continue;
      if (isValid(row.harness_id)) continue;
      const projectRoute = projectRoutes.get(String(row.project_id ?? '').trim());
      const targetId = isValid(projectRoute) ? projectRoute : globalTargetId;
      if (!isValid(targetId)) continue;
      const boundNodeId = this.getHarnessNodeId(targetId);
      updateSession.run(
        targetId,
        pickModel(targetId, row.model_id),
        boundNodeId || String(row.node_id ?? ''),
        sessionId,
      );
    }
  }

  /**
   * Idempotently deduplicate legacy ghost harnesses sharing the same
   * `(preferred_credential_id, adapter_id, node_id)`.
   *
   * Keeps one canonical row per group (preferring enabled rows, then rows with
   * enabled legacy models, then the newest rowid), smoothly migrates all
   * references (`projects`, `sessions`, `project_model_overrides`,
   * `commander_default_harness`, `commander_fallback_routes`, `commander_pool`,
   * `commander_pool_harness_ids`, `commander_failover_config`,
   * `pelican_model_config`, `operator_pool`) from dropped IDs to the kept ID,
   * deletes duplicate harness rows and their stale model rows, and finally
   * removes orphan `models` rows whose `harness_id` no longer exists.
   */
  deduplicateHarnesses(): {
    removedIds: string[];
    migratedRefs: number;
    removedOrphanModels: number;
  } {
    const rows = this.db
      .prepare(
        `SELECT rowid AS rid, id, adapter_id, node_id, enabled, preferred_credential_id
         FROM harnesses
         ORDER BY rowid ASC`,
      )
      .all() as Array<{
      rid: number;
      id: string;
      adapter_id: string;
      node_id: string;
      enabled: number;
      preferred_credential_id: string | null;
    }>;

    const groups = new Map<string, typeof rows>();
    const boundGroupsByAdapterNode = new Map<string, Set<string>>();
    const boundGroupsByAdapter = new Map<string, Set<string>>();
    const unboundGroups = new Map<string, typeof rows>();
    for (const row of rows) {
      const credId = String(row.preferred_credential_id ?? '').trim();
      const adapterId = String(row.adapter_id ?? '').trim();
      const nodeId = String(row.node_id ?? '').trim();
      if (credId) {
        const key = `${credId}\u0000${adapterId}\u0000${nodeId}`;
        const list = groups.get(key) ?? [];
        list.push(row);
        groups.set(key, list);
        const adapterNode = `${adapterId}\u0000${nodeId}`;
        const byNode = boundGroupsByAdapterNode.get(adapterNode) ?? new Set<string>();
        byNode.add(key);
        boundGroupsByAdapterNode.set(adapterNode, byNode);
        const byAdapter = boundGroupsByAdapter.get(adapterId) ?? new Set<string>();
        byAdapter.add(key);
        boundGroupsByAdapter.set(adapterId, byAdapter);
      } else {
        // Legacy unbound rows (e.g. an old `Pi · SDK` card created before
        // credentials were bound) may duplicate a synthesized credential row.
        const key = `${adapterId}\u0000${nodeId}`;
        const list = unboundGroups.get(key) ?? [];
        list.push(row);
        unboundGroups.set(key, list);
      }
    }
    for (const [key, list] of unboundGroups) {
      const sep = key.indexOf('\u0000');
      const adapterId = key.slice(0, sep);
      const nodeId = key.slice(sep + 1);
      let targetKey: string | null = null;
      const exact = boundGroupsByAdapterNode.get(key);
      if (exact && exact.size === 1) {
        targetKey = [...exact][0]!;
      } else if (!nodeId) {
        // Legacy rows without a bound node can fold into the sole credential
        // group for that adapter; ambiguous multi-credential setups are left
        // untouched so we never merge across distinct credentials.
        const byAdapter = boundGroupsByAdapter.get(adapterId);
        if (byAdapter && byAdapter.size === 1) targetKey = [...byAdapter][0]!;
      }
      if (targetKey) {
        groups.get(targetKey)!.push(...list);
      } else {
        groups.set(`\u0000unbound\u0000${key}`, list);
      }
    }

    const enabledModelCountStmt = this.db.prepare(
      'SELECT COUNT(*) AS cnt FROM models WHERE harness_id = ? AND enabled = 1',
    );
    const totalModelCountStmt = this.db.prepare(
      'SELECT COUNT(*) AS cnt FROM models WHERE harness_id = ?',
    );

    const remap = new Map<string, string>();
    for (const list of groups.values()) {
      if (list.length <= 1) continue;
      const scored = list.map((r) => {
        const enabledModels = Number(
          (enabledModelCountStmt.get(r.id) as { cnt?: number } | undefined)?.cnt ?? 0,
        );
        const totalModels = Number(
          (totalModelCountStmt.get(r.id) as { cnt?: number } | undefined)?.cnt ?? 0,
        );
        return { row: r, enabledModels, totalModels };
      });
      scored.sort((a, b) => {
        // 1. Prefer enabled harness row.
        const enDiff = (b.row.enabled ? 1 : 0) - (a.row.enabled ? 1 : 0);
        if (enDiff !== 0) return enDiff;
        // 2. Prefer newer synthesized row (later rowid).
        const ridDiff = Number(b.row.rid) - Number(a.row.rid);
        if (ridDiff !== 0) {
          // If the older row has enabled models while the newer has none, keep older.
          if (a.enabledModels > 0 && b.enabledModels === 0) return -1;
          if (b.enabledModels > 0 && a.enabledModels === 0) return 1;
          return ridDiff;
        }
        return b.totalModels - a.totalModels;
      });
      const keep = scored[0]!.row;
      // If an unbound legacy row won the race (e.g. enabled=1 vs a disabled
      // synthesized row), inherit the credential + node binding from the
      // bound row so the synthesizer recognizes it instead of recreating a
      // duplicate on the next sync.
      const boundRow = list.find((r) => String(r.preferred_credential_id ?? '').trim());
      if (
        boundRow &&
        !String(keep.preferred_credential_id ?? '').trim()
      ) {
        const boundCred = String(boundRow.preferred_credential_id ?? '').trim();
        const boundNode = String(boundRow.node_id ?? '').trim();
        this.db
          .prepare('UPDATE harnesses SET preferred_credential_id = ?, node_id = ? WHERE id = ?')
          .run(boundCred, boundNode, keep.id);
        keep.preferred_credential_id = boundCred;
        keep.node_id = boundNode;
      }
      for (let i = 1; i < scored.length; i++) {
        remap.set(scored[i]!.row.id, keep.id);
      }
    }

    const mapId = (id: string): string => remap.get(id) ?? id;
    let migratedRefs = 0;

    if (remap.size > 0) {
      const updateProject = this.db.prepare(
        'UPDATE projects SET commander_harness_id = ? WHERE commander_harness_id = ?',
      );
      const updateSession = this.db.prepare(
        'UPDATE sessions SET harness_id = ? WHERE harness_id = ?',
      );
      const overrideRowsStmt = this.db.prepare(
        'SELECT project_id, model_id, enabled, note_override FROM project_model_overrides WHERE harness_id = ?',
      );
      const hasOverrideStmt = this.db.prepare(
        'SELECT 1 FROM project_model_overrides WHERE project_id = ? AND harness_id = ? AND model_id = ?',
      );
      const insertOverrideStmt = this.db.prepare(
        'INSERT INTO project_model_overrides (project_id, harness_id, model_id, enabled, note_override) VALUES (?, ?, ?, ?, ?)',
      );
      const delOverridesStmt = this.db.prepare(
        'DELETE FROM project_model_overrides WHERE harness_id = ?',
      );
      const delModelsStmt = this.db.prepare('DELETE FROM models WHERE harness_id = ?');
      const delHarnessStmt = this.db.prepare('DELETE FROM harnesses WHERE id = ?');

      for (const [dropId, keepId] of remap) {
        const pRes = updateProject.run(keepId, dropId);
        migratedRefs += Number(pRes.changes ?? 0);
        const sRes = updateSession.run(keepId, dropId);
        migratedRefs += Number(sRes.changes ?? 0);

        const ovRows = overrideRowsStmt.all(dropId) as Array<{
          project_id: string;
          model_id: string;
          enabled: number | null;
          note_override: string | null;
        }>;
        for (const ov of ovRows) {
          const exists = hasOverrideStmt.get(ov.project_id, keepId, ov.model_id);
          if (!exists) {
            insertOverrideStmt.run(ov.project_id, keepId, ov.model_id, ov.enabled, ov.note_override);
            migratedRefs += 1;
          }
        }
        delOverridesStmt.run(dropId);
        delModelsStmt.run(dropId);
        delHarnessStmt.run(dropId);
      }

      // Migrate app_settings references
      const defaultHarness = this.getSetting('commander_default_harness').trim();
      if (defaultHarness && remap.has(defaultHarness)) {
        this.setSetting('commander_default_harness', mapId(defaultHarness));
        migratedRefs += 1;
      }

      const pelicanRaw = this.getSetting('pelican_model_config').trim();
      if (pelicanRaw) {
        try {
          const parsed = JSON.parse(pelicanRaw) as {
            credentialId?: string | null;
            harnessId?: string;
            modelId?: string;
          };
          if (parsed?.harnessId && remap.has(parsed.harnessId)) {
            parsed.harnessId = mapId(parsed.harnessId);
            this.setSetting('pelican_model_config', JSON.stringify(parsed));
            migratedRefs += 1;
          }
        } catch {
          // ignore malformed JSON
        }
      }

      const fallbackRaw = this.getSetting('commander_fallback_routes').trim();
      if (fallbackRaw) {
        try {
          const parsed = JSON.parse(fallbackRaw);
          if (Array.isArray(parsed)) {
            let changed = false;
            const seen = new Set<string>();
            const next: unknown[] = [];
            for (const entry of parsed) {
              if (!entry || typeof entry !== 'object') continue;
              const rec = { ...(entry as Record<string, unknown>) };
              const hid = typeof rec.harnessId === 'string' ? rec.harnessId.trim() : '';
              if (hid && remap.has(hid)) {
                rec.harnessId = mapId(hid);
                changed = true;
              }
              const dedupeKey = `${String(rec.credentialId ?? '')}::${String(rec.harnessId ?? '')}::${String(rec.modelId ?? '')}`;
              if (!seen.has(dedupeKey)) {
                seen.add(dedupeKey);
                next.push(rec);
              } else {
                changed = true;
              }
            }
            if (changed) {
              this.setSetting('commander_fallback_routes', JSON.stringify(next));
              migratedRefs += 1;
            }
          }
        } catch {
          // ignore malformed JSON
        }
      }

      const allowedRoutesRaw = this.getSetting(COMMANDER_ALLOWED_ROUTES_KEY).trim();
      if (allowedRoutesRaw) {
        try {
          const parsed = JSON.parse(allowedRoutesRaw);
          if (Array.isArray(parsed)) {
            let changed = false;
            const seen = new Set<string>();
            const next: unknown[] = [];
            const keepCredStmt = this.db.prepare(
              'SELECT preferred_credential_id FROM harnesses WHERE id = ?',
            );
            for (const entry of parsed) {
              if (!entry || typeof entry !== 'object') continue;
              const rec = { ...(entry as Record<string, unknown>) };
              const hid = typeof rec.harnessId === 'string' ? rec.harnessId.trim() : '';
              if (hid && remap.has(hid)) {
                const mappedId = mapId(hid);
                rec.harnessId = mappedId;
                // A legacy unbound entry merged into a credential-bound row
                // adopts the kept row's credential so it collapses with any
                // existing credential-scoped duplicate.
                if (!String(rec.credentialId ?? '').trim()) {
                  const keepCred = String(
                    (
                      keepCredStmt.get(mappedId) as
                        | { preferred_credential_id?: string | null }
                        | undefined
                    )?.preferred_credential_id ?? '',
                  ).trim();
                  if (keepCred) rec.credentialId = keepCred;
                }
                changed = true;
              }
              const dedupeKey = `${String(rec.credentialId ?? '')}::${String(rec.harnessId ?? '')}::${String(rec.modelId ?? '')}`;
              if (!seen.has(dedupeKey)) {
                seen.add(dedupeKey);
                next.push(rec);
              } else {
                changed = true;
              }
            }
            if (changed) {
              this.setSetting(COMMANDER_ALLOWED_ROUTES_KEY, JSON.stringify(next));
              migratedRefs += 1;
            }
          }
        } catch {
          // ignore malformed JSON
        }
      }

      const poolIdsRaw = this.getSetting('commander_pool_harness_ids').trim();
      if (poolIdsRaw) {
        const parsed = this.parseStringArray(poolIdsRaw);
        let changed = false;
        const next: string[] = [];
        const seen = new Set<string>();
        for (const id of parsed) {
          const mapped = mapId(id);
          if (mapped !== id) changed = true;
          if (!seen.has(mapped)) {
            seen.add(mapped);
            next.push(mapped);
          } else {
            changed = true;
          }
        }
        if (changed) {
          this.setSetting('commander_pool_harness_ids', JSON.stringify(next));
          migratedRefs += 1;
        }
      }

      const poolRaw = this.getSetting('commander_pool').trim();
      if (poolRaw) {
        const parsed = this.parseCommanderPool(poolRaw);
        let changed = false;
        const next: CommanderPoolEntry[] = [];
        const seen = new Set<string>();
        for (const entry of parsed) {
          const mapped = mapId(entry.harnessId);
          if (mapped !== entry.harnessId) changed = true;
          const k = `${mapped}::${entry.modelId}`;
          if (!seen.has(k)) {
            seen.add(k);
            next.push({ ...entry, harnessId: mapped });
          } else {
            changed = true;
          }
        }
        if (changed) {
          this.setSetting('commander_pool', JSON.stringify(next));
          migratedRefs += 1;
        }
      }

      const failoverRaw = this.getSetting(COMMANDER_FAILOVER_SETTING_KEY).trim();
      if (failoverRaw) {
        try {
          const parsed = JSON.parse(failoverRaw) as Record<string, unknown>;
          if (Array.isArray(parsed.fallbackChain)) {
            let changed = false;
            const next: unknown[] = [];
            const seen = new Set<string>();
            for (const entry of parsed.fallbackChain) {
              if (!entry || typeof entry !== 'object') {
                next.push(entry);
                continue;
              }
              const rec = { ...(entry as Record<string, unknown>) };
              const hid = typeof rec.harnessId === 'string' ? rec.harnessId.trim() : '';
              if (hid && remap.has(hid)) {
                rec.harnessId = mapId(hid);
                changed = true;
              }
              const k = `${String(rec.harnessId ?? '')}::${String(rec.modelId ?? '')}`;
              if (!seen.has(k)) {
                seen.add(k);
                next.push(rec);
              } else {
                changed = true;
              }
            }
            if (changed) {
              parsed.fallbackChain = next;
              this.setSetting(COMMANDER_FAILOVER_SETTING_KEY, JSON.stringify(parsed));
              migratedRefs += 1;
            }
          }
        } catch {
          // ignore malformed JSON
        }
      }

      const opPoolRaw = this.getSetting('operator_pool').trim();
      if (opPoolRaw) {
        try {
          const parsed = JSON.parse(opPoolRaw) as Partial<OperatorPoolConfig>;
          if (Array.isArray(parsed.entries)) {
            let changed = false;
            const byKey = new Map<string, OperatorPoolEntry>();
            for (const rawEntry of parsed.entries) {
              if (!rawEntry || typeof rawEntry !== 'object') continue;
              const entry = { ...rawEntry } as OperatorPoolEntry;
              const hid = String(entry.harnessId ?? '').trim();
              if (hid && remap.has(hid)) {
                entry.harnessId = mapId(hid);
                changed = true;
              }
              const k = `${entry.credentialId}::${entry.harnessId}::${entry.modelId}`;
              const prev = byKey.get(k);
              if (!prev) {
                byKey.set(k, entry);
              } else {
                changed = true;
                byKey.set(k, {
                  ...prev,
                  enabled: prev.enabled || entry.enabled,
                  weight: Math.max(prev.weight ?? 50, entry.weight ?? 50),
                });
              }
            }
            if (changed) {
              parsed.entries = [...byKey.values()];
              this.setSetting('operator_pool', JSON.stringify(parsed));
              migratedRefs += 1;
            }
          }
        } catch {
          // ignore malformed JSON
        }
      }
    }

    const orphanRes = this.db
      .prepare('DELETE FROM models WHERE harness_id NOT IN (SELECT id FROM harnesses)')
      .run();

    return {
      removedIds: [...remap.keys()],
      migratedRefs,
      removedOrphanModels: Number(orphanRes.changes ?? 0),
    };
  }

  /* ==================== PROJECTS ==================== */

  listProjects(): Project[] {
    const rows = this.db
      .prepare(
        `SELECT p.*,
           COALESCE(SUM(CASE WHEN s.status IN ('running', 'queued') THEN 1 ELSE 0 END), 0) AS running_count,
           COALESCE(SUM(CASE WHEN s.status = 'waiting_approval' THEN 1 ELSE 0 END), 0) AS waiting_approval_count
         FROM projects p
         LEFT JOIN sessions s ON s.project_id = p.id
         WHERE p.is_global = 0 AND p.id != '${GLOBAL_PROJECT_ID}'
         GROUP BY p.id
         ORDER BY p.pinned DESC, p.created_at ASC`,
      )
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.mapProject(r));
  }

  getProject(id: string): Project | null {
    const row = this.db
      .prepare(
        `SELECT p.*,
           COALESCE(SUM(CASE WHEN s.status IN ('running', 'queued') THEN 1 ELSE 0 END), 0) AS running_count,
           COALESCE(SUM(CASE WHEN s.status = 'waiting_approval' THEN 1 ELSE 0 END), 0) AS waiting_approval_count
         FROM projects p
         LEFT JOIN sessions s ON s.project_id = p.id
         WHERE p.id = ?
         GROUP BY p.id`,
      )
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapProject(row) : null;
  }

  createProject(input: {
    name: string;
    repoPath: string;
    defaultBranch?: string;
    commanderHarnessId?: string;
    commanderModelId?: string;
    workspaceType?: WorkspaceType;
    repos?: WorkspaceRepo[];
    writeLockHolder?: string | null;
    shadowGitDir?: string | null;
  }): Project {
    const id = makeId('proj');
    const createdAt = nowIso();
    const defaultBranch = input.defaultBranch || 'main';
    // Bind to a real engine card instead of the legacy literal `'claude-code'`
    // whenever the table already holds cards (fresh installs used to break here).
    const commanderHarnessId = this.resolveValidHarnessId(input.commanderHarnessId);
    const commanderModelId = input.commanderModelId || 'claude-opus-4-6';

    this.db
      .prepare(
        `INSERT INTO projects (id, name, repo_path, default_branch, commander_harness_id, commander_model_id, auto_merge, memory_snapshot, workspace_type, repos_json, write_lock_holder, shadow_git_dir, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, '', ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.name,
        input.repoPath,
        defaultBranch,
        commanderHarnessId,
        commanderModelId,
        normalizeWorkspaceType(input.workspaceType),
        JSON.stringify(normalizeRepos(input.repos)),
        input.writeLockHolder ?? null,
        input.shadowGitDir ?? null,
        createdAt,
      );

    return this.getProject(id)!;
  }

  updateProject(
    id: string,
    patch: Partial<
      Pick<
        Project,
        | 'name'
        | 'repoPath'
        | 'defaultBranch'
        | 'commanderHarnessId'
        | 'commanderModelId'
        | 'autoMerge'
        | 'pinned'
        | 'hidden'
        | 'memorySnapshot'
        | 'protectMainBranch'
        | 'workspaceType'
        | 'repos'
        | 'writeLockHolder'
        | 'shadowGitDir'
      >
    >,
  ): Project | null {
    const existing = this.getProject(id);
    if (!existing) return null;
    this.db
      .prepare(
        `UPDATE projects SET name = ?, repo_path = ?, default_branch = ?, commander_harness_id = ?, commander_model_id = ?, auto_merge = ?, pinned = ?, hidden = ?, protect_main_branch = ?, memory_snapshot = ?, workspace_type = ?, repos_json = ?, write_lock_holder = ?, shadow_git_dir = ? WHERE id = ?`,
      )
      .run(
        patch.name ?? existing.name,
        patch.repoPath ?? existing.repoPath,
        patch.defaultBranch ?? existing.defaultBranch,
        patch.commanderHarnessId ?? existing.commanderHarnessId,
        patch.commanderModelId ?? existing.commanderModelId,
        patch.autoMerge !== undefined ? (patch.autoMerge ? 1 : 0) : existing.autoMerge ? 1 : 0,
        patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : existing.pinned ? 1 : 0,
        patch.hidden !== undefined ? (patch.hidden ? 1 : 0) : existing.hidden ? 1 : 0,
        patch.protectMainBranch !== undefined
          ? patch.protectMainBranch
            ? 1
            : 0
          : existing.protectMainBranch
            ? 1
            : 0,
        patch.memorySnapshot ?? existing.memorySnapshot,
        normalizeWorkspaceType(patch.workspaceType ?? existing.workspaceType),
        JSON.stringify(normalizeRepos(patch.repos ?? existing.repos)),
        patch.writeLockHolder !== undefined
          ? patch.writeLockHolder
          : (existing.writeLockHolder ?? null),
        patch.shadowGitDir !== undefined
          ? patch.shadowGitDir
          : (existing.shadowGitDir ?? null),
        id,
      );
    return this.getProject(id);
  }

  /**
   * Claim/release the workspace write lock of a project (no-git mode).
   * Pass `null` to release; the previous holder is overwritten outright.
   */
  setProjectWriteLockHolder(projectId: string, holder: string | null): Project | null {
    const existing = this.getProject(projectId);
    if (!existing) return null;
    this.db
      .prepare('UPDATE projects SET write_lock_holder = ? WHERE id = ?')
      .run(holder, projectId);
    return this.getProject(projectId);
  }

  deleteProject(id: string): void {
    // The built-in global-chat project is intrinsic and must never be deleted.
    if (id === GLOBAL_PROJECT_ID) return;
    const sessions = this.db
      .prepare('SELECT id FROM sessions WHERE project_id = ?')
      .all(id) as { id: string }[];
    for (const s of sessions) {
      this.db.prepare('DELETE FROM session_events WHERE session_id = ?').run(s.id);
    }
    this.db.prepare('DELETE FROM approvals WHERE project_id = ?').run(id);
    this.db.prepare('DELETE FROM merges WHERE project_id = ?').run(id);
    this.db.prepare('DELETE FROM project_model_overrides WHERE project_id = ?').run(id);
    this.db.prepare('DELETE FROM event_queue WHERE project_id = ?').run(id);
    this.db.prepare('DELETE FROM sessions WHERE project_id = ?').run(id);
    this.db.prepare('DELETE FROM projects WHERE id = ?').run(id);
  }

  /* ==================== GLOBAL CHAT PROJECT ==================== */

  /** Node id used as a Commander session fallback when no engine card is bound. */
  private fallbackLocalNodeId(): string {
    return `local-${os.hostname().toLowerCase().replace(/[^a-z0-9-]/g, '-')}`;
  }

  /**
   * Ensure a project has a Commander session, creating one if missing. Mirrors
   * the orchestrator's lazy Commander creation so the global project always has
   * somewhere to dispatch a task to.
   */
  ensureCommanderSession(project: Project): Session {
    const existing = this.getCommanderSession(project.id);
    if (existing) return existing;
    const defaults = this.getCommanderDefaults();
    const pelicanRoute = project.id === GLOBAL_PROJECT_ID ? this.getPelicanModelConfig() : null;
    const harnessId = pelicanRoute?.harnessId || project.commanderHarnessId || defaults.harnessId;
    const modelId = pelicanRoute?.modelId || project.commanderModelId || defaults.modelId;
    const boundNodeId = this.getHarnessNodeId(harnessId);
    return this.createSession({
      projectId: project.id,
      role: 'commander',
      title: 'Commander',
      nodeId: boundNodeId || this.fallbackLocalNodeId(),
      harnessId,
      modelId,
      branch: project.defaultBranch,
      baseBranch: project.defaultBranch,
      worktreePath: project.repoPath,
      permissionLevel: defaults.permissionLevel,
      status: 'idle',
    });
  }

  /**
   * Ensure the built-in global-chat project row exists (idempotent) together
   * with a Commander session, then return it. Never appears in `listProjects()`.
   */
  ensureGlobalProject(globalWorkspaceDir?: string): Project {
    let existing = this.getProject(GLOBAL_PROJECT_ID);
    if (!existing) {
      const workspaceDir =
        globalWorkspaceDir?.trim() ||
        resolveAppPaths(
          process.argv.includes('--dev') || process.env.SUPER_AGENT_ENV === 'dev',
        ).globalWorkspaceDir;
      try {
        fs.mkdirSync(workspaceDir, { recursive: true });
      } catch {
        // Working dir may be created lazily elsewhere; never block project setup.
      }
      const defaults = this.getCommanderDefaults();
      const pelicanRoute = this.getPelicanModelConfig();
      const seedHarnessId = pelicanRoute?.harnessId || defaults.harnessId;
      const seedModelId = pelicanRoute?.modelId || defaults.modelId;
      this.db
        .prepare(
          `INSERT INTO projects (
             id, name, repo_path, default_branch, commander_harness_id, commander_model_id,
             auto_merge, memory_snapshot, protect_main_branch, pinned, is_global,
             workspace_type, repos_json, created_at
           ) VALUES (?, ?, ?, '', ?, ?, 0, '', 0, 0, 1, 'no-git', '[]', ?)`,
        )
        .run(
          GLOBAL_PROJECT_ID,
          '鹈鹕',
          workspaceDir,
          seedHarnessId,
          seedModelId,
          nowIso(),
        );
      existing = this.getProject(GLOBAL_PROJECT_ID)!;
    }
    if (existing.name === '全局对话') {
      this.db
        .prepare("UPDATE projects SET name = '鹈鹕' WHERE id = ?")
        .run(GLOBAL_PROJECT_ID);
      existing = this.getProject(GLOBAL_PROJECT_ID)!;
    }
    this.ensureCommanderSession(existing);
    return this.getProject(GLOBAL_PROJECT_ID)!;
  }

  getGlobalProject(): Project | null {
    return this.getProject(GLOBAL_PROJECT_ID);
  }

  /** Persist the lightweight project metadata cache (summary / aliases). */
  updateProjectMetadata(
    id: string,
    patch: { summary?: string | null; aliases?: string[] },
  ): Project | null {
    const existing = this.getProject(id);
    if (!existing) return null;
    const nextSummary = patch.summary !== undefined ? patch.summary : (existing.summary ?? null);
    const nextAliases = patch.aliases !== undefined ? patch.aliases : (existing.aliases ?? []);
    this.db
      .prepare('UPDATE projects SET summary = ?, aliases = ? WHERE id = ?')
      .run(nextSummary ?? null, JSON.stringify(nextAliases ?? []), id);
    return this.getProject(id);
  }

  /** Number of Operator sessions of a project currently queued/running/awaiting approval. */
  countProjectActiveOperators(projectId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM sessions
         WHERE project_id = ? AND role = 'operator' AND status IN ('queued', 'running', 'waiting_approval')`,
      )
      .get(projectId) as { cnt: number };
    return Number(row?.cnt ?? 0);
  }

  private mapProject(r: Record<string, unknown>): Project {
    return {
      id: String(r.id),
      name: String(r.name),
      repoPath: String(r.repo_path),
      defaultBranch: String(r.default_branch),
      commanderHarnessId: r.commander_harness_id == null ? '' : String(r.commander_harness_id),
      commanderModelId: String(r.commander_model_id),
      autoMerge: Boolean(r.auto_merge),
      memorySnapshot: String(r.memory_snapshot ?? ''),
      protectMainBranch:
        r.protect_main_branch === undefined || r.protect_main_branch === null
          ? true
          : Boolean(r.protect_main_branch),
      createdAt: String(r.created_at),
      pinned: Boolean(r.pinned),
      hidden: Boolean(r.hidden),
      runningCount: Number(r.running_count ?? 0),
      waitingApprovalCount: Number(r.waiting_approval_count ?? 0),
      isGlobal: Boolean(r.is_global),
      summary: r.summary === undefined || r.summary === null ? null : String(r.summary),
      aliases: this.parseAliases(r.aliases),
      // The built-in global workspace is inherently git-less; legacy rows written
      // before the column existed read back as `single-git`.
      workspaceType:
        String(r.id) === GLOBAL_PROJECT_ID
          ? 'no-git'
          : normalizeWorkspaceType(
              r.workspace_type === undefined || r.workspace_type === null
                ? null
                : String(r.workspace_type),
            ),
      repos: parseRepos(r.repos_json),
      writeLockHolder:
        r.write_lock_holder === undefined || r.write_lock_holder === null
          ? null
          : String(r.write_lock_holder),
      shadowGitDir:
        r.shadow_git_dir === undefined || r.shadow_git_dir === null
          ? null
          : String(r.shadow_git_dir),
    };
  }

  /** Parse a persisted JSON string array of aliases without ever throwing. */
  private parseAliases(raw: unknown): string[] {
    if (raw === undefined || raw === null || raw === '') return [];
    try {
      const parsed = JSON.parse(String(raw));
      return Array.isArray(parsed) ? parsed.map((x) => String(x)).filter(Boolean) : [];
    } catch {
      return [];
    }
  }

  /* ==================== NODES ==================== */

  upsertNode(input: {
    id: string;
    name: string;
    kind?: 'local' | 'remote';
    endpoint?: string;
    authToken?: string;
    status: 'online' | 'offline';
    specs: NodeSpecs;
    metrics: NodeMetrics;
    workDir?: string | null;
    defaultNote?: string;
    defaultMaxConcurrency?: number;
    /**
     * Whether `input.name` is a user-chosen custom name.
     * - `true`: persist the name and mark the row as custom-owned.
     * - `false`: persist the (remote-reported) name and clear the custom flag.
     * - `undefined` (heartbeat/status refresh): keep an existing custom name;
     *   only adopt `input.name` when the row is not custom-owned.
     */
    nameCustom?: boolean;
  }): NodeInfoRecord {
    const existing = this.db
      .prepare('SELECT id, name, name_custom, kind, endpoint, auth_token, work_dir, max_concurrency, note FROM nodes WHERE id = ?')
      .get(input.id) as
      | {
          id: string;
          name: string;
          name_custom: number;
          kind: string;
          endpoint: string;
          auth_token: string;
          work_dir: string | null;
          max_concurrency: number;
          note: string;
        }
      | undefined;

    const ts = nowIso();
    const normalizeWorkDir = (value: string | null | undefined): string | null => {
      const trimmed = value?.trim();
      return trimmed ? trimmed : null;
    };
    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO nodes (id, name, name_custom, kind, endpoint, auth_token, status, max_concurrency, note, specs_json, metrics_json, last_heartbeat_at, work_dir)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.id,
          input.name,
          input.nameCustom ? 1 : 0,
          input.kind ?? 'local',
          input.endpoint?.trim() ?? '',
          input.authToken?.trim() ? sealApiKey(input.authToken.trim()) : '',
          input.status,
          input.defaultMaxConcurrency ?? 3,
          // 节点 note 已停用（SQLite 列保留以兼容旧库）：新节点默认写空。
          input.defaultNote ?? '',
          JSON.stringify(input.specs),
          JSON.stringify(input.metrics),
          ts,
          normalizeWorkDir(input.workDir),
        );
    } else {
      // A user-set custom name must survive heartbeats/status refreshes that
      // still report the remote default name. Only an explicit `nameCustom`
      // decision (set or cleared) may replace it.
      const adoptReportedName = input.nameCustom !== undefined ? true : existing.name_custom !== 1;
      const nextName = adoptReportedName ? input.name : existing.name;
      const nextNameCustom =
        input.nameCustom !== undefined ? (input.nameCustom ? 1 : 0) : existing.name_custom;
      this.db
        .prepare(
          `UPDATE nodes SET name = ?, name_custom = ?, kind = ?, endpoint = ?, auth_token = ?, status = ?, specs_json = ?, metrics_json = ?, last_heartbeat_at = ?, work_dir = ? WHERE id = ?`,
        )
        .run(
          nextName,
          nextNameCustom,
          input.kind ?? existing.kind,
          input.endpoint !== undefined ? input.endpoint.trim() : existing.endpoint,
          input.authToken !== undefined
            ? (input.authToken.trim() ? sealApiKey(input.authToken.trim()) : '')
            : existing.auth_token,
          input.status,
          JSON.stringify(input.specs),
          JSON.stringify(input.metrics),
          ts,
          input.workDir !== undefined ? normalizeWorkDir(input.workDir) : existing.work_dir,
          input.id,
        );
    }

    return this.getNode(input.id)!;
  }

  setNodeStatus(id: string, status: 'online' | 'offline'): void {
    this.db.prepare('UPDATE nodes SET status = ? WHERE id = ?').run(status, id);
  }

  setNodeEnabled(id: string, enabled: boolean): void {
    this.db.prepare('UPDATE nodes SET enabled = ? WHERE id = ?').run(enabled ? 1 : 0, id);
  }

  deleteNode(id: string): void {
    this.db.prepare('DELETE FROM node_harnesses WHERE node_id = ?').run(id);
    this.db.prepare('DELETE FROM nodes WHERE id = ?').run(id);
  }

  listRemoteNodeConnections(): Array<{ id: string; name: string; endpoint: string; authToken: string }> {
    const rows = this.db
      .prepare("SELECT id, name, endpoint, auth_token FROM nodes WHERE kind = 'remote' AND endpoint != ''")
      .all() as Array<{ id: string; name: string; endpoint: string; auth_token: string }>;
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      endpoint: r.endpoint,
      authToken: r.auth_token ? openApiKey(r.auth_token) : '',
    }));
  }

  getNodeConnection(id: string): { id: string; kind: 'local' | 'remote'; endpoint: string; authToken: string } | null {
    const row = this.db
      .prepare('SELECT id, kind, endpoint, auth_token FROM nodes WHERE id = ?')
      .get(id) as { id: string; kind: string; endpoint: string; auth_token: string } | undefined;
    if (!row) return null;
    return {
      id: row.id,
      kind: row.kind === 'remote' ? 'remote' : 'local',
      endpoint: row.endpoint ?? '',
      authToken: row.auth_token ? openApiKey(row.auth_token) : '',
    };
  }

  /**
   * Collect decrypted runtime secrets (node auth tokens + Feishu secrets) for
   * seeding the process-wide `SecretRedactor`.
   */
  collectDecryptedRuntimeSecrets(): string[] {
    return [
      ...collectDecryptedNodeAuthTokens(this.db),
      ...collectDecryptedFeishuSecrets(this.db),
    ];
  }

  updateNodeConfig(
    id: string,
    patch: {
      /**
       * - non-empty string: adopt it as the user's custom name (custom flag set).
       * - empty string / null: clear the custom flag so heartbeats may adopt the
       *   remote-reported default name again.
       * - undefined: leave the name and custom flag untouched.
       */
      name?: string | null;
      endpoint?: string;
      authToken?: string;
      note?: string;
      maxConcurrency?: number;
      enabled?: boolean;
    },
  ): NodeInfoRecord | null {
    const row = this.db
      .prepare('SELECT name, name_custom, endpoint, auth_token, note, max_concurrency, enabled FROM nodes WHERE id = ?')
      .get(id) as
      | {
          name: string;
          name_custom: number;
          endpoint: string;
          auth_token: string;
          note: string;
          max_concurrency: number;
          enabled: number;
        }
      | undefined;
    if (!row) return null;

    const trimmedName = patch.name?.trim() ?? '';
    let nextName = row.name;
    let nextNameCustom = row.name_custom;
    if (patch.name !== undefined) {
      if (trimmedName) {
        nextName = trimmedName;
        nextNameCustom = 1;
      } else {
        // Cleared by the user: keep the current display name until the next
        // heartbeat reports the remote default, but stop pinning it.
        nextNameCustom = 0;
      }
    }

    this.db
      .prepare(
        'UPDATE nodes SET name = ?, name_custom = ?, endpoint = ?, auth_token = ?, note = ?, max_concurrency = ?, enabled = ? WHERE id = ?',
      )
      .run(
        nextName,
        nextNameCustom,
        patch.endpoint !== undefined ? patch.endpoint.trim() : row.endpoint,
        patch.authToken !== undefined && patch.authToken.trim()
          ? sealApiKey(patch.authToken.trim())
          : row.auth_token,
        patch.note !== undefined ? patch.note : row.note,
        patch.maxConcurrency ?? row.max_concurrency,
        patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : row.enabled,
        id,
      );
    return this.getNode(id);
  }

  getNode(id: string): NodeInfoRecord | null {
    const row = this.db.prepare('SELECT * FROM nodes WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    const harnesses = (
      this.db
        .prepare('SELECT harness_id FROM node_harnesses WHERE node_id = ? AND available = 1')
        .all(id) as { harness_id: string }[]
    ).map((x) => x.harness_id);

    const wslRow = this.db
      .prepare('SELECT mounted_project_ids_json FROM wsl_managed_containers WHERE node_id = ?')
      .get(id) as { mounted_project_ids_json?: unknown } | undefined;

    return {
      id: String(row.id),
      name: String(row.name),
      kind: row.kind === 'remote' ? 'remote' : 'local',
      endpoint: String(row.endpoint ?? ''),
      status: row.status === 'offline' ? 'offline' : 'online',
      enabled: row.enabled === undefined ? true : Boolean(row.enabled),
      maxConcurrency: Number(row.max_concurrency),
      note: String(row.note),
      specs: JSON.parse(String(row.specs_json)) as NodeSpecs,
      metrics: JSON.parse(String(row.metrics_json)) as NodeMetrics,
      harnesses,
      lastHeartbeatAt: String(row.last_heartbeat_at),
      workDir: row.work_dir ? String(row.work_dir) : null,
      ...(wslRow
        ? {
            isLocalWsl: true,
            mountedProjectIds: this.parseStringArray(wslRow.mounted_project_ids_json),
          }
        : {}),
    };
  }

  listNodes(): NodeInfoRecord[] {
    const rows = this.db.prepare('SELECT id FROM nodes ORDER BY id ASC').all() as { id: string }[];
    return rows.map((r) => this.getNode(r.id)!).filter(Boolean);
  }

  /* ==================== HARNESSES & MODELS ==================== */

  ensureHarness(input: {
    id: string;
    adapterId?: string;
    name: string;
    protocol: string;
    /** Deprecated: harness note is retired (column kept for legacy DBs). */
    defaultNote?: string;
    defaultEnabled?: boolean;
  }): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO harnesses (id, adapter_id, name, protocol, enabled, note, last_synced_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(
        input.id,
        input.adapterId || input.id,
        input.name,
        input.protocol,
        input.defaultEnabled === false ? 0 : 1,
        // harness note 已停用（SQLite 列保留以兼容旧库）：默认写空。
        input.defaultNote?.trim() ?? '',
      );
  }

  createHarness(input: {
    adapterId: string;
    nodeId?: string;
    name: string;
    mode?: HarnessMode;
    cliPath?: string;
    baseUrl?: string;
    apiKey?: string;
    customHeaders?: string;
    note?: string;
    enabled?: boolean;
    preferredCredentialId?: string | null;
  }): HarnessConfig {
    const slug = input.adapterId.replace(/[^a-z0-9-]/gi, '').toLowerCase() || 'engine';
    const id = `${slug}-${Date.now().toString(36).slice(-4)}${Math.random().toString(36).slice(2, 4)}`;
    const mode: HarnessMode = normalizeHarnessMode(input.adapterId, input.mode);
    const preferredCredentialId = input.preferredCredentialId?.trim() || null;
    const enabledInt = input.enabled === false ? 0 : 1;
    this.db
      .prepare(
        `INSERT INTO harnesses (id, adapter_id, node_id, name, protocol, mode, cli_path, enabled, note, base_url, api_key, custom_headers, preferred_credential_id, last_synced_at)
         VALUES (?, ?, ?, ?, 'stdio', ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(
        id,
        input.adapterId,
        input.nodeId?.trim() ?? '',
        input.name.trim() || input.adapterId,
        mode,
        input.cliPath?.trim() ?? '',
        enabledInt,
        input.note?.trim() ?? '',
        input.baseUrl?.trim() ?? '',
        sealApiKey(input.apiKey?.trim() ?? ''),
        input.customHeaders?.trim() ?? '',
        preferredCredentialId,
      );

    // Heal phantom Commander bindings. Fresh installs default the setting to
    // the literal `'claude-code'`, which never matched a real (random-id) card,
    // so every project/Commander session pointed at a non-existent engine.
    // When the stored default is missing or references a missing card, adopt
    // this brand-new card and migrate all dangling references onto it.
    const harnesses = this.listHarnesses();
    const curDefault = this.getSetting('commander_default_harness');
    const defaultPhantom = !curDefault || !harnesses.some((h) => h.id === curDefault);
    if (defaultPhantom) {
      const created = harnesses.find((h) => h.id === id);
      const createdModels = created?.models ?? [];
      const nextModel = createdModels.find((m) => m.enabled)?.id ?? createdModels[0]?.id ?? '';
      const curModel = this.getSetting('commander_default_model');
      this.setSetting('commander_default_harness', id);
      if (nextModel && (!curModel || !createdModels.some((m) => m.id === curModel))) {
        this.setSetting('commander_default_model', nextModel);
      }
      // `NOT IN (SELECT id FROM harnesses)` now excludes this new id, so it only
      // touches projects/sessions still referencing an engine that no longer exists.
      this.db
        .prepare(
          `UPDATE projects SET
             commander_harness_id = ?,
             commander_model_id = CASE
               WHEN ? != '' AND (commander_model_id = '' OR commander_model_id NOT IN (SELECT id FROM models WHERE harness_id = ?))
               THEN ? ELSE commander_model_id END
           WHERE commander_harness_id NOT IN (SELECT id FROM harnesses)`,
        )
        .run(id, nextModel, id, nextModel);
      this.db
        .prepare(
          `UPDATE sessions SET
             harness_id = ?,
             model_id = CASE
               WHEN ? != '' AND (model_id = '' OR model_id NOT IN (SELECT id FROM models WHERE harness_id = ?))
               THEN ? ELSE model_id END
           WHERE role = 'commander' AND harness_id NOT IN (SELECT id FROM harnesses)`,
        )
        .run(id, nextModel, id, nextModel);
    }
    return this.listHarnesses().find((h) => h.id === id)!;
  }

  getHarnessNodeId(harnessId: string): string {
    const row = this.db.prepare('SELECT node_id FROM harnesses WHERE id = ?').get(harnessId) as
      | { node_id: string }
      | undefined;
    return row?.node_id?.trim() || '';
  }

  deleteHarness(id: string): void {
    this.db.prepare('DELETE FROM models WHERE harness_id = ?').run(id);
    this.db.prepare('DELETE FROM project_model_overrides WHERE harness_id = ?').run(id);
    this.db.prepare('DELETE FROM harnesses WHERE id = ?').run(id);

    const remaining = this.listHarnesses();
    const next = remaining.find((h) => h.enabled) ?? remaining[0];
    const fallbackId = next?.id;

    const curCmd = this.getSetting('commander_default_harness');
    if (curCmd === id && next) {
      this.setSetting('commander_default_harness', next.id);
      const nextModel = next.models.find((m) => m.enabled) ?? next.models[0];
      if (nextModel) {
        this.setSetting('commander_default_model', nextModel.id);
      }
    }

    // Migrate any project / Commander session still pinned to the deleted card
    // onto the remaining valid engine (no remaining engine → keep as-is).
    if (fallbackId && next) {
      const nextModel = next.models.find((m) => m.enabled)?.id ?? next.models[0]?.id ?? '';
      this.db
        .prepare(
          `UPDATE projects SET
             commander_harness_id = ?,
             commander_model_id = CASE
               WHEN ? != '' AND (commander_model_id = '' OR commander_model_id NOT IN (SELECT id FROM models WHERE harness_id = ?))
               THEN ? ELSE commander_model_id END
           WHERE commander_harness_id = ?`,
        )
        .run(fallbackId, nextModel, fallbackId, nextModel, id);
      this.db
        .prepare(
          `UPDATE sessions SET
             harness_id = ?,
             model_id = CASE
               WHEN ? != '' AND (model_id = '' OR model_id NOT IN (SELECT id FROM models WHERE harness_id = ?))
               THEN ? ELSE model_id END,
             provider_session_id = NULL
           WHERE role = 'commander' AND harness_id = ?`,
        )
        .run(fallbackId, nextModel, fallbackId, nextModel, id);
    }
  }

  getHarnessAdapterId(harnessId: string): string {
    const row = this.db.prepare('SELECT adapter_id FROM harnesses WHERE id = ?').get(harnessId) as
      | { adapter_id: string }
      | undefined;
    return row?.adapter_id?.trim() || harnessId;
  }

  getHarnessPreferredCredentialId(harnessId: string): string | null {
    const row = this.db
      .prepare('SELECT preferred_credential_id FROM harnesses WHERE id = ?')
      .get(harnessId) as { preferred_credential_id?: string | null } | undefined;
    return row?.preferred_credential_id?.trim() || null;
  }

  recordNodeHarnessProbe(params: {
    nodeId: string;
    harnessId: string;
    version: string;
    models: DetectedModel[];
  }): void {
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO node_harnesses (node_id, harness_id, available, version, detected_models_json, last_probed_at)
         VALUES (?, ?, 1, ?, ?, ?)
         ON CONFLICT(node_id, harness_id) DO UPDATE SET
           available = 1,
           version = excluded.version,
           detected_models_json = excluded.detected_models_json,
           last_probed_at = excluded.last_probed_at`,
      )
      .run(params.nodeId, params.harnessId, params.version, JSON.stringify(params.models), ts);

    this.db.prepare('UPDATE harnesses SET last_synced_at = ? WHERE id = ?').run(ts, params.harnessId);

    const defaultNotes: Record<string, { perm: PermissionLevel; enabled: number; note: string }> = {
      'claude-opus-4-6': {
        perm: 'workspace-auto',
        enabled: 1,
        note: '适合 Commander 统筹、架构设计与疑难排障；成本较高，避免用于简单样板代码。',
      },
      'claude-sonnet-4-6': {
        perm: 'workspace-auto',
        enabled: 1,
        note: '默认主力编码模型，速度与多文件代码质量最均衡。',
      },
      'claude-haiku-4-5': {
        perm: 'read-only',
        enabled: 0,
        note: '低延迟低成本，适合快速检索、摘要与简单格式整理。',
      },
    };

    const insertModel = this.db.prepare(
      `INSERT OR IGNORE INTO models (harness_id, id, name, source, enabled, default_perm, note)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );

    for (const m of params.models) {
      const defaults = defaultNotes[m.id] ?? {
        perm: 'workspace-auto' as PermissionLevel,
        enabled: 1,
        note: m.source === 'custom' ? '从本地环境探测到的自定义/中转模型。' : '探测到的可用模型。',
      };
      insertModel.run(params.harnessId, m.id, m.name, m.source, defaults.enabled, defaults.perm, defaults.note);
    }
  }

  /** Live node snapshots used to aggregate engine availability. */
  private listNodeAvailability(): NodeAvailabilityInput[] {
    const rows = this.db
      .prepare(`SELECT n.id AS id, n.enabled AS enabled, n.status AS status FROM nodes n`)
      .all() as Array<{ id: string; enabled: number; status: string }>;
    return rows.map((r) => ({
      id: r.id,
      enabled: Boolean(r.enabled),
      status: r.status === 'offline' ? 'offline' : 'online',
    }));
  }

  listHarnesses(projectId?: string): HarnessConfig[] {
    const hRows = this.db.prepare('SELECT * FROM harnesses ORDER BY rowid ASC').all() as Record<string, unknown>[];
    const availabilityNodes = this.listNodeAvailability();
    const overrideMap = new Map<string, { enabled: number | null; noteOverride: string | null }>();
    const credentialById = new Map(
      this.getCredentialStore()
        .listCredentialsInternal()
        .map((cred) => [cred.id, cred]),
    );

    if (projectId) {
      const oRows = this.db
        .prepare('SELECT harness_id, model_id, enabled, note_override FROM project_model_overrides WHERE project_id = ?')
        .all(projectId) as { harness_id: string; model_id: string; enabled: number | null; note_override: string | null }[];
      for (const o of oRows) {
        overrideMap.set(`${o.harness_id}::${o.model_id}`, { enabled: o.enabled, noteOverride: o.note_override });
      }
    }

    return hRows.map((h) => {
      const hid = String(h.id);
      const adapterId = String(h.adapter_id || hid);
      const mRows = this.db
        .prepare('SELECT * FROM models WHERE harness_id = ? ORDER BY source ASC, id ASC')
        .all(hid) as Record<string, unknown>[];
      const nodeRows = this.db
        .prepare('SELECT node_id FROM node_harnesses WHERE harness_id = ? AND available = 1')
        .all(adapterId) as { node_id: string }[];
      const mode: HarnessMode = normalizeHarnessMode(adapterId, h.mode as string);
      const preferredCredentialId = String(h.preferred_credential_id ?? '').trim() || null;

      const models: ModelConfig[] = mRows.map((m) => {
        const mid = String(m.id);
        const ov = overrideMap.get(`${hid}::${mid}`);
        const enabledVal = ov && ov.enabled !== null ? Boolean(ov.enabled) : Boolean(m.enabled);
        const noteVal = stripAutoCredentialNote(
          ov && ov.noteOverride !== null ? ov.noteOverride : String(m.note),
        );
        const mApiKey = openApiKey(m.api_key);
        const reqModel = String(m.request_model ?? '').trim() || mid;
        const rawTier = String(m.tier ?? '').trim();
        const tier: ModelTier | undefined =
          rawTier === 'fast' || rawTier === 'balanced' || rawTier === 'strong' ? rawTier : undefined;
        const rawEffort = String(m.default_reasoning_effort ?? '').trim();
        const defaultReasoningEffort: ReasoningEffort | undefined =
          rawEffort === 'low' || rawEffort === 'medium' || rawEffort === 'high' || rawEffort === 'max'
            ? rawEffort
            : undefined;
        return {
          id: mid,
          harnessId: hid,
          name: String(m.name),
          requestModel: reqModel,
          context1m: Boolean(m.context_1m),
          source: m.source === 'custom' ? 'custom' : 'detected',
          enabled: enabledVal,
          defaultPerm: String(m.default_perm) as PermissionLevel,
          note: noteVal,
          tier,
          ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
          baseUrl: String(m.base_url ?? ''),
          hasApiKey: mApiKey.trim().length > 0,
          apiKeyMasked: maskSecret(mApiKey),
          customHeaders: String(m.custom_headers ?? ''),
        };
      });

      const boundNodeId = String(h.node_id ?? '').trim();
      const linkedCredential = preferredCredentialId
        ? credentialById.get(preferredCredentialId)
        : undefined;

      // Subscription harnesses carry models from their linked subscription
      // credential when present; SDK engines derive models strictly from
      // `kind === 'api'` credentials (isolated to `preferredCredentialId`
      // when pinned); legacy CLI engines without a subscription stay untouched.
      let resolvedModels: ModelConfig[];
      if (linkedCredential && linkedCredential.kind === 'subscription') {
        const localModelById = new Map(models.map((m) => [m.id, m]));
        const subModels: ModelConfig[] =
          linkedCredential.models.length > 0
            ? linkedCredential.models.map((m) => {
                const localModel = localModelById.get(m.id);
                return {
                  id: m.id,
                  harnessId: hid,
                  name: m.name || m.id,
                  requestModel: m.id,
                  context1m: adapterId === 'claude-code' ? Boolean(m.context1m) : false,
                  source: 'custom' as const,
                  enabled: m.enabled !== false,
                  defaultPerm: m.defaultPerm ?? 'workspace-auto',
                  note: localModel?.note ?? '',
                  ...(m.tier ? { tier: m.tier } : {}),
                  ...(m.defaultReasoningEffort && m.defaultReasoningEffort !== 'auto'
                    ? { defaultReasoningEffort: m.defaultReasoningEffort }
                    : {}),
                  baseUrl: '',
                  hasApiKey: false,
                  apiKeyMasked: '',
                  customHeaders: '',
                  credentialId: linkedCredential.id,
                  credentialName: linkedCredential.name || linkedCredential.id,
                  credentialKind: 'subscription' as const,
                };
              })
            : models.map((m) => ({
                ...m,
                credentialId: linkedCredential.id,
                credentialName: linkedCredential.name || linkedCredential.id,
                credentialKind: 'subscription' as const,
              }));
        resolvedModels = subModels;
      } else {
        resolvedModels = deriveModelsForSdkHarness(
          this.db,
          {
            id: hid,
            adapterId,
            mode,
            nodeId: boundNodeId,
            preferredCredentialId,
            hasDirectLegacyApiKey: String(h.api_key ?? '').trim().length > 0,
          },
          models,
        );
      }

      // Project-level overrides are keyed by (harness, model) and must apply to
      // the effective catalog too: credential-derived SDK models have no legacy
      // `models` row, so applying the map only to `models` silently dropped them.
      const effectiveModels = resolvedModels.map((model) => {
        const ov = overrideMap.get(`${hid}::${model.id}`);
        if (!ov) return model;
        return {
          ...model,
          enabled: ov.enabled !== null ? Boolean(ov.enabled) : model.enabled,
          note: stripAutoCredentialNote(ov.noteOverride !== null ? ov.noteOverride : model.note),
        };
      });

      const hApiKey = openApiKey(h.api_key);
      const hBaseUrl = String(h.base_url ?? '').trim();
      const targetNodeIds = boundNodeId ? [boundNodeId] : nodeRows.map((n) => n.node_id);
      const availability = computeEngineAvailability({
        enabled: Boolean(h.enabled),
        targetNodeIds,
        nodes: availabilityNodes,
      });
      const compact = engineCompactCapability(adapterId, mode);
      return {
        id: hid,
        adapterId,
        nodeId: boundNodeId,
        name: String(h.name),
        protocol: String(h.protocol),
        mode,
        cliPath: String(h.cli_path ?? ''),
        enabled: Boolean(h.enabled),
        note: String(h.note),
        baseUrl: hBaseUrl,
        hasApiKey: hApiKey.trim().length > 0,
        apiKeyMasked: maskSecret(hApiKey),
        customHeaders: String(h.custom_headers ?? ''),
        lastSyncedAt: h.last_synced_at ? String(h.last_synced_at) : null,
        models: effectiveModels,
        nodes: targetNodeIds,
        availableNodes: availability.availableNodes,
        availability: availability.availability,
        unavailableReason: availability.unavailableReason,
        supportsCompact: compact.supportsCompact,
        compactUnsupportedReason: compact.compactUnsupportedReason,
        preferredCredentialId,
        ...(linkedCredential
          ? {
              credentialId: linkedCredential.id,
              credentialName: linkedCredential.name || linkedCredential.id,
              credentialKind: linkedCredential.kind,
            }
          : {}),
        ...(mode === 'sdk'
          ? {
              credentialSources: describeCredentialSourcesForSdkHarness(this.db, adapterId, {
                preferredCredentialId,
                nodeId: boundNodeId,
              }),
            }
          : {}),
      };
    });
  }

  resolveProviderConfig(
    harnessId: string,
    modelId?: string,
  ): { mode: HarnessMode; cliPath: string; baseUrl: string; apiKey: string; customHeaders: string } {
    const h = this.db
      .prepare('SELECT adapter_id, mode, cli_path, base_url, api_key, custom_headers FROM harnesses WHERE id = ?')
      .get(harnessId) as
      | { adapter_id?: string; mode: string; cli_path: string; base_url: string; api_key: string; custom_headers: string }
      | undefined;
    const adapterId = h?.adapter_id?.trim() || harnessId;
    const mode: HarnessMode = normalizeHarnessMode(adapterId, h?.mode);
    const cliPath = h?.cli_path?.trim() ?? '';
    let baseUrl = h?.base_url?.trim() ?? '';
    let apiKey = openApiKey(h?.api_key).trim();
    let customHeaders = h?.custom_headers?.trim() ?? '';

    // Per-model overrides apply in every mode: a model-scoped relay/key must
    // reach the harness exactly like the engine-level config.
    if (modelId) {
      const m = this.db
        .prepare('SELECT base_url, api_key, custom_headers FROM models WHERE harness_id = ? AND id = ?')
        .get(harnessId, modelId) as { base_url: string; api_key: string; custom_headers: string } | undefined;
      if (m?.base_url?.trim()) baseUrl = m.base_url.trim();
      const modelApiKey = openApiKey(m?.api_key).trim();
      if (modelApiKey) apiKey = modelApiKey;
      if (m?.custom_headers?.trim()) customHeaders = m.custom_headers.trim();
    }

    return { mode, cliPath, baseUrl, apiKey, customHeaders };
  }

  updateHarness(
    id: string,
    patch: {
      name?: string;
      nodeId?: string;
      mode?: HarnessMode;
      cliPath?: string;
      enabled?: boolean;
      note?: string;
      baseUrl?: string;
      apiKey?: string;
      clearApiKey?: boolean;
      customHeaders?: string;
      preferredCredentialId?: string | null;
    },
  ): void {
    const cur = this.db
      .prepare('SELECT name, node_id, adapter_id, mode, cli_path, enabled, note, base_url, api_key, custom_headers, preferred_credential_id FROM harnesses WHERE id = ?')
      .get(id) as
      | {
          name: string;
          node_id: string;
          adapter_id?: string;
          mode: string;
          cli_path: string;
          enabled: number;
          note: string;
          base_url: string;
          api_key: string;
          custom_headers: string;
          preferred_credential_id?: string | null;
        }
      | undefined;
    if (!cur) return;
    this.db
      .prepare(
        'UPDATE harnesses SET name = ?, node_id = ?, mode = ?, cli_path = ?, enabled = ?, note = ?, base_url = ?, api_key = ?, custom_headers = ?, preferred_credential_id = ? WHERE id = ?',
      )
      .run(
        // Allow explicitly clearing the optional remark (empty string is valid).
        patch.name !== undefined ? patch.name.trim() : cur.name,
        patch.nodeId !== undefined ? patch.nodeId.trim() : cur.node_id,
        normalizeHarnessMode(cur.adapter_id?.trim() || id, patch.mode ?? cur.mode),
        patch.cliPath !== undefined ? patch.cliPath.trim() : cur.cli_path,
        patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : cur.enabled,
        patch.note ?? cur.note,
        // Clearing routes legacy static endpoint/key storage to empty strings,
        // which listHarnesses surfaces as `baseUrl: ''` / `hasApiKey: false`.
        patch.baseUrl !== undefined ? patch.baseUrl.trim() : cur.base_url,
        patch.clearApiKey === true
          ? ''
          : patch.apiKey !== undefined
            ? sealApiKey(patch.apiKey.trim())
            : cur.api_key,
        patch.customHeaders !== undefined ? patch.customHeaders.trim() : cur.custom_headers,
        patch.preferredCredentialId !== undefined
          ? patch.preferredCredentialId?.trim() || null
          : cur.preferred_credential_id?.trim() || null,
        id,
      );
  }

  resolveModelInvocation(
    harnessId: string,
    modelId: string,
  ): {
    adapterId: string;
    effectiveModel: string;
    provider: { mode: HarnessMode; cliPath: string; baseUrl: string; apiKey: string; customHeaders: string };
  } {
    const adapterId = this.getHarnessAdapterId(harnessId);
    const provider = this.resolveProviderConfig(harnessId, modelId);
    const harnessRow = this.db
      .prepare('SELECT mode, api_key FROM harnesses WHERE id = ?')
      .get(harnessId) as { mode?: string; api_key?: string } | undefined;
    const mode = normalizeHarnessMode(adapterId, harnessRow?.mode);
    const m = this.db
      .prepare(
        'SELECT request_model, context_1m, default_reasoning_effort FROM models WHERE harness_id = ? AND id = ?',
      )
      .get(harnessId, modelId) as
      | { request_model?: string; context_1m?: number; default_reasoning_effort?: string }
      | undefined;

    // Runtime context1m / request-model resolution must match the derived SDK
    // model view surfaced to the frontend (credential center is the source of
    // truth; legacy `models` rows are only a fallback).
    const legacyModels: ModelConfig[] = m
      ? [
          {
            id: modelId,
            harnessId,
            name: modelId,
            requestModel: String(m.request_model ?? '').trim() || modelId,
            context1m: Boolean(m.context_1m),
            source: 'detected',
            enabled: true,
            defaultPerm: 'workspace-auto',
            note: '',
            ...(reasoningEffortOverride(m?.default_reasoning_effort)
              ? { defaultReasoningEffort: reasoningEffortOverride(m?.default_reasoning_effort)! }
              : {}),
            baseUrl: '',
            hasApiKey: false,
            apiKeyMasked: '',
            customHeaders: '',
          },
        ]
      : [];
    const resolvedModels = deriveModelsForSdkHarness(
      this.db,
      {
        id: harnessId,
        adapterId,
        mode,
        preferredCredentialId: this.getHarnessPreferredCredentialId(harnessId),
        hasDirectLegacyApiKey: String(harnessRow?.api_key ?? '').trim().length > 0,
      },
      legacyModels,
    );
    const resolved = resolvedModels.find((model) => model.id === modelId);
    let effectiveModel =
      resolved?.requestModel?.trim() ||
      String(m?.request_model ?? '').trim() ||
      resolved?.id ||
      modelId;
    const context1mEnabled = resolved ? resolved.context1m : Boolean(m?.context_1m);
    if (adapterId === 'claude-code' && context1mEnabled && !effectiveModel.endsWith('[1m]')) {
      effectiveModel = `${effectiveModel}[1m]`;
    }
    return { adapterId, effectiveModel, provider };
  }

  /**
   * Add (or update) a custom model in an engine's catalog.
   *
   * `enabled` doubles as the "joined the Operator dispatch pool" flag:
   * - New models default to `false` (catalog-only, NOT auto-joined to the pool).
   * - On conflict the persisted `enabled` value is preserved unless explicitly
   *   provided, so legacy enabled=1 rows and pool membership survive re-adds.
   */
  addCustomModel(input: {
    harnessId: string;
    id: string;
    name?: string;
    requestModel?: string;
    context1m?: boolean;
    defaultPerm?: PermissionLevel;
    note?: string;
    tier?: ModelTier;
    defaultReasoningEffort?: ReasoningEffort;
    baseUrl?: string;
    apiKey?: string;
    customHeaders?: string;
    enabled?: boolean;
  }): void {
    const reqModel = input.requestModel?.trim() || input.id;
    const existing = this.db
      .prepare(
        'SELECT enabled, default_reasoning_effort FROM models WHERE harness_id = ? AND id = ?',
      )
      .get(input.harnessId, input.id) as
      | { enabled: number; default_reasoning_effort?: string }
      | undefined;
    // Re-adding an existing model without an explicit effort must not wipe the
    // stored default (mirrors how `enabled` survives re-adds).
    const effort =
      input.defaultReasoningEffort !== undefined
        ? normalizeStoredReasoningEffort(input.defaultReasoningEffort)
        : normalizeStoredReasoningEffort(existing?.default_reasoning_effort);
    const enabled = input.enabled !== undefined ? (input.enabled ? 1 : 0) : (existing?.enabled ?? 0);
    this.db
      .prepare(
        `INSERT INTO models (harness_id, id, name, request_model, context_1m, source, enabled, default_perm, note, tier, default_reasoning_effort, base_url, api_key, custom_headers)
         VALUES (?, ?, ?, ?, ?, 'custom', ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(harness_id, id) DO UPDATE SET
           name = excluded.name,
           request_model = excluded.request_model,
           context_1m = excluded.context_1m,
           default_perm = excluded.default_perm,
           note = excluded.note,
           tier = excluded.tier,
           default_reasoning_effort = excluded.default_reasoning_effort,
           base_url = excluded.base_url,
           api_key = excluded.api_key,
           custom_headers = excluded.custom_headers,
           enabled = excluded.enabled`,
      )
      .run(
        input.harnessId,
        input.id,
        input.name?.trim() || reqModel,
        reqModel,
        input.context1m ? 1 : 0,
        enabled,
        input.defaultPerm || 'workspace-auto',
        input.note || '',
        input.tier ?? null,
        effort,
        input.baseUrl?.trim() ?? '',
        sealApiKey(input.apiKey?.trim() ?? ''),
        input.customHeaders?.trim() ?? '',
      );
  }

  updateModel(
    harnessId: string,
    modelId: string,
    patch: {
      name?: string;
      requestModel?: string;
      context1m?: boolean;
      enabled?: boolean;
      defaultPerm?: PermissionLevel;
      note?: string;
      tier?: ModelTier;
      defaultReasoningEffort?: ReasoningEffort;
      baseUrl?: string;
      apiKey?: string;
      customHeaders?: string;
    },
  ): void {
    const cur = this.db
      .prepare(
        'SELECT name, request_model, context_1m, enabled, default_perm, note, tier, default_reasoning_effort, base_url, api_key, custom_headers FROM models WHERE harness_id = ? AND id = ?',
      )
      .get(harnessId, modelId) as
      | {
          name: string;
          request_model: string;
          context_1m: number;
          enabled: number;
          default_perm: string;
          note: string;
          tier: string | null;
          default_reasoning_effort: string;
          base_url: string;
          api_key: string;
          custom_headers: string;
        }
      | undefined;
    if (!cur) return;
    this.db
      .prepare(
        `UPDATE models SET
          name = ?, request_model = ?, context_1m = ?, enabled = ?, default_perm = ?, note = ?, tier = ?,
          default_reasoning_effort = ?, base_url = ?, api_key = ?, custom_headers = ?
         WHERE harness_id = ? AND id = ?`,
      )
      .run(
        patch.name !== undefined ? patch.name : cur.name,
        patch.requestModel !== undefined ? patch.requestModel.trim() : cur.request_model,
        patch.context1m !== undefined ? (patch.context1m ? 1 : 0) : cur.context_1m,
        patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : cur.enabled,
        patch.defaultPerm ?? cur.default_perm,
        patch.note ?? cur.note,
        patch.tier !== undefined ? patch.tier : cur.tier,
        patch.defaultReasoningEffort !== undefined
          ? normalizeStoredReasoningEffort(patch.defaultReasoningEffort)
          : cur.default_reasoning_effort ?? '',
        patch.baseUrl !== undefined ? patch.baseUrl.trim() : cur.base_url,
        patch.apiKey !== undefined ? sealApiKey(patch.apiKey.trim()) : cur.api_key,
        patch.customHeaders !== undefined ? patch.customHeaders.trim() : cur.custom_headers,
        harnessId,
        modelId,
      );
  }

  deleteModel(harnessId: string, modelId: string): void {
    this.db.prepare('DELETE FROM models WHERE harness_id = ? AND id = ?').run(harnessId, modelId);
    this.db
      .prepare('DELETE FROM project_model_overrides WHERE harness_id = ? AND model_id = ?')
      .run(harnessId, modelId);
  }

  setProjectModelOverride(input: {
    projectId: string;
    harnessId: string;
    modelId: string;
    enabled: boolean;
  }): void {
    this.db
      .prepare(
        `INSERT INTO project_model_overrides (project_id, harness_id, model_id, enabled, note_override)
         VALUES (?, ?, ?, ?, NULL)
         ON CONFLICT(project_id, harness_id, model_id) DO UPDATE SET enabled = excluded.enabled`,
      )
      .run(input.projectId, input.harnessId, input.modelId, input.enabled ? 1 : 0);
  }

  listProjectModelOverrides(projectId: string): Array<{
    harnessId: string;
    modelId: string;
    enabled: boolean;
  }> {
    const rows = this.db
      .prepare(
        'SELECT harness_id, model_id, enabled FROM project_model_overrides WHERE project_id = ? AND enabled IS NOT NULL ORDER BY harness_id ASC, model_id ASC',
      )
      .all(projectId) as Array<{ harness_id: string; model_id: string; enabled: number }>;
    return rows.map((row) => ({
      harnessId: String(row.harness_id),
      modelId: String(row.model_id),
      enabled: Boolean(row.enabled),
    }));
  }

  clearProjectModelOverrides(projectId: string): number {
    const res = this.db
      .prepare('DELETE FROM project_model_overrides WHERE project_id = ?')
      .run(projectId) as { changes?: number };
    return Number(res?.changes ?? 0);
  }

  /* ==================== SESSIONS & EVENTS ==================== */

  createSession(input: {
    id?: string;
    projectId: string;
    goalId?: string | null;
    role: SessionRole;
    parentSessionId?: string | null;
    title: string;
    nodeId: string;
    harnessId: string;
    modelId: string;
    branch: string;
    baseBranch: string;
    worktreePath?: string | null;
    permissionLevel: PermissionLevel;
    reasoningEffort?: ReasoningEffort;
    status?: SessionStatus;
    repoId?: string | null;
    repoRoot?: string | null;
  }): Session {
    const id = input.id ?? makeId(input.role === 'commander' ? 'cmd' : 'op');
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO sessions (
          id, project_id, goal_id, repo_id, repo_root, role, parent_session_id, title, status, node_id,
          harness_id, model_id, provider_session_id, branch, base_branch, worktree_path,
          permission_level, reasoning_effort, summary, diff_snapshot_json, usage_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, '', '[]', ?, ?, ?)`,
      )
      .run(
        id,
        input.projectId,
        input.goalId ?? null,
        input.repoId ?? null,
        input.repoRoot ?? null,
        input.role,
        input.parentSessionId ?? null,
        input.title,
        input.status ?? 'idle',
        input.nodeId,
        input.harnessId,
        input.modelId,
        input.branch,
        input.baseBranch,
        input.worktreePath ?? null,
        input.permissionLevel,
        normalizeReasoningEffort(input.reasoningEffort),
        JSON.stringify(EMPTY_USAGE),
        ts,
        ts,
      );
    return this.getSession(id)!;
  }

  getSession(id: string): Session | null {
    const r = this.db
      .prepare(`${SESSION_SELECT} WHERE s.id = ?`)
      .get(id) as Record<string, unknown> | undefined;
    return r ? this.mapSession(r) : null;
  }

  getCommanderSession(projectId: string): Session | null {
    const r = this.db
      .prepare(
        `${SESSION_SELECT} WHERE s.project_id = ? AND s.role = 'commander' AND s.goal_id IS NULL ORDER BY s.created_at DESC LIMIT 1`,
      )
      .get(projectId) as Record<string, unknown> | undefined;
    return r ? this.mapSession(r) : null;
  }

  /**
   * Commander conversations for a project, newest first (legacy sessions
   * included). Foreground Commanders only unless `includeGoalRunners` is set.
   */
  listCommanderSessions(
    projectId: string,
    opts?: { includeGoalRunners?: boolean },
  ): Session[] {
    const goalFilter = opts?.includeGoalRunners ? '' : ' AND s.goal_id IS NULL';
    const rows = this.db
      .prepare(
        `${SESSION_SELECT} WHERE s.project_id = ? AND s.role = 'commander'${goalFilter} ORDER BY s.pinned DESC, s.updated_at DESC`,
      )
      .all(projectId) as Record<string, unknown>[];
    return rows.map((r) => this.mapSession(r));
  }

  listProjectSessions(projectId: string): Session[] {
    const rows = this.db
      .prepare(`${SESSION_SELECT} WHERE s.project_id = ? ORDER BY s.pinned DESC, s.updated_at DESC`)
      .all(projectId) as Record<string, unknown>[];
    return rows.map((r) => this.mapSession(r));
  }

  countActiveOperators(nodeId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM sessions WHERE node_id = ? AND role = 'operator' AND status IN ('queued', 'running', 'waiting_approval')`,
      )
      .get(nodeId) as { cnt: number };
    return Number(row?.cnt ?? 0);
  }

  updateSession(
    id: string,
    patch: Partial<{
      title: string;
      status: SessionStatus;
      nodeId: string;
      harnessId: string;
      modelId: string;
      providerSessionId: string | null;
      parentSessionId: string | null;
      permissionLevel: PermissionLevel;
      reasoningEffort: ReasoningEffort;
      contextCompactLevel: CommanderCompactLevel | null;
      summary: string;
      worktreePath: string;
      diff: DiffFile[];
      addUsage: UsageStats;
      pinned: boolean;
    }>,
  ): Session | null {
    const cur = this.getSession(id);
    if (!cur) return null;

    let usage = cur.usage;
    if (patch.addUsage) {
      const nextCost =
        cur.usage.costUsd === null && patch.addUsage.costUsd === null
          ? null
          : (cur.usage.costUsd ?? 0) + (patch.addUsage.costUsd ?? 0);
      const addCacheCreation = patch.addUsage.cacheCreationTokens;
      const addReasoning = patch.addUsage.reasoningTokens;
      const hasCacheCreation =
        cur.usage.cacheCreationTokens !== undefined || addCacheCreation !== undefined;
      const hasReasoning = cur.usage.reasoningTokens !== undefined || addReasoning !== undefined;
      const nextInputIncludesCache =
        patch.addUsage.inputIncludesCache !== undefined
          ? patch.addUsage.inputIncludesCache
          : cur.usage.inputIncludesCache;
      usage = {
        inputTokens: cur.usage.inputTokens + patch.addUsage.inputTokens,
        outputTokens: cur.usage.outputTokens + patch.addUsage.outputTokens,
        cacheReadTokens: cur.usage.cacheReadTokens + patch.addUsage.cacheReadTokens,
        costUsd: nextCost,
        ...(hasCacheCreation
          ? { cacheCreationTokens: (cur.usage.cacheCreationTokens ?? 0) + (addCacheCreation ?? 0) }
          : {}),
        ...(hasReasoning
          ? { reasoningTokens: (cur.usage.reasoningTokens ?? 0) + (addReasoning ?? 0) }
          : {}),
        ...(nextInputIncludesCache !== undefined ? { inputIncludesCache: nextInputIncludesCache } : {}),
      };
    }

    this.db
      .prepare(
        `UPDATE sessions SET
          title = ?, status = ?, node_id = ?, harness_id = ?, model_id = ?, provider_session_id = ?,
          parent_session_id = ?, permission_level = ?, reasoning_effort = ?, summary = ?, worktree_path = ?, diff_snapshot_json = ?, usage_json = ?,
          pinned = ?, context_compact_level = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.title ?? cur.title,
        patch.status ?? cur.status,
        patch.nodeId ?? cur.nodeId,
        patch.harnessId ?? cur.harnessId,
        patch.modelId ?? cur.modelId,
        patch.providerSessionId !== undefined ? patch.providerSessionId : cur.providerSessionId,
        patch.parentSessionId !== undefined ? patch.parentSessionId : cur.parentSessionId,
        patch.permissionLevel ?? cur.permissionLevel,
        normalizeReasoningEffort(patch.reasoningEffort ?? cur.reasoningEffort),
        patch.summary ?? cur.summary,
        patch.worktreePath !== undefined ? patch.worktreePath : cur.worktreePath,
        JSON.stringify(patch.diff ?? cur.diff),
        JSON.stringify(usage),
        patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : cur.pinned ? 1 : 0,
        patch.contextCompactLevel !== undefined ? patch.contextCompactLevel : (cur.contextCompactLevel ?? null),
        nowIso(),
        id,
      );

    return this.getSession(id);
  }

  updateSessionContextStats(sessionId: string, stats: ContextStats | null): void {
    this.db
      .prepare('UPDATE sessions SET context_stats_json = ? WHERE id = ?')
      .run(stats === null ? null : JSON.stringify(stats), sessionId);
  }

  getSessionPromptSnapshot(sessionId: string): {
    frozenSystemAppend: string | null;
    frozenPromptMetaJson: string | null;
  } | null {
    const row = this.db
      .prepare(
        'SELECT frozen_system_append, frozen_prompt_meta_json FROM sessions WHERE id = ?',
      )
      .get(sessionId) as
      | { frozen_system_append: string | null; frozen_prompt_meta_json: string | null }
      | undefined;
    if (!row) return null;
    return {
      frozenSystemAppend:
        row.frozen_system_append !== null && row.frozen_system_append !== undefined
          ? String(row.frozen_system_append)
          : null,
      frozenPromptMetaJson:
        row.frozen_prompt_meta_json !== null && row.frozen_prompt_meta_json !== undefined
          ? String(row.frozen_prompt_meta_json)
          : null,
    };
  }

  setSessionPromptSnapshot(
    sessionId: string,
    snapshot: { frozenSystemAppend: string | null; frozenPromptMetaJson: string | null },
  ): void {
    this.db
      .prepare(
        'UPDATE sessions SET frozen_system_append = ?, frozen_prompt_meta_json = ? WHERE id = ?',
      )
      .run(snapshot.frozenSystemAppend, snapshot.frozenPromptMetaJson, sessionId);
  }

  clearSessionPromptSnapshot(sessionId: string): void {
    this.db
      .prepare(
        'UPDATE sessions SET frozen_system_append = NULL, frozen_prompt_meta_json = NULL WHERE id = ?',
      )
      .run(sessionId);
  }

  /** Persist only the pinned flag (bumps updated_at so list ordering stays stable). */
  updateSessionPinned(id: string, pinned: boolean): Session | null {
    const cur = this.getSession(id);
    if (!cur) return null;
    this.db
      .prepare('UPDATE sessions SET pinned = ?, updated_at = ? WHERE id = ?')
      .run(pinned ? 1 : 0, nowIso(), id);
    return this.getSession(id);
  }

  /** Manually rename a session: persists the new title and bumps updated_at. */
  renameSession(id: string, title: string): Session | null {
    const cur = this.getSession(id);
    if (!cur) return null;
    this.db.prepare('UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?').run(title, nowIso(), id);
    return this.getSession(id);
  }

  /** Delete a session and cascade its events/approvals (used for Operator removal). */
  deleteSession(id: string): void {
    this.db.prepare('DELETE FROM approvals WHERE session_id = ?').run(id);
    this.db.prepare('DELETE FROM session_events WHERE session_id = ?').run(id);
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
  }

  appendSessionEvent(input: {
    sessionId: string;
    type: SessionEventType;
    payload: Record<string, unknown>;
    usage?: UsageStats | null;
    dividerKind?: DividerKind;
    dividerText?: string;
    commanderHandover?: CommanderHandoverTimelineMeta;
    interrupted?: boolean;
  }): SessionEvent {
    const maxRow = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM session_events WHERE session_id = ?')
      .get(input.sessionId) as { max_seq: number };
    const seq = Number(maxRow?.max_seq ?? 0) + 1;
    const id = makeId('ev');
    const createdAt = nowIso();

    // Divider metadata is mirrored into payload so it survives the payload-only
    // persistence layer, and surfaced as top-level fields for consumers.
    const payload: Record<string, unknown> = { ...input.payload };
    if (input.dividerKind !== undefined) payload.dividerKind = input.dividerKind;
    if (input.dividerText !== undefined) payload.dividerText = input.dividerText;
    if (input.commanderHandover !== undefined) {
      const meta = input.commanderHandover;
      payload.commanderHandover = meta;
      payload.kind = meta.kind;
      payload.fromHarnessId = meta.fromHarnessId;
      payload.toHarnessId = meta.toHarnessId;
      payload.reason = meta.reason;
      payload.briefMarkdown = meta.briefMarkdown;
      payload.degraded = meta.degraded;
      payload.elapsedMs = meta.elapsedMs;
    }
    if (input.interrupted !== undefined) payload.interrupted = input.interrupted;

    this.db
      .prepare(
        `INSERT INTO session_events (id, session_id, seq, type, payload_json, usage_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.sessionId,
        seq,
        input.type,
        JSON.stringify(payload),
        input.usage ? JSON.stringify(input.usage) : null,
        createdAt,
      );

    return {
      id,
      sessionId: input.sessionId,
      seq,
      type: input.type,
      payload,
      usage: input.usage ?? null,
      createdAt,
      ...(input.dividerKind !== undefined ? { dividerKind: input.dividerKind } : {}),
      ...(input.dividerText !== undefined ? { dividerText: input.dividerText } : {}),
      ...(input.commanderHandover !== undefined ? { commanderHandover: input.commanderHandover } : {}),
      ...(input.interrupted !== undefined ? { interrupted: input.interrupted } : {}),
    };
  }

  listSessionEvents(sessionId: string, afterSeq = 0): SessionEvent[] {
    const rows = this.db
      .prepare('SELECT * FROM session_events WHERE session_id = ? AND seq > ? ORDER BY seq ASC')
      .all(sessionId, afterSeq) as Record<string, unknown>[];

    return rows.flatMap((r) => {
      let payload: Record<string, unknown>;
      try {
        const parsed = JSON.parse(String(r.payload_json));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          console.warn(
            `[db] skipping session_events row with non-object payload_json (sessionId=${sessionId}, id=${String(r.id)}, seq=${Number(r.seq)})`,
          );
          return [];
        }
        payload = parsed as Record<string, unknown>;
      } catch (err) {
        console.warn(
          `[db] skipping corrupt session_events row (sessionId=${sessionId}, id=${String(r.id)}, seq=${Number(r.seq)}): ${err instanceof Error ? err.message : String(err)}`,
        );
        return [];
      }
      let usage: UsageStats | null = null;
      if (r.usage_json) {
        try {
          usage = JSON.parse(String(r.usage_json)) as UsageStats;
        } catch (err) {
          console.warn(
            `[db] ignoring corrupt usage_json on session_events row (sessionId=${sessionId}, id=${String(r.id)}, seq=${Number(r.seq)}): ${err instanceof Error ? err.message : String(err)}`,
          );
          usage = null;
        }
      }
      const eventType = String(r.type) as SessionEventType;
      const isDivider = eventType === 'divider';
      const commanderHandover =
        isDivider || payload.kind === 'commander_handover'
          ? parseCommanderHandoverMeta(payload)
          : undefined;
      const dividerKind =
        isDivider && typeof payload.dividerKind === 'string' && payload.dividerKind
          ? (payload.dividerKind as DividerKind)
          : isDivider && commanderHandover
            ? 'commander_handover'
            : undefined;
      const dividerText =
        isDivider && typeof payload.dividerText === 'string' ? payload.dividerText : undefined;
      const interrupted =
        eventType === 'assistant_msg' && payload.interrupted === true ? true : undefined;
      return [
        {
          id: String(r.id),
          sessionId: String(r.session_id),
          seq: Number(r.seq),
          type: eventType,
          payload,
          usage,
          createdAt: String(r.created_at),
          ...(dividerKind !== undefined ? { dividerKind } : {}),
          ...(dividerText !== undefined ? { dividerText } : {}),
          ...(commanderHandover !== undefined ? { commanderHandover } : {}),
          ...(interrupted !== undefined ? { interrupted } : {}),
        },
      ];
    });
  }

  /**
   * Recover zombie `running` sessions left behind by a control-plane restart.
   *
   * A fresh server process cannot own any in-flight turn, so every persisted
   * `running` row is stale:
   * - Operator → `failed` plus a timeline error event, so the UI stops spinning
   *   and the Commander/user sees the interruption.
   * - Commander → `idle`, so the input box is usable again immediately.
   * Non-`running` sessions (`idle`/`done`/`merged`/`failed`) are untouched.
   *
   * Note: the error-like terminal status is `'failed'` (there is no `'error'`
   * member in `SessionStatus`), matching the existing Operator error path.
   */
  recoverStaleRunningSessions(): { operators: string[]; commanders: string[] } {
    // Any `running` Goal cannot survive a control-plane restart either: pause it
    // with an explicit `control_plane_restart` reason and timeline event.
    new GoalStore(this.db).pauseRunningGoalsForRestart();
    const rows = this.db
      .prepare(`SELECT id, role FROM sessions WHERE status = 'running' ORDER BY created_at ASC`)
      .all() as Array<{ id: string; role: string }>;
    const operators: string[] = [];
    const commanders: string[] = [];
    if (rows.length === 0) return { operators, commanders };

    const ts = nowIso();
    for (const row of rows) {
      if (row.role === 'operator') {
        this.appendSessionEvent({
          sessionId: row.id,
          type: 'error',
          payload: {
            code: 'CONTROL_PLANE_RESTART',
            message: '控制面重启，本轮执行已中断；可重新派发或继续发送指令。',
          },
        });
        this.db
          .prepare(`UPDATE sessions SET status = 'failed', updated_at = ? WHERE id = ?`)
          .run(ts, row.id);
        operators.push(row.id);
      } else if (row.role === 'commander') {
        this.db
          .prepare(`UPDATE sessions SET status = 'idle', updated_at = ? WHERE id = ?`)
          .run(ts, row.id);
        commanders.push(row.id);
      }
    }
    return { operators, commanders };
  }

  /**
   * Number of in-flight sessions of a project: running / queued / waiting_approval.
   *
   * Defaults to `scope: 'foreground'` (only `goal_id IS NULL` sessions) so a
   * background Goal Runner never blocks foreground resets / new Commanders.
   * Pass `{ scope: 'all' }` for every session, or `{ goalId }` for one Goal.
   */
  countProjectActiveSessions(
    projectId: string,
    opts?: { goalId?: string | null; scope?: 'foreground' | 'all' },
  ): number {
    const base = `SELECT COUNT(*) AS cnt FROM sessions WHERE project_id = ? AND status IN ('running', 'queued', 'waiting_approval')`;
    let row: { cnt?: number } | undefined;
    if (opts?.scope === 'all') {
      row = this.db.prepare(base).get(projectId) as { cnt?: number } | undefined;
    } else if (opts && opts.goalId !== undefined) {
      if (opts.goalId === null) {
        row = this.db
          .prepare(`${base} AND goal_id IS NULL`)
          .get(projectId) as { cnt?: number } | undefined;
      } else {
        row = this.db
          .prepare(`${base} AND goal_id = ?`)
          .get(projectId, opts.goalId) as { cnt?: number } | undefined;
      }
    } else {
      row = this.db
        .prepare(`${base} AND goal_id IS NULL`)
        .get(projectId) as { cnt?: number } | undefined;
    }
    return Number(row?.cnt ?? 0);
  }

  private mapSession(r: Record<string, unknown>): Session {
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      goalId: r.goal_id ? String(r.goal_id) : null,
      goalTitle: r.goal_title ? String(r.goal_title) : null,
      repoId: r.repo_id ? String(r.repo_id) : null,
      repoRoot: r.repo_root ? String(r.repo_root) : null,
      role: String(r.role) as SessionRole,
      parentSessionId: r.parent_session_id ? String(r.parent_session_id) : null,
      title: String(r.title),
      status: String(r.status) as SessionStatus,
      nodeId: String(r.node_id),
      harnessId: String(r.harness_id),
      modelId: String(r.model_id),
      providerSessionId: r.provider_session_id ? String(r.provider_session_id) : null,
      branch: String(r.branch),
      baseBranch: String(r.base_branch),
      worktreePath: r.worktree_path ? String(r.worktree_path) : null,
      permissionLevel: String(r.permission_level) as PermissionLevel,
      reasoningEffort: normalizeReasoningEffort(r.reasoning_effort),
      summary: String(r.summary ?? ''),
      diff: JSON.parse(String(r.diff_snapshot_json || '[]')) as DiffFile[],
      usage: JSON.parse(String(r.usage_json || JSON.stringify(EMPTY_USAGE))) as UsageStats,
      contextStats: parseContextStats(r.context_stats_json),
      contextCompactLevel: parseCommanderCompactLevel(r.context_compact_level),
      pinned: Boolean(r.pinned),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  /* ==================== APPROVALS ==================== */

  createApproval(input: {
    id: string;
    sessionId: string;
    projectId: string;
    nodeId: string;
    tool: string;
    command: string;
    reason: string;
  }): ApprovalRecord {
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO approvals (id, session_id, project_id, node_id, tool, command, reason, status, created_at, resolved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL)`,
      )
      .run(input.id, input.sessionId, input.projectId, input.nodeId, input.tool, input.command, input.reason, ts);
    return this.getApproval(input.id)!;
  }

  getApproval(id: string): ApprovalRecord | null {
    const r = this.db.prepare('SELECT * FROM approvals WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return r ? this.mapApproval(r) : null;
  }

  listPendingApprovals(projectId?: string): ApprovalRecord[] {
    const rows = projectId
      ? (this.db
          .prepare(`SELECT * FROM approvals WHERE status = 'pending' AND project_id = ? ORDER BY created_at ASC`)
          .all(projectId) as Record<string, unknown>[])
      : (this.db
          .prepare(`SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at ASC`)
          .all() as Record<string, unknown>[]);
    return rows.map((r) => this.mapApproval(r));
  }

  resolveApproval(id: string, status: ApprovalStatus): ApprovalRecord | null {
    this.db
      .prepare('UPDATE approvals SET status = ?, resolved_at = ? WHERE id = ?')
      .run(status, nowIso(), id);
    return this.getApproval(id);
  }

  private mapApproval(r: Record<string, unknown>): ApprovalRecord {
    return {
      id: String(r.id),
      sessionId: String(r.session_id),
      projectId: String(r.project_id),
      nodeId: String(r.node_id),
      tool: String(r.tool),
      command: String(r.command),
      reason: String(r.reason),
      status: String(r.status) as ApprovalStatus,
      createdAt: String(r.created_at),
      resolvedAt: r.resolved_at ? String(r.resolved_at) : null,
    };
  }

  /* ==================== MERGES ==================== */

  createMerge(input: {
    projectId: string;
    operatorSessionId: string;
    sourceBranch: string;
    targetBranch: string;
    commitSha: string;
    repoId?: string | null;
    mergeTarget?: MergeTarget;
  }): MergeRecord {
    const id = makeId('mrg');
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO merges (id, project_id, operator_session_id, source_branch, target_branch, commit_sha, status, repo_id, merge_target, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'merged', ?, ?, ?)`,
      )
      .run(
        id,
        input.projectId,
        input.operatorSessionId,
        input.sourceBranch,
        input.targetBranch,
        input.commitSha,
        input.repoId ?? null,
        input.mergeTarget ?? null,
        ts,
      );
    return this.getMerge(id)!;
  }

  getMerge(id: string): MergeRecord | null {
    const r = this.db.prepare('SELECT * FROM merges WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return r ? this.mapMerge(r) : null;
  }

  listMerges(projectId: string): MergeRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM merges WHERE project_id = ? ORDER BY created_at DESC')
      .all(projectId) as Record<string, unknown>[];
    return rows.map((r) => this.mapMerge(r));
  }

  markMergeReverted(id: string): MergeRecord | null {
    this.db.prepare(`UPDATE merges SET status = 'reverted' WHERE id = ?`).run(id);
    return this.getMerge(id);
  }

  private mapMerge(r: Record<string, unknown>): MergeRecord {
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      operatorSessionId: String(r.operator_session_id),
      sourceBranch: String(r.source_branch),
      targetBranch: String(r.target_branch),
      commitSha: String(r.commit_sha),
      status: r.status === 'reverted' ? 'reverted' : 'merged',
      createdAt: String(r.created_at),
      repoId: r.repo_id ? String(r.repo_id) : null,
      mergeTarget:
        r.merge_target === 'git-merge' || r.merge_target === 'shadow-snapshot'
          ? (r.merge_target as MergeTarget)
          : undefined,
    };
  }

  /* ==================== EVENT QUEUE ==================== */

  enqueueEvent(input: {
    projectId: string;
    source: string;
    eventType: string;
    payload: Record<string, unknown>;
  }): string {
    const id = makeId('eq');
    this.db
      .prepare(
        `INSERT INTO event_queue (id, project_id, source, event_type, payload_json, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
      )
      .run(id, input.projectId, input.source, input.eventType, JSON.stringify(input.payload), nowIso());
    return id;
  }

  markQueueEventDone(id: string): void {
    this.db.prepare(`UPDATE event_queue SET status = 'done' WHERE id = ?`).run(id);
  }

  /* ==================== PLATFORM SKILLS ==================== */

  /**
   * All skills. With a bound `skillsDir` this is a live directory scan (folder
   * presence + `SKILL.md` content + prefs), otherwise the legacy table read.
   */
  listSkills(): SkillRecord[] {
    if (this.skillsDir) {
      return scanAllSkills(this.skillsDir, this.getSkillPrefs(), {
        bundledSkillsDir: this.bundledSkillsDir ?? undefined,
        enabledExternal: this.getSkillExternalSources(),
        externalDirs: this.skillExternalDirs,
      });
    }
    const rows = this.db
      .prepare('SELECT * FROM skills ORDER BY updated_at DESC, id ASC')
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.mapSkill(r));
  }

  getSkill(id: string): SkillRecord | null {
    if (this.skillsDir) {
      return this.listSkills().find((skill) => skill.id === id) ?? null;
    }
    const row = this.db.prepare('SELECT * FROM skills WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapSkill(row) : null;
  }

  upsertSkill(input: {
    id: string;
    name: string;
    description: string;
    content: string;
    sourceDir?: string | null;
    files?: string[];
    enabled?: boolean;
    scope?: SkillScope;
    projectIds?: string[];
  }): SkillRecord {
    const ts = nowIso();
    const sourceDir = input.sourceDir?.trim() ? input.sourceDir.trim() : null;
    const files = input.files ?? [];
    const enabled = input.enabled === undefined ? true : input.enabled;
    const scope: SkillScope = input.scope ?? 'all';
    const projectIds = input.projectIds ?? [];
    if (this.skillsDir) {
      // Directory mode: the folder owns name/description/content, so only the
      // lightweight prefs are persisted. A hand-written skill (no sourceDir yet)
      // is materialized as `<skillsDir>/<id>/SKILL.md` so the folder stays the
      // single source of truth even for UI-authored skills.
      if (!this.getSkill(input.id)) {
        materializeSkillFolder(this.skillsDir, {
          id: input.id,
          name: input.name,
          description: input.description,
          content: input.content,
        });
      }
      this.updateSkillPref(input.id, { enabled, scope });
      return (
        this.getSkill(input.id) ?? {
          id: input.id,
          name: input.name,
          description: input.description,
          content: input.content,
          sourceDir,
          files,
          enabled,
          scope,
          projectIds,
          origin: 'platform' as const,
          readOnly: false,
          createdAt: ts,
          updatedAt: ts,
        }
      );
    }
    this.db
      .prepare(
        `INSERT INTO skills (id, name, description, content, source_dir, files_json, enabled, scope, project_ids_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           description = excluded.description,
           content = excluded.content,
           source_dir = excluded.source_dir,
           files_json = excluded.files_json,
           enabled = excluded.enabled,
           scope = excluded.scope,
           project_ids_json = excluded.project_ids_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.id,
        input.name,
        input.description,
        input.content,
        sourceDir,
        JSON.stringify(files),
        enabled ? 1 : 0,
        scope,
        JSON.stringify(projectIds),
        ts,
        ts,
      );
    return this.getSkill(input.id)!;
  }

  updateSkill(
    id: string,
    patch: Partial<{
      name: string;
      description: string;
      content: string;
      sourceDir: string | null;
      files: string[];
      enabled: boolean;
      scope: SkillScope;
      projectIds: string[];
    }>,
  ): SkillRecord | null {
    if (this.skillsDir) {
      const cur = this.getSkill(id);
      if (!cur) return null;
      const contentPatch =
        patch.name !== undefined ||
        patch.description !== undefined ||
        patch.content !== undefined ||
        patch.sourceDir !== undefined ||
        patch.files !== undefined ||
        patch.projectIds !== undefined;
      // Builtin skills are immutable: versioned with the app, never persisted.
      if (cur.origin === 'builtin') return null;
      // External (host-directory) skills are read-only: only enabled/scope prefs apply.
      if (cur.readOnly) {
        if (contentPatch) return null;
        return this.updateSkillPref(id, { enabled: patch.enabled, scope: patch.scope });
      }
      // Body edits land on disk (frontmatter preserved); name/description come
      // from the folder's frontmatter, and enabled/scope are lightweight prefs.
      if (patch.content !== undefined && cur.sourceDir) {
        writeSkillMarkdownBody(cur.sourceDir, patch.content);
      }
      if (patch.enabled === undefined && patch.scope === undefined) return this.getSkill(id);
      return this.updateSkillPref(id, { enabled: patch.enabled, scope: patch.scope });
    }
    return this.applySkillRowPatch(id, patch);
  }

  deleteSkill(id: string): boolean {
    if (this.skillsDir) {
      // Directory mode: deleting a skill means deleting its folder. The scrub
      // is lexically confined to a direct child of the bound skills root, and a
      // symlinked skill only loses the link (never the user's external folder).
      const skill = this.getSkill(id);
      // Builtin skills ship with the app and can never be deleted.
      if (skill?.origin === 'builtin') return false;
      // External (host-directory) skills are read-only: never delete the user folder.
      if (skill?.readOnly) return false;
      let removed = false;
      if (skill?.sourceDir) {
        const absDir = path.resolve(skill.sourceDir);
        if (path.dirname(absDir) === path.resolve(this.skillsDir)) {
          try {
            if (fs.lstatSync(absDir).isSymbolicLink()) {
              fs.unlinkSync(absDir);
            } else {
              fs.rmSync(absDir, { recursive: true, force: true });
            }
            removed = true;
          } catch {
            removed = false;
          }
        }
      }
      const prefs = this.getSkillPrefs();
      if (prefs[id]) {
        delete prefs[id];
        this.setSetting(SKILL_PREFS_KEY, JSON.stringify(prefs));
        removed = true;
      }
      return removed;
    }
    return this.deleteSkillRow(id);
  }

  /**
   * Active skills applicable to a session: enabled, matching role scope, and
   * (legacy rows only) matching project ids. In directory mode this is a live
   * scan, so enabling / scoping a folder takes effect without any rescan.
   */
  listActiveSkillsForSession(projectId: string, role: 'commander' | 'operator'): SkillRecord[] {
    if (this.skillsDir) {
      return this.listSkills().filter(
        (skill) =>
          skill.enabled &&
          (skill.scope === 'all' || skill.scope === role) &&
          (skill.projectIds.length === 0 || skill.projectIds.includes(projectId)),
      );
    }
    const rows = this.db
      .prepare('SELECT * FROM skills WHERE enabled = 1 ORDER BY updated_at DESC, id ASC')
      .all() as Record<string, unknown>[];
    return rows
      .map((r) => this.mapSkill(r))
      .filter(
        (skill) =>
          (skill.scope === 'all' || skill.scope === role) &&
          (skill.projectIds.length === 0 || skill.projectIds.includes(projectId)),
      );
  }

  /* ---- External skill sources (~/.agents/skills, ~/.claude/skills) ---- */

  /** Toggle state for the two read-only host skill directories; both off by default. */
  getSkillExternalSources(): SkillExternalSources {
    const raw = this.getSetting(SKILL_EXTERNAL_SOURCES_KEY);
    const fallback: SkillExternalSources = { agents: false, claude: false };
    if (!raw) return fallback;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return fallback;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fallback;
    const entry = parsed as Record<string, unknown>;
    return {
      agents: entry.agents === true,
      claude: entry.claude === true,
    };
  }

  /** Merge and persist a partial toggle patch for the external skill sources. */
  setSkillExternalSources(patch: Partial<SkillExternalSources>): SkillExternalSources {
    const cur = this.getSkillExternalSources();
    const next: SkillExternalSources = {
      agents: patch.agents !== undefined ? patch.agents === true : cur.agents,
      claude: patch.claude !== undefined ? patch.claude === true : cur.claude,
    };
    this.setSetting(SKILL_EXTERNAL_SOURCES_KEY, JSON.stringify(next));
    return next;
  }

  /** Resolved per-directory info (location, existence, toggle, skill count). */
  listSkillExternalSourceInfos(): SkillExternalSourceInfo[] {
    return listExternalSkillSources({
      enabled: this.getSkillExternalSources(),
      prefs: this.getSkillPrefs(),
      externalDirs: this.skillExternalDirs,
    });
  }

  /* ---- Skill prefs (folder-as-source-of-truth lightweight state) ---- */

  /** Lightweight per-skill prefs persisted as JSON under the `skill_prefs` key. */
  getSkillPrefs(): Record<string, SkillPref> {
    const raw = this.getSetting(SKILL_PREFS_KEY);
    if (!raw) return {};
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return {};
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, SkillPref> = {};
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!id || !value || typeof value !== 'object' || Array.isArray(value)) continue;
      const entry = value as Record<string, unknown>;
      const pref: SkillPref = {};
      if (typeof entry.enabled === 'boolean') pref.enabled = entry.enabled;
      if (entry.scope === 'all' || entry.scope === 'commander' || entry.scope === 'operator') {
        pref.scope = entry.scope;
      }
      out[id] = pref;
    }
    return out;
  }

  /**
   * Update a single skill's `enabled` / `scope` preference. Returns the freshest
   * scanned record when a skills directory is bound, else the legacy row.
   */
  updateSkillPref(id: string, patch: { enabled?: boolean; scope?: SkillScope }): SkillRecord | null {
    if (this.skillsDir) {
      const cur = this.getSkill(id);
      if (!cur) return null;
      if (cur.origin === 'builtin') return cur;
    }
    const prefs = this.getSkillPrefs();
    const next: SkillPref = { ...(prefs[id] ?? {}) };
    if (patch.enabled !== undefined) next.enabled = patch.enabled;
    if (patch.scope !== undefined) next.scope = patch.scope;
    prefs[id] = next;
    this.setSetting(SKILL_PREFS_KEY, JSON.stringify(prefs));
    if (this.skillsDir) return this.getSkill(id);
    return this.getSkill(id) ? this.applySkillRowPatch(id, next) : null;
  }

  private deleteSkillRow(id: string): boolean {
    const result = this.db.prepare('DELETE FROM skills WHERE id = ?').run(id);
    return Number(result.changes) > 0;
  }

  /** Legacy SQLite-only patch path (DB-only mode). */
  private applySkillRowPatch(
    id: string,
    patch: Partial<{
      name: string;
      description: string;
      content: string;
      sourceDir: string | null;
      files: string[];
      enabled: boolean;
      scope: SkillScope;
      projectIds: string[];
    }>,
  ): SkillRecord | null {
    const cur = this.getSkill(id);
    if (!cur) return null;
    const sourceDir =
      patch.sourceDir !== undefined ? (patch.sourceDir?.trim() ? patch.sourceDir.trim() : null) : cur.sourceDir;
    const files = patch.files ?? cur.files;
    const enabled = patch.enabled !== undefined ? patch.enabled : cur.enabled;
    const scope = patch.scope ?? cur.scope;
    const projectIds = patch.projectIds ?? cur.projectIds;
    this.db
      .prepare(
        `UPDATE skills SET
          name = ?, description = ?, content = ?, source_dir = ?, files_json = ?,
          enabled = ?, scope = ?, project_ids_json = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.name ?? cur.name,
        patch.description ?? cur.description,
        patch.content ?? cur.content,
        sourceDir,
        JSON.stringify(files),
        enabled ? 1 : 0,
        scope,
        JSON.stringify(projectIds),
        nowIso(),
        id,
      );
    return this.getSkill(id);
  }

  private mapSkill(r: Record<string, unknown>): SkillRecord {
    return {
      id: String(r.id),
      name: String(r.name),
      description: String(r.description ?? ''),
      content: String(r.content ?? ''),
      sourceDir: r.source_dir ? String(r.source_dir) : null,
      files: this.parseStringArray(r.files_json),
      enabled: r.enabled === undefined ? true : Boolean(r.enabled),
      scope: r.scope === 'commander' || r.scope === 'operator' ? r.scope : 'all',
      projectIds: this.parseStringArray(r.project_ids_json),
      origin: 'platform' as const,
      readOnly: false,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  private parseStringArray(raw: unknown): string[] {
    if (raw === undefined || raw === null || raw === '') return [];
    try {
      const parsed = JSON.parse(String(raw));
      return Array.isArray(parsed) ? parsed.map((x) => String(x)).filter(Boolean) : [];
    } catch {
      return [];
    }
  }

  /* ==================== APP SETTINGS ==================== */

  getCommanderDefaults(): {
    harnessId: string;
    modelId: string;
    credentialId: string | null;
    defaultRoute: RoleRouteConfig;
    allowedRoutes: RoleRouteConfig[];
    fallbackRoutes: RoleRouteConfig[];
    permissionLevel: PermissionLevel;
    autoMerge: boolean;
  } {
    const saved = this.getSetting('commander_default_harness');
    const harnesses = this.listHarnesses();
    // Never surface a phantom id that no longer exists in the harness table.
    // Prefer the saved engine, else the first enabled card, else the first card.
    const matched = harnesses.find((x) => x.id === saved) ?? harnesses.find((x) => x.enabled) ?? harnesses[0];
    const harnessId = matched?.id ?? (saved || 'claude-code');
    const savedModel = this.getSetting('commander_default_model');
    const modelId =
      (savedModel && matched?.models.some((m) => m.id === savedModel) ? savedModel : '') ||
      matched?.models.find((m) => m.enabled)?.id ||
      matched?.models[0]?.id ||
      savedModel ||
      'claude-opus-4-6';
    const savedCredRaw = this.getSetting('commander_default_credential_id').trim();
    const matchedModelCred = matched?.models.find((m) => m.id === modelId)?.credentialId ?? null;
    const credentialId =
      savedCredRaw ||
      matchedModelCred ||
      matched?.credentialId ||
      matched?.preferredCredentialId ||
      null;
    const defaultRoute: RoleRouteConfig = { credentialId, harnessId, modelId };
    const rawAllowedRoutes = this.getSetting(COMMANDER_ALLOWED_ROUTES_KEY);
    let allowedRoutes: RoleRouteConfig[];
    if (rawAllowedRoutes.trim() === '') {
      // Legacy DBs have no pool saved yet: derive `[defaultRoute]` so the pool
      // is never empty on first open.
      allowedRoutes =
        defaultRoute.harnessId && defaultRoute.modelId ? [defaultRoute] : [];
    } else {
      // An explicitly persisted array (including `[]`) wins. For non-empty
      // pools, keep the active defaultRoute present so default and pool never
      // drift apart.
      allowedRoutes = this.parseRoleRouteList(rawAllowedRoutes);
      if (allowedRoutes.length > 0) {
        const defaultKey = roleRouteKey(defaultRoute);
        if (!allowedRoutes.some((r) => roleRouteKey(r) === defaultKey)) {
          allowedRoutes.push(defaultRoute);
        }
      }
    }
    const fallbackRoutes = this.parseRoleRouteList(this.getSetting('commander_fallback_routes'));
    const rawPerm = this.getSetting('global_permission_level');
    const permissionLevel: PermissionLevel =
      rawPerm === 'read-only' || rawPerm === 'full-auto' || rawPerm === 'workspace-auto'
        ? rawPerm
        : 'workspace-auto';
    const rawAutoMerge = this.getSetting('commander_default_auto_merge');
    const autoMerge = rawAutoMerge === '' ? true : rawAutoMerge === '1';
    return {
      harnessId,
      modelId,
      credentialId,
      defaultRoute,
      allowedRoutes,
      fallbackRoutes,
      permissionLevel,
      autoMerge,
    };
  }

  /**
   * Resolve a candidate engine id to one that actually exists in the harness
   * table. Falls back to the Commander default when the candidate is a phantom
   * (e.g. a legacy literal `'claude-code'` left behind before engine cards got
   * random ids). Only when there are zero cards do we echo the candidate back.
   */
  resolveValidHarnessId(candidateId?: string | null): string {
    const harnesses = this.listHarnesses();
    if (candidateId && harnesses.some((h) => h.id === candidateId)) return candidateId;
    if (harnesses.length > 0) return this.getCommanderDefaults().harnessId;
    return candidateId || 'claude-code';
  }

  private normalizeRoleRoute(input: unknown): RoleRouteConfig | null {
    if (!input || typeof input !== 'object') return null;
    const rec = input as {
      credentialId?: unknown;
      harnessId?: unknown;
      modelId?: unknown;
    };
    const harnessId = typeof rec.harnessId === 'string' ? rec.harnessId.trim() : '';
    const modelId = typeof rec.modelId === 'string' ? rec.modelId.trim() : '';
    if (!harnessId || !modelId) return null;
    const credentialId =
      typeof rec.credentialId === 'string' && rec.credentialId.trim()
        ? rec.credentialId.trim()
        : null;
    return { credentialId, harnessId, modelId };
  }

  private parseRoleRouteList(raw: unknown): RoleRouteConfig[] {
    if (raw === undefined || raw === null || raw === '') return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(String(raw));
    } catch {
      return [];
    }
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: RoleRouteConfig[] = [];
    for (const item of parsed) {
      const route = this.normalizeRoleRoute(item);
      if (!route) continue;
      const key = `${route.credentialId ?? ''}::${route.harnessId}::${route.modelId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(route);
    }
    return out;
  }

  /**
   * Resolve a harness card precisely matching a credential id (and optional
   * modelId / harnessId). Prefers enabled harnesses pinned to that credential.
   */
  resolveHarnessByCredential(
    credentialId: string,
    modelId?: string | null,
    harnessId?: string | null,
  ): HarnessConfig | null {
    const cid = credentialId.trim();
    if (!cid) return null;
    const mid = modelId?.trim() || '';
    const hid = harnessId?.trim() || '';
    const harnesses = this.listHarnesses();
    const candidates = harnesses.filter((h) => {
      if (hid && h.id !== hid) return false;
      const matchesCard = h.preferredCredentialId === cid || h.credentialId === cid;
      const matchesModel = mid ? h.models.some((m) => m.id === mid && m.credentialId === cid) : false;
      return matchesCard || matchesModel;
    });
    if (candidates.length === 0) return null;
    if (mid) {
      const withModel = candidates.filter((h) => h.models.some((m) => m.id === mid));
      if (withModel.length > 0) {
        return withModel.find((h) => h.enabled) ?? withModel[0];
      }
    }
    return candidates.find((h) => h.enabled) ?? candidates[0];
  }

  setCommanderDefaults(patch: {
    harnessId?: string;
    modelId?: string;
    credentialId?: string | null;
    defaultRoute?: RoleRouteConfig;
    allowedRoutes?: RoleRouteConfig[];
    fallbackRoutes?: RoleRouteConfig[];
    permissionLevel?: PermissionLevel;
    autoMerge?: boolean;
    poolHarnessIds?: string[] | null;
    pool?: CommanderPoolEntry[];
  }): {
    harnessId: string;
    modelId: string;
    credentialId: string | null;
    defaultRoute: RoleRouteConfig;
    allowedRoutes: RoleRouteConfig[];
    fallbackRoutes: RoleRouteConfig[];
    permissionLevel: PermissionLevel;
    autoMerge: boolean;
  } {
    // Global defaults only seed NEW projects. A default change must never fan
    // out onto existing projects, sessions, or the independent Pelican config.
    const defaultExplicitlyProvided =
      patch.defaultRoute !== undefined ||
      patch.harnessId !== undefined ||
      patch.modelId !== undefined ||
      patch.credentialId !== undefined;
    const nextHarnessId = patch.defaultRoute?.harnessId ?? patch.harnessId;
    const nextModelId = patch.defaultRoute?.modelId ?? patch.modelId;
    const hasExplicitCred =
      patch.defaultRoute !== undefined || patch.credentialId !== undefined;
    const nextCredentialId =
      patch.defaultRoute !== undefined
        ? patch.defaultRoute.credentialId ?? null
        : patch.credentialId ?? null;

    if (nextHarnessId !== undefined) this.setSetting('commander_default_harness', nextHarnessId);
    if (nextModelId !== undefined) this.setSetting('commander_default_model', nextModelId);
    if (hasExplicitCred) {
      if (nextCredentialId && nextCredentialId.trim()) {
        this.setSetting('commander_default_credential_id', nextCredentialId.trim());
      } else {
        this.db
          .prepare('DELETE FROM app_settings WHERE key = ?')
          .run('commander_default_credential_id');
      }
    } else if (nextHarnessId !== undefined || nextModelId !== undefined) {
      // Clear stale pinned credential when switching harness/model without one.
      this.db
        .prepare('DELETE FROM app_settings WHERE key = ?')
        .run('commander_default_credential_id');
    }
    if (patch.fallbackRoutes !== undefined) {
      const normalized = this.parseRoleRouteList(JSON.stringify(patch.fallbackRoutes));
      this.setSetting('commander_fallback_routes', JSON.stringify(normalized));
    }
    // Commander selectable pool (`allowedRoutes`). Keep the active
    // `defaultRoute` coherent with the pool: legacy DBs derive `[default]`
    // on read; explicit pools never silently drop an explicitly submitted
    // default, and removing the current default from the pool shifts it to
    // the first remaining entry (or clears it for an explicit empty pool).
    const clearCommanderDefaultSettings = () => {
      this.db
        .prepare(
          `DELETE FROM app_settings WHERE key IN ('commander_default_harness', 'commander_default_model', 'commander_default_credential_id')`,
        )
        .run();
    };
    if (patch.allowedRoutes !== undefined) {
      const normalized = this.parseRoleRouteList(JSON.stringify(patch.allowedRoutes));
      if (normalized.length === 0) {
        this.setSetting(COMMANDER_ALLOWED_ROUTES_KEY, '[]');
        clearCommanderDefaultSettings();
      } else {
        const currentDefault = this.getCommanderDefaults().defaultRoute;
        const currentKey = roleRouteKey(currentDefault);
        if (!normalized.some((r) => roleRouteKey(r) === currentKey)) {
          if (defaultExplicitlyProvided) {
            // An explicitly submitted default always stays in the pool.
            normalized.push(currentDefault);
          } else {
            // User removed the active default from the pool: shift to the
            // first remaining entry so default and pool stay consistent.
            const next = normalized[0]!;
            this.setSetting('commander_default_harness', next.harnessId);
            this.setSetting('commander_default_model', next.modelId);
            if (next.credentialId) {
              this.setSetting('commander_default_credential_id', next.credentialId);
            } else {
              this.db
                .prepare('DELETE FROM app_settings WHERE key = ?')
                .run('commander_default_credential_id');
            }
          }
        }
        this.setSetting(COMMANDER_ALLOWED_ROUTES_KEY, JSON.stringify(normalized));
      }
    } else if (defaultExplicitlyProvided) {
      // Only update the pool when one is already persisted and non-empty;
      // an unset key keeps deriving `[defaultRoute]`, and an explicit `[]`
      // stays empty.
      const rawStored = this.getSetting(COMMANDER_ALLOWED_ROUTES_KEY);
      if (rawStored.trim() !== '') {
        const parsed = this.parseRoleRouteList(rawStored);
        if (parsed.length > 0) {
          const currentDefault = this.getCommanderDefaults().defaultRoute;
          const currentKey = roleRouteKey(currentDefault);
          if (!parsed.some((r) => roleRouteKey(r) === currentKey)) {
            parsed.push(currentDefault);
            this.setSetting(COMMANDER_ALLOWED_ROUTES_KEY, JSON.stringify(parsed));
          }
        }
      }
    }
    if (patch.poolHarnessIds !== undefined) this.setCommanderPoolHarnessIds(patch.poolHarnessIds);
    // An explicit pool payload always wins (it is normalized + persisted as-is).
    if (patch.pool !== undefined) this.setCommanderPool(patch.pool);
    // Keep the legacy persisted pool synced ONLY when a pool row is already persisted.
    else if (
      (nextHarnessId !== undefined || nextModelId !== undefined) &&
      this.hasPersistedCommanderPool()
    ) {
      const defaults = this.getCommanderDefaults();
      const harnessId = (defaults.harnessId ?? '').trim();
      const modelId = (defaults.modelId ?? '').trim();
      if (harnessId && modelId) {
        const pool = this.getCommanderPool();
        if (!pool.some((e) => e.harnessId === harnessId && e.modelId === modelId)) {
          this.setCommanderPool([...pool, { harnessId, modelId }]);
        }
      }
    }
    if (patch.permissionLevel !== undefined) {
      this.setSetting('global_permission_level', patch.permissionLevel);
      // Sync all commander & active operator sessions so global permission applies immediately
      this.db
        .prepare(`UPDATE sessions SET permission_level = ? WHERE role = 'commander' OR status IN ('idle', 'queued', 'running', 'waiting_approval')`)
        .run(patch.permissionLevel);
    }
    if (patch.autoMerge !== undefined) {
      this.setSetting('commander_default_auto_merge', patch.autoMerge ? '1' : '0');
      this.db.prepare('UPDATE projects SET auto_merge = ?').run(patch.autoMerge ? 1 : 0);
    }
    return this.getCommanderDefaults();
  }

  /* ==================== PELICAN MODEL CONFIG (INDEPENDENT) ==================== */

  getPelicanModelConfig(): RoleRouteConfig | null {
    const raw = this.getSetting('pelican_model_config');
    if (!raw.trim()) return null;
    try {
      return this.normalizeRoleRoute(JSON.parse(raw));
    } catch {
      return null;
    }
  }

  /**
   * Persist the independent Pelican Assistant route (`pelican_model_config`).
   * Never touches Commander global defaults, Commander pool, normal projects,
   * or the Operator dispatch pool. When `__global__` already exists, syncs
   * ONLY the `__global__` project row and its commander session.
   */
  setPelicanModelConfig(route: RoleRouteConfig | null): RoleRouteConfig | null {
    if (!route) {
      this.db.prepare('DELETE FROM app_settings WHERE key = ?').run('pelican_model_config');
      return null;
    }
    const normalized = this.normalizeRoleRoute(route);
    if (!normalized) {
      throw new Error('无效的鹈鹕模型路由配置：harnessId 和 modelId 不能为空');
    }
    this.setSetting('pelican_model_config', JSON.stringify(normalized));
    if (this.getProject(GLOBAL_PROJECT_ID)) {
      this.setProjectCommanderEngine(GLOBAL_PROJECT_ID, normalized.harnessId, normalized.modelId);
    }
    return normalized;
  }

  /**
   * Resolve Pelican Assistant's effective route. Prefers independent
   * `pelican_model_config`; falls back to `__global__` project row fields
   * only when `pelican_model_config` is null.
   */
  resolvePelicanEffectiveRoute(): RoleRouteConfig {
    const saved = this.getPelicanModelConfig();
    if (saved) return saved;
    const globalProj = this.getProject(GLOBAL_PROJECT_ID);
    if (globalProj && globalProj.commanderHarnessId && globalProj.commanderModelId) {
      const harness = this.listHarnesses().find((h) => h.id === globalProj.commanderHarnessId);
      const modelCred =
        harness?.models.find((m) => m.id === globalProj.commanderModelId)?.credentialId ?? null;
      return {
        credentialId:
          modelCred || harness?.credentialId || harness?.preferredCredentialId || null,
        harnessId: globalProj.commanderHarnessId,
        modelId: globalProj.commanderModelId,
      };
    }
    const defaults = this.getCommanderDefaults();
    return {
      credentialId: defaults.credentialId,
      harnessId: defaults.harnessId,
      modelId: defaults.modelId,
    };
  }

  /* ==================== OPERATOR DISPATCH POOL ==================== */

  getOperatorPoolConfig(): OperatorPoolConfig {
    const raw = this.getSetting('operator_pool');
    if (!raw.trim()) {
      return { configured: false, entries: [], updatedAt: '', updatedBy: 'system' };
    }
    try {
      const parsed = JSON.parse(raw) as Partial<OperatorPoolConfig>;
      const configured = Boolean(parsed?.configured);
      const updatedAt = typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : '';
      const updatedBy: OperatorPoolSource =
        parsed?.updatedBy === 'user' ||
        parsed?.updatedBy === 'commander' ||
        parsed?.updatedBy === 'system'
          ? parsed.updatedBy
          : 'system';
      const seen = new Set<string>();
      const entries: OperatorPoolEntry[] = [];
      if (Array.isArray(parsed?.entries)) {
        for (const item of parsed.entries) {
          if (!item || typeof item !== 'object') continue;
          const rec = item as Partial<OperatorPoolEntry>;
          const credentialId = typeof rec.credentialId === 'string' ? rec.credentialId.trim() : '';
          const harnessId = typeof rec.harnessId === 'string' ? rec.harnessId.trim() : '';
          const modelId = typeof rec.modelId === 'string' ? rec.modelId.trim() : '';
          if (!credentialId || !harnessId || !modelId) continue;
          const key = `${credentialId}::${harnessId}::${modelId}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const entry: OperatorPoolEntry = {
            credentialId,
            harnessId,
            modelId,
            enabled: Boolean(rec.enabled),
            weight: normalizeOperatorPoolWeight(rec.weight),
            ...(typeof rec.nodeId === 'string' && rec.nodeId.trim()
              ? { nodeId: rec.nodeId.trim() }
              : {}),
            ...(typeof rec.note === 'string' && rec.note.trim() ? { note: rec.note.trim() } : {}),
            ...(rec.updatedBy === 'user' ||
            rec.updatedBy === 'commander' ||
            rec.updatedBy === 'system'
              ? { updatedBy: rec.updatedBy }
              : {}),
            ...(typeof rec.updatedAt === 'string' && rec.updatedAt.trim()
              ? { updatedAt: rec.updatedAt.trim() }
              : {}),
          };
          entries.push(entry);
        }
      }
      return { configured, entries, updatedAt, updatedBy };
    } catch {
      return { configured: false, entries: [], updatedAt: '', updatedBy: 'system' };
    }
  }

  setOperatorPoolConfig(config: OperatorPoolConfig): OperatorPoolConfig {
    const seen = new Set<string>();
    const entries: OperatorPoolEntry[] = [];
    for (const item of config.entries ?? []) {
      const credentialId = typeof item.credentialId === 'string' ? item.credentialId.trim() : '';
      const harnessId = typeof item.harnessId === 'string' ? item.harnessId.trim() : '';
      const modelId = typeof item.modelId === 'string' ? item.modelId.trim() : '';
      if (!credentialId || !harnessId || !modelId) continue;
      const key = `${credentialId}::${harnessId}::${modelId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push({
        credentialId,
        harnessId,
        modelId,
        enabled: Boolean(item.enabled),
        weight: normalizeOperatorPoolWeight(item.weight),
        ...(item.nodeId?.trim() ? { nodeId: item.nodeId.trim() } : {}),
        ...(item.note?.trim() ? { note: item.note.trim() } : {}),
        ...(item.updatedBy ? { updatedBy: item.updatedBy } : {}),
        ...(item.updatedAt ? { updatedAt: item.updatedAt } : {}),
      });
    }
    const normalized: OperatorPoolConfig = {
      configured: Boolean(config.configured),
      entries,
      updatedAt: config.updatedAt || nowIso(),
      updatedBy: config.updatedBy || 'system',
    };
    this.setSetting('operator_pool', JSON.stringify(normalized));
    return normalized;
  }

  resetOperatorPool(updatedBy: OperatorPoolSource = 'user'): OperatorPoolConfig {
    return this.setOperatorPoolConfig({
      configured: false,
      entries: [],
      updatedAt: nowIso(),
      updatedBy,
    });
  }

  /**
   * Backward-compatible Operator pool gate:
   * - When `configured === false`, every enabled credential-backed route is allowed.
   * - When `configured === true`, only entries with `enabled === true` matching
   *   `(harnessId, modelId)` (and `credentialId` when specified) are allowed.
   */
  isRouteEnabledInOperatorPool(
    harnessId: string,
    modelId: string,
    credentialId?: string | null,
  ): boolean {
    const config = this.getOperatorPoolConfig();
    if (!config.configured) return true;
    const cid = credentialId?.trim() || '';
    return config.entries.some(
      (entry) =>
        entry.enabled &&
        entry.harnessId === harnessId &&
        entry.modelId === modelId &&
        (!cid || entry.credentialId === cid),
    );
  }

  /**
   * Engines offered by the Commander pool picker. `null` means "not configured"
   * (callers fall back to every available/enabled engine).
   */
  getCommanderPoolHarnessIds(): string[] | null {
    const raw = this.getSetting('commander_pool_harness_ids');
    if (!raw.trim()) return null;
    const ids = this.parseStringArray(raw);
    return ids.length > 0 ? ids : null;
  }

  /** Persist the Commander pool; `null` / `[]` clears the row (back to "all engines"). */
  setCommanderPoolHarnessIds(ids: string[] | null): void {
    const next = Array.from(new Set((ids ?? []).map((x) => x.trim()).filter(Boolean)));
    if (next.length === 0) {
      this.db.prepare('DELETE FROM app_settings WHERE key = ?').run('commander_pool_harness_ids');
      return;
    }
    this.setSetting('commander_pool_harness_ids', JSON.stringify(next));
  }

  /** Tolerant parser for a persisted exact `(harnessId, modelId)` pool blob. */
  private parseCommanderPool(raw: unknown): CommanderPoolEntry[] {
    if (raw === undefined || raw === null || raw === '') return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(String(raw));
    } catch {
      return [];
    }
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: CommanderPoolEntry[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as { harnessId?: unknown; modelId?: unknown };
      const harnessId = typeof rec.harnessId === 'string' ? rec.harnessId.trim() : '';
      const modelId = typeof rec.modelId === 'string' ? rec.modelId.trim() : '';
      if (!harnessId || !modelId) continue;
      const key = `${harnessId}::${modelId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ harnessId, modelId });
    }
    return out;
  }

  /** True when a `commander_pool` row exists and holds at least one valid entry. */
  private hasPersistedCommanderPool(): boolean {
    return this.parseCommanderPool(this.getSetting('commander_pool')).length > 0;
  }

  /**
   * Commander's selectable pool: an ordered list of exact `(harnessId, modelId)`
   * entries curated by the user. When nothing is persisted yet (fresh install /
   * upgrade from the legacy `poolHarnessIds` era) the current global default
   * pair seeds entry #1, so the pool is never empty.
   */
  getCommanderPool(): CommanderPoolEntry[] {
    const stored = this.parseCommanderPool(this.getSetting('commander_pool'));
    if (stored.length > 0) return stored;
    const defaults = this.getCommanderDefaults();
    const harnessId = (defaults.harnessId ?? '').trim();
    const modelId = (defaults.modelId ?? '').trim();
    if (harnessId && modelId) return [{ harnessId, modelId }];
    return [];
  }

  /**
   * Persist the exact `(harnessId, modelId)` pool. Entries are trimmed, blanks
   * dropped and deduped by `harnessId::modelId` preserving first-seen order.
   * Several models of the SAME harness are allowed (they are distinct entries).
   * An empty result clears the row entirely.
   */
  setCommanderPool(entries: CommanderPoolEntry[]): CommanderPoolEntry[] {
    const seen = new Set<string>();
    const next: CommanderPoolEntry[] = [];
    for (const entry of entries ?? []) {
      const harnessId = typeof entry?.harnessId === 'string' ? entry.harnessId.trim() : '';
      const modelId = typeof entry?.modelId === 'string' ? entry.modelId.trim() : '';
      if (!harnessId || !modelId) continue;
      const key = `${harnessId}::${modelId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      next.push({ harnessId, modelId });
    }
    if (next.length === 0) {
      this.db.prepare('DELETE FROM app_settings WHERE key = ?').run('commander_pool');
      return [];
    }
    this.setSetting('commander_pool', JSON.stringify(next));
    return next;
  }

  /**
   * Bind ONE project's Commander to the given engine. Touches only this project
   * row and this project's commander sessions: a same-engine model switch keeps
   * `provider_session_id` (conversation memory survives), a cross-engine switch
   * clears it. Global defaults and other projects are never touched.
   * Works for the built-in global-chat project (`__global__`) too.
   */
  setProjectCommanderEngine(
    projectId: string,
    harnessId: string,
    modelId: string,
  ): {
    project: Project;
    oldHarnessId: string;
    oldModelId: string;
    harnessChanged: boolean;
  } | null {
    // The built-in global-chat project is created lazily; setting its engine on a
    // fresh database must materialize it first instead of reporting "not found".
    if (projectId === GLOBAL_PROJECT_ID && !this.getProject(projectId)) {
      this.ensureGlobalProject();
    }
    const existing = this.getProject(projectId);
    if (!existing) return null;
    const oldHarnessId = existing.commanderHarnessId;
    const oldModelId = existing.commanderModelId;
    const harnessChanged = oldHarnessId !== harnessId;

    this.db
      .prepare('UPDATE projects SET commander_harness_id = ?, commander_model_id = ? WHERE id = ?')
      .run(harnessId, modelId, projectId);

    if (harnessChanged) {
      // Cross-engine switch: the Commander session must follow the engine's bound
      // node as well (a remote-bound engine on another machine cannot run here).
      const boundNodeId = this.getHarnessNodeId(harnessId);
      const localNode = this.listNodes().find((n) => n.kind === 'local');
      const targetNodeId = boundNodeId || localNode?.id || null;
      if (targetNodeId) {
        this.db
          .prepare(
            `UPDATE sessions
             SET harness_id = ?, model_id = ?, provider_session_id = NULL, node_id = ?
             WHERE project_id = ? AND role = 'commander'`,
          )
          .run(harnessId, modelId, targetNodeId, projectId);
      } else {
        this.db
          .prepare(
            `UPDATE sessions
             SET harness_id = ?, model_id = ?, provider_session_id = NULL
             WHERE project_id = ? AND role = 'commander'`,
          )
          .run(harnessId, modelId, projectId);
      }
    } else {
      this.db
        .prepare(`UPDATE sessions SET model_id = ? WHERE project_id = ? AND role = 'commander'`)
        .run(modelId, projectId);
    }

    const project = this.getProject(projectId)!;
    return { project, oldHarnessId, oldModelId, harnessChanged };
  }

  getSetting(key: string): string {
    const row = this.db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row ? String(row.value) : '';
  }

  setSetting(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO app_settings (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(key, value);
  }

  /** Persisted usage budget alert settings (invalid/missing rows fall back to defaults). */
  getUsageAlertSettings(): UsageAlertSettings {
    const raw = this.getSetting('usage_alert_settings');
    if (!raw.trim()) {
      return { dailyTokenLimit: null, feishuCompletionFooter: false };
    }
    try {
      const parsed = UsageAlertSettingsSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) {
        return { dailyTokenLimit: null, feishuCompletionFooter: false };
      }
      return {
        dailyTokenLimit: parsed.data.dailyTokenLimit ?? null,
        feishuCompletionFooter: parsed.data.feishuCompletionFooter,
      };
    } catch {
      return { dailyTokenLimit: null, feishuCompletionFooter: false };
    }
  }

  /**
   * Merge + validate a partial usage alert settings patch and persist it.
   * Invalid values (e.g. negative/non-integer dailyTokenLimit) throw a ZodError.
   */
  saveUsageAlertSettings(patch: Partial<UsageAlertSettings>): UsageAlertSettings {
    const current = this.getUsageAlertSettings();
    const parsed = UsageAlertSettingsSchema.parse({
      dailyTokenLimit:
        patch.dailyTokenLimit !== undefined ? patch.dailyTokenLimit : current.dailyTokenLimit,
      feishuCompletionFooter:
        patch.feishuCompletionFooter !== undefined
          ? patch.feishuCompletionFooter
          : current.feishuCompletionFooter,
    });
    const normalized: UsageAlertSettings = {
      dailyTokenLimit: parsed.dailyTokenLimit ?? null,
      feishuCompletionFooter: parsed.feishuCompletionFooter,
    };
    this.setSetting('usage_alert_settings', JSON.stringify(normalized));
    return normalized;
  }

  getRoutingPolicy(): RoutingPolicy {
    return parseRoutingPolicy(this.getSetting('routing_policy'));
  }

  saveRoutingPolicy(policy: RoutingPolicy): void {
    this.setSetting('routing_policy', JSON.stringify(policy));
  }

  /** Read + normalize the persisted Commander handover / failover config. */
  getCommanderFailoverConfig(): CommanderFailoverConfig {
    const raw = this.getSetting(COMMANDER_FAILOVER_SETTING_KEY);
    if (!raw.trim()) return normalizeCommanderFailoverSettings(undefined);
    try {
      return normalizeCommanderFailoverSettings(JSON.parse(raw));
    } catch {
      return normalizeCommanderFailoverSettings(undefined);
    }
  }

  /**
   * Merge + normalize a partial settings patch and persist it. Dirty values
   * degrade to safe defaults / clamped ranges via the shared normalizer.
   */
  saveCommanderFailoverConfig(patch: unknown): CommanderFailoverConfig {
    const current = this.getCommanderFailoverConfig() as unknown as Record<string, unknown>;
    const input =
      patch && typeof patch === 'object' && !Array.isArray(patch)
        ? (patch as Record<string, unknown>)
        : {};
    const merged: Record<string, unknown> = {
      enabled: input.enabled !== undefined ? input.enabled : current.enabled,
      autoHandoverOnSwitch:
        input.autoHandoverOnSwitch !== undefined
          ? input.autoHandoverOnSwitch
          : current.autoHandoverOnSwitch,
      handoverTimeoutMs:
        input.handoverTimeoutMs !== undefined ? input.handoverTimeoutMs : current.handoverTimeoutMs,
      fallbackChain:
        input.fallbackChain !== undefined
          ? input.fallbackChain
          : input.chain !== undefined
            ? input.chain
            : current.fallbackChain,
      summarizerCredentialId:
        input.summarizerCredentialId !== undefined
          ? input.summarizerCredentialId
          : current.summarizerCredentialId,
      summarizerModelId:
        input.summarizerModelId !== undefined ? input.summarizerModelId : current.summarizerModelId,
      stickyCooldownMs:
        input.stickyCooldownMs !== undefined ? input.stickyCooldownMs : current.stickyCooldownMs,
    };
    const next = normalizeCommanderFailoverSettings(merged);
    this.setSetting(COMMANDER_FAILOVER_SETTING_KEY, JSON.stringify(next));
    return next;
  }

  /* ==================== WSL MANAGED CONTAINERS ==================== */

  listWslManagedContainers(): WslManagedContainerRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM wsl_managed_containers ORDER BY created_at ASC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapWslManagedContainer(row));
  }

  getWslManagedContainer(nodeId: string): WslManagedContainerRecord | null {
    const row = this.db
      .prepare('SELECT * FROM wsl_managed_containers WHERE node_id = ?')
      .get(nodeId) as Record<string, unknown> | undefined;
    return row ? this.mapWslManagedContainer(row) : null;
  }

  upsertWslManagedContainer(rec: WslManagedContainerRecord): WslManagedContainerRecord {
    const now = nowIso();
    const createdAt = rec.createdAt || now;
    const updatedAt = rec.updatedAt || now;
    const clisJson = JSON.stringify(rec.clis);
    const mountedProjectIdsJson = JSON.stringify(rec.mountedProjectIds ?? []);
    this.db
      .prepare(
        `INSERT INTO wsl_managed_containers (
           node_id, name, wsl_distro, container_name, container_id, image_tag,
           clis_json, mounted_project_ids_json, port, endpoint, recreate_count,
           created_at, updated_at, last_recreated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(node_id) DO UPDATE SET
           name = excluded.name,
           wsl_distro = excluded.wsl_distro,
           container_name = excluded.container_name,
           container_id = excluded.container_id,
           image_tag = excluded.image_tag,
           clis_json = excluded.clis_json,
           mounted_project_ids_json = excluded.mounted_project_ids_json,
           port = excluded.port,
           endpoint = excluded.endpoint,
           recreate_count = excluded.recreate_count,
           updated_at = excluded.updated_at,
           last_recreated_at = excluded.last_recreated_at`,
      )
      .run(
        rec.nodeId,
        rec.name,
        rec.wslDistro,
        rec.containerName,
        rec.containerId ?? null,
        rec.imageTag,
        clisJson,
        mountedProjectIdsJson,
        rec.port,
        rec.endpoint,
        rec.recreateCount ?? 0,
        createdAt,
        updatedAt,
        rec.lastRecreatedAt ?? null,
      );
    return this.getWslManagedContainer(rec.nodeId)!;
  }

  deleteWslManagedContainer(nodeId: string): boolean {
    const result = this.db
      .prepare('DELETE FROM wsl_managed_containers WHERE node_id = ?')
      .run(nodeId);
    return Number(result.changes) > 0;
  }

  private mapWslManagedContainer(row: Record<string, unknown>): WslManagedContainerRecord {
    const rawClis = this.parseStringArray(row.clis_json);
    const allowed = new Set<string>(WSL_CONTAINER_CLI_ORDER);
    const clis = rawClis.filter((c): c is WslContainerCliId => allowed.has(c));
    return {
      nodeId: String(row.node_id),
      name: String(row.name),
      wslDistro: String(row.wsl_distro),
      containerName: String(row.container_name),
      containerId: row.container_id ? String(row.container_id) : null,
      imageTag: String(row.image_tag),
      clis,
      mountedProjectIds: this.parseStringArray(row.mounted_project_ids_json),
      port: Number(row.port),
      endpoint: String(row.endpoint),
      recreateCount: Number(row.recreate_count ?? 0),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      lastRecreatedAt: row.last_recreated_at ? String(row.last_recreated_at) : null,
    };
  }
}

export interface WslManagedContainerRecord {
  nodeId: string;
  name: string;
  wslDistro: string;
  containerName: string;
  containerId: string | null;
  imageTag: string;
  clis: WslContainerCliId[];
  mountedProjectIds: string[];
  port: number;
  endpoint: string;
  recreateCount: number;
  createdAt: string;
  updatedAt: string;
  lastRecreatedAt: string | null;
}

/**
 * Idempotent startup migration: seal every non-empty plaintext `nodes.auth_token`
 * in place. Already-sealed (`enc:v1:...`) rows are left untouched.
 */
export function encryptStoredNodeAuthTokens(db: DatabaseSync): number {
  const rows = db
    .prepare("SELECT id, auth_token FROM nodes WHERE auth_token IS NOT NULL AND auth_token != ''")
    .all() as Array<{ id: string; auth_token: string }>;
  if (rows.length === 0) return 0;
  const update = db.prepare('UPDATE nodes SET auth_token = ? WHERE id = ?');
  let updated = 0;
  for (const row of rows) {
    if (row.auth_token.startsWith('enc:v1:')) continue;
    const sealed = sealApiKey(row.auth_token);
    if (sealed !== row.auth_token) {
      update.run(sealed, row.id);
      updated += 1;
    }
  }
  return updated;
}

/**
 * Collect all non-empty decrypted `nodes.auth_token` values for seeding the
 * process-wide `SecretRedactor`.
 */
export function collectDecryptedNodeAuthTokens(db: DatabaseSync): string[] {
  const rows = db
    .prepare("SELECT auth_token FROM nodes WHERE auth_token IS NOT NULL AND auth_token != ''")
    .all() as Array<{ auth_token: string }>;
  const tokens: string[] = [];
  for (const row of rows) {
    const token = openApiKey(row.auth_token).trim();
    if (token) tokens.push(token);
  }
  return tokens;
}
