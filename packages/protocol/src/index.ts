import { z } from 'zod';
import { CredentialKindSchema, CredentialProtocolSchema } from './credentials.js';
import { GoalDetailSchema, GoalEventSchema } from './goal.js';
import { PromptTemplateEntrySchema } from './prompt-template.js';

/* ============================================================
   COMMON ENUMS
   ============================================================ */

export const PermissionLevelSchema = z.enum([
  'read-only',
  'workspace-auto',
  'full-auto',
]);
export type PermissionLevel = z.infer<typeof PermissionLevelSchema>;

/** Unified reasoning / thinking intensity across engines. `'auto'` means "let the engine decide" (no override). */
export const ReasoningEffortSchema = z.enum(['auto', 'low', 'medium', 'high', 'max']);
export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>;

export const NodeRuntimeKindSchema = z.enum(['host', 'docker', 'wsl']);
export type NodeRuntimeKind = z.infer<typeof NodeRuntimeKindSchema>;

export const SessionRoleSchema = z.enum(['commander', 'operator']);
export type SessionRole = z.infer<typeof SessionRoleSchema>;

/** Which session roles a platform skill applies to (`'all'` = both). */
export const SkillScopeSchema = z.enum(['all', 'commander', 'operator']);
export type SkillScope = z.infer<typeof SkillScopeSchema>;

export const SessionStatusSchema = z.enum([
  'idle',
  'queued',
  'running',
  'waiting_approval',
  'done',
  'merged',
  'failed',
]);
export type SessionStatus = z.infer<typeof SessionStatusSchema>;

export const ModelSourceSchema = z.enum(['detected', 'custom']);
export type ModelSource = z.infer<typeof ModelSourceSchema>;

export const HarnessModeSchema = z.enum(['sdk', 'cli']);
export type HarnessMode = z.infer<typeof HarnessModeSchema>;

export const ROUTING_POLICY_MAX_LENGTH = 4000;
export const RoutingPolicySourceSchema = z.enum(['user', 'commander', 'pelican', 'system']);
export type RoutingPolicySource = z.infer<typeof RoutingPolicySourceSchema>;

export const RoutingPolicySchema = z.object({
  content: z.string().default(''),
  updatedAt: z.string().nullable().default(null),
  updatedBy: RoutingPolicySourceSchema.default('user'),
  lastReason: z.string().default(''),
});
export type RoutingPolicy = z.infer<typeof RoutingPolicySchema>;

export function emptyRoutingPolicy(): RoutingPolicy {
  return RoutingPolicySchema.parse({});
}

export const ApprovalDecisionSchema = z.enum(['allow', 'allow_session', 'deny']);
export type ApprovalDecision = z.infer<typeof ApprovalDecisionSchema>;

export const ApprovalStatusSchema = z.enum([
  'pending',
  'allowed',
  'allowed_session',
  'denied',
]);
export type ApprovalStatus = z.infer<typeof ApprovalStatusSchema>;

/* ============================================================
   HARDWARE TELEMETRY & NODES
   ============================================================ */

export const GpuMetricsSchema = z.object({
  name: z.string(),
  utilPct: z.number(),
  vramUsedGb: z.number(),
  vramTotalGb: z.number(),
});
export type GpuMetrics = z.infer<typeof GpuMetricsSchema>;

export const NodeToolchainsSchema = z
  .object({
    python: z.string().optional(),
    uv: z.string().optional(),
    ffmpeg: z.string().optional(),
    oda: z.string().optional(),
    libreoffice: z.string().optional(),
  })
  .passthrough();
export type NodeToolchains = z.infer<typeof NodeToolchainsSchema>;

export const NodeSpecsSchema = z.object({
  os: z.string(),
  arch: z.string(),
  runtime: NodeRuntimeKindSchema,
  cpuCores: z.number(),
  cpuLabel: z.string(),
  ramTotalGb: z.number(),
  diskTotalGb: z.number(),
  cgroupLimited: z.boolean().default(false),
  toolchains: NodeToolchainsSchema.optional(),
});
export type NodeSpecs = z.infer<typeof NodeSpecsSchema>;

export const NodeMetricsSchema = z.object({
  cpuPct: z.number(),
  ramUsedGb: z.number(),
  ramFreeGb: z.number(),
  diskFreeGb: z.number(),
  gpu: GpuMetricsSchema.nullable(),
  activeOperators: z.number().int().nonnegative(),
  sampledAt: z.string(),
});
export type NodeMetrics = z.infer<typeof NodeMetricsSchema>;

/** An engine is available whenever at least one enabled online node can host it. */
export const EngineAvailabilitySchema = z.enum(['available', 'unavailable']);
export type EngineAvailability = z.infer<typeof EngineAvailabilitySchema>;

export const ModelTierSchema = z.enum(['fast', 'balanced', 'strong']);
export type ModelTier = z.infer<typeof ModelTierSchema>;

export const NodeInfoSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.enum(['local', 'remote']).default('local'),
  endpoint: z.string().default(''),
  status: z.enum(['online', 'offline']),
  enabled: z.boolean().default(true),
  maxConcurrency: z.number().int().positive().optional(),
  note: z.string(),
  specs: NodeSpecsSchema,
  metrics: NodeMetricsSchema,
  harnesses: z.array(z.string()),
  lastHeartbeatAt: z.string(),
  activeSessionIds: z.array(z.string()).optional(),
  /** Node-side staging/work directory, surfaced to the control plane for display. */
  workDir: z.string().nullable().optional(),
  /** Explicit marker for locally managed WSL2 Docker container nodes. */
  isLocalWsl: z.boolean().optional(),
  /** Project IDs currently bind-mounted read-only into this WSL container. */
  mountedProjectIds: z.array(z.string()).optional(),
});
export type NodeInfo = z.infer<typeof NodeInfoSchema>;

/** Minimal node snapshot used to aggregate engine availability. */
export interface NodeAvailabilityInput {
  id: string;
  enabled: boolean;
  status: 'online' | 'offline';
}

export interface EngineAvailabilityResult {
  availability: EngineAvailability;
  unavailableReason?: string;
  /** Enabled nodes that are currently online and can host the engine. */
  availableNodes: string[];
}

/**
 * Aggregate an engine's availability from its candidate target nodes.
 *
 * - Engine disabled: `'unavailable'`.
 * - No enabled+online target node: `'unavailable'` with a concise reason.
 * - At least one enabled+online target node exists: `'available'` (per-node
 *   concurrency is no longer a hard cap; routing spreads load by real metrics).
 */
export function computeEngineAvailability(input: {
  enabled: boolean;
  targetNodeIds: string[];
  nodes: NodeAvailabilityInput[];
}): EngineAvailabilityResult {
  if (!input.enabled) {
    return { availability: 'unavailable', unavailableReason: '已停用', availableNodes: [] };
  }

  const targetIds = new Set(input.targetNodeIds);
  const candidates = input.nodes.filter((n) => targetIds.has(n.id));
  const onlineEnabled = candidates.filter((n) => n.enabled && n.status === 'online');
  const availableNodes = onlineEnabled.map((n) => n.id);

  if (onlineEnabled.length === 0) {
    if (candidates.length === 0) {
      return {
        availability: 'unavailable',
        unavailableReason: input.targetNodeIds.length > 0 ? '绑定节点不存在' : '无可用在线节点',
        availableNodes,
      };
    }
    const allDisabled = candidates.every((n) => !n.enabled);
    const allOffline = candidates.every((n) => n.enabled && n.status !== 'online');
    let unavailableReason: string;
    if (candidates.length === 1) {
      unavailableReason = allDisabled ? '绑定节点已停用' : '绑定节点离线';
    } else if (allDisabled) {
      unavailableReason = '绑定节点均已停用';
    } else if (allOffline) {
      unavailableReason = '绑定节点均离线';
    } else {
      unavailableReason = '无可用在线节点';
    }
    return { availability: 'unavailable', unavailableReason, availableNodes };
  }

  return { availability: 'available', availableNodes };
}

