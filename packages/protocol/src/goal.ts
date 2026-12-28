import { z } from 'zod';

/* ============================================================
   GOAL MODE
   Long-running, multi-phase objectives driven by the Commander
   with guardrails, criteria, todos and handover snapshots.
   ============================================================ */

export const GoalStatusSchema = z.enum([
  'draft',
  'running',
  'paused',
  'waiting_human',
  'ready_to_merge',
  'merged',
  'aborted',
  'failed',
]);
export type GoalStatus = z.infer<typeof GoalStatusSchema>;

export const GoalMergePolicySchema = z.enum([
  'verify_then_human_merge',
  'manual_branch_only',
]);
export type GoalMergePolicy = z.infer<typeof GoalMergePolicySchema>;

export const GoalPhaseStatusSchema = z.enum([
  'pending',
  'running',
  'waiting_gate',
  'done',
  'skipped',
]);
export type GoalPhaseStatus = z.infer<typeof GoalPhaseStatusSchema>;

export const GoalGateTypeSchema = z.enum(['auto', 'manual']);
export type GoalGateType = z.infer<typeof GoalGateTypeSchema>;

export const GoalTodoStatusSchema = z.enum([
  'pending',
  'in_progress',
  'blocked',
  'done',
  'skipped',
]);
export type GoalTodoStatus = z.infer<typeof GoalTodoStatusSchema>;

export const GoalTodoCreatorSchema = z.enum(['user', 'runner']);
export type GoalTodoCreator = z.infer<typeof GoalTodoCreatorSchema>;

/**
 * How a criterion is verified.
 * - `command`: legacy hard gate, a shell command is executed and its exit code decides.
 * - `artifact`: legacy, an artifact path is inspected.
 * - `manual`: legacy, a human confirms.
 * - `agent`: the Agent picks its own verification approach and self-judges the outcome
 *   (free-form natural-language criteria, no mandatory command gate).
 */
/**
 * Multimodal reference / evidence artifacts attached to a Goal or a criterion
 * (images, HTML prototypes, documents, ...).
 *
 * - `references` on a Goal: baseline reference material the Runner/Operators
 *   must look at while planning and implementing.
 * - `evidenceArtifacts` on a criterion: the proof produced when verifying it.
 */
export const GoalArtifactKindSchema = z.enum(['image', 'html', 'document', 'other']);
export type GoalArtifactKind = z.infer<typeof GoalArtifactKindSchema>;

export const GoalArtifactRefSchema = z.object({
  id: z.string().min(1),
  kind: GoalArtifactKindSchema,
  /** Relative path within project/worktree, or absolute path within allowed uploads/goal data dir. */
  path: z.string().min(1),
  title: z.string().optional(),
  /** Purpose / scope / explicit exclusions (e.g., "目标首页原型，排除分析与推演三项"). */
  note: z.string().optional(),
});
export type GoalArtifactRef = z.infer<typeof GoalArtifactRefSchema>;

/**
 * Input form of an artifact reference: `id` is optional (the store assigns a
 * stable default when omitted) and `kind` may be omitted (inferred from the
 * file suffix by the store).
 */
export const GoalArtifactRefInputSchema = z.object({
  id: z.string().min(1).optional(),
  kind: GoalArtifactKindSchema.optional(),
  path: z.string().min(1),
  title: z.string().optional(),
  note: z.string().optional(),
});
export type GoalArtifactRefInput = z.infer<typeof GoalArtifactRefInputSchema>;

export const GoalCriterionKindSchema = z.enum(['command', 'artifact', 'manual', 'agent']);
export type GoalCriterionKind = z.infer<typeof GoalCriterionKindSchema>;

export const GoalCriterionStatusSchema = z.enum(['pending', 'passed', 'failed']);
export type GoalCriterionStatus = z.infer<typeof GoalCriterionStatusSchema>;

export const GoalEventKindSchema = z.enum([
  'created',
  'started',
  'phase_changed',
  'todo_updated',
  'criterion_verified',
  'handover',
  'paused',
  'resumed',
  'escalated',
  'merged',
  'aborted',
  'patrol_healed',
  'patrol_escalated',
  /** Commander extended the duration guardrail so a long-running Goal keeps going. */
  'guardrail_extended',
  /** Commander took over a Goal directly instead of letting the Runner continue. */
  'commander_takeover',
]);
export type GoalEventKind = z.infer<typeof GoalEventKindSchema>;

