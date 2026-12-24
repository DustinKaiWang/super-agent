import type { DatabaseSync } from 'node:sqlite';

/**
 * Create the Goal Mode SQLite schema (idempotent).
 *
 * Tables:
 * - `goals`               — one root row per Goal; a project may run several
 *                           *active* Goals in parallel
 * - `goal_phases`         — ordered phases of a Goal
 * - `goal_todos`          — runner/user todo checklist items
 * - `goal_criteria`       — acceptance criteria (hard gate for completion)
 * - `goal_events`         — append-only per-goal timeline
 *
 * Multiple concurrently active Goals per project are supported: the legacy
 * partial unique index `idx_goals_one_active_per_project` is dropped on every
 * schema init so older databases get the constraint removed automatically.
 */
export function initGoalSchema(rawDb: DatabaseSync): void {
  rawDb.exec(`
    CREATE TABLE IF NOT EXISTS goals (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'draft',
      objective TEXT NOT NULL DEFAULT '',
      non_goals_json TEXT NOT NULL DEFAULT '[]',
      assumptions_json TEXT NOT NULL DEFAULT '[]',
      plan_md TEXT NOT NULL DEFAULT '',
      base_branch TEXT NOT NULL DEFAULT 'main',
      base_repo_id TEXT,
      integration_branch TEXT NOT NULL DEFAULT '',
      integration_worktree_path TEXT,
      runner_session_id TEXT,
      runner_harness_id TEXT,
      runner_model_id TEXT,
      guardrails_json TEXT NOT NULL DEFAULT '{}',
      merge_policy TEXT NOT NULL DEFAULT 'verify_then_human_merge',
      baseline_json TEXT,
      references_json TEXT NOT NULL DEFAULT '[]',
      pause_reason TEXT,
      active_elapsed_ms INTEGER NOT NULL DEFAULT 0,
      active_started_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT
    );

    DROP INDEX IF EXISTS idx_goals_one_active_per_project;

    CREATE INDEX IF NOT EXISTS idx_goals_project_updated
      ON goals(project_id, updated_at DESC);

    CREATE INDEX IF NOT EXISTS idx_goals_project_status
      ON goals(project_id, status, updated_at DESC);

    CREATE TABLE IF NOT EXISTS goal_phases (
      id TEXT PRIMARY KEY,
      goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL DEFAULT 0,
      title TEXT NOT NULL,
      objective TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      gate_type TEXT NOT NULL DEFAULT 'auto',
      summary TEXT,
      started_at TEXT,
      completed_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_goal_phases_goal_seq
      ON goal_phases(goal_id, seq);

    CREATE TABLE IF NOT EXISTS goal_todos (
      id TEXT PRIMARY KEY,
      goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
      phase_id TEXT,
      seq INTEGER NOT NULL DEFAULT 0,
      title TEXT NOT NULL,
      detail TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      operator_session_id TEXT,
      result_summary TEXT,
      created_by TEXT NOT NULL DEFAULT 'runner',
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_goal_todos_goal_seq
      ON goal_todos(goal_id, seq);

    CREATE TABLE IF NOT EXISTS goal_criteria (
      id TEXT PRIMARY KEY,
      goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
      phase_id TEXT NULL,
      seq INTEGER NOT NULL DEFAULT 0,
      title TEXT NOT NULL,
      kind TEXT NOT NULL,
      command TEXT,
      required INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'pending',
      summary TEXT,
      evidence_path TEXT,
      reference_ids_json TEXT NOT NULL DEFAULT '[]',
      evidence_artifacts_json TEXT NOT NULL DEFAULT '[]',
      last_output_excerpt TEXT,
      verified_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_goal_criteria_goal_seq
      ON goal_criteria(goal_id, seq);

    CREATE TABLE IF NOT EXISTS goal_events (
      id TEXT PRIMARY KEY,
      goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      kind TEXT NOT NULL,
      actor TEXT NOT NULL,
      summary TEXT NOT NULL,
      payload_json TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_goal_events_goal_seq
      ON goal_events(goal_id, seq);
  `);

  // Idempotent migration for databases created before `phase_id` existed.
  const columns = rawDb.prepare('PRAGMA table_info(goal_criteria)').all() as Array<{ name?: string }>;
  const hasPhaseId = columns.some((col) => col.name === 'phase_id');
  if (!hasPhaseId) {
    rawDb.exec('ALTER TABLE goal_criteria ADD COLUMN phase_id TEXT');
  }

  // Idempotent migration for databases created before `summary` existed.
  if (!columns.some((col) => col.name === 'summary')) {
    rawDb.exec('ALTER TABLE goal_criteria ADD COLUMN summary TEXT');
  }

  // Idempotent migration for databases created before `base_repo_id` existed.
  const goalColumns = rawDb.prepare('PRAGMA table_info(goals)').all() as Array<{ name?: string }>;
  const hasBaseRepoId = goalColumns.some((col) => col.name === 'base_repo_id');
  if (!hasBaseRepoId) {
    rawDb.exec('ALTER TABLE goals ADD COLUMN base_repo_id TEXT');
  }

  // Idempotent migration for databases created before active-time accounting:
  // `active_elapsed_ms` banks closed running segments, `active_started_at` marks
  // the open one (NULL whenever the Goal is not running). Legacy rows fall back
  // to 0 / NULL through the store mapper, so the duration guardrail never trips
  // on wall-clock time a Goal spent paused.
  if (!goalColumns.some((col) => col.name === 'active_elapsed_ms')) {
    rawDb.exec('ALTER TABLE goals ADD COLUMN active_elapsed_ms INTEGER NOT NULL DEFAULT 0');
  }
  if (!goalColumns.some((col) => col.name === 'active_started_at')) {
    rawDb.exec('ALTER TABLE goals ADD COLUMN active_started_at TEXT');
  }

  // Idempotent migration for databases created before multimodal reference
  // artifacts (`references_json`) and criterion references / evidence artifacts
  // (`reference_ids_json`, `evidence_artifacts_json`) existed.
  if (!goalColumns.some((col) => col.name === 'references_json')) {
    rawDb.exec("ALTER TABLE goals ADD COLUMN references_json TEXT NOT NULL DEFAULT '[]'");
  }
  if (!columns.some((col) => col.name === 'reference_ids_json')) {
    rawDb.exec("ALTER TABLE goal_criteria ADD COLUMN reference_ids_json TEXT NOT NULL DEFAULT '[]'");
  }
  if (!columns.some((col) => col.name === 'evidence_artifacts_json')) {
    rawDb.exec(
      "ALTER TABLE goal_criteria ADD COLUMN evidence_artifacts_json TEXT NOT NULL DEFAULT '[]'",
    );
  }
}