export interface NodeDispatchCandidate {
  id: string;
  name: string;
  enabled: boolean;
  status: 'online' | 'offline';
}

/** Returns a user-facing error when a node cannot accept a new dispatch, else null. */
export function nodeDispatchError(node: NodeDispatchCandidate | null | undefined): string | null {
  if (!node) return '目标节点不存在，禁止派单';
  if (!node.enabled) return `目标节点「${node.name}」已停用，禁止派单`;
  if (node.status !== 'online') return `目标节点「${node.name}」离线，禁止派单`;
  return null;
}

/* ============================================================
   HARNESSES & MODELS
   ============================================================ */

export const HarnessManifestSchema = z.object({
  id: z.string(),
  name: z.string(),
  version: z.string().default('0.1.0'),
  protocol: z.string().default('stdio'),
  command: z.array(z.string()).min(1),
});
export type HarnessManifest = z.infer<typeof HarnessManifestSchema>;

export const ModelConfigSchema = z.object({
  id: z.string(),
  harnessId: z.string(),
  name: z.string(),
  requestModel: z.string().default(''),
  context1m: z.boolean().default(false),
  source: ModelSourceSchema,
  enabled: z.boolean(),
  defaultPerm: PermissionLevelSchema,
  note: z.string(),
  /** Optional routing tier hint (fast / balanced / strong). */
  tier: ModelTierSchema.optional(),
  /**
   * Per-model default reasoning effort. `'auto'` (or omitted) means "no
   * override"; any explicit value is used as the dispatch-time default when a
   * session does not pin its own effort.
   */
  defaultReasoningEffort: ReasoningEffortSchema.optional(),
  baseUrl: z.string().default(''),
  hasApiKey: z.boolean().default(false),
  apiKeyMasked: z.string().default(''),
  customHeaders: z.string().default(''),
  /** Credential this model resolves through (exact identity for same-named models). */
  credentialId: z.string().nullable().optional(),
  credentialName: z.string().nullable().optional(),
  credentialKind: CredentialKindSchema.nullable().optional(),
});
export type ModelConfig = z.infer<typeof ModelConfigSchema>;

export const RemoteModelOptionSchema = z.object({
  id: z.string(),
  name: z.string(),
  owner: z.string().default('default'),
});
export type RemoteModelOption = z.infer<typeof RemoteModelOptionSchema>;

export const HarnessEngineSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  defaultMode: HarnessModeSchema,
  /** Restrict the engine to specific modes (e.g. `['sdk']`); undefined = both modes. */
  supportedModes: z.array(HarnessModeSchema).optional(),
  defaultBaseUrl: z.string(),
  supports1m: z.boolean().default(false),
  /** Local CLI binary hint; empty string = no local CLI mode (SDK-only engine). */
  cliBinaryHint: z.string().default(''),
  /** Whether the engine exposes a native conversation-compaction capability. */
  supportsCompact: z.boolean().default(false),
  /** Human-readable reason shown when `supportsCompact` is false. */
  compactUnsupportedReason: z.string().nullable().optional(),
});
export type HarnessEngine = z.infer<typeof HarnessEngineSchema>;

export interface EngineCompactCapability {
  supportsCompact: boolean;
  compactUnsupportedReason: string | null;
}

/**
 * Single source of truth for per-engine native compaction support.
 *
 * "Native" means the engine itself summarizes / shrinks the conversation while
 * keeping the provider session resumable — never a Super Agent fabricated summary.
 * The result must be determinable (non-zero exit code, missing compact boundary,
 * etc. are treated as failures).
 */
export function engineCompactCapability(adapterId: string, mode?: HarnessMode): EngineCompactCapability {
  switch (adapterId) {
    case 'claude-code':
      // Claude Agent SDK emits `compact_boundary` (trigger/pre_tokens) for native /compact.
      return { supportsCompact: true, compactUnsupportedReason: null };
    case 'antigravity':
      // Antigravity 已收口为纯 CLI 模式；`agy 1.5.31` 非交互模式无手动 /compact 命令，
      // 由适配器默认注入 AGY_CLI_AUTO_COMPACT_OVERRIDE=120K 自动控窗。
      return {
        supportsCompact: false,
        compactUnsupportedReason:
          'Antigravity CLI 非交互模式不支持手动 /compact，已内置 120K 自动压缩控窗。',
      };
    case 'codex':
      return {
        supportsCompact: false,
        compactUnsupportedReason:
          'codex exec 无头模式未提供原生 /compact（仅交互式 TUI 具备），无法可靠触发并判定压缩结果。',
      };
    case 'grok-build':
      return {
        supportsCompact: false,
        compactUnsupportedReason:
          'Grok Build CLI 非交互模式由 CLI 自管会话，暂不支持手动 /compact。',
      };
    case 'pi':
      // Pi SDK natively supports session compaction.
      return { supportsCompact: true, compactUnsupportedReason: null };
    default:
      return {
        supportsCompact: false,
        compactUnsupportedReason: '该引擎未声明原生会话压缩能力。',
      };
  }
}

export const HarnessCredentialSourceSchema = z.object({
  credentialId: z.string(),
  credentialName: z.string(),
  protocol: z.string(),
  baseUrl: z.string(),
  maskedKey: z.string().nullable().optional(),
});
export type HarnessCredentialSource = z.infer<typeof HarnessCredentialSourceSchema>;

export const HarnessConfigSchema = z.object({
  id: z.string(),
  adapterId: z.string(),
  nodeId: z.string().default(''),
  name: z.string(),
  protocol: z.string(),
  mode: HarnessModeSchema.default('sdk'),
  cliPath: z.string().default(''),
  enabled: z.boolean(),
  note: z.string(),
  baseUrl: z.string().default(''),
  hasApiKey: z.boolean().default(false),
  apiKeyMasked: z.string().default(''),
  customHeaders: z.string().default(''),
  lastSyncedAt: z.string().nullable(),
  models: z.array(ModelConfigSchema),
  /** Candidate target nodes (bound node or nodes that probed this adapter). */
  nodes: z.array(z.string()),
  /** Enabled online nodes that can currently host this engine. */
  availableNodes: z.array(z.string()).default([]),
  availability: EngineAvailabilitySchema.default('available'),
  unavailableReason: z.string().optional(),
  /** Whether this configured engine can compact natively (depends on adapter + mode). */
  supportsCompact: z.boolean().default(false),
  compactUnsupportedReason: z.string().nullable().optional(),
  /** Optional preferred unified credential; null = auto by credential center priority. */
  preferredCredentialId: z.string().nullable().optional().default(null),
  /** Active credential-center sources for SDK engines. */
  credentialSources: z.array(HarnessCredentialSourceSchema).optional(),
  /** Credential this harness resolves through (exact identity for routing / display). */
  credentialId: z.string().nullable().optional(),
  credentialName: z.string().nullable().optional(),
  credentialKind: CredentialKindSchema.nullable().optional(),
});
export type HarnessConfig = z.infer<typeof HarnessConfigSchema>;

/* ============================================================
   WORKSPACE TOPOLOGY (single-git / multi-git / no-git)
   ============================================================ */

/** How a project workspace is backed by git. */
export const WorkspaceTypeSchema = z.enum(['single-git', 'multi-git', 'no-git']);
export type WorkspaceType = z.infer<typeof WorkspaceTypeSchema>;