/* ---------------- GOAL PATROL (巡查官) ---------------- */

/**
 * Anomaly classes the patrol heartbeat / error hooks detect on a long-running
 * Goal. They drive the heal-or-escalate decision tree.
 */
export const GoalAnomalyKindSchema = z.enum([
  'runner_stalled',
  'runner_error',
  'runner_start_failed',
  'consecutive_failures',
  'merge_failed',
  'criterion_stuck',
  'guardrail_exceeded',
]);
export type GoalAnomalyKind = z.infer<typeof GoalAnomalyKindSchema>;

/**
 * Control-plane-only verdicts: the patrol never edits code or plans, it only
 * nudges / retries / rotates the Runner or wakes the main Commander.
 */
export const GoalPatrolActionSchema = z.enum([
  'IGNORE',
  'NUDGE_RUNNER',
  'RETRY_RUNNER',
  'ROTATE_RUNNER',
  'ESCALATE_COMMANDER',
]);
export type GoalPatrolAction = z.infer<typeof GoalPatrolActionSchema>;

export const GoalPatrolVerdictSchema = z.object({
  action: GoalPatrolActionSchema,
  reason: z.string(),
});
export type GoalPatrolVerdict = z.infer<typeof GoalPatrolVerdictSchema>;

/* ---------------- DURATION CONTRACT ---------------- */

/**
 * Duration guardrail contract for long-running Goals.
 *
 * New Goals default to 720 minutes (12h) and every explicit duration is
 * clamped up to the same floor, so a Goal is never cut short by a short
 * default. The Zod schema below intentionally keeps a lower `.min(5)` bound:
 * rows persisted by older builds (e.g. `240`) must still deserialize instead
 * of throwing during a store read — clamping happens through
 * `normalizeGoalDurationMinutes`, not through schema rejection.
 */
export const MIN_GOAL_DURATION_MINUTES = 720;
export const DEFAULT_GOAL_DURATION_MINUTES = 720;
/** Minutes added by one `extend_duration` control action when the caller omits `extraMinutes`. */
export const DEFAULT_GOAL_EXTEND_MINUTES = 360;

/**
 * Clamp a raw duration into the supported range.
 *
 * `undefined` / `null` / non-finite input (missing column, `NaN`, `Infinity`)
 * falls back to `DEFAULT_GOAL_DURATION_MINUTES`; anything else is truncated
 * toward zero and raised to `MIN_GOAL_DURATION_MINUTES`.
 */
export function normalizeGoalDurationMinutes(raw?: number | null): number {
  if (raw === undefined || raw === null || typeof raw !== 'number' || !Number.isFinite(raw)) {
    return DEFAULT_GOAL_DURATION_MINUTES;
  }
  return Math.max(MIN_GOAL_DURATION_MINUTES, Math.trunc(raw));
}

/* ---------------- ENTITIES ---------------- */

export const GoalGuardrailsSchema = z.object({
  maxConcurrentOperators: z.number().int().min(1).max(6).default(2),
  maxDispatches: z.number().int().min(1).default(30),
  /** Lower bound stays at 5 so legacy persisted rows (e.g. 240) still parse. */
  maxDurationMinutes: z.number().int().min(5).default(DEFAULT_GOAL_DURATION_MINUTES),
  consecutiveFailureLimit: z.number().int().min(1).max(10).default(3),
  maxCostUsd: z.number().nonnegative().nullable().optional(),
});
export type GoalGuardrails = z.infer<typeof GoalGuardrailsSchema>;

export const DEFAULT_GOAL_GUARDRAILS: GoalGuardrails = {
  maxConcurrentOperators: 2,
  maxDispatches: 30,
  maxDurationMinutes: DEFAULT_GOAL_DURATION_MINUTES,
  consecutiveFailureLimit: 3,
  maxCostUsd: null,
};

export const GoalBaselineCheckSchema = z.object({
  criterionId: z.string().optional(),
  title: z.string(),
  command: z.string(),
  exitCode: z.number().int(),
  passed: z.boolean(),
  outputExcerpt: z.string().optional(),
});
export type GoalBaselineCheck = z.infer<typeof GoalBaselineCheckSchema>;

export const GoalBaselineSchema = z.object({
  capturedAt: z.string(),
  baseBranch: z.string(),
  commitSha: z.string(),
  checks: z.array(GoalBaselineCheckSchema).default([]),
});
export type GoalBaseline = z.infer<typeof GoalBaselineSchema>;

