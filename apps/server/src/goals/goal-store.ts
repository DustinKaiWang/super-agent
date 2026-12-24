import type { DatabaseSync } from 'node:sqlite';
import {
  CreateGoalInputSchema,
  DEFAULT_GOAL_GUARDRAILS,
  computeGoalActiveElapsedMs,
  GoalArtifactRefInputSchema,
  GoalBaselineSchema,
  GoalGuardrailsSchema,
  type CreateGoalInput,
  type Goal,
  type GoalArtifactKind,
  type GoalArtifactRef,
  type GoalArtifactRefInput,
  type GoalBaseline,
  type GoalCriterion,
  type GoalCriterionDraft,
  type GoalCriterionStatus,
  type GoalDetail,
  type GoalEvent,
  type GoalEventKind,
  type GoalGateType,
  type GoalGuardrails,
  type GoalMergePolicy,
  type GoalPhase,
  type GoalPhaseDraft,
  type GoalPhaseStatus,
  type GoalStatus,
  type GoalTodo,
  type GoalTodoStatus,
  type GoalUsageSummary,
} from '@super-agent/protocol';
import { initGoalSchema } from './goal-schema.js';

const ACTIVE_STATUSES = [
  'draft',
  'running',
  'paused',
  'waiting_human',
  'ready_to_merge',
] as const;
const ACTIVE_STATUS_SQL = ACTIVE_STATUSES.map((s) => `'${s}'`).join(', ');

/** Upper bound for the surfaced Goal Runner error excerpt (keeps WS payloads small). */
const RUNNER_ERROR_MAX_CHARS = 400;

function nowIso(): string {
  return new Date().toISOString();
}

function makeId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function parseStringArray(raw: unknown): string[] {
  if (raw === undefined || raw === null || raw === '') return [];
  try {
    const parsed = JSON.parse(String(raw));
    return Array.isArray(parsed) ? parsed.map((x) => String(x)).filter(Boolean) : [];
  } catch {
    return [];
  }
}

function parseGuardrails(raw: unknown): GoalGuardrails {
  if (raw === undefined || raw === null || raw === '') return { ...DEFAULT_GOAL_GUARDRAILS };
  try {
    const parsed = GoalGuardrailsSchema.safeParse(JSON.parse(String(raw)));
    return parsed.success ? parsed.data : { ...DEFAULT_GOAL_GUARDRAILS };
  } catch {
    return { ...DEFAULT_GOAL_GUARDRAILS };
  }
}