/** How operator work lands back into the workspace. */
export const MergeTargetSchema = z.enum(['git-merge', 'shadow-snapshot']);
export type MergeTarget = z.infer<typeof MergeTargetSchema>;

/** One git repository inside a project workspace (multi-git: several; single-git: one). */
export const WorkspaceRepoSchema = z.object({
  repoId: z.string().min(1),
  name: z.string().min(1),
  /** Path of the repo relative to the workspace root ('' = root repo). */
  relPath: z.string(),
  defaultBranch: z.string().default('main'),
  isSubmodule: z.boolean().optional(),
});
export type WorkspaceRepo = z.infer<typeof WorkspaceRepoSchema>;

/* ============================================================
   DIFF & MERGES
   ============================================================ */

export const DiffLineSchema = z.object({
  type: z.enum(['add', 'del', 'ctx']),
  content: z.string(),
});
export type DiffLine = z.infer<typeof DiffLineSchema>;

export const DiffFileSchema = z.object({
  file: z.string(),
  kind: z.enum(['M', 'A', 'D', 'R']),
  add: z.number().int().nonnegative(),
  del: z.number().int().nonnegative(),
  lines: z.array(DiffLineSchema),
});
export type DiffFile = z.infer<typeof DiffFileSchema>;

export const MergeRecordSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  operatorSessionId: z.string(),
  sourceBranch: z.string(),
  targetBranch: z.string(),
  commitSha: z.string(),
  status: z.enum(['merged', 'reverted']),
  createdAt: z.string(),
  /** Sub-repo of a multi-git workspace this merge belongs to (null/undefined = root repo). */
  repoId: z.string().nullable().optional(),
  /** How the merge was applied: real git merge vs shadow snapshot apply. */
  mergeTarget: MergeTargetSchema.optional(),
});
export type MergeRecord = z.infer<typeof MergeRecordSchema>;

/* ============================================================
   PROJECTS, SESSIONS, EVENTS, APPROVALS
   ============================================================ */

/** Reserved id of the built-in "global chat" workspace (scattered, project-less work). */
export const GLOBAL_PROJECT_ID = '__global__';

export const ProjectSchema = z.object({
  id: z.string(),
  name: z.string(),
  repoPath: z.string(),
  defaultBranch: z.string(),
  commanderHarnessId: z.string(),
  commanderModelId: z.string(),
  autoMerge: z.boolean(),
  memorySnapshot: z.string(),
  /** When true (default), merging into main/master is hard-blocked until a work target branch is set. */
  protectMainBranch: z.boolean().default(true),
  createdAt: z.string(),
  pinned: z.boolean().default(false),
  /** When true, hide the project from the left sidebar without deleting any data. */
  hidden: z.boolean().optional(),
  runningCount: z.number().int().nonnegative().default(0),
  waitingApprovalCount: z.number().int().nonnegative().default(0),
  /** True only for the built-in global-chat project; never listed as a normal project. */
  isGlobal: z.boolean().optional(),
  /** Auto-extracted concise project intro (≤120 chars); null/undefined when unknown. */
  summary: z.string().nullable().optional(),
  /** Directory / package-name aliases used for fuzzy project matching. */
  aliases: z.array(z.string()).optional(),
  /** Workspace topology; legacy rows default to a plain single-git project. */
  workspaceType: WorkspaceTypeSchema.default('single-git'),
  /** Sub-repo inventory (multi-git workspaces); empty for single-git / no-git. */
  repos: z.array(WorkspaceRepoSchema).default([]),
  /** Session id currently holding the workspace write lock (no-git mode); null when free. */
  writeLockHolder: z.string().nullable().optional(),
  /** Shadow git directory backing snapshot history (no-git mode). */
  shadowGitDir: z.string().nullable().optional(),
});
export type Project = z.infer<typeof ProjectSchema>;

/**
 * Per-project Commander engine switch payload (`PATCH /api/projects/:id/commander-engine`).
 * Switching a project's engine never touches global defaults or other projects.
 */
export const PatchProjectCommanderEngineSchema = z.object({
  harnessId: z.string().min(1).optional(),
  modelId: z.string().min(1),
  credentialId: z.string().nullable().optional(),
});
export type PatchProjectCommanderEngineInput = z.infer<typeof PatchProjectCommanderEngineSchema>;

/**
 * One entry of the Commander selectable pool: an exact `(harnessId, modelId)`
 * pair. The pool is an ordered, deduped list curated by the user; the global
 * default pair is always part of it, and each project / the 鹈鹕 global chat may
 * independently pick any entry from the pool.
 */
export const CommanderPoolEntrySchema = z.object({
  harnessId: z.string().min(1),
  modelId: z.string().min(1),
});
export type CommanderPoolEntry = z.infer<typeof CommanderPoolEntrySchema>;

/** Exact credential-scoped route used by Commander and Pelican role configs. */
export const RoleRouteConfigSchema = z.object({
  credentialId: z.string().nullable().default(null),
  harnessId: z.string().min(1),
  modelId: z.string().min(1),
});
export type RoleRouteConfig = z.infer<typeof RoleRouteConfigSchema>;

export const OperatorPoolSourceSchema = z.enum(['user', 'commander', 'system']);
export type OperatorPoolSource = z.infer<typeof OperatorPoolSourceSchema>;

/** Weight bounds for one Operator dispatch pool entry (integer, inclusive). */
export const MIN_OPERATOR_POOL_WEIGHT = 0;
export const MAX_OPERATOR_POOL_WEIGHT = 100;
export const DEFAULT_OPERATOR_POOL_WEIGHT = 50;
/** Maximum absolute score delta a fully extreme weight may add or subtract. */
export const OPERATOR_POOL_WEIGHT_MAX_SCORE_DELTA = 30;

/** One persisted Operator dispatch pool entry, keyed down to credential level. */
export const OperatorPoolEntrySchema = z.object({
  credentialId: z.string().min(1),
  harnessId: z.string().min(1),
  modelId: z.string().min(1),
  enabled: z.boolean(),
  /** Real-time dispatch quota weight; legacy rows without it default to 50 (neutral). */
  weight: z
    .number()
    .int()
    .min(MIN_OPERATOR_POOL_WEIGHT)
    .max(MAX_OPERATOR_POOL_WEIGHT)
    .default(DEFAULT_OPERATOR_POOL_WEIGHT),
  nodeId: z.string().optional(),
  note: z.string().optional(),
  updatedBy: OperatorPoolSourceSchema.optional(),
  updatedAt: z.string().optional(),
});
export type OperatorPoolEntry = z.infer<typeof OperatorPoolEntrySchema>;

/**
 * Coerce a raw weight to a safe integer in `[0, 100]`. Missing / non-finite
 * input falls back to the neutral default so callers never propagate NaN.
 */
export function normalizeOperatorPoolWeight(raw?: number | null): number {
  if (raw == null || !Number.isFinite(raw)) return DEFAULT_OPERATOR_POOL_WEIGHT;
  const rounded = Math.round(raw);
  return Math.min(MAX_OPERATOR_POOL_WEIGHT, Math.max(MIN_OPERATOR_POOL_WEIGHT, rounded));
}

/**
 * Score adjustment derived from a pool weight: 0 -> -30, 50 -> 0, 100 -> +30,
 * rounded to one decimal place.
 */
export function computeOperatorPoolWeightScoreDelta(weight?: number | null): number {
  const w = normalizeOperatorPoolWeight(weight);
  const raw = ((w - DEFAULT_OPERATOR_POOL_WEIGHT) / DEFAULT_OPERATOR_POOL_WEIGHT) * OPERATOR_POOL_WEIGHT_MAX_SCORE_DELTA;
  return Math.round(raw * 10) / 10;
}