export const GoalUsageSummarySchema = z.object({
  totalInputTokens: z.number().int().nonnegative().default(0),
  totalOutputTokens: z.number().int().nonnegative().default(0),
  totalCacheReadTokens: z.number().int().nonnegative().default(0),
  totalCostUsd: z.number().nonnegative().nullable().default(null),
  dispatchCount: z.number().int().nonnegative().default(0),
  runnerSessionCount: z.number().int().nonnegative().default(0),
  operatorSessionCount: z.number().int().nonnegative().default(0),
});
export type GoalUsageSummary = z.infer<typeof GoalUsageSummarySchema>;

export const GoalPhaseSchema = z.object({
  id: z.string(),
  goalId: z.string(),
  seq: z.number().int().nonnegative(),
  title: z.string(),
  objective: z.string().default(''),
  status: GoalPhaseStatusSchema.default('pending'),
  gateType: GoalGateTypeSchema.default('auto'),
  summary: z.string().optional(),
  startedAt: z.string().optional(),
  completedAt: z.string().optional(),
});
export type GoalPhase = z.infer<typeof GoalPhaseSchema>;

export const GoalTodoSchema = z.object({
  id: z.string(),
  goalId: z.string(),
  phaseId: z.string().optional(),
  seq: z.number().int().nonnegative(),
  title: z.string(),
  detail: z.string().optional(),
  status: GoalTodoStatusSchema.default('pending'),
  operatorSessionId: z.string().optional(),
  resultSummary: z.string().optional(),
  createdBy: GoalTodoCreatorSchema,
  updatedAt: z.string(),
});
export type GoalTodo = z.infer<typeof GoalTodoSchema>;

export const GoalCriterionSchema = z.object({
  id: z.string(),
  goalId: z.string(),
  phaseId: z.string().nullable().optional(),
  seq: z.number().int().nonnegative(),
  title: z.string(),
  /** Defaults to `'agent'` so Agent-written natural-language criteria need no command. */
  kind: GoalCriterionKindSchema.default('agent'),
  command: z.string().optional(),
  required: z.boolean().default(true),
  /** Agent/human-reported result; `'agent'` criteria are self-judged. */
  status: GoalCriterionStatusSchema.default('pending'),
  /** Free-form acceptance rationale written by whoever verified the criterion. */
  summary: z.string().optional(),
  /** Legacy single evidence path; kept in sync with the first `evidenceArtifacts` entry. */
  evidencePath: z.string().optional(),
  /** Ids of Goal-level `references` this criterion is judged against. */
  referenceIds: z.array(z.string()).default([]),
  /** Evidence artifacts produced when verifying this criterion. */
  evidenceArtifacts: z.array(GoalArtifactRefSchema).default([]),
  lastOutputExcerpt: z.string().optional(),
  verifiedAt: z.string().optional(),
});
export type GoalCriterion = z.infer<typeof GoalCriterionSchema>;

export const GoalEventSchema = z.object({
  id: z.string(),
  goalId: z.string(),
  seq: z.number().int().positive(),
  kind: GoalEventKindSchema,
  actor: z.string(),
  summary: z.string(),
  payload: z.record(z.unknown()).optional(),
  createdAt: z.string(),
});
export type GoalEvent = z.infer<typeof GoalEventSchema>;

export const GoalSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  title: z.string(),
  status: GoalStatusSchema,
  objective: z.string(),
  nonGoals: z.array(z.string()).default([]),
  assumptions: z.array(z.string()).default([]),
  planMd: z.string().default(''),
  baseBranch: z.string(),
  /** Sub-repo of a multi-git workspace this goal targets (V1: single sub-repo binding); null = root repo. */
  baseRepoId: z.string().nullable().optional(),
  integrationBranch: z.string(),
  integrationWorktreePath: z.string().nullable().optional(),
  runnerSessionId: z.string().nullable().optional(),
  runnerHarnessId: z.string().nullable().optional(),
  runnerModelId: z.string().nullable().optional(),
  guardrails: GoalGuardrailsSchema.default(DEFAULT_GOAL_GUARDRAILS),
  mergePolicy: GoalMergePolicySchema,
  baseline: GoalBaselineSchema.nullable().optional(),
  /** Multimodal baseline reference artifacts (images / HTML prototypes / docs). */
  references: z.array(GoalArtifactRefSchema).default([]),
  pauseReason: z.string().nullable().optional(),
  /**
   * Active (wall-clock while running) milliseconds already banked by previous
   * running segments. Paused / waiting_human / hibernating time is never
   * counted, so the duration guardrail reflects real work only.
   */
  activeElapsedMs: z.number().int().min(0).default(0),
  /** ISO timestamp of the current running segment; null whenever not running. */
  activeStartedAt: z.string().nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
  completedAt: z.string().nullable().optional(),
});
export type Goal = z.infer<typeof GoalSchema>;