function parseBaseline(raw: unknown): GoalBaseline | null {
  if (raw === undefined || raw === null || raw === '') return null;
  try {
    const parsed = GoalBaselineSchema.safeParse(JSON.parse(String(raw)));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * Infer an artifact `kind` from a file suffix. Unknown suffixes fall back to
 * `'other'` so hostile/odd paths never fail ingestion.
 */
function inferArtifactKind(artifactPath: string): GoalArtifactKind {
  const clean = artifactPath.split('?')[0].trim().toLowerCase();
  const suffix = clean.includes('.') ? clean.slice(clean.lastIndexOf('.') + 1) : '';
  switch (suffix) {
    case 'png':
    case 'jpg':
    case 'jpeg':
    case 'webp':
    case 'gif':
    case 'svg':
      return 'image';
    case 'html':
    case 'htm':
      return 'html';
    case 'md':
    case 'pdf':
    case 'txt':
    case 'docx':
      return 'document';
    default:
      return 'other';
  }
}

/**
 * Normalize raw artifact references (input form or already-persisted JSON):
 * drops malformed entries, fills a stable default `id` and infers `kind` from
 * the file suffix when the caller omitted it.
 */
function normalizeArtifactRefs(raw: unknown): GoalArtifactRef[] {
  const list = Array.isArray(raw) ? raw : [];
  const out: GoalArtifactRef[] = [];
  for (const item of list) {
    const parsed = GoalArtifactRefInputSchema.safeParse(item);
    if (!parsed.success) continue;
    const input = parsed.data;
    const artifactPath = input.path.trim();
    if (!artifactPath) continue;
    out.push({
      id: input.id?.trim() || makeId('art'),
      kind: input.kind ?? inferArtifactKind(artifactPath),
      path: artifactPath,
      ...(input.title !== undefined && input.title !== null ? { title: input.title } : {}),
      ...(input.note !== undefined && input.note !== null ? { note: input.note } : {}),
    });
  }
  return out;
}

/** Safely parse a persisted `*_json` artifact column; empty/malformed => `[]`. */
function parseArtifactRefs(raw: unknown): GoalArtifactRef[] {
  if (raw === undefined || raw === null || raw === '') return [];
  try {
    return normalizeArtifactRefs(JSON.parse(String(raw)));
  } catch {
    return [];
  }
}

/**
 * Resolve the phase a criterion belongs to.
 * Explicit `phaseId` wins; otherwise `phaseSeq` (1-based ordinal, matching the
 * `P1/P2/...` display numbering) maps to the phase whose stored seq is
 * `phaseSeq - 1`. Unresolvable references degrade to `null` (overall gate).
 */
function resolveCriterionPhaseId(
  criterion: GoalCriterionDraft,
  phases: Array<{ id: string; seq: number }>,
): string | null {
  const explicit = criterion.phaseId?.trim();
  if (explicit) return explicit;
  if (criterion.phaseSeq === null || criterion.phaseSeq === undefined) return null;
  const ordinal = phases.find((phase) => phase.seq === criterion.phaseSeq! - 1);
  if (ordinal) return ordinal.id;
  const literal = phases.find((phase) => phase.seq === criterion.phaseSeq);
  return literal ? literal.id : null;
}

function nonNegativeMs(raw: unknown): number {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.trunc(value);
}

function mapGoalRow(r: Record<string, unknown>): Goal {
  return {
    id: String(r.id),
    projectId: String(r.project_id),
    title: String(r.title),
    status: String(r.status) as GoalStatus,
    objective: String(r.objective ?? ''),
    nonGoals: parseStringArray(r.non_goals_json),
    assumptions: parseStringArray(r.assumptions_json),
    planMd: String(r.plan_md ?? ''),
    baseBranch: String(r.base_branch ?? 'main'),
    baseRepoId: r.base_repo_id ? String(r.base_repo_id) : null,
    integrationBranch: String(r.integration_branch ?? ''),
    integrationWorktreePath: r.integration_worktree_path
      ? String(r.integration_worktree_path)
      : null,
    runnerSessionId: r.runner_session_id ? String(r.runner_session_id) : null,
    runnerHarnessId: r.runner_harness_id ? String(r.runner_harness_id) : null,
    runnerModelId: r.runner_model_id ? String(r.runner_model_id) : null,
    guardrails: parseGuardrails(r.guardrails_json),
    references: parseArtifactRefs(r.references_json),
    mergePolicy: (r.merge_policy === 'manual_branch_only'
      ? 'manual_branch_only'
      : 'verify_then_human_merge') as GoalMergePolicy,
    baseline: parseBaseline(r.baseline_json),
    pauseReason: r.pause_reason ? String(r.pause_reason) : null,
    // Legacy rows / databases without the active-time columns degrade to
    // "nothing banked, no open segment" instead of throwing.
    activeElapsedMs: nonNegativeMs(r.active_elapsed_ms),
    activeStartedAt: r.active_started_at ? String(r.active_started_at) : null,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
    completedAt: r.completed_at ? String(r.completed_at) : null,
  };
}

function mapPhaseRow(r: Record<string, unknown>): GoalPhase {
  return {
    id: String(r.id),
    goalId: String(r.goal_id),
    seq: Number(r.seq ?? 0),
    title: String(r.title),
    objective: String(r.objective ?? ''),
    status: String(r.status) as GoalPhaseStatus,
    gateType: (r.gate_type === 'manual' ? 'manual' : 'auto') as GoalGateType,
    ...(r.summary !== null && r.summary !== undefined ? { summary: String(r.summary) } : {}),
    ...(r.started_at ? { startedAt: String(r.started_at) } : {}),
    ...(r.completed_at ? { completedAt: String(r.completed_at) } : {}),
  };
}

function mapTodoRow(r: Record<string, unknown>): GoalTodo {
  return {
    id: String(r.id),
    goalId: String(r.goal_id),
    ...(r.phase_id ? { phaseId: String(r.phase_id) } : {}),
    seq: Number(r.seq ?? 0),
    title: String(r.title),
    ...(r.detail !== null && r.detail !== undefined ? { detail: String(r.detail) } : {}),
    status: String(r.status) as GoalTodoStatus,
    ...(r.operator_session_id ? { operatorSessionId: String(r.operator_session_id) } : {}),
    ...(r.result_summary !== null && r.result_summary !== undefined
      ? { resultSummary: String(r.result_summary) }
      : {}),
    createdBy: r.created_by === 'user' ? 'user' : 'runner',
    updatedAt: String(r.updated_at),
  };
}

/** `summary` is authoritative; legacy rows only carry `last_output_excerpt`. */
function criterionSummary(r: Record<string, unknown>): string {
  const fromSummary = r.summary !== null && r.summary !== undefined ? String(r.summary) : '';
  if (fromSummary.trim()) return fromSummary;
  const fromExcerpt =
    r.last_output_excerpt !== null && r.last_output_excerpt !== undefined
      ? String(r.last_output_excerpt)
      : '';
  return fromExcerpt.trim() ? fromExcerpt : '';
}

function mapCriterionRow(r: Record<string, unknown>): GoalCriterion {
  return {
    id: String(r.id),
    goalId: String(r.goal_id),
    phaseId: r.phase_id !== null && r.phase_id !== undefined ? String(r.phase_id) : null,
    seq: Number(r.seq ?? 0),
    title: String(r.title),
    kind: String(r.kind) as GoalCriterion['kind'],
    ...(r.command !== null && r.command !== undefined ? { command: String(r.command) } : {}),
    required: Boolean(r.required),
    status: String(r.status) as GoalCriterionStatus,
    ...(criterionSummary(r) ? { summary: criterionSummary(r) } : {}),
    ...(r.evidence_path ? { evidencePath: String(r.evidence_path) } : {}),
    referenceIds: parseStringArray(r.reference_ids_json),
    evidenceArtifacts: parseArtifactRefs(r.evidence_artifacts_json),
    ...(r.last_output_excerpt !== null && r.last_output_excerpt !== undefined
      ? { lastOutputExcerpt: String(r.last_output_excerpt) }
      : {}),
    ...(r.verified_at ? { verifiedAt: String(r.verified_at) } : {}),
  };
}

function mapEventRow(r: Record<string, unknown>): GoalEvent {
  let payload: Record<string, unknown> | undefined;
  if (r.payload_json !== null && r.payload_json !== undefined && String(r.payload_json) !== '') {
    try {
      const parsed = JSON.parse(String(r.payload_json));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>;
      }
    } catch {
      payload = undefined;
    }
  }
  return {
    id: String(r.id),
    goalId: String(r.goal_id),
    seq: Number(r.seq),
    kind: String(r.kind) as GoalEventKind,
    actor: String(r.actor),
    summary: String(r.summary),
    ...(payload !== undefined ? { payload } : {}),
    createdAt: String(r.created_at),
  };
}

export interface GoalListOptions {
  status?: GoalStatus | GoalStatus[];
  limit?: number;
}

/**
 * Accepted input for `createGoal`: a full parsed `CreateGoalInput` or a
 * minimal `{ title, objective }` draft. Schema defaults are applied inside
 * `createGoal` via `CreateGoalInputSchema.parse`.
 */
export type GoalCreateInput = Pick<CreateGoalInput, 'title' | 'objective'> &
  Partial<Omit<CreateGoalInput, 'title' | 'objective'>>;

export interface GoalUpdatePatch {
  title?: string;
  objective?: string;
  nonGoals?: string[];
  assumptions?: string[];
  planMd?: string;
  status?: GoalStatus;
  baseBranch?: string;
  baseRepoId?: string | null;
  integrationBranch?: string;
  integrationWorktreePath?: string | null;
  runnerSessionId?: string | null;
  runnerHarnessId?: string | null;
  runnerModelId?: string | null;
  guardrails?: GoalGuardrails;
  mergePolicy?: GoalMergePolicy;
  baseline?: GoalBaseline | null;
  references?: GoalArtifactRefInput[];
  pauseReason?: string | null;
  /** Banked active (running-only) milliseconds; omit to keep the persisted value. */
  activeElapsedMs?: number;
  /** ISO start of the open running segment; `null` whenever the Goal is not running. */
  activeStartedAt?: string | null;
  completedAt?: string | null;
}

export interface GoalEventInput {
  kind: GoalEventKind;
  actor: string;
  summary: string;
  payload?: Record<string, unknown>;
}

export interface RunnerTodoInput {
  id?: string;
  phaseId?: string | null;
  seq?: number;
  title: string;
  detail?: string | null;
  status?: GoalTodoStatus;
  operatorSessionId?: string | null;
  resultSummary?: string | null;
}

export interface PhaseStatusPatch {
  status?: GoalPhaseStatus;
  title?: string;
  objective?: string;
  gateType?: GoalGateType;
  seq?: number;
  summary?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
}

export interface CriterionResultInput {
  status: GoalCriterionStatus;
  /** Free-form acceptance rationale; mirrored into `last_output_excerpt` for legacy readers. */
  summary?: string | null;
  evidencePath?: string | null;
  /** Evidence artifacts (screenshots, HTML snapshots, reports) proving the result. */
  evidenceArtifacts?: GoalArtifactRefInput[];
  lastOutputExcerpt?: string | null;
}

export interface RequiredCriteriaCheck {
  ok: boolean;
  unpassed: GoalCriterion[];
}

/**
 * SQLite-backed Goal ledger store.
 *
 * Privilege separation (anti-cheat boundary):
 * - Control-plane / user methods: `createGoal`, `updateGoal`, `replaceUserCriteria`
 * - Runner-scoped methods: `upsertTodoByRunner`, `updatePhaseStatus`,
 *   `recordCriterionResult` (can only record verification status/evidence — it
 *   can never alter `title`/`command`/`required` or delete criteria)
 * - `checkRequiredCriteriaPassed` is the hard gate for `goal_complete`.
 */
export class GoalStore {
  private readonly db: DatabaseSync;

  constructor(rawDb: DatabaseSync) {
    this.db = rawDb;
    initGoalSchema(rawDb);
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback failure
      }
      throw err;
    }
  }

  /* ==================== GOALS ==================== */

  createGoal(
    projectId: string,
    input: GoalCreateInput,
    extra: { integrationBranch: string; baseBranch: string; baseRepoId?: string | null },
  ): GoalDetail {
    const parsed = CreateGoalInputSchema.parse(input);
    return this.transaction(() => {
      const id = makeId('goal');
      const ts = nowIso();
      const guardrails = parsed.guardrails ?? { ...DEFAULT_GOAL_GUARDRAILS };
      const mergePolicy = parsed.mergePolicy ?? 'verify_then_human_merge';
      const baseBranch = extra.baseBranch || parsed.baseBranch || 'main';
      const baseRepoId =
        (extra.baseRepoId !== undefined ? extra.baseRepoId : parsed.baseRepoId)?.trim() || null;
      const integrationBranch = extra.integrationBranch;

      this.db
        .prepare(
          `INSERT INTO goals (
            id, project_id, title, status, objective, non_goals_json, assumptions_json, plan_md,
            base_branch, base_repo_id, integration_branch, integration_worktree_path, runner_session_id,
            runner_harness_id, runner_model_id, guardrails_json, merge_policy, baseline_json,
            references_json, pause_reason, created_at, updated_at, completed_at,
            active_elapsed_ms, active_started_at
          ) VALUES (?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, NULL, ?, NULL, ?, ?, NULL, 0, NULL)`,
        )
        .run(
          id,
          projectId,
          parsed.title,
          parsed.objective,
          JSON.stringify(parsed.nonGoals),
          JSON.stringify(parsed.assumptions),
          parsed.planMd,
          baseBranch,
          baseRepoId,
          integrationBranch,
          parsed.runnerHarnessId ?? null,
          parsed.runnerModelId ?? null,
          JSON.stringify(guardrails),
          mergePolicy,
          JSON.stringify(normalizeArtifactRefs(parsed.references)),
          ts,
          ts,
        );

      const insertPhase = this.db.prepare(
        `INSERT INTO goal_phases (id, goal_id, seq, title, objective, status, gate_type, summary, started_at, completed_at)
         VALUES (?, ?, ?, ?, ?, 'pending', ?, NULL, NULL, NULL)`,
      );
      const insertedPhases: Array<{ id: string; seq: number }> = [];
      parsed.phases.forEach((phase, index) => {
        const phaseId = phase.id?.trim() || makeId('phase');
        insertPhase.run(
          phaseId,
          id,
          index,
          phase.title,
          phase.objective,
          phase.gateType,
        );
        insertedPhases.push({ id: phaseId, seq: index });
      });

      const insertCriterion = this.db.prepare(
        `INSERT INTO goal_criteria (id, goal_id, phase_id, seq, title, kind, command, required, status, evidence_path, reference_ids_json, evidence_artifacts_json, last_output_excerpt, verified_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, '[]', NULL, NULL)`,
      );
      parsed.criteria.forEach((criterion, index) => {
        insertCriterion.run(
          criterion.id?.trim() || makeId('crit'),
          id,
          resolveCriterionPhaseId(criterion, insertedPhases),
          index,
          criterion.title,
          criterion.kind,
          criterion.command ?? null,
          criterion.required === false ? 0 : 1,
          JSON.stringify(criterion.referenceIds ?? []),
        );
      });

      this.appendGoalEvent(id, {
        kind: 'created',
        actor: 'user',
        summary: `Goal 已创建：${parsed.title}`,
      });

      return this.getGoalDetail(id)!;
    });
  }

  getGoal(goalId: string): Goal | null {
    const row = this.db.prepare('SELECT * FROM goals WHERE id = ?').get(goalId) as
      | Record<string, unknown>
      | undefined;
    return row ? mapGoalRow(row) : null;
  }

  getGoalDetail(goalId: string): GoalDetail | null {
    const goal = this.getGoal(goalId);
    if (!goal) return null;
    const phases = this.db
      .prepare('SELECT * FROM goal_phases WHERE goal_id = ? ORDER BY seq ASC, rowid ASC')
      .all(goalId) as Record<string, unknown>[];
    const todos = this.db
      .prepare('SELECT * FROM goal_todos WHERE goal_id = ? ORDER BY seq ASC, rowid ASC')
      .all(goalId) as Record<string, unknown>[];
    const criteria = this.db
      .prepare('SELECT * FROM goal_criteria WHERE goal_id = ? ORDER BY seq ASC, rowid ASC')
      .all(goalId) as Record<string, unknown>[];
    const runner = this.readRunnerSnapshot(goal.runnerSessionId);
    return {
      ...goal,
      phases: phases.map(mapPhaseRow),
      todos: todos.map(mapTodoRow),
      criteria: criteria.map(mapCriterionRow),
      usageSummary: this.computeGoalUsageSummary(goalId),
      runnerStatus: runner.status,
      runnerError: runner.error,
    };
  }

  /**
   * Read-only snapshot of the bound Goal Runner session: its live status and, when it
   * has failed, the last `error` event message (bounded) so callers can surface why.
   */
  private readRunnerSnapshot(runnerSessionId: string | null | undefined): {
    status: string | null;
    error: string | null;
  } {
    if (!runnerSessionId) return { status: null, error: null };
    const hasSessionsTable = Boolean(
      (
        this.db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sessions'")
          .get() as { name?: string } | undefined
      )?.name,
    );
    if (!hasSessionsTable) return { status: null, error: null };

    const row = this.db
      .prepare('SELECT status FROM sessions WHERE id = ?')
      .get(runnerSessionId) as { status?: string | null } | undefined;
    const status = row?.status ? String(row.status) : null;
    if (status !== 'failed') return { status, error: null };

    const hasEventsTable = Boolean(
      (
        this.db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_events'")
          .get() as { name?: string } | undefined
      )?.name,
    );
    if (!hasEventsTable) return { status, error: null };

    const event = this.db
      .prepare(
        "SELECT payload_json FROM session_events WHERE session_id = ? AND type = 'error' ORDER BY seq DESC LIMIT 1",
      )
      .get(runnerSessionId) as { payload_json?: string | null } | undefined;
    if (!event?.payload_json) return { status, error: null };
    try {
      const payload = JSON.parse(String(event.payload_json)) as Record<string, unknown>;
      const raw = typeof payload.message === 'string' ? payload.message.trim() : '';
      if (!raw) return { status, error: null };
      return { status, error: raw.length > RUNNER_ERROR_MAX_CHARS ? raw.slice(0, RUNNER_ERROR_MAX_CHARS) : raw };
    } catch {
      return { status, error: null };
    }
  }

  /**
   * Backwards-compatible helper: newest active Goal for the project.
   * Projects may now run several active Goals in parallel — use
   * `listActiveGoals` when all of them are needed.
   */
  getActiveGoal(projectId: string): Goal | null {
    const row = this.db
      .prepare(
        `SELECT * FROM goals WHERE project_id = ? AND status IN (${ACTIVE_STATUS_SQL}) ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(projectId) as Record<string, unknown> | undefined;
    return row ? mapGoalRow(row) : null;
  }

  /** All active Goals of a project, newest-activity first. */
  listActiveGoals(projectId: string): Goal[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM goals WHERE project_id = ? AND status IN (${ACTIVE_STATUS_SQL}) ORDER BY updated_at DESC`,
      )
      .all(projectId) as Record<string, unknown>[];
    return rows.map(mapGoalRow);
  }

  /**
   * Runner (commander) sessions spawned for a Goal, oldest first.
   * Used by the UI to chain the successive Runner conversations of a Goal
   * (a Goal may hand over to a new Runner session over its lifetime).
   */
  listGoalRunnerSessionIds(
    goalId: string,
  ): Array<{ id: string; status: string; createdAt: string; updatedAt: string }> {
    const hasSessionsTable = Boolean(
      (
        this.db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sessions'")
          .get() as { name?: string } | undefined
      )?.name,
    );
    if (!hasSessionsTable) return [];
    const rows = this.db
      .prepare(
        "SELECT id, status, created_at, updated_at FROM sessions WHERE goal_id = ? AND role = 'commander' ORDER BY created_at ASC, rowid ASC",
      )
      .all(goalId) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      status: String(r.status ?? ''),
      createdAt: String(r.created_at ?? ''),
      updatedAt: String(r.updated_at ?? ''),
    }));
  }

  listGoals(projectId: string, opts?: GoalListOptions): Goal[] {
    const statuses =
      opts?.status === undefined
        ? null
        : Array.isArray(opts.status)
          ? opts.status
          : [opts.status];
    let sql = 'SELECT * FROM goals WHERE project_id = ?';
    const params: Array<string | number> = [projectId];
    if (statuses && statuses.length > 0) {
      sql += ` AND status IN (${statuses.map(() => '?').join(', ')})`;
      params.push(...statuses);
    }
    sql += ' ORDER BY updated_at DESC';
    if (opts?.limit !== undefined && opts.limit > 0) {
      sql += ' LIMIT ?';
      params.push(Math.trunc(opts.limit));
    }
    const rows = this.db.prepare(sql).all(...params) as Record<string, unknown>[];
    return rows.map(mapGoalRow);
  }

  /** User / control-plane only: update Goal metadata & lifecycle fields. */
  updateGoal(goalId: string, patch: GoalUpdatePatch): Goal | null {
    const cur = this.getGoal(goalId);
    if (!cur) return null;
    const ts = nowIso();
    this.db
      .prepare(
        `UPDATE goals SET
          title = ?, status = ?, objective = ?, non_goals_json = ?, assumptions_json = ?, plan_md = ?,
          base_branch = ?, base_repo_id = ?, integration_branch = ?, integration_worktree_path = ?,
          runner_session_id = ?, runner_harness_id = ?, runner_model_id = ?,
          guardrails_json = ?, merge_policy = ?, baseline_json = ?, references_json = ?,
          pause_reason = ?, updated_at = ?, completed_at = ?,
          active_elapsed_ms = ?, active_started_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.title ?? cur.title,
        patch.status ?? cur.status,
        patch.objective ?? cur.objective,
        JSON.stringify(patch.nonGoals ?? cur.nonGoals),
        JSON.stringify(patch.assumptions ?? cur.assumptions),
        patch.planMd ?? cur.planMd,
        patch.baseBranch ?? cur.baseBranch,
        patch.baseRepoId !== undefined
          ? (typeof patch.baseRepoId === 'string' && patch.baseRepoId.trim()
              ? patch.baseRepoId.trim()
              : null)
          : (cur.baseRepoId ?? null),
        patch.integrationBranch ?? cur.integrationBranch,
        patch.integrationWorktreePath !== undefined
          ? patch.integrationWorktreePath
          : (cur.integrationWorktreePath ?? null),
        patch.runnerSessionId !== undefined
          ? patch.runnerSessionId
          : (cur.runnerSessionId ?? null),
        patch.runnerHarnessId !== undefined
          ? patch.runnerHarnessId
          : (cur.runnerHarnessId ?? null),
        patch.runnerModelId !== undefined ? patch.runnerModelId : (cur.runnerModelId ?? null),
        JSON.stringify(patch.guardrails ?? cur.guardrails),
        patch.mergePolicy ?? cur.mergePolicy,
        patch.baseline !== undefined
          ? patch.baseline
            ? JSON.stringify(patch.baseline)
            : null
          : cur.baseline
            ? JSON.stringify(cur.baseline)
            : null,
        JSON.stringify(
          patch.references !== undefined ? normalizeArtifactRefs(patch.references) : cur.references,
        ),
        patch.pauseReason !== undefined ? patch.pauseReason : (cur.pauseReason ?? null),
        ts,
        patch.completedAt !== undefined ? patch.completedAt : (cur.completedAt ?? null),
        patch.activeElapsedMs !== undefined
          ? nonNegativeMs(patch.activeElapsedMs)
          : cur.activeElapsedMs,
        patch.activeStartedAt !== undefined ? patch.activeStartedAt : cur.activeStartedAt,
        goalId,
      );
    return this.getGoal(goalId);
  }

  /* ==================== TODOS (RUNNER) ==================== */

  /** Runner may add / update todo items; new items are stamped `createdBy:'runner'`. */
  upsertTodoByRunner(goalId: string, input: RunnerTodoInput): GoalTodo | null {
    const goal = this.db.prepare('SELECT id FROM goals WHERE id = ?').get(goalId) as
      | { id?: string }
      | undefined;
    if (!goal?.id) return null;

    let targetId = input.id?.trim() || '';
    let existing: Record<string, unknown> | undefined;
    if (targetId) {
      existing = this.db
        .prepare('SELECT * FROM goal_todos WHERE id = ? AND goal_id = ?')
        .get(targetId, goalId) as Record<string, unknown> | undefined;
      if (!existing) {
        const clash = this.db.prepare('SELECT id FROM goal_todos WHERE id = ?').get(targetId) as
          | { id?: string }
          | undefined;
        if (clash?.id) targetId = makeId('todo');
      }
    } else {
      targetId = makeId('todo');
    }

    const ts = nowIso();
    if (existing) {
      const nextSeq =
        input.seq !== undefined && Number.isFinite(input.seq)
          ? Math.trunc(input.seq)
          : Number(existing.seq ?? 0);
      this.db
        .prepare(
          `UPDATE goal_todos SET
            phase_id = ?, seq = ?, title = ?, detail = ?, status = ?,
            operator_session_id = ?, result_summary = ?, updated_at = ?
           WHERE id = ? AND goal_id = ?`,
        )
        .run(
          input.phaseId !== undefined
            ? input.phaseId
            : (existing.phase_id as string | null | undefined) ?? null,
          nextSeq,
          input.title ?? String(existing.title),
          input.detail !== undefined
            ? input.detail
            : ((existing.detail as string | null | undefined) ?? null),
          input.status ?? String(existing.status),
          input.operatorSessionId !== undefined
            ? input.operatorSessionId
            : ((existing.operator_session_id as string | null | undefined) ?? null),
          input.resultSummary !== undefined
            ? input.resultSummary
            : ((existing.result_summary as string | null | undefined) ?? null),
          ts,
          targetId,
          goalId,
        );
    } else {
      let nextSeq: number;
      if (input.seq !== undefined && Number.isFinite(input.seq)) {
        nextSeq = Math.trunc(input.seq);
      } else {
        const maxRow = this.db
          .prepare('SELECT COALESCE(MAX(seq), -1) AS max_seq FROM goal_todos WHERE goal_id = ?')
          .get(goalId) as { max_seq?: number } | undefined;
        nextSeq = Number(maxRow?.max_seq ?? -1) + 1;
      }
      this.db
        .prepare(
          `INSERT INTO goal_todos (
            id, goal_id, phase_id, seq, title, detail, status,
            operator_session_id, result_summary, created_by, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'runner', ?)`,
        )
        .run(
          targetId,
          goalId,
          input.phaseId ?? null,
          nextSeq,
          input.title,
          input.detail ?? null,
          input.status ?? 'pending',
          input.operatorSessionId ?? null,
          input.resultSummary ?? null,
          ts,
        );
    }

    const row = this.db
      .prepare('SELECT * FROM goal_todos WHERE id = ? AND goal_id = ?')
      .get(targetId, goalId) as Record<string, unknown> | undefined;
    return row ? mapTodoRow(row) : null;
  }

  /* ==================== PHASES ==================== */

  updatePhaseStatus(goalId: string, phaseId: string, patch: PhaseStatusPatch): GoalPhase | null {
    const existing = this.db
      .prepare('SELECT * FROM goal_phases WHERE id = ? AND goal_id = ?')
      .get(phaseId, goalId) as Record<string, unknown> | undefined;
    if (!existing) return null;

    const ts = nowIso();
    const nextStatus = patch.status ?? (String(existing.status) as GoalPhaseStatus);
    let nextStartedAt = patch.startedAt !== undefined ? patch.startedAt : ((existing.started_at as string | null) ?? null);
    if (patch.startedAt === undefined && nextStatus === 'running' && !nextStartedAt) {
      nextStartedAt = ts;
    }
    let nextCompletedAt =
      patch.completedAt !== undefined ? patch.completedAt : ((existing.completed_at as string | null) ?? null);
    if (patch.completedAt === undefined && nextStatus === 'done' && !nextCompletedAt) {
      nextCompletedAt = ts;
    }

    this.db
      .prepare(
        `UPDATE goal_phases SET
          seq = ?, title = ?, objective = ?, status = ?, gate_type = ?,
          summary = ?, started_at = ?, completed_at = ?
         WHERE id = ? AND goal_id = ?`,
      )
      .run(
        patch.seq !== undefined ? Math.trunc(patch.seq) : Number(existing.seq ?? 0),
        patch.title ?? String(existing.title),
        patch.objective ?? String(existing.objective ?? ''),
        nextStatus,
        patch.gateType ?? (String(existing.gate_type) as GoalGateType),
        patch.summary !== undefined
          ? patch.summary
          : ((existing.summary as string | null | undefined) ?? null),
        nextStartedAt,
        nextCompletedAt,
        phaseId,
        goalId,
      );

    const row = this.db
      .prepare('SELECT * FROM goal_phases WHERE id = ? AND goal_id = ?')
      .get(phaseId, goalId) as Record<string, unknown> | undefined;
    return row ? mapPhaseRow(row) : null;
  }

  /* ==================== CRITERIA ==================== */

  /**
   * Runner-scoped: record verification result and evidence only.
   * NEVER modifies `title`, `command`, `required` and never deletes criteria.
   */
  recordCriterionResult(
    goalId: string,
    criterionId: string,
    result: CriterionResultInput,
  ): GoalCriterion | null {
    const existing = this.db
      .prepare('SELECT * FROM goal_criteria WHERE id = ? AND goal_id = ?')
      .get(criterionId, goalId) as Record<string, unknown> | undefined;
    if (!existing) return null;

    const verifiedAt = nowIso();
    const evidenceArtifacts =
      result.evidenceArtifacts !== undefined
        ? normalizeArtifactRefs(result.evidenceArtifacts)
        : parseArtifactRefs(existing.evidence_artifacts_json);
    const evidencePath =
      result.evidencePath !== undefined
        ? result.evidencePath
        : (evidenceArtifacts[0]?.path ??
          ((existing.evidence_path as string | null | undefined) ?? null));
    const summary =
      result.summary !== undefined
        ? result.summary
        : ((existing.summary as string | null | undefined) ?? null);
    // Legacy readers still read `last_output_excerpt`, so a summary-only update mirrors into it.
    const excerpt =
      result.lastOutputExcerpt !== undefined
        ? result.lastOutputExcerpt
        : result.summary !== undefined
          ? result.summary
          : ((existing.last_output_excerpt as string | null | undefined) ?? null);

    this.db
      .prepare(
        `UPDATE goal_criteria
            SET status = ?, summary = ?, evidence_path = ?, evidence_artifacts_json = ?,
                last_output_excerpt = ?, verified_at = ?
          WHERE id = ? AND goal_id = ?`,
      )
      .run(
        result.status,
        summary,
        evidencePath,
        JSON.stringify(evidenceArtifacts),
        excerpt,
        verifiedAt,
        criterionId,
        goalId,
      );

    const row = this.db
      .prepare('SELECT * FROM goal_criteria WHERE id = ? AND goal_id = ?')
      .get(criterionId, goalId) as Record<string, unknown> | undefined;
    return row ? mapCriterionRow(row) : null;
  }

  /** User / control-plane only: replace the whole acceptance-criteria set. */
  /**
   * User / control-plane only: atomically replace a Goal's phases and criteria
   * (used when re-drafting an existing `draft` Goal). Phase ids are preserved by
   * ordinal when the incoming draft does not specify one, so UI/criteria
   * references stay stable; criteria bind via `phaseId` or 1-based `phaseSeq`
   * against the *new* phase rows.
   */
  replaceUserPlan(
    goalId: string,
    phases: GoalPhaseDraft[],
    criteria: GoalCriterionDraft[],
  ): { phases: GoalPhase[]; criteria: GoalCriterion[] } {
    return this.transaction(() => {
      const goal = this.db.prepare('SELECT id FROM goals WHERE id = ?').get(goalId) as
        | { id?: string }
        | undefined;
      if (!goal?.id) return { phases: [], criteria: [] };
      const existingPhases = this.db
        .prepare('SELECT id, seq FROM goal_phases WHERE goal_id = ? ORDER BY seq ASC, rowid ASC')
        .all(goalId) as Array<{ id?: string; seq?: number }>;

      this.db.prepare('DELETE FROM goal_criteria WHERE goal_id = ?').run(goalId);
      this.db.prepare('DELETE FROM goal_phases WHERE goal_id = ?').run(goalId);

      const insertPhase = this.db.prepare(
        `INSERT INTO goal_phases (id, goal_id, seq, title, objective, status, gate_type, summary, started_at, completed_at)
         VALUES (?, ?, ?, ?, ?, 'pending', ?, NULL, NULL, NULL)`,
      );
      const phaseRefs: Array<{ id: string; seq: number }> = [];
      const usedPhaseIds = new Set<string>();
      phases.forEach((phase, index) => {
        const reused = existingPhases.find((row) => Number(row.seq ?? 0) === index)?.id;
        let phaseId = phase.id?.trim() || (reused ? String(reused) : makeId('phase'));
        if (usedPhaseIds.has(phaseId)) phaseId = makeId('phase');
        usedPhaseIds.add(phaseId);
        insertPhase.run(phaseId, goalId, index, phase.title, phase.objective, phase.gateType);
        phaseRefs.push({ id: phaseId, seq: index });
      });

      const insertCriterion = this.db.prepare(
        `INSERT INTO goal_criteria (id, goal_id, phase_id, seq, title, kind, command, required, status, evidence_path, reference_ids_json, evidence_artifacts_json, last_output_excerpt, verified_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, '[]', NULL, NULL)`,
      );
      const usedCriterionIds = new Set<string>();
      criteria.forEach((criterion, index) => {
        let criterionId = criterion.id?.trim() || makeId('crit');
        if (usedCriterionIds.has(criterionId)) criterionId = makeId('crit');
        usedCriterionIds.add(criterionId);
        insertCriterion.run(
          criterionId,
          goalId,
          resolveCriterionPhaseId(criterion, phaseRefs),
          index,
          criterion.title,
          criterion.kind,
          criterion.command ?? null,
          criterion.required === false ? 0 : 1,
          JSON.stringify(criterion.referenceIds ?? []),
        );
      });

      const phaseRows = this.db
        .prepare('SELECT * FROM goal_phases WHERE goal_id = ? ORDER BY seq ASC, rowid ASC')
        .all(goalId) as Record<string, unknown>[];
      const criterionRows = this.db
        .prepare('SELECT * FROM goal_criteria WHERE goal_id = ? ORDER BY seq ASC, rowid ASC')
        .all(goalId) as Record<string, unknown>[];
      return {
        phases: phaseRows.map(mapPhaseRow),
        criteria: criterionRows.map(mapCriterionRow),
      };
    });
  }

  replaceUserCriteria(goalId: string, criteria: GoalCriterionDraft[]): GoalCriterion[] {
    return this.transaction(() => {
      const goal = this.db.prepare('SELECT id FROM goals WHERE id = ?').get(goalId) as
        | { id?: string }
        | undefined;
      if (!goal?.id) return [];
      this.db.prepare('DELETE FROM goal_criteria WHERE goal_id = ?').run(goalId);
      const phaseRows = this.db
        .prepare('SELECT id, seq FROM goal_phases WHERE goal_id = ? ORDER BY seq ASC, rowid ASC')
        .all(goalId) as Array<{ id?: string; seq?: number }>;
      const phaseRefs = phaseRows.map((row) => ({
        id: String(row.id),
        seq: Number(row.seq ?? 0),
      }));
      const insert = this.db.prepare(
        `INSERT INTO goal_criteria (id, goal_id, phase_id, seq, title, kind, command, required, status, evidence_path, reference_ids_json, evidence_artifacts_json, last_output_excerpt, verified_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, '[]', NULL, NULL)`,
      );
      criteria.forEach((criterion, index) => {
        insert.run(
          criterion.id?.trim() || makeId('crit'),
          goalId,
          resolveCriterionPhaseId(criterion, phaseRefs),
          index,
          criterion.title,
          criterion.kind,
          criterion.command ?? null,
          criterion.required === false ? 0 : 1,
          JSON.stringify(criterion.referenceIds ?? []),
        );
      });
      const rows = this.db
        .prepare('SELECT * FROM goal_criteria WHERE goal_id = ? ORDER BY seq ASC, rowid ASC')
        .all(goalId) as Record<string, unknown>[];
      return rows.map(mapCriterionRow);
    });
  }

  /** Hard completion gate: every required criterion must be `passed`. */
  checkRequiredCriteriaPassed(goalId: string): RequiredCriteriaCheck {
    const rows = this.db
      .prepare('SELECT * FROM goal_criteria WHERE goal_id = ? AND required = 1 ORDER BY seq ASC, rowid ASC')
      .all(goalId) as Record<string, unknown>[];
    const unpassed = rows.map(mapCriterionRow).filter((criterion) => criterion.status !== 'passed');
    return { ok: unpassed.length === 0, unpassed };
  }

  /* ==================== EVENTS ==================== */

  appendGoalEvent(goalId: string, input: GoalEventInput): GoalEvent {
    const maxRow = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM goal_events WHERE goal_id = ?')
      .get(goalId) as { max_seq?: number } | undefined;
    const seq = Number(maxRow?.max_seq ?? 0) + 1;
    const id = makeId('gev');
    const createdAt = nowIso();
    const payloadJson = input.payload !== undefined ? JSON.stringify(input.payload) : null;
    this.db
      .prepare(
        `INSERT INTO goal_events (id, goal_id, seq, kind, actor, summary, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, goalId, seq, input.kind, input.actor, input.summary, payloadJson, createdAt);
    return {
      id,
      goalId,
      seq,
      kind: input.kind,
      actor: input.actor,
      summary: input.summary,
      ...(input.payload !== undefined ? { payload: input.payload } : {}),
      createdAt,
    };
  }

  listGoalEvents(goalId: string, limit?: number): GoalEvent[] {
    if (limit !== undefined && Number.isFinite(limit) && limit <= 0) return [];
    if (limit !== undefined && Number.isFinite(limit)) {
      const rows = this.db
        .prepare('SELECT * FROM goal_events WHERE goal_id = ? ORDER BY seq DESC LIMIT ?')
        .all(goalId, Math.trunc(limit)) as Record<string, unknown>[];
      return rows.reverse().map(mapEventRow);
    }
    const rows = this.db
      .prepare('SELECT * FROM goal_events WHERE goal_id = ? ORDER BY seq ASC')
      .all(goalId) as Record<string, unknown>[];
    return rows.map(mapEventRow);
  }

  /* ==================== USAGE ==================== */

  computeGoalUsageSummary(goalId: string): GoalUsageSummary {
    const summary: GoalUsageSummary = {
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalCacheReadTokens: 0,
      totalCostUsd: null,
      dispatchCount: 0,
      runnerSessionCount: 0,
      operatorSessionCount: 0,
    };
    const hasSessionsTable = Boolean(
      (
        this.db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sessions'")
          .get() as { name?: string } | undefined
      )?.name,
    );
    if (!hasSessionsTable) return summary;

    const rows = this.db
      .prepare('SELECT role, usage_json FROM sessions WHERE goal_id = ?')
      .all(goalId) as Array<{ role?: string; usage_json?: string | null }>;

    let hasCost = false;
    let totalCost = 0;
    for (const row of rows) {
      if (row.role === 'commander') summary.runnerSessionCount += 1;
      else if (row.role === 'operator') summary.operatorSessionCount += 1;

      if (!row.usage_json) continue;
      try {
        const usage = JSON.parse(String(row.usage_json)) as Record<string, unknown>;
        const input = Number(usage.inputTokens ?? 0);
        const output = Number(usage.outputTokens ?? 0);
        const cacheRead = Number(usage.cacheReadTokens ?? 0);
        if (Number.isFinite(input) && input > 0) summary.totalInputTokens += Math.trunc(input);
        if (Number.isFinite(output) && output > 0) summary.totalOutputTokens += Math.trunc(output);
        if (Number.isFinite(cacheRead) && cacheRead > 0) {
          summary.totalCacheReadTokens += Math.trunc(cacheRead);
        }
        if (usage.costUsd !== null && usage.costUsd !== undefined && Number.isFinite(Number(usage.costUsd))) {
          hasCost = true;
          const cost = Number(usage.costUsd);
          if (cost > 0) totalCost += cost;
        }
      } catch {
        // ignore malformed usage rows
      }
    }
    summary.dispatchCount = summary.operatorSessionCount;
    summary.totalCostUsd = hasCost ? Math.max(0, totalCost) : null;
    return summary;
  }

  /* ==================== RESTART RECOVERY ==================== */

  /**
   * Pause every `running` Goal when the control plane restarts, recording a
   * `paused` event (`actor:'system'`) for each. Returns affected goal ids.
   */
  pauseRunningGoalsForRestart(): string[] {
    const rows = this.db
      .prepare("SELECT id FROM goals WHERE status = 'running' ORDER BY updated_at ASC")
      .all() as Array<{ id?: string }>;
    const goalIds = rows.map((row) => String(row.id)).filter(Boolean);
    if (goalIds.length === 0) return [];

    return this.transaction(() => {
      const ts = nowIso();
      const nowMs = Date.parse(ts);
      // The restart pause closes the open running segment: bank it so the
      // duration guardrail only ever counts time the Goal was actually running.
      const update = this.db.prepare(
        "UPDATE goals SET status = 'paused', pause_reason = ?, active_elapsed_ms = ?, active_started_at = NULL, updated_at = ? WHERE id = ?",
      );
      for (const goalId of goalIds) {
        const goal = this.getGoal(goalId);
        const bankedMs = goal ? computeGoalActiveElapsedMs(goal, nowMs) : 0;
        update.run('control_plane_restart', bankedMs, ts, goalId);
        this.appendGoalEvent(goalId, {
          kind: 'paused',
          actor: 'system',
          summary: '控制面重启，Goal 已暂停',
          payload: { reason: 'control_plane_restart' },
        });
      }
      return goalIds;
    });
  }
}