/** Persisted Operator dispatch pool configuration (`app_settings` key `operator_pool`). */
export const OperatorPoolConfigSchema = z.object({
  configured: z.boolean().default(false),
  entries: z.array(OperatorPoolEntrySchema).default([]),
  updatedAt: z.string().default(''),
  updatedBy: OperatorPoolSourceSchema.default('system'),
});
export type OperatorPoolConfig = z.infer<typeof OperatorPoolConfigSchema>;

/**
 * Lightweight project metadata exposed to the global-chat MCP bridge so it can
 * decide whether a scattered task precisely belongs to a registered project.
 */
export const ProjectMetadataItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  repoPath: z.string(),
  defaultBranch: z.string(),
  summary: z.string().nullable(),
  aliases: z.array(z.string()),
  activeOperators: z.number().int(),
  /** Workspace topology, so the bridge can pick the right dispatch strategy. */
  workspaceType: WorkspaceTypeSchema.optional(),
  /** Number of sub-repos (multi-git workspaces). */
  repoCount: z.number().int().nonnegative().optional(),
  /** Sub-repo inventory (multi-git workspaces). */
  repos: z.array(WorkspaceRepoSchema).optional(),
});
export type ProjectMetadataItem = z.infer<typeof ProjectMetadataItemSchema>;

export const UsageStatsSchema = z.object({
  inputTokens: z.number().int().nonnegative().default(0),
  outputTokens: z.number().int().nonnegative().default(0),
  cacheReadTokens: z.number().int().nonnegative().default(0),
  costUsd: z.number().nonnegative().nullable().default(null),
  /** Optional richer token breakdown (backward compatible; absent on legacy rows). */
  cacheCreationTokens: z.number().int().nonnegative().optional(),
  reasoningTokens: z.number().int().nonnegative().optional(),
  /** True when `inputTokens` already includes cache read/creation tokens. */
  inputIncludesCache: z.boolean().optional(),
});
export type UsageStats = z.infer<typeof UsageStatsSchema>;

/** How `contextTokens` was measured: single request window vs accumulated turn total. */
export const ContextTokensScopeSchema = z.enum(['last-request', 'turn-total']);
export type ContextTokensScope = z.infer<typeof ContextTokensScopeSchema>;

export const ContextStatsSchema = z.object({
  contextTokens: z.number().int().min(0).default(0),
  contextLimit: z.number().int().positive().nullable().default(null),
  autoCompactThreshold: z.number().int().positive().nullable().default(null),
  compactCount: z.number().int().min(0).default(0),
  lastCompactAt: z.string().nullable().default(null),
  compactEvidence: z.enum(['event', 'none']).default('none'),
  /** Optional for backward compatibility with legacy persisted JSON. */
  contextTokensScope: ContextTokensScopeSchema.optional(),
});
export type ContextStats = z.infer<typeof ContextStatsSchema>;

/**
 * Commander context compaction level.
 * Four tiers: `standard` (120K), `large` (256K), `xlarge` (512K),
 * `max` (adaptive, follows the model's context limit).
 */
export const CommanderCompactLevelSchema = z.enum(['standard', 'large', 'xlarge', 'max']);
export type CommanderCompactLevel = z.infer<typeof CommanderCompactLevelSchema>;
export const DEFAULT_COMMANDER_COMPACT_LEVEL: CommanderCompactLevel = 'large';

export const CommanderContextCompactSettingsSchema = z.object({
  defaultLevel: CommanderCompactLevelSchema,
});
export type CommanderContextCompactSettings = z.infer<typeof CommanderContextCompactSettingsSchema>;

export function emptyContextStats(): ContextStats {
  return ContextStatsSchema.parse({});
}

/**
 * Estimate single-request context occupancy from a usage snapshot.
 *
 * When `usage.inputIncludesCache === true` (Codex / OpenAI-compatible
 * reporting, where `inputTokens` already contains the cache buckets), adding
 * `cacheReadTokens`/`cacheCreationTokens` again would double count the cached
 * prompt, so occupancy is `max(inputTokens, cacheRead + cacheCreation)`.
 *
 * Engines that report cache tokens separately (Claude Code / Antigravity) keep
 * the additive semantics.
 */
export function computeContextTokens(
  usage?:
    | {
        inputTokens?: number;
        cacheReadTokens?: number;
        cacheCreationTokens?: number;
        inputIncludesCache?: boolean;
      }
    | null,
): number {
  const inputTokens = usage?.inputTokens ?? 0;
  const cacheReadTokens = usage?.cacheReadTokens ?? 0;
  const cacheCreationTokens = usage?.cacheCreationTokens ?? 0;
  const occupancy =
    usage?.inputIncludesCache === true
      ? Math.max(inputTokens, cacheReadTokens + cacheCreationTokens)
      : inputTokens + cacheReadTokens + cacheCreationTokens;
  return Math.max(0, Math.round(occupancy));
}

export const SessionSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  /** Optional Goal this session belongs to (goal runner / goal operator). */
  goalId: z.string().nullable().optional(),
  /** Title of the Goal above (denormalized for list/detail display, so an Operator shows which long-running task it serves). */
  goalTitle: z.string().nullable().optional(),
  /** Sub-repo this session is bound to (multi-git workspaces); null = root workspace. */
  repoId: z.string().nullable().optional(),
  /** Absolute path of the bound sub-repo work root; null = project repoPath. */
  repoRoot: z.string().nullable().optional(),
  role: SessionRoleSchema,
  parentSessionId: z.string().nullable(),
  title: z.string(),
  status: SessionStatusSchema,
  nodeId: z.string(),
  harnessId: z.string(),
  modelId: z.string(),
  providerSessionId: z.string().nullable(),
  branch: z.string(),
  baseBranch: z.string(),
  worktreePath: z.string().nullable(),
  permissionLevel: PermissionLevelSchema,
  /** Unified thinking intensity for this session; `'auto'` = engine default. */
  reasoningEffort: ReasoningEffortSchema.default('auto'),
  summary: z.string(),
  diff: z.array(DiffFileSchema),
  usage: UsageStatsSchema,
  /** Latest effective context estimate and compaction state. */
  contextStats: ContextStatsSchema.optional(),
  /** Session-level Commander compaction tier; unset/null follows the global setting. */
  contextCompactLevel: CommanderCompactLevelSchema.nullable().optional(),
  /** Pinned sessions sort above unpinned ones in session lists. */
  pinned: z.boolean().default(false),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Session = z.infer<typeof SessionSchema>;

export const SessionEventTypeSchema = z.enum([
  'user_msg',
  'commander_dispatch',
  'assistant_msg',
  'tool_call',
  'tool_result',
  'model_switched',
  'approval_requested',
  'approval_resolved',
  'merged',
  'compacted',
  'error',
  'divider',
]);
export type SessionEventType = z.infer<typeof SessionEventTypeSchema>;

/** Sub-kind of a timeline divider event (new conversation / engine switched / auto handover). */
export const DividerKindSchema = z.enum(['new_conversation', 'engine_switched', 'commander_handover']);
export type DividerKind = z.infer<typeof DividerKindSchema>;

/* ============================================================
   COMMANDER RESILIENCE (cross-harness handover + two-tier failover)
   Single source of truth shared by server, routes and frontend.
   ============================================================ */

/** Why a cross-harness handover was triggered. */
export const CommanderHandoverReasonSchema = z.enum(['manual_switch', 'failover']);
export type CommanderHandoverReason = z.infer<typeof CommanderHandoverReasonSchema>;