/**
 * Active elapsed time of a Goal in milliseconds, excluding every non-running
 * period (paused, waiting for a human, hibernating, terminal states).
 *
 * `activeElapsedMs` is the banked total of all closed running segments; the
 * open segment is derived from `activeStartedAt` and only counts while the
 * Goal is `running`. Any other status — or an unparseable / future
 * `activeStartedAt` — returns the banked base unchanged, so a clock skew or a
 * corrupt timestamp can never inflate the guardrail clock.
 */
export function computeGoalActiveElapsedMs(
  goal: {
    status: GoalStatus;
    activeElapsedMs?: number | null;
    activeStartedAt?: string | null;
  },
  nowMs: number = Date.now(),
): number {
  const base = Math.max(0, Math.trunc(goal.activeElapsedMs ?? 0));
  if (goal.status !== 'running') return base;
  if (typeof goal.activeStartedAt !== 'string' || goal.activeStartedAt.length === 0) return base;
  const startMs = Date.parse(goal.activeStartedAt);
  if (!Number.isFinite(startMs)) return base;
  if (!Number.isFinite(nowMs) || nowMs <= startMs) return base;
  return base + (nowMs - startMs);
}

export const GoalDetailSchema = GoalSchema.extend({
  phases: z.array(GoalPhaseSchema),
  todos: z.array(GoalTodoSchema),
  criteria: z.array(GoalCriterionSchema),
  usageSummary: GoalUsageSummarySchema,
  /** Live status of the Goal Runner session (null when no runner is bound). */
  runnerStatus: z.string().nullable().optional(),
  /** Last error message of the Goal Runner session, surfaced when it failed. */
  runnerError: z.string().nullable().optional(),
});
export type GoalDetail = z.infer<typeof GoalDetailSchema>;

/* ---------------- INPUTS & INTERACTIONS ---------------- */

export const GoalPhaseDraftSchema = z.object({
  id: z.string().optional(),
  title: z.string(),
  objective: z.string().default(''),
  gateType: GoalGateTypeSchema.default('auto'),
});
export type GoalPhaseDraft = z.infer<typeof GoalPhaseDraftSchema>;

export const GoalCriterionDraftSchema = z.object({
  id: z.string().optional(),
  phaseId: z.string().nullable().optional(),
  phaseSeq: z.number().int().positive().nullable().optional(),
  title: z.string(),
  /** Omitted => `'agent'` (Agent self-judged, free-form acceptance criteria). */
  kind: GoalCriterionKindSchema.default('agent'),
  command: z.string().optional(),
  required: z.boolean().default(true),
  /** Ids of Goal-level `references` this criterion is judged against. */
  referenceIds: z.array(z.string()).optional(),
});
export type GoalCriterionDraft = z.infer<typeof GoalCriterionDraftSchema>;

export const CreateGoalInputSchema = z.object({
  title: z.string().min(1),
  objective: z.string(),
  nonGoals: z.array(z.string()).default([]),
  assumptions: z.array(z.string()).default([]),
  planMd: z.string().default(''),
  phases: z.array(GoalPhaseDraftSchema).default([]),
  criteria: z.array(GoalCriterionDraftSchema).default([]),
  baseBranch: z.string().optional(),
  baseRepoId: z.string().nullable().optional(),
  runnerHarnessId: z.string().nullable().optional(),
  runnerModelId: z.string().nullable().optional(),
  guardrails: GoalGuardrailsSchema.optional(),
  mergePolicy: GoalMergePolicySchema.optional(),
  references: z.array(GoalArtifactRefInputSchema).optional(),
});
export type CreateGoalInput = z.infer<typeof CreateGoalInputSchema>;