/** One entry of the L2 cross-harness failover chain. */
export const CommanderFailoverChainEntrySchema = z.object({
  harnessId: z.string(),
  modelId: z.string().optional(),
  nodeId: z.string().optional(),
  credentialId: z.string().nullable().optional(),
});
export type CommanderFailoverChainEntry = z.infer<typeof CommanderFailoverChainEntrySchema>;

export const COMMANDER_FAILOVER_DEFAULT_HANDOVER_TIMEOUT_MS = 9_000;
export const COMMANDER_FAILOVER_MIN_HANDOVER_TIMEOUT_MS = 2_000;
export const COMMANDER_FAILOVER_MAX_HANDOVER_TIMEOUT_MS = 30_000;
/** Default sticky cooldown (5 minutes) before the primary engine may be hinted healthy. */
export const COMMANDER_FAILOVER_DEFAULT_STICKY_COOLDOWN_MS = 300_000;

/** Persisted Commander auto-handover / two-tier failover configuration. */
export const CommanderFailoverConfigSchema = z.object({
  enabled: z.boolean().default(true),
  autoHandoverOnSwitch: z.boolean().default(true),
  handoverTimeoutMs: z
    .number()
    .int()
    .min(COMMANDER_FAILOVER_MIN_HANDOVER_TIMEOUT_MS)
    .max(COMMANDER_FAILOVER_MAX_HANDOVER_TIMEOUT_MS)
    .default(COMMANDER_FAILOVER_DEFAULT_HANDOVER_TIMEOUT_MS),
  fallbackChain: z.array(CommanderFailoverChainEntrySchema).default([]),
  summarizerCredentialId: z.string().nullable().default(null),
  summarizerModelId: z.string().nullable().default(null),
  stickyCooldownMs: z
    .number()
    .int()
    .min(0)
    .max(3_600_000)
    .default(COMMANDER_FAILOVER_DEFAULT_STICKY_COOLDOWN_MS),
});
export type CommanderFailoverConfig = z.infer<typeof CommanderFailoverConfigSchema>;

/** Handover lifecycle state; `ready` / `degraded` are the terminal success states. */
export const CommanderHandoverStateSchema = z.enum([
  'running',
  'ready',
  'degraded',
  'failed',
  'completed',
  'idle',
]);
export type CommanderHandoverState = z.infer<typeof CommanderHandoverStateSchema>;

/** Handover status event broadcast over WebSocket. */
export const CommanderHandoverStatusEventSchema = z.object({
  sessionId: z.string(),
  projectId: z.string().default(''),
  state: CommanderHandoverStateSchema,
  fromHarnessId: z.string().default(''),
  toHarnessId: z.string().default(''),
  reason: CommanderHandoverReasonSchema,
  startedAt: z.string(),
  durationMs: z.number().nonnegative().optional(),
  usedFallback: z.boolean().optional(),
  degraded: z.boolean().optional(),
  error: z.string().optional(),
});
export type CommanderHandoverStatusEvent = z.infer<typeof CommanderHandoverStatusEventSchema>;

/** Failover / sticky status event broadcast over WebSocket. */
export const CommanderFailoverStatusEventSchema = z.object({
  sessionId: z.string(),
  projectId: z.string().default(''),
  stickyActive: z.boolean(),
  primaryHarnessId: z.string().optional(),
  activeHarnessId: z.string().optional(),
  primaryRecovered: z.boolean(),
  lastFailoverReason: z.string().optional(),
  updatedAt: z.string(),
});
export type CommanderFailoverStatusEvent = z.infer<typeof CommanderFailoverStatusEventSchema>;

/** Timeline divider metadata persisted for a cross-harness handover. */
export const CommanderHandoverTimelineMetaSchema = z.object({
  kind: z.literal('commander_handover'),
  fromHarnessId: z.string(),
  toHarnessId: z.string(),
  fromHarnessName: z.string().default(''),
  toHarnessName: z.string().default(''),
  reason: CommanderHandoverReasonSchema,
  briefMarkdown: z.string().default(''),
  degraded: z.boolean().default(false),
  usedFallback: z.boolean().default(false),
  elapsedMs: z.number().nonnegative().default(0),
  createdAt: z.string(),
});
export type CommanderHandoverTimelineMeta = z.infer<typeof CommanderHandoverTimelineMetaSchema>;

/**
 * A locally stored, generic (non-image) file attachment uploaded through the
 * native binary streaming endpoint. `size` is the exact byte count on disk.
 */
export const FileAttachmentSchema = z.object({
  id: z.string(),
  name: z.string(),
  mimeType: z.string(),
  size: z.number().int().nonnegative(),
  path: z.string(),
  storedName: z.string().optional(),
  projectScope: z.string().optional(),
  url: z.string().optional(),
});
export type FileAttachment = z.infer<typeof FileAttachmentSchema>;

export const SessionEventSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  seq: z.number().int().positive(),
  type: SessionEventTypeSchema,
  payload: z.record(z.unknown()),
  usage: UsageStatsSchema.nullable(),
  createdAt: z.string(),
  /** Only present on `divider` events. */
  dividerKind: DividerKindSchema.optional(),
  /** Human-readable divider label (e.g. 「新对话 · 上下文已重置，重新开始」). */
  dividerText: z.string().optional(),
  /** Only present on `user_msg` events that carried local files. */
  files: z.array(FileAttachmentSchema).optional(),
  /** Only present on `divider` events produced by cross-harness auto-handover. */
  commanderHandover: CommanderHandoverTimelineMetaSchema.optional(),
  /** Only present on `assistant_msg` events kept after an interrupted/failed turn. */
  interrupted: z.boolean().optional(),
});
export type SessionEvent = z.infer<typeof SessionEventSchema>;

/* ============================================================
   SESSION MESSAGE QUEUE (server-side FIFO per session)
   ============================================================ */

/** Attachment reference stored on a queued message, compatible with ImageAttachment. */
export const QueuedMessageAttachmentSchema = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  mimeType: z.string().optional(),
  url: z.string().optional(),
  path: z.string().optional(),
});
export type QueuedMessageAttachment = z.infer<typeof QueuedMessageAttachmentSchema>;

/**
 * Per-turn reply routing metadata: records which channel an inbound message
 * came from so the reply is delivered back to that same channel only.
 * `'local'` = desktop/web console (never pushed to IM channels);
 * `'feishu'` = Feishu inbound, with `chatId`/`messageId` routing context.
 */
export const ReplyChannelSchema = z.object({
  channel: z.string(),
  /** Target chat on the originating channel (e.g. Feishu chat id). */
  chatId: z.string().optional(),
  /** Inbound message id on the originating channel (dedupe/threading context). */
  messageId: z.string().optional(),
});
export type ReplyChannel = z.infer<typeof ReplyChannelSchema>;

/** A user message waiting in a session's FIFO queue (not yet executed). */
export const QueuedMessageItemSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  text: z.string(),
  attachments: z.array(QueuedMessageAttachmentSchema).optional(),
  /** Local file attachments (generic files, mirrors `SessionEvent.files`). */
  files: z.array(FileAttachmentSchema).optional(),
  /** Source-routed reply channel bound to this exact message (omitted = local). */
  replyChannel: ReplyChannelSchema.optional(),
  /** Origin label for queue display/cleanup (omitted = legacy 'user'). */
  source: z.enum(['user', 'commander', 'patrol', 'system']).optional(),
  createdAt: z.string(),
});
export type QueuedMessageItem = z.infer<typeof QueuedMessageItemSchema>;

export const ApprovalRecordSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  projectId: z.string(),
  nodeId: z.string(),
  tool: z.string(),
  command: z.string(),
  reason: z.string(),
  status: ApprovalStatusSchema,
  createdAt: z.string(),
  resolvedAt: z.string().nullable(),
});
export type ApprovalRecord = z.infer<typeof ApprovalRecordSchema>;

/* ============================================================
   STDIO HARNESS PROTOCOL (Node Daemon <-> Harness Subprocess)
   ============================================================ */

export const McpServerConfigSchema = z.object({
  command: z.string(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string()).optional(),
});
export type McpServerConfig = z.infer<typeof McpServerConfigSchema>;

export const ProviderConfigSchema = z.object({
  mode: HarnessModeSchema.optional(),
  cliPath: z.string().optional(),
  protocol: CredentialProtocolSchema.optional(),
  baseUrl: z.string().optional(),
  apiKey: z.string().optional(),
  customHeaders: z.string().optional(),
  fixAnthropicUsage: z.boolean().optional(),
  autoCompactTokens: z.number().int().positive().optional(),
});
export type ProviderConfig = z.infer<typeof ProviderConfigSchema>;

export const ImageAttachmentSchema = z.object({
  id: z.string(),
  name: z.string(),
  mimeType: z.string(),
  url: z.string(),
  filePath: z.string().optional(),
});
export type ImageAttachment = z.infer<typeof ImageAttachmentSchema>;

export const HarnessCommandSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('probe'),
    reqId: z.string(),
    provider: ProviderConfigSchema.optional(),
  }),
  z.object({
    type: z.literal('run_turn'),
    reqId: z.string(),
    sessionId: z.string(),
    providerSessionId: z.string().nullable().optional(),
    model: z.string(),
    cwd: z.string(),
    permissionLevel: PermissionLevelSchema,
    /** Unified thinking intensity; omitted/`'auto'` means "do not constrain" (adapter ignores it). */
    reasoningEffort: ReasoningEffortSchema.optional(),
    provider: ProviderConfigSchema.optional(),
    systemAppend: z.string().optional(),
    mcpServers: z.record(McpServerConfigSchema).optional(),
    prompt: z.string(),
    attachments: z.array(ImageAttachmentSchema).optional(),
  }),
  z.object({
    type: z.literal('approval_response'),
    sessionId: z.string(),
    approvalId: z.string(),
    decision: ApprovalDecisionSchema,
  }),
  z.object({
    type: z.literal('compact_session'),
    reqId: z.string(),
    sessionId: z.string(),
    providerSessionId: z.string(),
    model: z.string(),
    cwd: z.string(),
    permissionLevel: PermissionLevelSchema,
    provider: ProviderConfigSchema.optional(),
    customInstructions: z.string().optional(),
  }),
  z.object({
    type: z.literal('cancel'),
    sessionId: z.string(),
  }),
]);
export type HarnessCommand = z.infer<typeof HarnessCommandSchema>;

export const DetectedModelSchema = z.object({
  id: z.string(),
  name: z.string(),
  source: ModelSourceSchema.default('detected'),
});
export type DetectedModel = z.infer<typeof DetectedModelSchema>;

export const CliStatusSchema = z.object({
  ok: z.boolean(),
  binary: z.string().optional(),
  version: z.string().optional(),
  message: z.string().optional(),
});
export type CliStatus = z.infer<typeof CliStatusSchema>;

export const HarnessActivityPhaseSchema = z.enum([
  'starting',
  'thinking',
  'tool_input',
  'streaming',
]);
export type HarnessActivityPhase = z.infer<typeof HarnessActivityPhaseSchema>;

export const HarnessEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('probe_result'),
    reqId: z.string(),
    models: z.array(DetectedModelSchema),
    features: z.object({
      resume: z.boolean(),
      modelSwitchInSession: z.boolean(),
      mcp: z.boolean(),
    }),
    cliStatus: CliStatusSchema.optional(),
    version: z.string().optional(),
  }),
  z.object({
    type: z.literal('activity'),
    sessionId: z.string(),
    phase: HarnessActivityPhaseSchema.optional(),
    tool: z.string().optional(),
  }),
  z.object({
    type: z.literal('assistant_delta'),
    sessionId: z.string(),
    text: z.string(),
  }),
  z.object({
    type: z.literal('tool_call'),
    sessionId: z.string(),
    callId: z.string(),
    tool: z.string(),
    input: z.string(),
  }),
  z.object({
    type: z.literal('tool_result'),
    sessionId: z.string(),
    callId: z.string(),
    output: z.string(),
    isError: z.boolean().default(false),
  }),
  z.object({
    type: z.literal('permission_request'),
    sessionId: z.string(),
    approvalId: z.string(),
    tool: z.string(),
    command: z.string(),
    reason: z.string(),
  }),
  z.object({
    type: z.literal('turn_completed'),
    sessionId: z.string(),
    providerSessionId: z.string().nullable(),
    text: z.string(),
    summary: z.string(),
    usage: UsageStatsSchema,
    /** Single-request context occupancy supplied by the engine, when known. */
    contextTokens: z.number().nonnegative().nullable().optional(),
    /** Measurement scope supplied alongside `contextTokens`. */
    contextTokensScope: ContextTokensScopeSchema.optional(),
  }),
  z.object({
    type: z.literal('compacted'),
    sessionId: z.string(),
    /** Present when this event answers a `compact_session` command. */
    reqId: z.string().optional(),
    providerSessionId: z.string().nullable().optional(),
    trigger: z.enum(['manual', 'auto']),
    preTokens: z.number().nullable().optional(),
    postTokens: z.number().nullable().optional(),
    summary: z.string().optional(),
  }),
  z.object({
    type: z.literal('error'),
    sessionId: z.string().optional(),
    reqId: z.string().optional(),
    code: z.string(),
    message: z.string(),
  }),
]);
export type HarnessEvent = z.infer<typeof HarnessEventSchema>;

/* ============================================================
   WEBSOCKET MESSAGES (Node <-> Control Plane, /ws/control)
   ============================================================ */

export const ControlHeartbeatMessageSchema = z.object({
  type: z.literal('heartbeat'),
  nodeId: z.string(),
  name: z.string(),
  specs: NodeSpecsSchema,
  metrics: NodeMetricsSchema,
  harnesses: z.array(z.string()).optional(),
  activeSessionIds: z.array(z.string()).optional(),
  /** Node-side staging/work directory, surfaced to the control plane for display. */
  workDir: z.string().nullable().optional(),
});
export type ControlHeartbeatMessage = z.infer<typeof ControlHeartbeatMessageSchema>;

export const ControlSessionsReportMessageSchema = z.object({
  type: z.literal('node.sessions_report'),
  nodeId: z.string(),
  activeSessionIds: z.array(z.string()),
  reason: z.enum(['connect', 'reconnect', 'shutdown']).optional(),
  timestamp: z.string().optional(),
});
export type ControlSessionsReportMessage = z.infer<typeof ControlSessionsReportMessageSchema>;

export const ControlNodeMessageSchema = z.discriminatedUnion('type', [
  ControlHeartbeatMessageSchema,
  ControlSessionsReportMessageSchema,
]);
export type ControlNodeMessage = z.infer<typeof ControlNodeMessageSchema>;

/* ============================================================
   BROWSER AUTOMATION (hosted local Chrome, zero-kernel)
   ============================================================ */

/** How the hosted Chrome window is displayed. */
export const BrowserModeSchema = z.enum(['headed', 'headless']);
export type BrowserMode = z.infer<typeof BrowserModeSchema>;

/**
 * Lifecycle of a hosted browser session per project.
 * - `closed`   — no Chrome process is managed for the project.
 * - `running`  — Chrome is managed by Super Agent (headed or headless).
 * - `takeover` — a human has taken over a headed window for manual control.
 */