export const UpdateGoalInputSchema = z.object({
  title: z.string().min(1).optional(),
  objective: z.string().optional(),
  nonGoals: z.array(z.string()).optional(),
  assumptions: z.array(z.string()).optional(),
  planMd: z.string().optional(),
  baseBranch: z.string().optional(),
  baseRepoId: z.string().nullable().optional(),
  runnerHarnessId: z.string().nullable().optional(),
  runnerModelId: z.string().nullable().optional(),
  guardrails: GoalGuardrailsSchema.optional(),
  mergePolicy: GoalMergePolicySchema.optional(),
  pauseReason: z.string().nullable().optional(),
  references: z.array(GoalArtifactRefInputSchema).optional(),
});
export type UpdateGoalInput = z.infer<typeof UpdateGoalInputSchema>;

export const GoalDraftBlueprintSchema = z.object({
  title: z.string(),
  objective: z.string(),
  nonGoals: z.array(z.string()).default([]),
  assumptions: z.array(z.string()).default([]),
  planMd: z.string(),
  phases: z.array(GoalPhaseDraftSchema).default([]),
  criteria: z.array(GoalCriterionDraftSchema).default([]),
  references: z.array(GoalArtifactRefInputSchema).optional(),
});
export type GoalDraftBlueprint = z.infer<typeof GoalDraftBlueprintSchema>;

export const GoalHandoverPhaseSummarySchema = z.object({
  phaseId: z.string(),
  title: z.string(),
  status: GoalPhaseStatusSchema,
  summary: z.string().optional(),
});
export type GoalHandoverPhaseSummary = z.infer<typeof GoalHandoverPhaseSummarySchema>;

export const GoalHandoverSnapshotSchema = z.object({
  goalId: z.string(),
  goalTitle: z.string(),
  status: GoalStatusSchema,
  objective: z.string(),
  planMd: z.string(),
  currentPhaseId: z.string().nullable().optional(),
  phaseSummaries: z.array(GoalHandoverPhaseSummarySchema).default([]),
  openTodos: z.array(GoalTodoSchema).default([]),
  criteria: z.array(GoalCriterionSchema).default([]),
  /** Short tactical summary (≤ 600 chars) for lossless context rebuild. */
  tacticalSummary: z.string().max(600),
  generatedAt: z.string(),
});
export type GoalHandoverSnapshot = z.infer<typeof GoalHandoverSnapshotSchema>;

/** Response of the goal plan endpoint: markdown plan plus its standalone file path. */
export const GoalPlanResponseSchema = z.object({
  goalId: z.string(),
  planMd: z.string(),
  planPath: z.string().nullable().optional(),
});
export type GoalPlanResponse = z.infer<typeof GoalPlanResponseSchema>;

/** Runner-authored Markdown report write input (free-form, non-empty). */
export const WriteGoalReportInputSchema = z.object({
  content: z.string().min(1),
});
export type WriteGoalReportInput = z.infer<typeof WriteGoalReportInputSchema>;

export const GoalControlActionSchema = z.enum([
  'pause',
  'resume',
  'abort',
  'approve_gate',
  'merge',
  /** Commander extends the duration guardrail at any time (no restart needed). */
  'extend_duration',
  /** Commander takes over the Goal and drives it directly. */
  'takeover',
]);
export type GoalControlAction = z.infer<typeof GoalControlActionSchema>;

/**
 * Control request payload shared by the HTTP route and the Goal service.
 *
 * `extraMinutes` / `maxDurationMinutes` / `wakeup` only apply to
 * `extend_duration` and `takeover`; they stay optional so existing callers
 * (`pause` / `resume` / `abort` / `approve_gate` / `merge`) keep working
 * unchanged.
 */
export const GoalControlRequestSchema = z.object({
  action: GoalControlActionSchema,
  note: z.string().optional(),
  phaseId: z.string().optional(),
  /** Minutes to add to the current duration guardrail (defaults to `DEFAULT_GOAL_EXTEND_MINUTES`). */
  extraMinutes: z.number().int().min(1).max(10080).optional(),
  /** Absolute new duration guardrail; must respect the 720-minute floor. */
  maxDurationMinutes: z.number().int().min(MIN_GOAL_DURATION_MINUTES).max(43200).optional(),
  /** Whether taking over should also wake a hibernating / paused Goal. */
  wakeup: z.boolean().optional(),
});
export type GoalControlRequest = z.infer<typeof GoalControlRequestSchema>;

/* ---------------- HELPERS ---------------- */

export const ACTIVE_GOAL_STATUSES = [
  'draft',
  'running',
  'paused',
  'waiting_human',
  'ready_to_merge',
] as const;

export function isActiveGoalStatus(status: string): boolean {
  return (ACTIVE_GOAL_STATUSES as readonly string[]).includes(status);
}