export const BrowserSessionStatusSchema = z.enum(['closed', 'running', 'takeover']);
export type BrowserSessionStatus = z.infer<typeof BrowserSessionStatusSchema>;

/** Capabilities the hosted-browser stack advertises. */
export const BrowserCapSchema = z.enum(['vision', 'storage', 'network', 'devtools', 'pdf', 'testing']);
export type BrowserCap = z.infer<typeof BrowserCapSchema>;

export const ALL_BROWSER_CAPS = ['vision', 'storage', 'network', 'devtools', 'pdf', 'testing'] as const;

/** Default lean capability set advertised for new browser sessions. */
export const DEFAULT_BROWSER_CAPS = ['vision'] as const satisfies readonly BrowserCap[];

/** How the active browser session is connected. */
export const BrowserConnectionSourceSchema = z.enum(['managed', 'attached']);
export type BrowserConnectionSource = z.infer<typeof BrowserConnectionSourceSchema>;

/** Result of probing the host machine for an installable Chrome binary (never downloads). */
export const BrowserChromeDetectSchema = z.object({
  found: z.boolean(),
  executablePath: z.string().nullable(),
  source: z.enum(['env', 'system', 'none']),
  hint: z.string().nullable(),
});
export type BrowserChromeDetect = z.infer<typeof BrowserChromeDetectSchema>;

/** Result of discovering an already-running Chrome remote debugging endpoint. */
export const BrowserCdpDiscoverySchema = z.object({
  found: z.boolean(),
  cdpUrl: z.string().nullable(),
  source: z.enum(['devtools-active-port', 'default-port', 'none']),
  portFile: z.string().nullable(),
  browserVersion: z.string().nullable(),
  hint: z.string().nullable(),
});
export type BrowserCdpDiscovery = z.infer<typeof BrowserCdpDiscoverySchema>;

/** Request payload to attach to an existing local Chrome CDP endpoint. */
export const BrowserAttachInputSchema = z
  .object({
    autoConnect: z.boolean().optional(),
    cdpUrl: z.string().trim().min(1).optional(),
  })
  .refine(
    (v) => v.cdpUrl !== undefined || v.autoConnect !== false,
    { message: '必须提供 cdpUrl 或启用 autoConnect' },
  );
export type BrowserAttachInput = z.infer<typeof BrowserAttachInputSchema>;

/** Serializable snapshot of a project's hosted or attached Chrome session. */
export const BrowserSessionSchema = z.object({
  projectId: z.string(),
  status: BrowserSessionStatusSchema,
  mode: BrowserModeSchema,
  cdpUrl: z.string().nullable(),
  pid: z.number().int().nullable(),
  userDataDir: z.string().nullable(),
  chrome: BrowserChromeDetectSchema,
  updatedAt: z.string(),
  lastError: z.string().nullable(),
  connectionSource: BrowserConnectionSourceSchema.default('managed'),
  devtoolsMcpEnabled: z.boolean().default(false),
  devtoolsMcpStatus: z.enum(['off', 'ready', 'error']).default('off'),
  devtoolsMcpError: z.string().nullable().default(null),
});
export type BrowserSession = z.infer<typeof BrowserSessionSchema>;

/* ============================================================
   PLATFORM SKILLS (independently hosted, progressive disclosure)
   ============================================================ */

/**
 * Where a skill record came from. `platform` skills live in the Super Agent
 * exclusive skills directory (read/write); `agents` / `claude` skills are
 * loaded read-only from the host directories `~/.agents/skills` and
 * `~/.claude/skills`.
 */
export const SkillOriginSchema = z.enum(['builtin', 'platform', 'agents', 'claude']);
export type SkillOrigin = z.infer<typeof SkillOriginSchema>;

/** Toggles for loading the two host (read-only) skill directories. */
export const SkillExternalSourcesSchema = z.object({
  agents: z.boolean(),
  claude: z.boolean(),
});
export type SkillExternalSources = z.infer<typeof SkillExternalSourcesSchema>;

/** Resolved description of one external skill directory, including its scan result. */
export const SkillExternalSourceInfoSchema = z.object({
  key: z.enum(['agents', 'claude']),
  label: z.string(),
  dir: z.string(),
  exists: z.boolean(),
  enabled: z.boolean(),
  skillCount: z.number().int().nonnegative(),
});
export type SkillExternalSourceInfo = z.infer<typeof SkillExternalSourceInfoSchema>;

/**
 * A skill listed by the Skill Center. Platform-owned skills live in the
 * Super Agent exclusive skills directory (`content` is the full `SKILL.md`
 * body, `files` lists optional auxiliary files readable on demand); skills
 * from host directories are marked `readOnly` with their `origin`.
 */
export const SkillRecordSchema = z.object({
  /** Normalized slug, e.g. `code-review`. Matches `[a-z0-9][a-z0-9-_]{0,63}`. */
  id: z.string(),
  name: z.string(),
  /** Short single-line trigger description. */
  description: z.string(),
  /** Full `SKILL.md` body. */
  content: z.string(),
  /** Absolute local import directory for on-demand auxiliary reads; `null` for hand-written skills. */
  sourceDir: z.string().nullable(),
  /** Relative auxiliary file paths (POSIX `/`), e.g. `references/guide.md`. */
  files: z.array(z.string()),
  enabled: z.boolean(),
  scope: SkillScopeSchema.default('all'),
  /** Empty = global for all projects; otherwise only the listed project ids. */
  projectIds: z.array(z.string()),
  /** Origin directory of the skill; external sources are always read-only. */
  origin: SkillOriginSchema.default('platform'),
  /** True for skills loaded from ~/.agents/skills or ~/.claude/skills. */
  readOnly: z.boolean().default(false),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type SkillRecord = z.infer<typeof SkillRecordSchema>;

/* ============================================================
   OPERATOR PATROL (Phase 1 doom-loop + Phase 2 referee)
   ============================================================ */

/** Classified anomaly surfaced by the operator patrol system. */
export const OperatorWarningKindSchema = z.enum([
  'consecutive_tool_failures',
  'tool_loop',
  'doom_loop',
  'long_running',
  'budget_exceeded',
]);
export type OperatorWarningKind = z.infer<typeof OperatorWarningKindSchema>;

/** Referee verdict for a warned Operator. */
export const PatrolRefereeActionSchema = z.enum(['CONTINUE', 'WARN_COMMANDER', 'ABORT_AND_REPORT']);
export type PatrolRefereeAction = z.infer<typeof PatrolRefereeActionSchema>;

/** A named anomaly report for one Operator session. */
export const OperatorWarningSchema = z.object({
  sessionId: z.string(),
  projectId: z.string(),
  kind: OperatorWarningKindSchema,
  detail: z.string(),
  action: PatrolRefereeActionSchema,
  elapsedMs: z.number(),
  toolCalls: z.number(),
  failedToolCalls: z.number(),
  updatedAt: z.string(),
});
export type OperatorWarning = z.infer<typeof OperatorWarningSchema>;

/** Project-level patrol configuration (persisted as JSON in settings). */
export const PatrolSettingsSchema = z.object({
  // Kept for backward compatibility with persisted rows; the referee is always on.
  refereeEnabled: z.boolean().default(true),
  /** Explicit referee harness/model selection; empty disables referee calls. */
  refereeHarnessId: z.string().default(''),
  refereeModelId: z.string().default(''),
  doomLoopWindow: z.number().int().min(4).max(30).default(12),
  doomLoopThreshold: z.number().int().min(2).max(15).default(4),
  /** `0` = unlimited tool calls per turn. */
  maxToolCallsPerTurn: z.number().int().min(0).max(500).default(100),
  /** `0` = unlimited turn duration. */
  maxTurnDurationMs: z.number().int().min(0).default(1_200_000),
});
export type PatrolSettings = z.infer<typeof PatrolSettingsSchema>;

/* ============================================================
   IM CHANNELS (Feishu long-connection bot, pluggable adapters)
   ============================================================ */

export const ChannelConnectionStateSchema = z.enum([
  'disabled',
  'disconnected',
  'connecting',
  'connected',
  'error',
]);
export type ChannelConnectionState = z.infer<typeof ChannelConnectionStateSchema>;

/** Voice transcription (ASR) backend for inbound Feishu audio messages. */
export const FeishuAsrProviderSchema = z.enum(['feishu', 'openai', 'off']);
export type FeishuAsrProvider = z.infer<typeof FeishuAsrProviderSchema>;

/** Persisted configuration for the Feishu IM channel (appSecret stays server-side). */
export const FeishuChannelConfigSchema = z.object({
  enabled: z.boolean().default(false),
  appId: z.string().default(''),
  appSecret: z.string().default(''),
  allowedOpenIds: z.array(z.string()).default([]),
  /** Owner's private-chat id, used for proactive pushes (async receipts, patrol alerts). */
  primaryChatId: z.string().nullable().default(null),
  notifyPatrolWarnings: z.boolean().default(true),
  asrProvider: FeishuAsrProviderSchema.default('feishu'),
  /** OpenAI-compatible `/v1/audio/transcriptions` base URL (e.g. `https://api.siliconflow.cn/v1`). */
  asrBaseUrl: z.string().default(''),
  /** Sensitive: persisted server-side only, never returned in plaintext. */
  asrApiKey: z.string().default(''),
  /** Model name (e.g. `FunAudioLLM/SenseVoiceSmall` or `whisper-1`). */
  asrModel: z.string().default(''),
});
export type FeishuChannelConfig = z.infer<typeof FeishuChannelConfigSchema>;

/** Public, masked status of the Feishu channel (safe to broadcast to the frontend). */
export const FeishuChannelPublicStatusSchema = z.object({
  channel: z.literal('feishu'),
  enabled: z.boolean(),
  appId: z.string(),
  hasAppSecret: z.boolean(),
  state: ChannelConnectionStateSchema,
  lastError: z.string().nullable(),
  connectedAt: z.string().nullable(),
  allowedOpenIds: z.array(z.string()),
  primaryChatId: z.string().nullable(),
  notifyPatrolWarnings: z.boolean(),
  pairingCode: z.string().nullable(),
  pairingCodeExpiresAt: z.string().nullable(),
  asrProvider: FeishuAsrProviderSchema.default('feishu'),
  asrBaseUrl: z.string().default(''),
  hasAsrApiKey: z.boolean().default(false),
  asrModel: z.string().default(''),
});
export type FeishuChannelPublicStatus = z.infer<typeof FeishuChannelPublicStatusSchema>;

/* ============================================================
   WEBSOCKET MESSAGES (Control Plane -> Frontend Clients)
   ============================================================ */

export const WsServerMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('session.queue'),
    sessionId: z.string(),
    queue: z.array(QueuedMessageItemSchema),
  }),
  z.object({
    type: z.literal('session.delta'),
    sessionId: z.string(),
    text: z.string(),
  }),
  z.object({
    type: z.literal('session.event'),
    sessionId: z.string(),
    event: SessionEventSchema,
  }),
  z.object({
    type: z.literal('session.updated'),
    session: SessionSchema,
  }),
  z.object({
    type: z.literal('session.diff'),
    sessionId: z.string(),
    branch: z.string(),
    diff: z.array(DiffFileSchema),
    /** Sub-repo the diff was computed for (multi-git workspaces); null = root repo. */
    repoId: z.string().nullable().optional(),
  }),
  z.object({
    type: z.literal('approval.created'),
    approval: ApprovalRecordSchema,
  }),
  z.object({
    type: z.literal('approval.resolved'),
    approval: ApprovalRecordSchema,
  }),
  z.object({
    type: z.literal('nodes.updated'),
    nodes: z.array(NodeInfoSchema),
  }),
  z.object({
    type: z.literal('projects.updated'),
    projects: z.array(ProjectSchema),
  }),
  z.object({
    type: z.literal('harnesses.updated'),
    harnesses: z.array(HarnessConfigSchema),
  }),
  z.object({
    type: z.literal('commander_config.updated'),
  }),
  z.object({
    type: z.literal('notification'),
    title: z.string(),
    body: z.string(),
    tag: z.string().optional(),
    sessionId: z.string().optional(),
  }),
  z.object({
    type: z.literal('browser.session'),
    session: BrowserSessionSchema,
  }),
  z.object({
    type: z.literal('skills.updated'),
    skills: z.array(SkillRecordSchema),
    /** Latest external-source scan info (toggles + per-directory skill counts). */
    externalSources: z.array(SkillExternalSourceInfoSchema).optional(),
  }),
  z.object({
    type: z.literal('operator.warning'),
    warning: OperatorWarningSchema,
  }),
  z.object({
    type: z.literal('operator.warning.cleared'),
    sessionId: z.string(),
  }),
  z.object({
    type: z.literal('channel.status'),
    feishu: FeishuChannelPublicStatusSchema,
  }),
  z.object({
    type: z.literal('settings.routingPolicy.updated'),
    policy: RoutingPolicySchema,
  }),
  z.object({
    type: z.literal('operator_pool.updated'),
    pool: OperatorPoolConfigSchema,
  }),
  z.object({
    type: z.literal('goal.updated'),
    projectId: z.string(),
    goal: GoalDetailSchema.nullable(),
  }),
  z.object({
    type: z.literal('goal.event'),
    projectId: z.string(),
    goalId: z.string(),
    event: GoalEventSchema,
  }),
  z.object({
    type: z.literal('goal.approval_required'),
    projectId: z.string(),
    goalId: z.string(),
    reason: z.string(),
    actions: z.array(z.string()),
  }),
  z.object({
    type: z.literal('settings.promptTemplates.updated'),
    templates: z.array(PromptTemplateEntrySchema),
  }),
  z
    .object({
      type: z.literal('commander_handover_status'),
      sessionId: z.string(),
      projectId: z.string().optional(),
      state: CommanderHandoverStateSchema,
      fromHarnessId: z.string().default(''),
      toHarnessId: z.string().default(''),
      reason: CommanderHandoverReasonSchema,
      startedAt: z.string(),
      durationMs: z.number().nonnegative().optional(),
      usedFallback: z.boolean().optional(),
      degraded: z.boolean().optional(),
      error: z.string().optional(),
      event: CommanderHandoverStatusEventSchema.optional(),
      status: CommanderHandoverStatusEventSchema.optional(),
    })
    .passthrough(),
  z
    .object({
      type: z.literal('commander_failover_status'),
      sessionId: z.string(),
      projectId: z.string().optional(),
      stickyActive: z.boolean(),
      primaryHarnessId: z.string().optional(),
      activeHarnessId: z.string().optional(),
      primaryRecovered: z.boolean(),
      lastFailoverReason: z.string().optional(),
      updatedAt: z.string(),
      event: CommanderFailoverStatusEventSchema.optional(),
      status: CommanderFailoverStatusEventSchema.optional(),
    })
    .passthrough(),
]);
export type WsServerMessage = z.infer<typeof WsServerMessageSchema>;

export * from './credentials.js';
export * from './usage.js';
export * from './goal.js';
export * from './prompt-template.js';
export * from './wsl-containers.js';
