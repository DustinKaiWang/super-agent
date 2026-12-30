import { exec as childExec, execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import {
  CreateGoalInputSchema,
  DEFAULT_GOAL_EXTEND_MINUTES,
  GoalArtifactRefInputSchema,
  GoalCriterionDraftSchema,
  GoalCriterionStatusSchema,
  GoalDraftBlueprintSchema,
  GoalPhaseDraftSchema,
  GoalPhaseStatusSchema,
  GoalTodoStatusSchema,
  MIN_GOAL_DURATION_MINUTES,
  computeGoalActiveElapsedMs,
  isActiveGoalStatus,
  normalizeGoalDurationMinutes,
  type CreateGoalInput,
  type FileAttachment,
  type Goal,
  type GoalArtifactRef,
  type GoalArtifactRefInput,
  type GoalBaseline,
  type GoalBaselineCheck,
  type GoalControlRequest,
  type GoalCriterion,
  type GoalCriterionDraft,
  type GoalCriterionStatus,
  type GoalDetail,
  type GoalDraftBlueprint,
  type GoalEventKind,
  type GoalGuardrails,
  type GoalHandoverSnapshot,
  type GoalPhase,
  type GoalPhaseStatus,
  type GoalStatus,
  type GoalTodo,
  type GoalTodoStatus,
  type ImageAttachment,
  type Project,
  type SessionEvent,
  type UpdateGoalInput,
  type WsServerMessage,
} from '@super-agent/protocol';
import {
  ensureGoalIntegrationWorktree,
  mergeBranchIntoTarget,
  removeGoalIntegrationWorktree,
  resolveWorkspaceRepoRoot,
} from '@super-agent/node-runtime';
import type { SuperAgentDb } from '../db.js';
import {
  MAX_GOAL_REFERENCE_UPLOAD_BYTES,
  SUBDIR_REFERENCES,
  isAbsoluteLocalArtifactPath,
  isAllowedGoalReferenceFileName,
  isPathInsideRoot,
  isSafeRelPath,
  listControlledTempRoots,
  normalizeLocalArtifactPath,
  renderGoalPlanMarkdown,
  type GoalFileStore,
  type HandoverFilesResult,
} from './goal-files.js';
import { renderMinimalGoalReport } from './goal-report.js';
import type {
  GoalCreateInput,
  GoalStore,
  GoalUpdatePatch,
  RunnerTodoInput,
} from './goal-store.js';
import {
  GOAL_REFERENCE_BLOCK_HEADING,
  HANDOVER_TACTICAL_NOTES_MAX_CHARS,
  buildGoalHandoverRehydrationPrompt,
  findCurrentGoalPhase,
  renderGoalReferencesBlock,
  truncateHandoverNotes,
  type PromptComposer,
} from '../prompt-composer.js';
import type { Orchestrator } from '../orchestrator.js';
import { isRemoteNodeBinding } from '../role-node-guard.js';
import type { GoalAnomalySignal, GoalPatrolService } from './goal-patrol.js';

const execFileAsync = promisify(execFile);

/** Max length of a Goal Runner error excerpt carried in pauseReason / events / WS payloads. */
const RUNNER_ERROR_MAX_CHARS = 400;

/**
 * How old a DB-written `control_plane_restart` pause may be and still be treated
 * as part of *this* boot when reconciling startup state (see
 * `reconcileRunningGoalsOnStartup`). Wide enough for a slow boot, narrow enough
 * that Goals paused in an earlier run are never re-reported.
 */
const ADOPT_DB_RESTART_PAUSE_WINDOW_MS = 5 * 60 * 1000;

function truncateRunnerError(message: string): string {
  const raw = (message ?? '').trim().replace(/\s+/g, ' ');
  if (!raw) return '未知错误';
  return raw.length > RUNNER_ERROR_MAX_CHARS ? `${raw.slice(0, RUNNER_ERROR_MAX_CHARS)}…` : raw;
}

/**
 * Active-time bookkeeping for one Goal status transition (pure — no I/O).
 *
 * The duration guardrail must reflect *work time only*: paused, waiting_human,
 * hibernating and terminal periods never count. So:
 * - `running → 非 running`: bank `computeGoalActiveElapsedMs(goal, now)` and
 *   close the open segment (`activeStartedAt = null`);
 * - `非 running → running`: keep the banked total and open a new segment;
 * - `running → running`: keep the open segment (a legacy row without
 *   `activeStartedAt`, or with an unparseable one, starts a fresh segment);
 * - `非 running → 非 running`: never leave a dangling open segment.
 */
export function computeActiveTimingPatch(
  goal: Pick<Goal, 'status'> & {
    activeElapsedMs?: number | null;
    activeStartedAt?: string | null;
  },
  nextStatus: GoalStatus,
  nowIso: string,
): { activeElapsedMs: number; activeStartedAt: string | null } {
  const base = Math.max(0, Math.trunc(goal.activeElapsedMs ?? 0));
  const wasRunning = goal.status === 'running';
  const willRun = nextStatus === 'running';
  const nowMs = Date.parse(nowIso);

  if (wasRunning && !willRun) {
    const banked = Number.isFinite(nowMs) ? computeGoalActiveElapsedMs(goal, nowMs) : base;
    return { activeElapsedMs: banked, activeStartedAt: null };
  }
  if (!wasRunning && willRun) {
    return { activeElapsedMs: base, activeStartedAt: nowIso };
  }
  if (wasRunning && willRun) {
    const startedAt = goal.activeStartedAt;
    const usable =
      typeof startedAt === 'string' && startedAt.trim().length > 0 && Number.isFinite(Date.parse(startedAt));
    return { activeElapsedMs: base, activeStartedAt: usable ? startedAt : nowIso };
  }
  return { activeElapsedMs: base, activeStartedAt: null };
}

/** Every Goal write path raises the duration guardrail to the 720-minute floor. */
function normalizeGuardrails(guardrails: GoalGuardrails): GoalGuardrails {
  return {
    ...guardrails,
    maxDurationMinutes: normalizeGoalDurationMinutes(guardrails.maxDurationMinutes),
  };
}

/** `pauseReason` values that mean "frozen by the duration guardrail". */
function isDurationGuardPauseReason(reason: string | null | undefined): boolean {
  const raw = (reason ?? '').trim().toLowerCase();
  if (!raw) return false;
  return (
    raw.includes('duration') ||
    raw.includes('guardrail_max_duration') ||
    raw.includes('时长') ||
    raw.includes('max_duration')
  );
}

/* ============================================================
   GOAL SERVICE (control plane orchestration engine)
   ============================================================ */

export class GoalServiceError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status = 400, code?: string) {
    super(message);
    this.name = 'GoalServiceError';
    this.status = status;
    this.code = code;
  }
}

export interface GoalTargetRepo {
  repoId: string | null;
  repoPath: string;
  defaultBranch: string;
}

const NO_GIT_WORKSPACE_MESSAGE =
  '当前为无 Git 工作区，长程 Goal 模式需先初始化 Git（可在工作区顶部点击「初始化 Git」）';

/**
 * Resolve which repository a Goal operates on and enforce workspace topology
 * guardrails:
 * - `no-git` -> 409 `workspace_no_git` (Goal Mode requires real git branches/worktrees)
 * - `multi-git` -> requires an explicit, valid `baseRepoId` from `project.repos`
 * - `single-git` (or legacy/unset) -> root project repo, preserving prior behavior
 */
export function resolveGoalTargetRepo(
  project: Pick<Project, 'repoPath' | 'defaultBranch' | 'workspaceType' | 'repos'>,
  requestedBaseRepoId?: string | null,
): GoalTargetRepo {
  const workspaceType = project.workspaceType ?? 'single-git';
  if (workspaceType === 'no-git') {
    throw new GoalServiceError(NO_GIT_WORKSPACE_MESSAGE, 409, 'workspace_no_git');
  }
  if (workspaceType === 'multi-git') {
    const repos = Array.isArray(project.repos) ? project.repos : [];
    const available = repos.map((repo) => repo.repoId).filter(Boolean).join(', ') || '无';
    const rawRepoId = typeof requestedBaseRepoId === 'string' ? requestedBaseRepoId.trim() : '';
    const repo = rawRepoId ? repos.find((item) => item.repoId === rawRepoId) : undefined;
    if (!repo) {
      throw new GoalServiceError(
        `多 Git 仓库工作区创建/启动长程 Goal 时必须明确指定有效的目标子仓（baseRepoId）（可用子仓：${available}）`,
        400,
        'invalid_base_repo',
      );
    }
    let repoPath: string;
    try {
      repoPath = resolveWorkspaceRepoRoot(project.repoPath, repos, repo.repoId).repoRoot;
    } catch {
      throw new GoalServiceError(
        `多 Git 仓库工作区创建/启动长程 Goal 时必须明确指定有效的目标子仓（baseRepoId）（可用子仓：${available}）`,
        400,
        'invalid_base_repo',
      );
    }
    return {
      repoId: repo.repoId,
      repoPath,
      defaultBranch: repo.defaultBranch || project.defaultBranch || 'main',
    };
  }
  return {
    repoId: null,
    repoPath: project.repoPath,
    defaultBranch: project.defaultBranch || 'main',
  };
}

export interface GoalAttentionAction {
  label: string;
  action: 'approve_gate' | 'resume' | 'pause' | 'merge' | 'abort';
}

export interface GoalAttentionEvent {
  goalId: string;
  projectId: string;
  title: string;
  kind: 'waiting_human' | 'ready_to_merge';
  summary: string;
  actions: GoalAttentionAction[];
}

export interface GoalServiceDeps {
  db: SuperAgentDb;
  goalStore: GoalStore;
  goalFiles: GoalFileStore;
  promptComposer: PromptComposer;
  orchestrator: Orchestrator;
  worktreesRoot: string;
  /** Uploads root; one of the whitelisted roots for `resolveGoalArtifactFile`. */
  uploadsDir?: string;
  broadcast: (msg: WsServerMessage) => void;
  onGoalAttention?: (evt: GoalAttentionEvent) => Promise<void> | void;
  /**
   * Wake the project's foreground Commander session with a handover brief.
   * Defaults to `orchestrator.wakeProjectMainCommander`; overridable for tests.
   */
  wakeProjectMainCommander?: (projectId: string, message: string) => Promise<boolean>;
}

export interface GoalDispatchGuardrailResult {
  ok: boolean;
  code?: string;
  error?: string;
  circuitBroken?: boolean;
  goal?: GoalDetail;
}

export interface GoalMergeInfo {
  commitSha: string;
  sourceBranch: string;
  targetBranch: string;
  worktreeRemoved: boolean;
  branchRemoved: boolean;
}

export interface GoalRotationResult {
  handover: HandoverFilesResult;
  snapshot: GoalHandoverSnapshot;
  rehydrationPrompt: string;
  oldRunnerSessionId: string | null;
  runnerSessionId: string | null;
}

/** Structured Goal contract fields a caller may pass to `goal_draft` (Commander-drafted). */
export const GoalDraftInputOverridesSchema = z.object({
  title: z.string().min(1).optional(),
  objective: z.string().optional(),
  nonGoals: z.array(z.string()).optional(),
  assumptions: z.array(z.string()).optional(),
  planMd: z.string().optional(),
  phases: z.array(GoalPhaseDraftSchema).optional(),
  criteria: z.array(GoalCriterionDraftSchema).optional(),
  references: z.array(GoalArtifactRefInputSchema).optional(),
});

export const GoalDraftInputSchema = GoalDraftInputOverridesSchema.extend({
  /** When set and the Goal is still a `draft`, that draft is updated in place. */
  goalId: z.string().optional(),
  prompt: z.string().optional(),
  baseBranch: z.string().optional(),
  baseRepoId: z.string().nullable().optional(),
});
export type GoalDraftInput = z.infer<typeof GoalDraftInputSchema>;

export type GoalCompleteResult =
  | { ok: true; goal: GoalDetail }
  | { ok: false; failedCriteria: GoalCriterion[]; error: string };

export interface GoalAutoAdvanceInfo {
  completedPhaseId?: string;
  nextPhaseId?: string | null;
  readyToMerge?: boolean;
}

export type GoalControlAction =
  | 'start'
  | 'pause'
  | 'resume'
  | 'abort'
  | 'approve_gate'
  | 'append_note'
  | 'merge';

export interface RunnerPlanUpdateInput {
  planMd?: string;
  phaseId?: string;
  status?: GoalPhaseStatus;
  phaseStatus?: GoalPhaseStatus;
  summary?: string | null;
  phaseSummary?: string | null;
  phases?: Array<{
    phaseId: string;
    status?: GoalPhaseStatus;
    phaseStatus?: GoalPhaseStatus;
    summary?: string | null;
    phaseSummary?: string | null;
  }>;
}

export interface RunnerTodoUpsertInput extends Partial<Omit<RunnerTodoInput, 'title'>> {
  title?: string;
}

export interface RunnerCriterionInput {
  criterionId: string;
  status: GoalCriterionStatus;
  /** Free-form acceptance rationale; any criterion `kind` may be recorded directly. */
  summary?: string;
  lastOutputExcerpt?: string;
  evidencePath?: string;
  evidenceContent?: string;
  evidenceFileName?: string;
  /** Multimodal proof (screenshots / HTML snapshots / reports) for this criterion. */
  evidenceArtifacts?: GoalArtifactRefInput[];
}

/** Extensions servable by `resolveGoalArtifactFile` (preview whitelist). */
const GOAL_ARTIFACT_MIME_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.pdf': 'application/pdf',
  '.json': 'application/json',
  '.yaml': 'text/plain; charset=utf-8',
  '.yml': 'text/plain; charset=utf-8',
  '.sql': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.ts': 'text/plain; charset=utf-8',
  '.tsx': 'text/plain; charset=utf-8',
  '.js': 'text/plain; charset=utf-8',
  '.mjs': 'text/plain; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

/** Markup that must be served inside a sandboxed viewer (never same-origin). */
const GOAL_ARTIFACT_SANDBOXED_MARKUP_EXTENSIONS = new Set(['.html', '.htm', '.svg']);

function sanitizeBranchSlug(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28)
    .replace(/-+$/g, '');
  return slug || 'goal';
}

function buildIntegrationBranch(title: string): string {
  const shortId = `${Date.now().toString(36).slice(-5)}${Math.random().toString(36).slice(2, 4)}`;
  return `sa/goal-${shortId.toLowerCase()}-${sanitizeBranchSlug(title)}`;
}

/** Floor for optional server-side shell verification (a single check may legitimately take minutes). */
const CRITERION_SHELL_TIMEOUT_FLOOR_MS = 300_000;

function resolveShellTimeout(requested?: number): number {
  if (typeof requested === 'number' && Number.isFinite(requested) && requested > 0) {
    return Math.max(requested, CRITERION_SHELL_TIMEOUT_FLOOR_MS);
  }
  return CRITERION_SHELL_TIMEOUT_FLOOR_MS;
}

function runShellCommand(
  command: string,
  cwd: string,
  timeoutMs = 60_000,
): Promise<{ exitCode: number; output: string }> {
  return new Promise((resolve) => {
    childExec(
      command,
      { cwd, timeout: timeoutMs, windowsHide: true, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const output = `${stdout ?? ''}${stderr ?? ''}`.trim();
        if (!err) {
          resolve({ exitCode: 0, output });
          return;
        }
        const rawCode = (err as NodeJS.ErrnoException & { code?: number | string }).code;
        const exitCode = typeof rawCode === 'number' ? rawCode : 1;
        resolve({ exitCode, output: output || err.message || String(err) });
      },
    );
  });
}

function guessMimeType(relPath: string): string {
  const lower = relPath.toLowerCase();
  if (lower.endsWith('.json')) return 'application/json';
  if (lower.endsWith('.md')) return 'text/markdown';
  if (lower.endsWith('.html')) return 'text/html';
  if (lower.endsWith('.csv')) return 'text/csv';
  return 'text/plain';
}

function inferAttentionAction(label: string, explicit?: string): GoalAttentionAction['action'] {
  const allowed: GoalAttentionAction['action'][] = ['approve_gate', 'resume', 'pause', 'merge', 'abort'];
  if (explicit && (allowed as string[]).includes(explicit)) {
    return explicit as GoalAttentionAction['action'];
  }
  if (/合并|merge/i.test(label)) return 'merge';
  if (/终止|取消|放弃|abort/i.test(label)) return 'abort';
  if (/暂停|pause/i.test(label)) return 'pause';
  if (/批准|关口|gate|approve/i.test(label)) return 'approve_gate';
  return 'resume';
}

function normalizeAttentionActions(
  options: Array<{ label?: string; action?: string } | string> | undefined,
  fallback: GoalAttentionAction[],
): GoalAttentionAction[] {
  if (!options || options.length === 0) return fallback;
  const mapped: GoalAttentionAction[] = [];
  for (const option of options) {
    if (typeof option === 'string') {
      const label = option.trim();
      if (!label) continue;
      mapped.push({ label, action: inferAttentionAction(label) });
    } else if (option && typeof option === 'object') {
      const label = (option.label ?? option.action ?? '').trim();
      if (!label) continue;
      mapped.push({ label, action: inferAttentionAction(label, option.action) });
    }
  }
  return mapped.length > 0 ? mapped : fallback;
}

export class GoalService {
  private readonly db: SuperAgentDb;
  private readonly goalStore: GoalStore;
  private readonly goalFiles: GoalFileStore;
  private readonly promptComposer: PromptComposer;
  private readonly orchestrator: Orchestrator;
  private readonly worktreesRoot: string;
  private readonly uploadsDir?: string;
  private readonly broadcast: (msg: WsServerMessage) => void;
  private readonly onGoalAttention?: (evt: GoalAttentionEvent) => Promise<void> | void;
  private readonly wakeProjectMainCommanderCallback?: (
    projectId: string,
    message: string,
  ) => Promise<boolean>;
  private readonly rotatingGoals = new Set<string>();
  private goalPatrol?: GoalPatrolService;
  private startupReconciled = false;

  constructor(deps: GoalServiceDeps) {
    this.db = deps.db;
    this.goalStore = deps.goalStore;
    this.goalFiles = deps.goalFiles;
    this.promptComposer = deps.promptComposer;
    this.orchestrator = deps.orchestrator;
    this.worktreesRoot = deps.worktreesRoot;
    this.uploadsDir = deps.uploadsDir;
    this.broadcast = deps.broadcast;
    this.onGoalAttention = deps.onGoalAttention;
    this.wakeProjectMainCommanderCallback = deps.wakeProjectMainCommander;

    this.orchestrator.onGoalRotationNeeded((info) => {
      const goal = this.goalStore.getGoal(info.goalId);
      if (!goal || !isActiveGoalStatus(goal.status)) return;
      if (!info.sessionId || info.sessionId !== goal.runnerSessionId) {
        console.warn(
          `[goals] Ignoring stale Goal rotation event for ${info.goalId}: eventSession=${info.sessionId || 'empty'}, activeRunner=${goal.runnerSessionId ?? 'none'}, reason=${info.reason}`,
        );
        return;
      }
      if (this.rotatingGoals.has(info.goalId)) return;
      this.rotatingGoals.add(info.goalId);
      void this.rotateGoalRunnerContext(info.goalId, {
        expectedRunnerSessionId: info.sessionId,
        reason: info.reason,
        tacticalNotes:
          info.tacticalNotes ??
          `上下文已达约 ${Math.round(info.utilization * 100)}%，执行无损轮转并继续推进。`,
      })
        .catch((err) => {
          console.warn('[goals] Goal Runner rotation failed:', err);
        })
        .finally(() => {
          this.rotatingGoals.delete(info.goalId);
        });
    });

    this.orchestrator.onGoalCircuitBreaker((info) => {
      this.circuitBreak(info.goalId, info.reason, info.summary);
    });

    this.orchestrator.onGoalRunnerError((info) => {
      this.handleRunnerError({
        goalId: info.goalId,
        sessionId: info.sessionId,
        errorCode: info.errorCode,
        message: info.message,
      });
    });
  }

  /* ==================== PATROL INTEGRATION ==================== */

  /**
   * Wired by the control plane right after both services exist. Optional on
   * purpose: without it the Goal keeps its pre-patrol behaviour (park on Runner
   * error), which keeps the GoalService unit-testable in isolation.
   */
  attachGoalPatrol(patrol: GoalPatrolService): void {
    this.goalPatrol = patrol;
  }

  isGoalRotating(goalId: string): boolean {
    return this.rotatingGoals.has(goalId);
  }

  recordPatrolEvent(
    goalId: string,
    kind: 'patrol_healed' | 'patrol_escalated',
    summary: string,
    payload?: Record<string, unknown>,
  ): void {
    this.emitGoalEvent(goalId, {
      kind,
      actor: 'patrol',
      summary,
      ...(payload !== undefined ? { payload } : {}),
    });
    this.syncLedger(goalId);
  }

  /** Patrol heal action: re-push the existing Runner with a short continuation prompt. */
  async nudgeGoalRunner(goalId: string, prompt: string): Promise<boolean> {
    const goal = this.goalStore.getGoal(goalId);
    if (!goal || goal.status !== 'running') return false;
    if (!this.isUsableGoalRunnerSession(goalId, goal.runnerSessionId)) return false;
    try {
      await this.orchestrator.sendGoalRunnerWakeup(goalId, prompt);
      return true;
    } catch (err) {
      console.warn('[goals] Patrol nudge failed to wake Goal Runner:', err);
      return false;
    }
  }

  /**
   * Patrol heal action: wake the Runner again; when the old Runner session is
   * gone/unusable, recreate it so the Goal never stays running without a Runner.
   */
  async retryGoalRunner(goalId: string, reason: string): Promise<boolean> {
    const goal = this.goalStore.getGoal(goalId);
    if (!goal || goal.status !== 'running') return false;
    if (this.rotatingGoals.has(goalId)) return false;
    const prompt = `[巡查官续推] 上一轮异常已恢复（${reason}），请从当前阶段断点继续推进，不要复述计划，直接继续执行。`;
    if (this.isUsableGoalRunnerSession(goalId, goal.runnerSessionId)) {
      try {
        await this.orchestrator.sendGoalRunnerWakeup(goalId, prompt);
        return true;
      } catch (err) {
        console.warn('[goals] Patrol retry failed to wake Goal Runner, recreating:', err);
      }
    }
    try {
      await this.orchestrator.createAndRunGoalRunnerSession(goalId, prompt);
      return true;
    } catch (err) {
      console.warn('[goals] Patrol retry failed to recreate Goal Runner:', err);
      return false;
    }
  }

  /**
   * Patrol escalate action: freeze a running Goal for a human. Every other
   * status is left untouched so the patrol can never rewrite a terminal Goal.
   */
  async pauseGoalForEscalation(goalId: string, reason: string): Promise<void> {
    const detail = this.goalStore.getGoalDetail(goalId);
    if (!detail) return;
    if (detail.status !== 'running') return;

    this.goalStore.updateGoal(
      goalId,
      this.statusPatch(detail, 'waiting_human', { pauseReason: reason }),
    );
    this.syncLedger(goalId);
    this.broadcastGoal(goalId);
    this.broadcast({
      type: 'goal.approval_required',
      projectId: detail.projectId,
      goalId,
      reason,
      actions: ['resume', 'pause', 'abort'],
    });
    this.notifyAttention({
      goalId,
      projectId: detail.projectId,
      title: detail.title,
      kind: 'waiting_human',
      summary: reason,
      actions: [
        { label: '恢复运行', action: 'resume' },
        { label: '暂停', action: 'pause' },
        { label: '终止', action: 'abort' },
      ],
    });
  }

  /** Fire-and-forget anomaly hand-off: a patrol failure must never break the caller. */
  private triggerPatrolAnomaly(signal: GoalAnomalySignal): void {
    const patrol = this.goalPatrol;
    if (!patrol) return;
    try {
      void patrol.handleAnomaly(signal).catch((err) => {
        console.warn('[goals] Goal patrol handling failed:', err);
      });
    } catch (err) {
      console.warn('[goals] Goal patrol dispatch failed:', err);
    }
  }

  /* ==================== HELPERS ==================== */

  private syncLedger(goalId: string): GoalDetail | null {
    const detail = this.goalStore.getGoalDetail(goalId);
    if (!detail) return null;
    const events = this.goalStore.listGoalEvents(goalId);
    this.goalFiles.syncLedgerMarkdown(detail, events);
    try {
      // The Agent's own report is authoritative: never replace it with a template.
      if (!this.goalFiles.isReportAgentAuthored(detail.projectId, goalId)) {
        const markdown = renderMinimalGoalReport({
          detail,
          assets: this.goalFiles.listReportAssets(detail.projectId, goalId),
        });
        this.goalFiles.writeReportMarkdownFallback(detail.projectId, goalId, markdown);
      }
    } catch (err) {
      console.warn('[goals] Failed to refresh goal report markdown:', err);
    }
    return detail;
  }

  private broadcastGoal(goalId: string): void {
    const detail = this.goalStore.getGoalDetail(goalId);
    if (!detail) return;
    this.broadcast({ type: 'goal.updated', projectId: detail.projectId, goal: detail });
  }

  private emitGoalEvent(
    goalId: string,
    input: { kind: GoalEventKind; actor: string; summary: string; payload?: Record<string, unknown> },
  ) {
    const event = this.goalStore.appendGoalEvent(goalId, input);
    const goal = this.goalStore.getGoal(goalId);
    if (goal) {
      this.broadcast({
        type: 'goal.event',
        projectId: goal.projectId,
        goalId,
        event,
      });
    }
    return event;
  }

  private notifyAttention(evt: GoalAttentionEvent): void {
    if (!this.onGoalAttention) return;
    try {
      const result = this.onGoalAttention(evt);
      if (result && typeof (result as Promise<void>).catch === 'function') {
        void (result as Promise<void>).catch((err) => {
          console.warn('[goals] onGoalAttention callback failed:', err);
        });
      }
    } catch (err) {
      console.warn('[goals] onGoalAttention callback failed:', err);
    }
  }

  /**
   * Build a `updateGoal` patch for a status transition with active-time
   * bookkeeping attached, so no transition can silently keep (or lose) an open
   * running segment.
   */
  private statusPatch(
    goal: Pick<Goal, 'status' | 'activeElapsedMs' | 'activeStartedAt'>,
    nextStatus: GoalStatus,
    extra: GoalUpdatePatch = {},
    nowIso = new Date().toISOString(),
  ): GoalUpdatePatch {
    return {
      ...extra,
      status: nextStatus,
      ...computeActiveTimingPatch(goal, nextStatus, nowIso),
    };
  }

  private circuitBreak(goalId: string, code: string, summary: string): void {
    const detail = this.goalStore.getGoalDetail(goalId);
    if (!detail) return;
    if (detail.status === 'merged' || detail.status === 'aborted' || detail.status === 'failed') return;
    if (detail.status === 'waiting_human' && detail.pauseReason === code) return;

    this.goalStore.updateGoal(goalId, this.statusPatch(detail, 'waiting_human', { pauseReason: code }));
    this.emitGoalEvent(goalId, {
      kind: 'escalated',
      actor: 'system',
      summary: `Goal 护栏熔断（${code}）：${summary}`,
      payload: { code, reason: summary },
    });
    this.syncLedger(goalId);
    this.broadcastGoal(goalId);
    this.broadcast({
      type: 'goal.approval_required',
      projectId: detail.projectId,
      goalId,
      reason: summary,
      actions: ['resume', 'pause', 'abort'],
    });
    this.notifyAttention({
      goalId,
      projectId: detail.projectId,
      title: detail.title,
      kind: 'waiting_human',
      summary,
      actions: [
        { label: '恢复运行', action: 'resume' },
        { label: '暂停', action: 'pause' },
        { label: '终止', action: 'abort' },
      ],
    });
    // Guardrail trips are never retried blindly: let the patrol escalate and wake
    // the project Commander with the freeze context attached.
    this.triggerPatrolAnomaly({
      goalId,
      kind: code === 'consecutive_failures' ? 'consecutive_failures' : 'guardrail_exceeded',
      errorCode: code,
      errorMessage: summary,
    });
  }

  /**
   * Park the Goal for a human when its Runner died: a terminal Runner turn error, or a
   * failure to even create/wake the Runner. Without this the Goal stays fake-alive in
   * `running` with no Runner behind it and nobody notices.
   */
  private handleRunnerError(input: {
    goalId: string;
    sessionId?: string | null;
    errorCode: string;
    message: string;
  }): void {
    const detail = this.goalStore.getGoalDetail(input.goalId);
    if (!detail) return;
    if (detail.status !== 'running') return;
    // Ignore stale errors reported by a Runner session that was already superseded.
    if (input.sessionId && detail.runnerSessionId !== input.sessionId) return;

    const excerpt = truncateRunnerError(input.message);
    const patrol = this.goalPatrol;
    if (!patrol) {
      this.parkRunnerError(input, detail, excerpt);
      return;
    }
    this.dispatchRunnerErrorToPatrol(patrol, input, excerpt);
  }

  /**
   * Hand a terminal Runner error to the patrol first: a transient failure is
   * healed (backoff retry / rotation) and the Goal keeps running, while a
   * complex one is escalated and frozen by the patrol itself. Only an
   * `ignored` verdict falls back to parking the Goal for a human.
   */
  private dispatchRunnerErrorToPatrol(
    patrol: GoalPatrolService,
    input: { goalId: string; sessionId?: string | null; errorCode: string; message: string },
    excerpt: string,
  ): void {
    try {
      void patrol
        .handleAnomaly({
          goalId: input.goalId,
          kind: input.errorCode === 'RUNNER_START_FAILED' ? 'runner_start_failed' : 'runner_error',
          errorCode: input.errorCode,
          errorMessage: excerpt,
        })
        .then((result) => {
          if (result.outcome === 'healed' || result.outcome === 'escalated') return;
          this.parkRunnerErrorIfStillRunning(input, excerpt);
        })
        .catch((err) => {
          console.warn('[goals] Goal patrol failed to handle Runner error, parking:', err);
          this.parkRunnerErrorIfStillRunning(input, excerpt);
        });
    } catch (err) {
      console.warn('[goals] Goal patrol dispatch failed, parking:', err);
      this.parkRunnerErrorIfStillRunning(input, excerpt);
    }
  }

  private parkRunnerErrorIfStillRunning(
    input: { goalId: string; sessionId?: string | null; errorCode: string; message: string },
    excerpt: string,
  ): void {
    const fresh = this.goalStore.getGoalDetail(input.goalId);
    if (!fresh || fresh.status !== 'running') return;
    this.parkRunnerError(input, fresh, excerpt);
  }

  private parkRunnerError(
    input: { goalId: string; sessionId?: string | null; errorCode: string; message: string },
    detail: GoalDetail,
    excerpt: string,
  ): void {
    const pauseReason =
      `Goal Runner 异常终止（${input.errorCode}）：${excerpt}` +
      '。Goal 已暂停等待人工处理，可点击「继续」恢复运行。';
    this.goalStore.updateGoal(
      input.goalId,
      this.statusPatch(detail, 'waiting_human', { pauseReason }),
    );
    this.emitGoalEvent(input.goalId, {
      kind: 'escalated',
      actor: 'system',
      summary: `Goal Runner 异常终止（${input.errorCode}）：${excerpt}`,
      payload: {
        reason: 'runner_error',
        sessionId: input.sessionId ?? null,
        errorCode: input.errorCode,
        message: excerpt,
      },
    });
    this.syncLedger(input.goalId);
    this.broadcastGoal(input.goalId);
    this.broadcast({
      type: 'goal.approval_required',
      projectId: detail.projectId,
      goalId: input.goalId,
      reason: pauseReason,
      actions: ['resume', 'pause', 'abort'],
    });
    this.notifyAttention({
      goalId: input.goalId,
      projectId: detail.projectId,
      title: detail.title,
      kind: 'waiting_human',
      summary: pauseReason,
      actions: [
        { label: '恢复运行', action: 'resume' },
        { label: '暂停', action: 'pause' },
        { label: '终止', action: 'abort' },
      ],
    });
  }

  /* ==================== DRAFT / CREATE / START ==================== */

  async draftGoalBlueprint(
    projectId: string,
    input: GoalDraftInput,
  ): Promise<GoalDraftBlueprint> {
    const project = this.db.getProject(projectId);
    if (!project) throw new GoalServiceError(`项目不存在：${projectId}`, 404);
    const targetRepo = resolveGoalTargetRepo(project, input.baseRepoId);
    const prompt = (input.prompt ?? '').trim();
    const hasStructured =
      Boolean(input.title?.trim()) ||
      Boolean(input.objective?.trim()) ||
      Boolean(input.phases?.length) ||
      Boolean(input.criteria?.length);
    if (!prompt && !hasStructured) throw new GoalServiceError('prompt 不能为空', 400);
    const baseBranch = input.baseBranch?.trim() || targetRepo.defaultBranch;

    let scripts: Record<string, string> = {};
    try {
      const raw = fs.readFileSync(path.join(targetRepo.repoPath, 'package.json'), 'utf8');
      const pkg = JSON.parse(raw) as { scripts?: Record<string, unknown> };
      if (pkg?.scripts && typeof pkg.scripts === 'object') {
        for (const [key, value] of Object.entries(pkg.scripts)) {
          if (typeof value === 'string' && value.trim()) scripts[key] = value;
        }
      }
    } catch {
      // package.json is optional (non-Node repo or missing)
    }
    const pkgManager = fs.existsSync(path.join(targetRepo.repoPath, 'pnpm-lock.yaml'))
      ? 'pnpm'
      : fs.existsSync(path.join(targetRepo.repoPath, 'yarn.lock'))
        ? 'yarn'
        : 'npm';
    const runScript = (name: string) =>
      pkgManager === 'npm' ? `npm run ${name}` : `${pkgManager} ${name}`;

    const firstLine =
      (prompt || input.title || input.objective || '')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find(Boolean) ?? '';
    const title =
      input.title?.trim() || firstLine.replace(/^#+\s*/, '').slice(0, 80) || '新 Goal';

    const nonGoals = input.nonGoals ?? [
      '不做与目标无关的顺带重构或跨模块重写',
      '不修改 Goal 契约未授权的范围',
      '不跳过、弱化或伪造现有测试与校验',
    ];
    const assumptions = input.assumptions ?? [
      `基线分支为 ${baseBranch}，所有改动仅在独立集成分支内进行`,
      '仓库现有构建 / 测试脚本可用',
      '既有接口与行为除目标范围外保持不变',
    ];
    const phases =
      input.phases && input.phases.length > 0
        ? input.phases.map((phase) => GoalPhaseDraftSchema.parse(phase))
        : [
            {
              title: '调研与方案确认',
              objective: '梳理现状、确定改动边界与验证策略',
              gateType: 'auto' as const,
            },
            {
              title: '实现与自测',
              objective: '在集成分支完成实现并补齐自测与证据',
              gateType: 'auto' as const,
            },
            {
              title: '验收与交付',
              objective: '运行完整验收标准并等待人工放行合并',
              gateType: 'manual' as const,
            },
          ];
    let criteria: GoalCriterionDraft[];
    if (input.criteria && input.criteria.length > 0) {
      criteria = input.criteria.map((criterion) => GoalCriterionDraftSchema.parse(criterion));
    } else {
      criteria = [];
      if (scripts.build) {
        criteria.push({ title: '构建通过', kind: 'command', command: runScript('build'), required: true });
      }
      if (scripts.typecheck) {
        criteria.push({
          title: '类型检查通过',
          kind: 'command',
          command: runScript('typecheck'),
          required: true,
        });
      }
      if (scripts.test) {
        criteria.push({
          title: '测试通过',
          kind: 'command',
          command: pkgManager === 'npm' ? 'npm test' : runScript('test'),
          required: true,
        });
      }
      if (criteria.length === 0) {
        criteria.push({ title: '核心行为人工验证', kind: 'manual', required: true });
      } else {
        criteria.push({ title: '关键行为人工确认', kind: 'manual', required: false });
      }
    }

    const draftReferences = input.references ?? [];
    const referencesBlock = renderGoalReferencesBlock(draftReferences);
    const rawPlanMd = input.planMd?.trim()
      ? input.planMd
      : [
          `# Plan — ${title}`,
          '',
          '## 任务拆解',
          `- 目标：${firstLine || input.objective || title}`,
          `- 基线分支：${baseBranch}`,
          '- 按文件边界拆分并行波次，最后在集成分支收口',
          '',
          '## 验证策略',
          ...criteria.map((criterion, index) => `- 验收 ${index + 1}：${criterion.title}`),
          '',
          '## 风险与回滚',
          '- 所有改动在独立集成分支内，可随时放弃或回滚',
          '- 未通过全部必填验收标准前不合并',
        ].join('\n');
    // Anchor the baseline references at the tail of plan.md (idempotent).
    const planMd =
      referencesBlock && !rawPlanMd.includes(GOAL_REFERENCE_BLOCK_HEADING)
        ? `${rawPlanMd}\n\n${referencesBlock}`
        : rawPlanMd;

    return GoalDraftBlueprintSchema.parse({
      title,
      objective: input.objective?.trim() || prompt || title,
      nonGoals,
      assumptions,
      planMd,
      phases,
      criteria,
      ...(draftReferences.length > 0 ? { references: draftReferences } : {}),
    });
  }

  /**
   * Draft a Goal blueprint AND persist it as the project's `draft` Goal so the
   * user sees it immediately in the floating Goal card before starting.
   * Multiple Goals may coexist per project: drafting always creates a NEW draft
   * Goal unless the caller passes `goalId` of a Goal that is still a `draft`
   * (that draft is then updated in place, phases/criteria replaced with ids
   * reused by ordinal so references stay stable). Never returns 409.
   */
  async upsertDraftGoalFromBlueprint(
    projectId: string,
    input: GoalDraftInput,
  ): Promise<{ goal: GoalDetail; draft: GoalDraftBlueprint }> {
    const draft = await this.draftGoalBlueprint(projectId, input);
    const project = this.db.getProject(projectId);
    if (!project) throw new GoalServiceError(`项目不存在：${projectId}`, 404);
    const targetRepo = resolveGoalTargetRepo(project, input.baseRepoId);
    const baseBranch = input.baseBranch?.trim() || targetRepo.defaultBranch;
    const baseRepoId = targetRepo.repoId;
    const references = draft.references ?? input.references;
    const requestedGoalId = input.goalId?.trim() || '';
    const requestedGoal = requestedGoalId ? this.goalStore.getGoal(requestedGoalId) : null;
    const editableDraft =
      requestedGoal && requestedGoal.projectId === projectId && requestedGoal.status === 'draft'
        ? requestedGoal
        : null;

    if (!editableDraft) {
      const goal = await this.createGoal(
        projectId,
        {
          title: draft.title,
          objective: draft.objective,
          nonGoals: draft.nonGoals,
          assumptions: draft.assumptions,
          planMd: draft.planMd,
          phases: draft.phases,
          criteria: draft.criteria,
          baseBranch,
          baseRepoId,
          ...(references && references.length > 0 ? { references } : {}),
        },
        { autoStart: false },
      );
      const persistedDraft =
        goal.references && goal.references.length > 0
          ? { ...draft, planMd: goal.planMd ?? draft.planMd, references: goal.references }
          : draft;
      return { goal, draft: persistedDraft };
    }

    const detail = this.goalStore.getGoalDetail(editableDraft.id);
    if (!detail) throw new GoalServiceError(`Goal 不存在：${editableDraft.id}`, 404);

    const persistedReferences =
      references && references.length > 0
        ? this.persistGoalReferenceAssets(
            project,
            editableDraft.id,
            references,
            detail.integrationWorktreePath,
          )
        : references;
    const persistedPlanMd =
      persistedReferences && persistedReferences.length > 0
        ? (this.syncReferencesInPlanMd(
            draft.planMd,
            persistedReferences as GoalArtifactRef[],
          ) ?? draft.planMd)
        : draft.planMd;
    const patch: GoalUpdatePatch = {
      title: draft.title,
      objective: draft.objective,
      nonGoals: draft.nonGoals,
      assumptions: draft.assumptions,
      planMd: persistedPlanMd,
      baseBranch,
      baseRepoId,
      ...(persistedReferences ? { references: persistedReferences } : {}),
    };
    this.goalStore.updateGoal(editableDraft.id, patch);
    this.goalStore.replaceUserPlan(editableDraft.id, draft.phases, draft.criteria);
    const updated = this.goalStore.getGoalDetail(editableDraft.id) ?? detail;
    this.goalFiles.savePlanVersion(detail.projectId, editableDraft.id, persistedPlanMd, updated);
    this.syncLedger(editableDraft.id);
    this.broadcastGoal(editableDraft.id);
    const finalGoal = this.goalStore.getGoalDetail(editableDraft.id)!;
    const finalDraft =
      persistedReferences && persistedReferences.length > 0
        ? { ...draft, planMd: persistedPlanMd, references: persistedReferences }
        : draft;
    return { goal: finalGoal, draft: finalDraft };
  }

  async createGoal(
    projectId: string,
    input: GoalCreateInput | CreateGoalInput,
    opts: { autoStart?: boolean } = {},
  ): Promise<GoalDetail> {
    const project = this.db.getProject(projectId);
    if (!project) throw new GoalServiceError(`项目不存在：${projectId}`, 404);
    const parsed = CreateGoalInputSchema.parse(input);
    const targetRepo = resolveGoalTargetRepo(project, parsed.baseRepoId);
    const baseBranch = parsed.baseBranch?.trim() || targetRepo.defaultBranch;
    const integrationBranch = buildIntegrationBranch(parsed.title);

    // Multiple Goals may coexist per project: no single-active-Goal guard here.
    // `references` rides along inside `parsed` and is persisted by the store.
    // Every new Goal starts at the 720-minute duration floor; an explicit
    // shorter guardrail is raised, never rejected (see `normalizeGuardrails`).
    let created: GoalDetail = this.goalStore.createGoal(
      projectId,
      {
        ...parsed,
        baseRepoId: targetRepo.repoId,
        ...(parsed.guardrails ? { guardrails: normalizeGuardrails(parsed.guardrails) } : {}),
      },
      { integrationBranch, baseBranch, baseRepoId: targetRepo.repoId },
    );

    const initialReferences = created.references ?? [];
    if (initialReferences.length > 0) {
      const persistedReferences = this.persistGoalReferenceAssets(
        project,
        created.id,
        initialReferences,
      );
      const refsChanged = persistedReferences.some(
        (ref, index) => ref.path !== initialReferences[index]?.path,
      );
      if (refsChanged) {
        const syncedPlanMd = this.syncReferencesInPlanMd(
          created.planMd,
          persistedReferences as GoalArtifactRef[],
        );
        const patch: GoalUpdatePatch = { references: persistedReferences };
        if (syncedPlanMd !== undefined && syncedPlanMd !== created.planMd) {
          patch.planMd = syncedPlanMd;
        }
        this.goalStore.updateGoal(created.id, patch);
        created = this.goalStore.getGoalDetail(created.id) ?? created;
      }
    }

    this.goalFiles.savePlanVersion(projectId, created.id, created.planMd ?? '', created);
    this.syncLedger(created.id);
    this.broadcastGoal(created.id);

    if (opts.autoStart) {
      return this.startGoal(created.id);
    }
    return this.goalStore.getGoalDetail(created.id) ?? created;
  }

  async updateGoal(
    goalId: string,
    input: UpdateGoalInput & { criteria?: GoalCriterionDraft[] },
  ): Promise<GoalDetail> {
    const detail = this.goalStore.getGoalDetail(goalId);
    if (!detail) throw new GoalServiceError(`Goal 不存在：${goalId}`, 404);

    const patch: GoalUpdatePatch = {};
    if (input.title !== undefined) patch.title = input.title;
    if (input.objective !== undefined) patch.objective = input.objective;
    if (input.nonGoals !== undefined) patch.nonGoals = input.nonGoals;
    if (input.assumptions !== undefined) patch.assumptions = input.assumptions;
    if (input.planMd !== undefined) patch.planMd = input.planMd;
    if (input.baseBranch !== undefined) patch.baseBranch = input.baseBranch;
    if (input.baseRepoId !== undefined) {
      const project = this.db.getProject(detail.projectId);
      if (!project) throw new GoalServiceError(`项目不存在：${detail.projectId}`, 404);
      patch.baseRepoId = resolveGoalTargetRepo(project, input.baseRepoId).repoId;
    }
    if (input.runnerHarnessId !== undefined) {
      const nextHarnessId = input.runnerHarnessId?.trim() || null;
      if (nextHarnessId) {
        const harnesses = this.db.listHarnesses(detail.projectId);
        const harness = harnesses.find((h) => h.id === nextHarnessId);
        if (!harness) {
          throw new GoalServiceError(`Goal Runner 引擎不存在：${nextHarnessId}`, 400);
        }
        if (isRemoteNodeBinding(this.db, { harnessId: nextHarnessId })) {
          throw new GoalServiceError(
            'Goal Runner 仅支持本机节点引擎，不能绑定远端节点',
            400,
            'runner_remote_node_unsupported',
          );
        }
        const harnessChanged = nextHarnessId !== (detail.runnerHarnessId ?? null);
        if (harnessChanged && input.runnerModelId === undefined) {
          // New engine provided without a model: adopt its default model so a
          // stale model id from the previous engine never leaks into the next turn.
          const defaultModel = harness.models.find((m) => m.enabled) ?? harness.models[0];
          patch.runnerModelId = defaultModel?.id ?? null;
        }
      }
      patch.runnerHarnessId = nextHarnessId;
    }
    if (input.runnerModelId !== undefined) patch.runnerModelId = input.runnerModelId?.trim() || null;
    if (input.guardrails !== undefined) patch.guardrails = normalizeGuardrails(input.guardrails);
    if (input.mergePolicy !== undefined) patch.mergePolicy = input.mergePolicy;
    if (input.pauseReason !== undefined) patch.pauseReason = input.pauseReason;
    if (input.references !== undefined) {
      const project = this.db.getProject(detail.projectId);
      patch.references = project
        ? this.persistGoalReferenceAssets(
            project,
            goalId,
            input.references,
            detail.integrationWorktreePath,
          )
        : input.references;
    }

    this.goalStore.updateGoal(goalId, patch);
    if (input.criteria !== undefined) {
      this.goalStore.replaceUserCriteria(goalId, input.criteria);
    }
    let updated = this.goalStore.getGoalDetail(goalId);
    if (
      updated &&
      (input.runnerHarnessId !== undefined || input.runnerModelId !== undefined)
    ) {
      updated = this.applyRunnerModelSwitchToSession(goalId, detail.runnerSessionId ?? null, updated);
    }
    if (
      input.references !== undefined &&
      input.planMd === undefined &&
      updated &&
      typeof updated.planMd === 'string' &&
      updated.planMd.includes(GOAL_REFERENCE_BLOCK_HEADING)
    ) {
      const syncedPlanMd = this.syncReferencesInPlanMd(updated.planMd, updated.references ?? []);
      if (syncedPlanMd !== undefined && syncedPlanMd !== updated.planMd) {
        this.goalStore.updateGoal(goalId, { planMd: syncedPlanMd });
        updated = this.goalStore.getGoalDetail(goalId);
      }
    }
    if (input.planMd !== undefined) {
      this.goalFiles.savePlanVersion(
        detail.projectId,
        goalId,
        input.planMd,
        updated ?? detail,
      );
    } else if (updated) {
      // Structured contract edits (objective/non-goals/assumptions/criteria) also
      // refresh plan.md so the on-disk blueprint never drifts from the contract.
      this.goalFiles.writeGoalPlan(detail.projectId, goalId, updated);
    }
    this.syncLedger(goalId);
    this.broadcastGoal(goalId);
    return this.goalStore.getGoalDetail(goalId)!;
  }

  async startGoal(goalId: string): Promise<GoalDetail> {
    const detail = this.goalStore.getGoalDetail(goalId);
    if (!detail) throw new GoalServiceError(`Goal 不存在：${goalId}`, 404);
    if (detail.status === 'merged' || detail.status === 'aborted') {
      throw new GoalServiceError(`Goal 当前状态为 ${detail.status}，无法启动`, 409);
    }
    const project = this.db.getProject(detail.projectId);
    if (!project) throw new GoalServiceError(`项目不存在：${detail.projectId}`, 404);
    const targetRepo = resolveGoalTargetRepo(project, detail.baseRepoId);
    const baseBranch = detail.baseBranch?.trim() || targetRepo.defaultBranch;

    const worktreesDir = path.join(this.worktreesRoot, project.id);
    let integrationBranch = detail.integrationBranch;
    let integrationWorktreePath = detail.integrationWorktreePath;
    try {
      const wt = await ensureGoalIntegrationWorktree({
        repoPath: targetRepo.repoPath,
        worktreesDir,
        goalId: detail.id,
        slug: detail.title,
        baseBranch,
        ...(detail.integrationBranch ? { integrationBranch: detail.integrationBranch } : {}),
      });
      integrationBranch = wt.branch;
      integrationWorktreePath = wt.worktreePath;
    } catch (err) {
      throw new GoalServiceError(
        `创建 Goal 集成 worktree 失败：${err instanceof Error ? err.message : String(err)}`,
        409,
      );
    }

    this.goalStore.updateGoal(
      goalId,
      this.statusPatch(detail, 'running', {
        baseBranch,
        integrationBranch,
        integrationWorktreePath,
        pauseReason: null,
      }),
    );

    // Baseline capture records refs only — it never runs shell probes at startup.
    try {
      const baseline = await this.captureBaseline(detail, integrationWorktreePath);
      this.goalFiles.writeEvidenceFile(
        project.id,
        goalId,
        'baseline.json',
        JSON.stringify(baseline, null, 2),
      );
      this.goalStore.updateGoal(goalId, { baseline });
    } catch (err) {
      console.warn('[goals] Baseline capture failed (continuing startup):', err);
    }

    const refreshed = this.goalStore.getGoalDetail(goalId);
    if (refreshed && !refreshed.phases.some((phase) => phase.status === 'running')) {
      const firstPending = [...refreshed.phases]
        .sort((a, b) => a.seq - b.seq)
        .find((phase) => phase.status === 'pending');
      if (firstPending) {
        this.goalStore.updatePhaseStatus(goalId, firstPending.id, { status: 'running' });
        this.emitGoalEvent(goalId, {
          kind: 'phase_changed',
          actor: 'system',
          summary: `进入阶段：${firstPending.title}`,
          payload: { phaseId: firstPending.id, status: 'running' },
        });
      }
    }

    this.emitGoalEvent(goalId, {
      kind: 'started',
      actor: 'user',
      summary: `Goal 已启动（集成分支 ${integrationBranch}）`,
      payload: { integrationBranch, integrationWorktreePath },
    });
    this.syncLedger(goalId);
    this.broadcastGoal(goalId);

    try {
      await this.orchestrator.createAndRunGoalRunnerSession(
        goalId,
        `Goal 已启动（集成分支 ${integrationBranch}），请按契约开始推进。`,
      );
    } catch (err) {
      console.warn('[goals] Failed to create/wake Goal Runner:', err);
      // Never leave the Goal running with no Runner behind it.
      this.handleRunnerError({
        goalId,
        sessionId: this.goalStore.getGoal(goalId)?.runnerSessionId ?? null,
        errorCode: 'RUNNER_START_FAILED',
        message: err instanceof Error ? err.message : String(err),
      });
    }
    return this.goalStore.getGoalDetail(goalId)!;
  }

  /**
   * Baseline is metadata only: startup must never execute acceptance commands.
   * Criteria are judged by the Runner/Agent (any `kind`), so `checks` stays empty.
   */
  private async captureBaseline(goal: GoalDetail, worktreePath: string): Promise<GoalBaseline> {
    const checks: GoalBaselineCheck[] = [];
    let commitSha = '';
    try {
      const { stdout } = await execFileAsync('git', ['rev-parse', '--short', 'HEAD'], {
        cwd: worktreePath,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
      });
      commitSha = stdout.trim();
    } catch {
      commitSha = '';
    }
    return {
      capturedAt: new Date().toISOString(),
      baseBranch: goal.baseBranch,
      commitSha,
      checks,
    };
  }

  /* ==================== CONTROL ==================== */

  async controlGoal(
    goalId: string,
    input: {
      action: GoalControlAction | GoalControlRequest['action'];
      note?: string;
      phaseId?: string;
      /** `extend_duration` only: minutes to add (default `DEFAULT_GOAL_EXTEND_MINUTES`). */
      extraMinutes?: number;
      /** `extend_duration` only: absolute new duration guardrail (raised to the 720 floor). */
      maxDurationMinutes?: number;
      /** `extend_duration` only: `false` extends without waking a paused / waiting Goal. */
      wakeup?: boolean;
    },
  ): Promise<GoalDetail> {
    const detail = this.goalStore.getGoalDetail(goalId);
    if (!detail) throw new GoalServiceError(`Goal 不存在：${goalId}`, 404);
    const project = this.db.getProject(detail.projectId);
    if (!project) throw new GoalServiceError(`项目不存在：${detail.projectId}`, 404);
    const action = input.action;
    const note = input.note?.trim() || '';

    if (action === 'start') {
      return this.startGoal(goalId);
    }
    if (action === 'merge') {
      await this.mergeGoalToBaseBranch(goalId);
      return this.goalStore.getGoalDetail(goalId)!;
    }
    if (action === 'extend_duration') {
      return this.extendGoalDuration(goalId, detail, input);
    }
    if (action === 'takeover') {
      return this.commanderTakeover(goalId, detail, input);
    }

    if (action === 'pause') {
      if (detail.status === 'merged' || detail.status === 'aborted' || detail.status === 'failed') {
        throw new GoalServiceError(`Goal 当前状态为 ${detail.status}，无法暂停`, 409);
      }
      const reason = note || 'user_paused';
      const sortedPhases = [...detail.phases].sort((a, b) => a.seq - b.seq);
      const activePhase =
        sortedPhases.find((phase) => phase.status === 'running') ??
        sortedPhases.find((phase) => phase.status === 'waiting_gate') ??
        null;
      const activePhaseId = activePhase?.id ?? null;
      this.goalStore.updateGoal(goalId, this.statusPatch(detail, 'paused', { pauseReason: reason }));
      this.goalPatrol?.cancelPendingForGoal(goalId);

      const cancelledSessionIds = this.cancelGoalSessions(detail);

      const baseSummary = note ? `Goal 已暂停：${note}` : 'Goal 已暂停';
      const summary =
        cancelledSessionIds.length > 0
          ? `${baseSummary}（已停止 ${cancelledSessionIds.length} 个在途任务）`
          : baseSummary;
      this.emitGoalEvent(goalId, {
        kind: 'paused',
        actor: 'user',
        summary,
        payload: { reason, activePhaseId, cancelledSessionIds },
      });
      this.syncLedger(goalId);
      this.broadcastGoal(goalId);
      return this.goalStore.getGoalDetail(goalId)!;
    }

    if (action === 'resume') {
      // A draft never captured baseline, activated phase 1, or created the Runner session:
      // resuming it must go through the full start path instead of a bare status flip.
      if (detail.status === 'draft') {
        return this.startGoal(goalId);
      }
      if (detail.status === 'merged' || detail.status === 'aborted') {
        throw new GoalServiceError(`Goal 当前状态为 ${detail.status}，无法恢复`, 409);
      }
      const targetRepo = resolveGoalTargetRepo(project, detail.baseRepoId);
      const baseBranch = detail.baseBranch?.trim() || targetRepo.defaultBranch;
      let integrationBranch = detail.integrationBranch;
      let integrationWorktreePath = detail.integrationWorktreePath;
      try {
        const wt = await ensureGoalIntegrationWorktree({
          repoPath: targetRepo.repoPath,
          worktreesDir: path.join(this.worktreesRoot, project.id),
          goalId: detail.id,
          slug: detail.title,
          baseBranch,
          ...(detail.integrationBranch ? { integrationBranch: detail.integrationBranch } : {}),
        });
        integrationBranch = wt.branch;
        integrationWorktreePath = wt.worktreePath;
      } catch (err) {
        throw new GoalServiceError(
          `恢复 Goal 失败：无法确保集成 worktree：${err instanceof Error ? err.message : String(err)}`,
          409,
        );
      }
      const previousStatus = detail.status;
      const previousPauseReason = detail.pauseReason;
      this.goalStore.updateGoal(
        goalId,
        this.statusPatch(detail, 'running', {
          pauseReason: null,
          integrationBranch,
          integrationWorktreePath,
        }),
      );
      this.goalPatrol?.resetGoalBudget(goalId);
      const resumePrompt = this.buildResumePrompt(detail, note);
      this.emitGoalEvent(goalId, {
        kind: 'resumed',
        actor: 'user',
        summary: note ? `Goal 已恢复：${note}` : 'Goal 已恢复运行，从当前阶段断点续跑',
        payload: {
          note,
          previousStatus,
          previousPauseReason,
          activePhaseId: findCurrentGoalPhase(detail)?.id ?? null,
        },
      });
      this.syncLedger(goalId);
      this.broadcastGoal(goalId);

      let runnerResumed = false;
      let wakeOldRunnerError: string | null = null;
      if (this.isUsableGoalRunnerSession(goalId, detail.runnerSessionId)) {
        try {
          await this.orchestrator.sendGoalRunnerWakeup(goalId, resumePrompt);
          runnerResumed = true;
        } catch (err) {
          wakeOldRunnerError = err instanceof Error ? err.message : String(err);
          console.warn('[goals] Failed to wake Goal Runner on resume, recreating session:', err);
        }
      }
      if (!runnerResumed) {
        try {
          await this.orchestrator.createAndRunGoalRunnerSession(goalId, resumePrompt);
          runnerResumed = true;
        } catch (err) {
          console.warn('[goals] Failed to recreate Goal Runner on resume:', err);
          // Resume must never report success when no Runner is actually alive:
          // park the Goal in a clearly readable failure state and surface the
          // error to the caller so the UI shows a toast instead of fake success.
          const createError = err instanceof Error ? err.message : String(err);
          const combined = wakeOldRunnerError
            ? `唤醒原 Runner 失败（${wakeOldRunnerError}）；重建 Runner 失败（${createError}）`
            : `重建 Runner 失败（${createError}）`;
          const excerpt = truncateRunnerError(combined);
          const failureReason =
            `Goal Runner 唤醒失败（RUNNER_WAKEUP_FAILED）：${excerpt}。` +
            'Goal 未能恢复运行，请检查引擎/节点状态后重试。';
          const current = this.goalStore.getGoalDetail(goalId) ?? detail;
          this.goalStore.updateGoal(
            goalId,
            this.statusPatch(current, 'waiting_human', { pauseReason: failureReason }),
          );
          this.emitGoalEvent(goalId, {
            kind: 'escalated',
            actor: 'system',
            summary: `Goal Runner 唤醒失败（RUNNER_WAKEUP_FAILED）：${excerpt}`,
            payload: {
              reason: 'runner_wakeup_failed',
              errorCode: 'RUNNER_WAKEUP_FAILED',
              message: excerpt,
              attemptedRunnerSessionId: detail.runnerSessionId ?? null,
            },
          });
          this.syncLedger(goalId);
          this.broadcastGoal(goalId);
          this.broadcast({
            type: 'goal.approval_required',
            projectId: detail.projectId,
            goalId,
            reason: failureReason,
            actions: ['resume', 'pause', 'abort'],
          });
          this.notifyAttention({
            goalId,
            projectId: detail.projectId,
            title: detail.title,
            kind: 'waiting_human',
            summary: failureReason,
            actions: [
              { label: '恢复运行', action: 'resume' },
              { label: '暂停', action: 'pause' },
              { label: '终止', action: 'abort' },
            ],
          });
          throw new GoalServiceError(failureReason, 500, 'RUNNER_WAKEUP_FAILED');
        }
      }
      return this.goalStore.getGoalDetail(goalId)!;
    }

    if (action === 'approve_gate') {
      const sorted = [...detail.phases].sort((a, b) => a.seq - b.seq);
      const target = input.phaseId
        ? sorted.find((phase) => phase.id === input.phaseId)
        : sorted.find((phase) => phase.status === 'waiting_gate');
      if (input.phaseId && !target) {
        throw new GoalServiceError(`阶段不存在：${input.phaseId}`, 404);
      }
      if (!target) {
        throw new GoalServiceError('没有等待人工审批（waiting_gate）的阶段', 409);
      }
      this.goalStore.updatePhaseStatus(goalId, target.id, { status: 'done' });
      const next = sorted.find((phase) => phase.seq > target.seq && phase.status === 'pending');
      if (next) {
        this.goalStore.updatePhaseStatus(goalId, next.id, { status: 'running' });
      }
      this.emitGoalEvent(goalId, {
        kind: 'phase_changed',
        actor: 'user',
        summary: `人工关口已批准：${target.title}${next ? `；进入下一阶段：${next.title}` : ''}`,
        payload: { phaseId: target.id, approved: true, ...(next ? { nextPhaseId: next.id } : {}) },
      });
      const wasWaitingHuman = detail.status === 'waiting_human';
      if (wasWaitingHuman) {
        this.goalStore.updateGoal(
          goalId,
          this.statusPatch(detail, 'running', { pauseReason: null }),
        );
      }
      this.goalPatrol?.resetGoalBudget(goalId);
      this.syncLedger(goalId);
      this.broadcastGoal(goalId);
      if (wasWaitingHuman) {
        try {
          await this.orchestrator.sendGoalRunnerWakeup(
            goalId,
            `人工关口「${target.title}」已批准${next ? `，请推进阶段「${next.title}」` : ''}。${
              note ? `\n用户说明：${note}` : ''
            }`,
          );
        } catch (err) {
          console.warn('[goals] Failed to wake Goal Runner after approve_gate:', err);
        }
      }
      return this.goalStore.getGoalDetail(goalId)!;
    }

    if (action === 'append_note') {
      if (!note) throw new GoalServiceError('补充说明不能为空', 400);
      this.emitGoalEvent(goalId, {
        kind: 'resumed',
        actor: 'user',
        summary: `用户补充说明：${note}`,
        payload: { action: 'append_note', note },
      });
      this.syncLedger(goalId);
      this.broadcastGoal(goalId);
      if (detail.status === 'running') {
        try {
          await this.orchestrator.sendGoalRunnerWakeup(goalId, `用户补充说明：${note}`);
        } catch (err) {
          console.warn('[goals] Failed to wake Goal Runner after append_note:', err);
        }
      }
      return this.goalStore.getGoalDetail(goalId)!;
    }

    if (action === 'abort') {
      const reason = note || 'user_aborted';
      this.goalStore.updateGoal(
        goalId,
        this.statusPatch(detail, 'aborted', { pauseReason: reason }),
      );
      this.goalPatrol?.cancelPendingForGoal(goalId);
      const active = this.db
        .listProjectSessions(detail.projectId)
        .filter(
          (session) =>
            session.goalId === goalId &&
            (session.status === 'running' ||
              session.status === 'queued' ||
              session.status === 'waiting_approval'),
        );
      for (const session of active) {
        try {
          this.orchestrator.cancelSession(session.id);
        } catch (err) {
          console.warn(`[goals] Failed to cancel session ${session.id} on abort:`, err);
        }
      }
      this.emitGoalEvent(goalId, {
        kind: 'aborted',
        actor: 'user',
        summary: note ? `Goal 已终止：${note}` : 'Goal 已终止',
        payload: { reason },
      });
      this.syncLedger(goalId);
      this.broadcastGoal(goalId);
      return this.goalStore.getGoalDetail(goalId)!;
    }

    throw new GoalServiceError(`未知控制动作：${String(action)}`, 400);
  }

  /**
   * Stop every in-flight session bound to the Goal (Runner + Operators) so a
   * human / Commander can drive the integration worktree without contention.
   */
  private cancelGoalSessions(detail: GoalDetail): string[] {
    const sessionIdsToCancel = new Set<string>();
    if (detail.runnerSessionId) {
      const runner = this.db.getSession(detail.runnerSessionId);
      if (runner) sessionIdsToCancel.add(runner.id);
    }
    for (const session of this.db.listProjectSessions(detail.projectId)) {
      if (
        session.goalId === detail.id &&
        (session.status === 'running' ||
          session.status === 'queued' ||
          session.status === 'waiting_approval')
      ) {
        sessionIdsToCancel.add(session.id);
      }
    }
    const cancelledSessionIds: string[] = [];
    for (const sessionId of sessionIdsToCancel) {
      try {
        this.orchestrator.cancelSession(sessionId);
        cancelledSessionIds.push(sessionId);
      } catch (err) {
        console.warn(`[goals] Failed to cancel session ${sessionId}:`, err);
      }
    }
    return cancelledSessionIds;
  }

  /**
   * `extend_duration`: raise the duration guardrail at any time.
   *
   * The guardrail counts active (running) time only, so the new ceiling is
   * always at least `activeMin + 1` — extending can never leave the Goal
   * already "over budget". A Goal frozen by the duration guardrail is unfrozen
   * and, unless `wakeup === false`, woken up again; a Goal that is already
   * running is only hot-updated (the Runner is never interrupted).
   */
  private async extendGoalDuration(
    goalId: string,
    detail: GoalDetail,
    input: {
      note?: string;
      extraMinutes?: number;
      maxDurationMinutes?: number;
      wakeup?: boolean;
    },
  ): Promise<GoalDetail> {
    if (detail.status === 'merged' || detail.status === 'aborted') {
      throw new GoalServiceError(`Goal 当前状态为 ${detail.status}，无法延长时长`, 409);
    }
    const note = input.note?.trim() || '';
    const nowIso = new Date().toISOString();
    const activeMs = computeGoalActiveElapsedMs(detail, Date.parse(nowIso));
    const activeMin = Math.ceil(activeMs / 60_000);
    const previousMax = detail.guardrails.maxDurationMinutes;
    const explicitMax =
      typeof input.maxDurationMinutes === 'number' && Number.isFinite(input.maxDurationMinutes)
        ? Math.trunc(input.maxDurationMinutes)
        : null;
    const newMax =
      explicitMax !== null
        ? Math.max(MIN_GOAL_DURATION_MINUTES, explicitMax, activeMin + 1)
        : (() => {
            const extra = Math.max(
              1,
              Math.trunc(
                typeof input.extraMinutes === 'number' && Number.isFinite(input.extraMinutes)
                  ? input.extraMinutes
                  : DEFAULT_GOAL_EXTEND_MINUTES,
              ),
            );
            return Math.max(MIN_GOAL_DURATION_MINUTES, previousMax + extra, activeMin + extra);
          })();
    const addedMinutes = newMax - previousMax;
    const durationBlocked = isDurationGuardPauseReason(detail.pauseReason);
    const shouldWake =
      input.wakeup !== false &&
      (detail.status === 'paused' ||
        detail.status === 'waiting_human' ||
        (detail.status === 'failed' && durationBlocked));
    const nextStatus: GoalStatus = shouldWake ? 'running' : detail.status;

    this.goalStore.updateGoal(
      goalId,
      this.statusPatch(
        detail,
        nextStatus,
        {
          guardrails: { ...detail.guardrails, maxDurationMinutes: newMax },
          ...(shouldWake || durationBlocked ? { pauseReason: null } : {}),
        },
        nowIso,
      ),
    );
    this.emitGoalEvent(goalId, {
      kind: 'guardrail_extended',
      actor: 'user',
      summary: `Goal 时长上限已延长：${previousMax} → ${newMax} 分钟（+${addedMinutes}，当前活跃耗时 ${activeMin} 分钟）`,
      payload: {
        previousMaxDurationMinutes: previousMax,
        maxDurationMinutes: newMax,
        addedMinutes,
        activeElapsedMs: activeMs,
        activeMinutes: activeMin,
        previousStatus: detail.status,
        status: nextStatus,
        wokeUp: shouldWake,
        ...(note ? { note } : {}),
      },
    });

    if (!shouldWake) {
      this.syncLedger(goalId);
      this.broadcastGoal(goalId);
      return this.goalStore.getGoalDetail(goalId)!;
    }

    // Woken up: clear the circuit-breaker counters and put a Runner back on the
    // Goal from its current phase breakpoint.
    this.goalPatrol?.resetGoalBudget(goalId);
    this.orchestrator.resetGoalFailureCount(goalId);
    this.emitGoalEvent(goalId, {
      kind: 'resumed',
      actor: 'user',
      summary: `Goal 已恢复运行（时长上限延长至 ${newMax} 分钟）`,
      payload: {
        previousStatus: detail.status,
        previousPauseReason: detail.pauseReason ?? null,
        maxDurationMinutes: newMax,
        activePhaseId: findCurrentGoalPhase(detail)?.id ?? null,
        ...(note ? { note } : {}),
      },
    });
    this.syncLedger(goalId);
    this.broadcastGoal(goalId);

    const prompt = `${this.buildResumePrompt(detail, note)}\n- 时长上限已延长至 ${newMax} 分钟（当前活跃耗时 ${activeMin} 分钟），可继续推进。`;
    let runnerResumed = false;
    if (this.isUsableGoalRunnerSession(goalId, detail.runnerSessionId)) {
      try {
        await this.orchestrator.sendGoalRunnerWakeup(goalId, prompt);
        runnerResumed = true;
      } catch (err) {
        console.warn('[goals] Failed to wake Goal Runner after extend_duration, recreating:', err);
      }
    }
    if (!runnerResumed) {
      try {
        await this.orchestrator.createAndRunGoalRunnerSession(goalId, prompt);
      } catch (err) {
        console.warn('[goals] Failed to recreate Goal Runner after extend_duration:', err);
        this.handleRunnerError({
          goalId,
          sessionId: this.goalStore.getGoal(goalId)?.runnerSessionId ?? null,
          errorCode: 'RUNNER_WAKEUP_FAILED',
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return this.goalStore.getGoalDetail(goalId)!;
  }

  /**
   * `takeover`: the Commander drives the Goal directly instead of the Runner.
   *
   * In-flight Goal sessions are cancelled first (no Runner / Operator may keep
   * writing to the integration worktree), the active clock is frozen by moving
   * the Goal to `paused`, and the integration branch / worktree is made ready
   * so targeted Operator dispatch has a baseline. `resume` hands the Goal back
   * to the Runner at any time.
   */
  private async commanderTakeover(
    goalId: string,
    detail: GoalDetail,
    input: { note?: string; wakeup?: boolean },
  ): Promise<GoalDetail> {
    if (detail.status === 'merged' || detail.status === 'aborted') {
      throw new GoalServiceError(`Goal 当前状态为 ${detail.status}，无法接手`, 409);
    }
    const note = input.note?.trim() || '';
    const nowIso = new Date().toISOString();
    const activeMs = computeGoalActiveElapsedMs(detail, Date.parse(nowIso));
    const cancelledSessionIds = this.cancelGoalSessions(detail);

    let integrationBranch = detail.integrationBranch;
    let integrationWorktreePath = detail.integrationWorktreePath ?? null;
    let worktreeReady = Boolean(integrationBranch && integrationWorktreePath);
    // A pure draft has no code in flight yet — nothing to check out.
    if (detail.status !== 'draft') {
      try {
        const project = this.db.getProject(detail.projectId);
        if (project) {
          const targetRepo = resolveGoalTargetRepo(project, detail.baseRepoId);
          const wt = await ensureGoalIntegrationWorktree({
            repoPath: targetRepo.repoPath,
            worktreesDir: path.join(this.worktreesRoot, project.id),
            goalId: detail.id,
            slug: detail.title,
            baseBranch: detail.baseBranch?.trim() || targetRepo.defaultBranch,
            ...(integrationBranch ? { integrationBranch } : {}),
          });
          integrationBranch = wt.branch;
          integrationWorktreePath = wt.worktreePath;
          worktreeReady = true;
        }
      } catch (err) {
        // Takeover must never fail on git quirks: the Commander can still work
        // from the recorded branch / worktree path.
        console.warn('[goals] commander takeover could not ensure the integration worktree:', err);
      }
    }

    this.goalStore.updateGoal(
      goalId,
      this.statusPatch(
        detail,
        'paused',
        {
          pauseReason: 'commander_takeover',
          ...(integrationBranch ? { integrationBranch } : {}),
          integrationWorktreePath,
        },
        nowIso,
      ),
    );
    this.goalPatrol?.cancelPendingForGoal(goalId);

    // Wake the project's foreground Commander so the takeover actually hands
    // control over in the UI conversation instead of only flipping DB state.
    let commanderWoken = false;
    let commanderWakeSkipped = false;
    let commanderWakeError: string | null = null;
    if (input.wakeup === false) {
      commanderWakeSkipped = true;
    } else {
      const brief = this.buildCommanderTakeoverBrief(goalId, detail, {
        integrationBranch,
        integrationWorktreePath,
        worktreeReady,
        activeMs,
        note,
      });
      const wake =
        this.wakeProjectMainCommanderCallback ??
        ((projectId: string, message: string) =>
          this.orchestrator.wakeProjectMainCommander(projectId, message));
      try {
        const woken = await wake(detail.projectId, brief);
        if (woken) {
          commanderWoken = true;
        } else {
          const hasForegroundCommander = this.db
            .listCommanderSessions(detail.projectId)
            .some(
              (session) =>
                session.role === 'commander' && (session.goalId ?? null) === null,
            );
          commanderWakeError = hasForegroundCommander
            ? '前台 Commander 会话唤醒投递失败'
            : '未找到项目前台 Commander 会话，无法自动唤醒';
        }
      } catch (err) {
        commanderWakeError = `唤醒前台 Commander 失败：${
          err instanceof Error ? err.message : String(err)
        }`;
      }
      if (commanderWakeError) {
        console.warn(
          `[goals] commander takeover for ${goalId} could not wake foreground Commander:`,
          commanderWakeError,
        );
      }
    }

    this.emitGoalEvent(goalId, {
      kind: 'commander_takeover',
      actor: 'user',
      summary:
        `Commander 已接手 Goal（原状态 ${detail.status}）${note ? `：${note}` : ''}` +
        (commanderWakeError ? `（警告：${commanderWakeError}）` : ''),
      payload: {
        previousStatus: detail.status,
        previousPauseReason: detail.pauseReason ?? null,
        integrationBranch,
        integrationWorktreePath,
        worktreeReady,
        cancelledSessionIds,
        activeElapsedMs: activeMs,
        commanderWoken,
        ...(commanderWakeSkipped ? { commanderWakeSkipped } : {}),
        ...(commanderWakeError ? { commanderWakeError } : {}),
        ...(note ? { note } : {}),
      },
    });
    this.syncLedger(goalId);
    this.broadcastGoal(goalId);
    return this.goalStore.getGoalDetail(goalId)!;
  }

  /** Compact handover brief delivered to the foreground Commander on takeover. */
  private buildCommanderTakeoverBrief(
    goalId: string,
    detail: GoalDetail,
    ctx: {
      integrationBranch: string | null;
      integrationWorktreePath: string | null;
      worktreeReady: boolean;
      activeMs: number;
      note: string;
    },
  ): string {
    const clip = (value: string, max: number): string => {
      const text = (value ?? '').trim().replace(/\s+/g, ' ');
      return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text;
    };
    const phases = [...detail.phases].sort((a, b) => a.seq - b.seq);
    const finishedPhases = phases.filter(
      (phase) => phase.status === 'done' || phase.status === 'skipped',
    );
    const activePhase = findCurrentGoalPhase(detail);
    const phaseSummary = phases
      .slice(0, 8)
      .map((phase) => `${phase.title}（${phase.status}）`)
      .join('、');
    const passedCriteria = detail.criteria.filter((criterion) => criterion.status === 'passed');
    const unpassedRequired = detail.criteria.filter(
      (criterion) => criterion.required && criterion.status !== 'passed',
    );
    const openTodos = detail.todos.filter(
      (todo) => todo.status !== 'done' && todo.status !== 'skipped',
    );
    const activeMinutes = Math.ceil(Math.max(0, ctx.activeMs) / 60_000);
    const lines = [
      `[Goal 接手交接] 用户已点击「由你接手」本长程任务，Runner 已停止，Goal 现为 paused（pauseReason: commander_takeover）。`,
      `- Goal：${detail.title}（ID: ${goalId}）`,
      `- 原状态：${detail.status}；累计活跃时长约 ${activeMinutes} 分钟`,
      `- 目标：${clip(detail.objective, 240)}`,
      `- 阶段进度：已完成 ${finishedPhases.length}/${phases.length} 阶段；当前阶段：${
        activePhase
          ? `${activePhase.title}（状态: ${activePhase.status}）`
          : '无（无阶段或已全部结束）'
      }`,
      `- 阶段概览：${phaseSummary || '无'}`,
      `- 验收情况：已通过 ${passedCriteria.length}/${detail.criteria.length}；未完成必选验收项：${
        unpassedRequired.length > 0
          ? clip(
              unpassedRequired.map((criterion) => criterion.title).join('、'),
              200,
            )
          : '无'
      }`,
      `- 集成分支：${ctx.integrationBranch ?? '无'}`,
      `- 集成 worktree：${ctx.integrationWorktreePath ?? '未就绪'}（${
        ctx.worktreeReady ? '已就绪' : '未确认就绪'
      }）`,
      `- 未完成 TODO：${
        openTodos.length > 0
          ? `${openTodos.length} 项：${clip(
              openTodos
                .slice(0, 8)
                .map((todo) => `${todo.title}（${todo.status}）`)
                .join('、'),
              240,
            )}${openTodos.length > 8 ? ' 等' : ''}`
          : '无'
      }`,
    ];
    if (ctx.note) lines.push(`- 用户备注：${clip(ctx.note, 200)}`);
    lines.push(
      '请立即向用户确认当前接手态势与下一步计划，并基于上述集成分支/worktree 直接接手推进（如需恢复自动执行可交回 Runner）。',
    );
    return lines.join('\n');
  }

  private buildResumePrompt(detail: GoalDetail, note: string): string {
    const phases = [...detail.phases].sort((a, b) => a.seq - b.seq);
    const activePhase =
      phases.find((phase) => phase.status === 'running') ??
      phases.find((phase) => phase.status === 'waiting_gate') ??
      phases.find((phase) => phase.status === 'pending') ??
      null;
    const completedPhases = phases.filter(
      (phase) => phase.status === 'done' || phase.status === 'skipped',
    );
    const unpassedRequired = detail.criteria.filter(
      (criterion) => criterion.required && criterion.status !== 'passed',
    );
    const lines = [
      'Goal 已从断点恢复，请基于当前阶段进度继续推进（不要重置或回退已完成阶段）：',
      `- 当前活跃阶段：${
        activePhase
          ? `${activePhase.title}（ID: ${activePhase.id}，状态: ${activePhase.status}）`
          : '无'
      }`,
      `- 已完成阶段：${
        completedPhases.length > 0
          ? completedPhases.map((phase) => `${phase.title}（${phase.status}）`).join('、')
          : '无'
      }`,
      `- 未完成必选验收项：${
        unpassedRequired.length > 0
          ? unpassedRequired
              .map((criterion) => `${criterion.title}（${criterion.status}）`)
              .join('、')
          : '无'
      }`,
      `- 原暂停原因：${detail.pauseReason?.trim() || '无'}`,
    ];
    if (note) lines.push(`- 用户补充说明：${note}`);
    const referencesBlock = renderGoalReferencesBlock(detail.references ?? []);
    if (referencesBlock) lines.push('', referencesBlock);
    lines.push('请接着当前阶段继续执行，不要从头开始。');
    return lines.join('\n');
  }

  private isUsableGoalRunnerSession(
    goalId: string,
    runnerSessionId: string | null | undefined,
  ): boolean {
    if (!runnerSessionId) return false;
    const session = this.db.getSession(runnerSessionId);
    if (!session) return false;
    if (session.goalId !== goalId || session.role !== 'commander') return false;
    return session.status !== 'failed' && session.status !== 'merged' && session.status !== 'done';
  }

  /**
   * Startup reconciliation. The store is the only writer of the restart pause
   * (`pauseRunningGoalsForRestart`: status flip + `control_plane_restart` event in
   * one transaction), and the DB boot path may already have run it before this
   * service exists. So this pass:
   *   1. pauses whatever is still `running` (no-op when the DB path already did it);
   *   2. adopts Goals the DB path paused in this same boot (last event is the restart
   *      pause written moments ago) to refresh their markdown ledger + WS state;
   *   3. returns early on a second call, so repeated/duplicate boot paths stay
   *      idempotent and never write a second pause event.
   */
  reconcileRunningGoalsOnStartup(): GoalDetail[] {
    if (this.startupReconciled) return [];
    this.startupReconciled = true;

    const pending = new Set<string>(this.goalStore.pauseRunningGoalsForRestart());
    const adoptSince = Date.now() - ADOPT_DB_RESTART_PAUSE_WINDOW_MS;
    for (const project of this.db.listProjects()) {
      for (const goal of this.goalStore.listGoals(project.id, { status: 'paused' })) {
        const updatedAt = Date.parse(goal.updatedAt ?? '');
        if (!Number.isFinite(updatedAt) || updatedAt < adoptSince) continue;
        const lastEvent = this.goalStore.listGoalEvents(goal.id).at(-1);
        if (lastEvent?.kind === 'paused' && lastEvent.payload?.reason === 'control_plane_restart') {
          pending.add(goal.id);
        }
      }
    }

    const recovered: GoalDetail[] = [];
    for (const goalId of pending) {
      const detail = this.goalStore.getGoalDetail(goalId);
      if (!detail) continue;
      this.syncLedger(goalId);
      this.broadcastGoal(goalId);
      recovered.push(this.goalStore.getGoalDetail(goalId) ?? detail);
    }
    return recovered;
  }

  /**
   * Post-acceptance auto-close. Returns the latest `GoalDetail` when the Goal was
   * archived `merged` (zero source changes, or an `autoMerge` project merged
   * cleanly), otherwise `null` so the caller keeps the `ready_to_merge` flow.
   */
  private async tryAutoMergeOnCompletion(goalId: string): Promise<GoalDetail | null> {
    const detail = this.goalStore.getGoalDetail(goalId);
    if (!detail) return null;
    const project = this.db.getProject(detail.projectId);
    if (!project) return null;

    let targetRepo: GoalTargetRepo;
    try {
      targetRepo = resolveGoalTargetRepo(project, detail.baseRepoId);
    } catch {
      return null;
    }
    const targetBranch = detail.baseBranch?.trim() || targetRepo.defaultBranch;

    const aheadCount = await this.countIntegrationCommitsAhead(
      targetRepo.repoPath,
      targetBranch,
      detail.integrationBranch,
    );
    const noSourceChanges = aheadCount === 0;

    if (!noSourceChanges && !project.autoMerge) return null;

    try {
      const { goal } = await this.mergeGoalToBaseBranch(goalId);
      return goal;
    } catch (err) {
      const code = err instanceof GoalServiceError ? err.code : undefined;
      if (noSourceChanges) {
        // Archiving a zero-diff Goal must not fail on git quirks; fall back to
        // the same `merged` bookkeeping the merge path performs.
        return this.archiveMergedWithoutSourceChanges(goalId, detail, targetRepo.repoPath);
      }
      if (code === 'merge_failed') {
        console.warn(
          `[goals] Auto-merge failed for ${goalId} (${detail.integrationBranch} -> ${targetBranch}); keeping ready_to_merge:`,
          err instanceof Error ? err.message : err,
        );
        return null;
      }
      throw err;
    }
  }

  /** `0` when the integration branch has no commits ahead of `targetBranch`. */
  private async countIntegrationCommitsAhead(
    repoPath: string,
    targetBranch: string,
    integrationBranch: string | null,
  ): Promise<number | null> {
    if (!integrationBranch) return 0;
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['rev-list', '--count', `${targetBranch}..${integrationBranch}`],
        { cwd: repoPath, windowsHide: true, maxBuffer: 1024 * 1024 },
      );
      const parsed = Number.parseInt(stdout.trim(), 10);
      return Number.isFinite(parsed) ? parsed : null;
    } catch {
      // Not a git repo / unknown refs -> treat as "no source changes to merge".
      return null;
    }
  }

  private async archiveMergedWithoutSourceChanges(
    goalId: string,
    detail: GoalDetail,
    repoPath: string,
  ): Promise<GoalDetail> {
    let worktreeRemoved = false;
    if (detail.integrationWorktreePath && detail.integrationBranch) {
      try {
        const removed = await removeGoalIntegrationWorktree({
          repoPath,
          worktreePath: detail.integrationWorktreePath,
          integrationBranch: detail.integrationBranch,
          deleteBranch: false,
        });
        worktreeRemoved = removed.worktreeRemoved;
      } catch (err) {
        console.warn('[goals] Failed to clean up Goal integration worktree:', err);
      }
    }
    this.goalStore.updateGoal(
      goalId,
      this.statusPatch(detail, 'merged', {
        completedAt: new Date().toISOString(),
        pauseReason: null,
        ...(worktreeRemoved ? { integrationWorktreePath: null } : {}),
      }),
    );
    this.emitGoalEvent(goalId, {
      kind: 'merged',
      actor: 'system',
      summary: `无源码改动，已归档完成（${detail.integrationBranch ?? '未创建集成分支'}）`,
      payload: {
        noSourceChanges: true,
        sourceBranch: detail.integrationBranch,
        targetBranch: detail.baseBranch,
        worktreeRemoved,
      },
    });
    this.syncLedger(goalId);
    this.broadcastGoal(goalId);
    return this.goalStore.getGoalDetail(goalId)!;
  }

  /**
   * Append the baseline-reference block to a handover markdown snapshot, so the
   * on-disk audit trail also pins what the next Runner generation was handed.
   * Idempotent: never appends twice, and a Goal without references is a no-op.
   */
  private appendReferencesToHandoverMarkdown(detail: GoalDetail, mdPath: string): void {
    const block = renderGoalReferencesBlock(detail.references ?? []);
    if (!block) return;
    try {
      const current = fs.readFileSync(mdPath, 'utf8');
      if (current.includes(GOAL_REFERENCE_BLOCK_HEADING)) return;
      fs.writeFileSync(mdPath, `${current.trimEnd()}\n\n${block}\n`, 'utf8');
    } catch (err) {
      console.warn('[goals] Failed to append reference block to handover.md:', err);
    }
  }

  /* ==================== CONVERSATION ==================== */

  /**
   * Full Runner conversation transcript for a Goal, oldest Runner session first.
   * Context rotations create a new Runner session, so the transcript stitches
   * every generation together to read as one continuous conversation.
   */
  getGoalTranscript(goalId: string): {
    goalId: string;
    currentRunnerSessionId: string | null;
    sessions: Array<{
      sessionId: string;
      seq: number;
      status: string;
      createdAt: string;
      updatedAt: string;
      events: SessionEvent[];
      streamingText: string;
    }>;
  } {
    const goal = this.goalStore.getGoal(goalId);
    if (!goal) throw new GoalServiceError(`Goal 不存在：${goalId}`, 404);
    const sessions = this.goalStore.listGoalRunnerSessionIds(goalId).map((row, index) => ({
      sessionId: row.id,
      seq: index + 1,
      status: row.status,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      events: this.db.listSessionEvents(row.id),
      streamingText: this.orchestrator.getSessionStreamingText(row.id),
    }));
    return {
      goalId,
      currentRunnerSessionId: goal.runnerSessionId ?? null,
      sessions,
    };
  }

  /**
   * Sync a Runner engine/model change onto the bound Runner session.
   * - Same engine, different model: update the session model in place so the next
   *   turn (including while running) uses the new model.
   * - Cross-engine switch: the old provider session is invalid, so cancel any
   *   active turn and unbind the session pointer (history is preserved). The next
   *   direct-chat message or resume lazily creates a fresh Runner on the new engine
   *   carrying the Goal's system prompt and dynamic state summary.
   */
  private applyRunnerModelSwitchToSession(
    goalId: string,
    prevRunnerSessionId: string | null,
    updated: GoalDetail,
  ): GoalDetail {
    if (!prevRunnerSessionId) return updated;
    const session = this.db.getSession(prevRunnerSessionId);
    if (!session || session.role !== 'commander' || session.goalId !== goalId) return updated;
    const targetHarnessId = updated.runnerHarnessId ?? null;
    const targetModelId = updated.runnerModelId ?? null;
    if (targetHarnessId && targetHarnessId !== session.harnessId) {
      if (
        session.status === 'running' ||
        session.status === 'queued' ||
        session.status === 'waiting_approval'
      ) {
        try {
          this.orchestrator.cancelSession(session.id);
        } catch (err) {
          console.warn('[goals] Failed to cancel old Goal Runner on engine switch:', err);
        }
      }
      this.goalStore.updateGoal(goalId, { runnerSessionId: null });
      return this.goalStore.getGoalDetail(goalId) ?? updated;
    }
    if (targetModelId && targetModelId !== session.modelId) {
      const nextSession = this.db.updateSession(session.id, { modelId: targetModelId });
      if (nextSession) this.broadcast({ type: 'session.updated', session: nextSession });
    }
    return this.goalStore.getGoalDetail(goalId) ?? updated;
  }

  /**
   * Send a user message to the Goal's Runner. The message is always persisted as
   * a Goal Note first (so it survives a missed wakeup). By default the message is
   * delivered to the Goal Runner in ANY Goal status: `running` wakes it normally,
   * while non-running Goals (draft / paused / waiting_human / ready_to_merge /
   * failed / merged / aborted) enter direct-chat mode — the Goal status is left
   * untouched and no patrol push is triggered. Pass `noteOnly: true` to only record
   * the note, or `resume: true` on `paused` / `waiting_human` / `failed` to resume
   * the Goal through the regular control flow.
   */
  async sendGoalMessage(
    goalId: string,
    input: {
      text?: string;
      prompt?: string;
      attachments?: ImageAttachment[];
      files?: FileAttachment[];
      mode?: 'queue' | 'interrupt';
      resume?: boolean;
      noteOnly?: boolean;
    },
  ): Promise<{
    ok: true;
    delivered: boolean;
    noteRecorded: boolean;
    mode: 'queue' | 'interrupt';
    resumed: boolean;
    goalStatus: GoalStatus;
    goal: GoalDetail;
    runnerSessionId?: string | null;
  }> {
    const detail = this.goalStore.getGoalDetail(goalId);
    if (!detail) throw new GoalServiceError(`Goal 不存在：${goalId}`, 404);
    const text = (input.text ?? input.prompt ?? '').trim();
    const attachments = input.attachments ?? [];
    const files = input.files ?? [];
    if (!text && attachments.length === 0 && files.length === 0) {
      throw new GoalServiceError('消息内容不能为空', 400);
    }
    const mode: 'queue' | 'interrupt' = input.mode ?? 'queue';

    const noteSummaryParts = [text || '（仅附件消息）'];
    if (attachments.length > 0) noteSummaryParts.push(`图片 ${attachments.length} 张`);
    if (files.length > 0) noteSummaryParts.push(`文件 ${files.length} 个`);
    this.emitGoalEvent(goalId, {
      kind: 'resumed',
      actor: 'user',
      summary: `用户消息：${noteSummaryParts.join(' · ')}`,
      payload: {
        action: 'user_message',
        text,
        attachmentCount: attachments.length,
        fileCount: files.length,
        ...(input.noteOnly === true ? { noteOnly: true } : {}),
      },
    });
    this.syncLedger(goalId);
    this.broadcastGoal(goalId);

    const current = this.goalStore.getGoalDetail(goalId) ?? detail;
    if (input.noteOnly === true) {
      return {
        ok: true,
        delivered: false,
        noteRecorded: true,
        mode,
        resumed: false,
        goalStatus: current.status,
        goal: current,
        runnerSessionId: current.runnerSessionId ?? null,
      };
    }

    if (
      input.resume === true &&
      (current.status === 'paused' ||
        current.status === 'waiting_human' ||
        current.status === 'failed')
    ) {
      await this.controlGoal(goalId, { action: 'resume', note: text || '用户消息触发恢复' });
      const afterResume = this.goalStore.getGoalDetail(goalId)!;
      return {
        ok: true,
        delivered: true,
        noteRecorded: true,
        mode,
        resumed: true,
        goalStatus: afterResume.status,
        goal: afterResume,
        runnerSessionId: afterResume.runnerSessionId ?? null,
      };
    }

    const isRunning = current.status === 'running';
    const wakeMessage = text || '用户发送了新的参考附件，请查收并继续推进。';
    try {
      const session = await this.orchestrator.sendGoalRunnerWakeup(goalId, wakeMessage, {
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(files.length > 0 ? { files } : {}),
        mode,
        source: 'user',
        ...(isRunning ? {} : { allowNonRunning: true }),
      });
      const after = this.goalStore.getGoalDetail(goalId) ?? current;
      return {
        ok: true,
        delivered: true,
        noteRecorded: true,
        mode,
        resumed: false,
        goalStatus: after.status,
        goal: after,
        runnerSessionId: session?.id ?? null,
      };
    } catch (err) {
      // Note is already persisted; report a delivery failure without losing it.
      throw new GoalServiceError(
        `消息已记录到 Goal 笔记，但投递给 Runner 失败：${
          err instanceof Error ? err.message : String(err)
        }`,
        409,
        'message_delivery_failed',
      );
    }
  }

  /* ==================== GOAL ASSET HELPERS ==================== */

  /** Project repo root plus every sub-repository workspace root. */
  private collectProjectRepoRoots(project: Project): string[] {
    const roots = new Set<string>();
    const add = (value: string | null | undefined): void => {
      const trimmed = (value ?? '').trim();
      if (trimmed) roots.add(path.resolve(trimmed));
    };
    add(project.repoPath);
    for (const repo of Array.isArray(project.repos) ? project.repos : []) {
      const rel = (repo?.relPath ?? '').trim();
      if (!rel) continue;
      try {
        add(resolveWorkspaceRepoRoot(project.repoPath, project.repos ?? [], repo.repoId).repoRoot);
      } catch {
        add(path.join(project.repoPath, rel));
      }
    }
    return [...roots];
  }

  /** All roots an absolute local artifact path may live in (strict containment). */
  private collectGoalAllowedRoots(project: Project, detail: GoalDetail): string[] {
    const roots = new Set<string>();
    for (const root of this.collectProjectRepoRoots(project)) roots.add(root);
    const add = (value: string | null | undefined): void => {
      const trimmed = (value ?? '').trim();
      if (trimmed) roots.add(path.resolve(trimmed));
    };
    add(detail.integrationWorktreePath);
    try {
      add(this.goalFiles.getGoalDir(detail.projectId, detail.id));
    } catch {
      // ignore unresolvable goal dir
    }
    add(this.uploadsDir);
    // Controlled `os.tmpdir()` subdirs only (never `os.tmpdir()` itself).
    for (const dir of listControlledTempRoots()) roots.add(dir);
    return [...roots];
  }

  /**
   * Persist references pointing at readable local files outside the project
   * repo/goal dir by copying them into `<goalDir>/references/`. Deterministic
   * names keep repeated calls idempotent; in-repo paths are kept untouched.
   */
  private persistGoalReferenceAssets(
    project: Project,
    goalId: string,
    references: GoalArtifactRefInput[],
    integrationWorktreePath?: string | null,
  ): GoalArtifactRefInput[] {
    if (references.length === 0) return references;
    const goalDir = path.resolve(this.goalFiles.getGoalDir(project.id, goalId));
    const repoRoots = this.collectProjectRepoRoots(project);
    if (integrationWorktreePath && integrationWorktreePath.trim()) {
      repoRoots.push(path.resolve(integrationWorktreePath.trim()));
    }
    return references.map((ref) => {
      const normalized = normalizeLocalArtifactPath(ref.path);
      if (!normalized || !isAbsoluteLocalArtifactPath(normalized)) return ref;
      const abs = path.resolve(normalized);
      if (isPathInsideRoot(abs, goalDir)) return ref;
      if (repoRoots.some((root) => isPathInsideRoot(abs, root))) return ref;
      try {
        const stat = fs.statSync(abs);
        if (!stat.isFile()) return ref;
      } catch {
        return ref;
      }
      try {
        const relPath = this.goalFiles.persistReferenceFromPath(project.id, goalId, abs);
        return { ...ref, path: relPath };
      } catch (err) {
        console.warn('[goals] Failed to persist reference asset:', err);
        return ref;
      }
    });
  }

  private syncReferencesInPlanMd(
    planMd: string | null | undefined,
    references: ReadonlyArray<Pick<GoalArtifactRef, 'path'> & Partial<GoalArtifactRef>>,
  ): string | undefined {
    if (typeof planMd !== 'string') return undefined;
    const block = renderGoalReferencesBlock(references as GoalArtifactRef[]);
    if (!block) return planMd;
    const headingIdx = planMd.indexOf(GOAL_REFERENCE_BLOCK_HEADING);
    if (headingIdx === -1) return planMd;
    return `${planMd.slice(0, headingIdx).replace(/\s+$/, '')}\n\n${block}\n`;
  }

  /**
   * Upload a reference file directly into `<goalDir>/references/`, append it to
   * the Goal's references, and persist DB + plan.md.
   */
  async uploadGoalReference(
    goalId: string,
    input: { fileName: string; content: Uint8Array; label?: string; note?: string },
  ): Promise<{ reference: GoalArtifactRef; goal: GoalDetail }> {
    const detail = this.goalStore.getGoalDetail(goalId);
    if (!detail) throw new GoalServiceError(`Goal 不存在：${goalId}`, 404);
    const fileName = (input.fileName ?? '').trim();
    if (!fileName) throw new GoalServiceError('缺少文件名 fileName', 400, 'invalid_file_name');
    const content = input.content;
    if (!content || content.length === 0) {
      throw new GoalServiceError('上传文件不能为空', 400, 'empty_file');
    }
    if (content.length > MAX_GOAL_REFERENCE_UPLOAD_BYTES) {
      throw new GoalServiceError('文件超过 30 MB 上限', 413, 'file_too_large');
    }
    if (!isAllowedGoalReferenceFileName(fileName)) {
      throw new GoalServiceError(
        `不支持的文件类型：${path.extname(fileName) || '（无扩展名）'}`,
        400,
        'unsupported_file_type',
      );
    }
    const relPath = this.goalFiles.writeReferenceFile(
      detail.projectId,
      goalId,
      fileName,
      content,
    );
    const existing = detail.references ?? [];
    const nextReferences: GoalArtifactRefInput[] = existing.map((ref) => ({
      id: ref.id,
      kind: ref.kind,
      path: ref.path,
      ...(ref.title !== undefined ? { title: ref.title } : {}),
      ...(ref.note !== undefined ? { note: ref.note } : {}),
    }));
    const label = input.label?.trim();
    const note = input.note?.trim();
    nextReferences.push({
      path: relPath,
      ...(label ? { title: label } : {}),
      ...(note ? { note } : {}),
    });
    const updated = await this.updateGoal(goalId, { references: nextReferences });
    const reference =
      updated.references.find((ref) => ref.path === relPath) ??
      updated.references[updated.references.length - 1];
    return { reference, goal: updated };
  }

  private static readonly REPORT_IMAGE_RE =
    /!\[([^\]]*)\]\(\s*(<[^>]*>|[^)\s]+)(\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g;

  /**
   * Rewrite local Markdown image targets (`![alt](path)`) so they point at
   * persisted copies under `<goalDir>/reports/assets/`, copying external local
   * files (absolute, `file:///`, repo-relative, `references/...`, controlled
   * tmp attachments) into the Goal's reports dir first.
   */
  private ingestReportMarkdownAssets(
    detail: GoalDetail,
    project: Project,
    markdown: string,
  ): string {
    const goalDir = path.resolve(this.goalFiles.getGoalDir(detail.projectId, detail.id));
    const reportsDir = path.resolve(goalDir, 'reports');
    const assetsDir = path.resolve(reportsDir, 'assets');
    const referencesDir = path.resolve(goalDir, SUBDIR_REFERENCES);
    const allowedRoots = this.collectGoalAllowedRoots(project, detail);
    const isFile = (abs: string): boolean => {
      try {
        return fs.statSync(abs).isFile();
      } catch {
        return false;
      }
    };
    const resolveSource = (
      rawTarget: string,
    ): { source: string; alreadyAsset: boolean } | null => {
      const normalized = normalizeLocalArtifactPath(rawTarget);
      if (!normalized) return null;
      if (/^(?:https?:|data:|blob:|mailto:)/i.test(normalized)) return null;
      if (normalized.startsWith('/api/')) return null;

      if (isAbsoluteLocalArtifactPath(normalized)) {
        const abs = path.resolve(normalized);
        if (!allowedRoots.some((root) => isPathInsideRoot(abs, root))) return null;
        if (!isFile(abs)) return null;
        return { source: abs, alreadyAsset: isPathInsideRoot(abs, assetsDir) };
      }

      if (normalized.startsWith('reports/assets/')) {
        const rel = normalized.slice('reports/assets/'.length);
        if (!isSafeRelPath(rel)) return null;
        const abs = path.resolve(assetsDir, rel);
        if (!isPathInsideRoot(abs, assetsDir) || !isFile(abs)) return null;
        return { source: abs, alreadyAsset: true };
      }
      if (normalized.startsWith('assets/')) {
        const rel = normalized.slice('assets/'.length);
        if (!isSafeRelPath(rel)) return null;
        const abs = path.resolve(assetsDir, rel);
        if (isPathInsideRoot(abs, assetsDir) && isFile(abs)) {
          return { source: abs, alreadyAsset: true };
        }
      }
      if (normalized.startsWith(`${SUBDIR_REFERENCES}/`)) {
        const rel = normalized.slice(SUBDIR_REFERENCES.length + 1);
        if (!isSafeRelPath(rel)) return null;
        const abs = path.resolve(referencesDir, rel);
        if (isPathInsideRoot(abs, referencesDir) && isFile(abs)) {
          return { source: abs, alreadyAsset: false };
        }
      }
      if (normalized === 'reports/report.md') return null;

      const bases: string[] = [reportsDir, goalDir, ...this.collectProjectRepoRoots(project)];
      if (detail.integrationWorktreePath && detail.integrationWorktreePath.trim()) {
        bases.push(path.resolve(detail.integrationWorktreePath.trim()));
      }
      for (const base of bases) {
        const abs = path.resolve(base, normalized);
        if (!isPathInsideRoot(abs, base)) continue;
        if (!allowedRoots.some((root) => isPathInsideRoot(abs, root))) continue;
        if (!isFile(abs)) continue;
        if (isPathInsideRoot(abs, assetsDir)) return { source: abs, alreadyAsset: true };
        return { source: abs, alreadyAsset: false };
      }
      return null;
    };

    return markdown.replace(
      GoalService.REPORT_IMAGE_RE,
      (match: string, alt: string, rawTarget: string, titlePart?: string) => {
        const cleaned = rawTarget.trim().replace(/^<|>$/g, '');
        if (!cleaned || /^(?:https?:|data:|\/api\/)/i.test(cleaned)) return match;
        const resolved = resolveSource(cleaned);
        if (!resolved) return match;
        let canonical: string;
        if (resolved.alreadyAsset) {
          const rel = path.relative(assetsDir, resolved.source).split(path.sep).join('/');
          canonical = `assets/${rel}`;
        } else {
          try {
            canonical = this.goalFiles.ingestReportAssetFromPath(
              detail.projectId,
              detail.id,
              resolved.source,
            );
          } catch (err) {
            console.warn('[goals] Failed to ingest report image:', err);
            return match;
          }
        }
        return `![${alt}](${canonical}${titlePart ?? ''})`;
      },
    );
  }

  /* ==================== ARTIFACT PREVIEW ==================== */

  /**
   * Resolve a Goal artifact/evidence path to a servable local file. Only the
   * project / sub-repo roots, the Goal's integration worktree, the Goal data dir
   * and the uploads root are reachable; everything else is 403 `artifact_forbidden`.
   */
  resolveGoalArtifactFile(
    goalId: string,
    rawPath: string,
  ): { filePath: string; contentType: string; isSandboxedMarkup: boolean } {
    const detail = this.goalStore.getGoalDetail(goalId);
    if (!detail) throw new GoalServiceError(`Goal 不存在：${goalId}`, 404);
    const project = this.db.getProject(detail.projectId);
    if (!project) throw new GoalServiceError(`项目不存在：${detail.projectId}`, 404);

    const requested = (rawPath ?? '').trim();
    if (!requested) throw new GoalServiceError('缺少资源路径参数 path', 400);
    const normalized = normalizeLocalArtifactPath(requested);
    if (!normalized) {
      throw new GoalServiceError('资源路径非法', 403, 'artifact_forbidden');
    }

    const goalDir = path.resolve(this.goalFiles.getGoalDir(detail.projectId, detail.id));
    const repoRoots = this.collectProjectRepoRoots(project);
    const allowedRoots = this.collectGoalAllowedRoots(project, detail);
    const existsAsFile = (candidate: string): boolean => {
      try {
        return fs.statSync(candidate).isFile();
      } catch {
        return false;
      }
    };

    let resolved: string | undefined;
    if (isAbsoluteLocalArtifactPath(normalized)) {
      const abs = path.resolve(normalized);
      if (allowedRoots.some((root) => isPathInsideRoot(abs, root))) resolved = abs;
    } else {
      // Ordered safe resolution: goal dir, its reports dir, project repo, sub-repos,
      // then the Goal integration worktree. Each candidate must stay inside its base.
      const relativeRoots: string[] = [
        goalDir,
        path.resolve(goalDir, 'reports'),
        ...repoRoots,
      ];
      if (detail.integrationWorktreePath && detail.integrationWorktreePath.trim()) {
        relativeRoots.push(path.resolve(detail.integrationWorktreePath.trim()));
      }
      let fallback: string | undefined;
      for (const root of relativeRoots) {
        const candidate = path.resolve(root, normalized);
        if (candidate === root || !isPathInsideRoot(candidate, root)) continue;
        if (!allowedRoots.some((allowed) => isPathInsideRoot(candidate, allowed))) continue;
        if (!fallback) fallback = candidate;
        if (existsAsFile(candidate)) {
          resolved = candidate;
          break;
        }
      }
      if (!resolved) resolved = fallback;
    }
    if (!resolved) {
      throw new GoalServiceError('资源路径超出允许范围', 403, 'artifact_forbidden');
    }

    // Symlink-safe check: the real path of an existing target must stay inside
    // at least one real allowed root.
    try {
      const realTarget = fs.realpathSync(resolved);
      const realRoots = allowedRoots
        .map((root) => {
          try {
            return fs.realpathSync(root);
          } catch {
            return null;
          }
        })
        .filter((root): root is string => Boolean(root));
      if (
        realRoots.length > 0 &&
        !realRoots.some((root) => isPathInsideRoot(realTarget, root))
      ) {
        throw new GoalServiceError('资源路径超出允许范围', 403, 'artifact_forbidden');
      }
    } catch (err) {
      if (err instanceof GoalServiceError) throw err;
      // Missing target: fall through to the 404 below.
    }

    const contentType = GOAL_ARTIFACT_MIME_TYPES[path.extname(resolved).toLowerCase()];
    if (!contentType) {
      throw new GoalServiceError(
        `不支持预览的资源类型：${path.extname(resolved) || '（无扩展名）'}`,
        403,
        'artifact_forbidden',
      );
    }

    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolved);
    } catch {
      throw new GoalServiceError(`资源不存在：${requested}`, 404, 'artifact_not_found');
    }
    if (!stat.isFile()) {
      throw new GoalServiceError(`资源不存在：${requested}`, 404, 'artifact_not_found');
    }

    return {
      filePath: resolved,
      contentType,
      isSandboxedMarkup: GOAL_ARTIFACT_SANDBOXED_MARKUP_EXTENSIONS.has(
        path.extname(resolved).toLowerCase(),
      ),
    };
  }

  private goalArtifactAllowedRoots(project: Project, detail: GoalDetail): string[] {
    return this.collectGoalAllowedRoots(project, detail);
  }

  /* ==================== MERGE ==================== */

  async mergeGoalToBaseBranch(
    goalId: string,
    opts: { deleteWorktree?: boolean } = {},
  ): Promise<{ goal: GoalDetail; merge: GoalMergeInfo }> {
    const detail = this.goalStore.getGoalDetail(goalId);
    if (!detail) throw new GoalServiceError(`Goal 不存在：${goalId}`, 404);
    if (detail.status === 'merged' || detail.status === 'aborted') {
      throw new GoalServiceError(`Goal 当前状态为 ${detail.status}，无法合并`, 409);
    }
    const project = this.db.getProject(detail.projectId);
    if (!project) throw new GoalServiceError(`项目不存在：${detail.projectId}`, 404);

    const check = this.goalStore.checkRequiredCriteriaPassed(goalId);
    if (!check.ok) {
      const titles = check.unpassed.map((criterion) => `「${criterion.title}」`).join('、');
      throw new GoalServiceError(
        `必填验收标准尚未全部通过（剩余 ${check.unpassed.length} 项：${titles}），拒绝合入`,
        409,
        'criteria_not_passed',
      );
    }
    if (!detail.integrationBranch) {
      throw new GoalServiceError('Goal 尚未创建集成分支，无法合并', 409);
    }
    const targetRepo = resolveGoalTargetRepo(project, detail.baseRepoId);
    const targetBranch = detail.baseBranch?.trim() || targetRepo.defaultBranch;

    let sourceAheadCount: number | null = null;
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['rev-list', '--count', `${targetBranch}..${detail.integrationBranch}`],
        { cwd: targetRepo.repoPath, windowsHide: true, maxBuffer: 1024 * 1024 },
      );
      const parsed = Number.parseInt(stdout.trim(), 10);
      sourceAheadCount = Number.isFinite(parsed) ? parsed : null;
    } catch {
      sourceAheadCount = null;
    }
    let targetHeadBefore = '';
    try {
      const { stdout } = await execFileAsync('git', ['rev-parse', targetBranch], {
        cwd: targetRepo.repoPath,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
      });
      targetHeadBefore = stdout.trim();
    } catch {
      targetHeadBefore = '';
    }

    const commitMessage = `merge(goal ${detail.id}): ${detail.title} → ${targetBranch}`;
    const res = await mergeBranchIntoTarget({
      repoPath: targetRepo.repoPath,
      sourceBranch: detail.integrationBranch,
      targetBranch,
      worktreePath: detail.integrationWorktreePath ?? null,
      commitMessage,
    });
    let mergeCommitSha = res.commitSha;
    if (!res.merged && sourceAheadCount !== 0) {
      const mergeError = res.error || '未知错误';
      this.triggerPatrolAnomaly({
        goalId,
        kind: 'merge_failed',
        errorCode: 'merge_failed',
        errorMessage: mergeError,
      });
      throw new GoalServiceError(
        `合并集成分支失败（集成分支 ${detail.integrationBranch} 已保留）：${mergeError}`,
        409,
        'merge_failed',
      );
    }
    let noSourceChanges = !res.merged;
    if (res.merged) {
      try {
        const { stdout } = await execFileAsync('git', ['rev-parse', targetBranch], {
          cwd: targetRepo.repoPath,
          windowsHide: true,
          maxBuffer: 1024 * 1024,
        });
        const targetHeadAfter = stdout.trim();
        noSourceChanges = Boolean(targetHeadBefore) && targetHeadAfter === targetHeadBefore;
        if (noSourceChanges && !mergeCommitSha) mergeCommitSha = targetHeadAfter.slice(0, 7);
      } catch {
        noSourceChanges = false;
      }
    } else if (!mergeCommitSha) {
      mergeCommitSha = targetHeadBefore.slice(0, 7);
    }

    const deleteWorktree = opts.deleteWorktree !== false;
    let worktreeRemoved = false;
    let branchRemoved = false;
    if (deleteWorktree && detail.integrationWorktreePath) {
      try {
        const removed = await removeGoalIntegrationWorktree({
          repoPath: targetRepo.repoPath,
          worktreePath: detail.integrationWorktreePath,
          integrationBranch: detail.integrationBranch,
          deleteBranch: false,
        });
        worktreeRemoved = removed.worktreeRemoved;
        branchRemoved = removed.branchRemoved;
      } catch (err) {
        console.warn('[goals] Failed to clean up Goal integration worktree:', err);
      }
    }

    this.goalStore.updateGoal(
      goalId,
      this.statusPatch(detail, 'merged', {
        completedAt: new Date().toISOString(),
        pauseReason: null,
        ...(worktreeRemoved ? { integrationWorktreePath: null } : {}),
      }),
    );
    this.emitGoalEvent(goalId, {
      kind: 'merged',
      actor: 'user',
      summary: noSourceChanges
        ? `无源码改动，已归档完成（${detail.integrationBranch}）`
        : `已将 ${detail.integrationBranch} 合入 ${targetBranch}（${mergeCommitSha}）`,
      payload: {
        commitSha: mergeCommitSha,
        sourceBranch: detail.integrationBranch,
        targetBranch,
        worktreeRemoved,
        noSourceChanges,
      },
    });
    this.syncLedger(goalId);
    this.broadcastGoal(goalId);

    return {
      goal: this.goalStore.getGoalDetail(goalId)!,
      merge: {
        commitSha: mergeCommitSha,
        sourceBranch: detail.integrationBranch,
        targetBranch,
        worktreeRemoved,
        branchRemoved,
      },
    };
  }

  /* ==================== RUNNER LEDGER OPERATIONS ==================== */

  async updatePlanFromRunner(
    goalId: string,
    input: RunnerPlanUpdateInput,
  ): Promise<GoalDetail> {
    const detail = this.goalStore.getGoalDetail(goalId);
    if (!detail) throw new GoalServiceError(`Goal 不存在：${goalId}`, 404);

    const phaseUpdates: Array<{
      phaseId: string;
      status?: GoalPhaseStatus;
      summary?: string | null;
    }> = [];
    if (Array.isArray(input.phases) && input.phases.length > 0) {
      for (const phase of input.phases) {
        phaseUpdates.push({
          phaseId: phase.phaseId,
          status: phase.status ?? phase.phaseStatus,
          summary: phase.summary ?? phase.phaseSummary,
        });
      }
    } else if (input.phaseId) {
      phaseUpdates.push({
        phaseId: input.phaseId,
        status: input.status ?? input.phaseStatus,
        summary: input.summary ?? input.phaseSummary,
      });
    }

    // Parse and validate the whole batch against a simulated phase state first,
    // so a rejected request never leaves planMd or earlier phases half-written.
    const parsedUpdates = phaseUpdates
      .map((update) => {
        const phase = detail.phases.find((item) => item.id === update.phaseId);
        if (!phase) throw new GoalServiceError(`阶段不存在：${update.phaseId}`, 404);
        const status = update.status ? GoalPhaseStatusSchema.parse(update.status) : undefined;
        return { phase, status, summary: update.summary };
      })
      .sort((a, b) => a.phase.seq - b.phase.seq);

    const simulatedStatuses = new Map<string, GoalPhaseStatus>(
      detail.phases.map((phase) => [phase.id, phase.status]),
    );
    for (const update of parsedUpdates) {
      const { phase, status } = update;
      if (status === 'done') {
        const alreadyDone = simulatedStatuses.get(phase.id) === 'done';
        if (phase.gateType === 'manual' && !alreadyDone) {
          throw new GoalServiceError(
            `阶段「${phase.title}」是人工门禁阶段，不能直接标为 done；请先置为 waiting_gate 等待人工 approve_gate`,
            409,
            'manual_gate_required',
          );
        }
        const unmet = detail.criteria.filter(
          (criterion) =>
            criterion.phaseId === phase.id &&
            criterion.required &&
            criterion.status !== 'passed',
        );
        if (unmet.length > 0) {
          const details = unmet
            .map((criterion) => `「${criterion.title}」(${criterion.status})`)
            .join('、');
          throw new GoalServiceError(
            `阶段「${phase.title}」存在未通过的必选验收项：${details}，不能标为 done`,
            409,
            'phase_criteria_unmet',
          );
        }
      } else if (status === 'running') {
        const blockers = detail.phases
          .filter((item) => item.seq < phase.seq)
          .filter((item) => {
            const current = simulatedStatuses.get(item.id) ?? item.status;
            return current !== 'done' && current !== 'skipped';
          });
        if (blockers.length > 0) {
          const titles = blockers.map((item) => `「${item.title}」`).join('、');
          throw new GoalServiceError(
            `阶段「${phase.title}」的前置阶段尚未完成或跳过：${titles}，不能标为 running`,
            409,
            'phase_predecessor_incomplete',
          );
        }
      }
      if (status) simulatedStatuses.set(phase.id, status);
    }

    let changed = false;

    // Only planMd + phase status/summary are writable from the Runner; the
    // contract fields (objective/nonGoals/criteria/guardrails) are never read.
    if (input.planMd !== undefined) {
      this.goalStore.updateGoal(goalId, { planMd: input.planMd });
      const updatedForPlan = this.goalStore.getGoalDetail(goalId) ?? detail;
      const version = this.goalFiles.savePlanVersion(
        detail.projectId,
        goalId,
        input.planMd,
        updatedForPlan,
      );
      this.emitGoalEvent(goalId, {
        kind: 'phase_changed',
        actor: 'runner',
        summary: `Plan 已更新为 v${version.version}`,
        payload: { planVersion: version.version },
      });
      changed = true;
    }

    let enteredGatePhase: GoalPhase | null = null;
    for (const update of parsedUpdates) {
      const { phase, status } = update;
      this.goalStore.updatePhaseStatus(goalId, phase.id, {
        ...(status ? { status } : {}),
        ...(update.summary !== undefined ? { summary: update.summary } : {}),
      });
      this.emitGoalEvent(goalId, {
        kind: 'phase_changed',
        actor: 'runner',
        summary: `阶段「${phase.title}」更新${status ? `为 ${status}` : ''}`,
        payload: { phaseId: phase.id, ...(status ? { status } : {}) },
      });
      if (status === 'waiting_gate' && phase.status !== 'waiting_gate') {
        enteredGatePhase = phase;
      }
      changed = true;
    }

    // A manual gate entered by the Runner moves the Goal to `waiting_human` and
    // notifies the human (WS approval event + channel attention callback).
    if (enteredGatePhase && detail.status === 'running') {
      const gateSummary = `阶段「${enteredGatePhase.title}」等待人工门禁确认`;
      this.goalStore.updateGoal(
        goalId,
        this.statusPatch(detail, 'waiting_human', { pauseReason: 'manual_gate' }),
      );
      this.emitGoalEvent(goalId, {
        kind: 'escalated',
        actor: 'runner',
        summary: gateSummary,
        payload: { phaseId: enteredGatePhase.id, reason: 'manual_gate' },
      });
      this.broadcast({
        type: 'goal.approval_required',
        projectId: detail.projectId,
        goalId,
        reason: gateSummary,
        actions: ['approve_gate', 'pause', 'abort'],
      });
      this.notifyAttention({
        goalId,
        projectId: detail.projectId,
        title: detail.title,
        kind: 'waiting_human',
        summary: gateSummary,
        actions: [
          { label: '批准门禁继续', action: 'approve_gate' },
          { label: '暂停', action: 'pause' },
          { label: '终止', action: 'abort' },
        ],
      });
    }

    if (changed) {
      this.syncLedger(goalId);
      this.broadcastGoal(goalId);
    }
    return this.goalStore.getGoalDetail(goalId) ?? detail;
  }

  async upsertTodoFromRunner(
    goalId: string,
    input: RunnerTodoUpsertInput,
  ): Promise<GoalTodo & { todo: GoalTodo; goal: GoalDetail }> {
    const detail = this.goalStore.getGoalDetail(goalId);
    if (!detail) throw new GoalServiceError(`Goal 不存在：${goalId}`, 404);
    let title = (input.title ?? '').trim();
    if (!title && input.id) {
      title = detail.todos.find((todo) => todo.id === input.id)?.title?.trim() ?? '';
    }
    if (!title) throw new GoalServiceError('todo 缺少 title', 400);
    const status: GoalTodoStatus | undefined = input.status
      ? GoalTodoStatusSchema.parse(input.status)
      : undefined;

    const todo = this.goalStore.upsertTodoByRunner(goalId, {
      ...(input.id ? { id: input.id } : {}),
      ...(input.phaseId !== undefined ? { phaseId: input.phaseId } : {}),
      ...(input.seq !== undefined ? { seq: input.seq } : {}),
      title,
      ...(input.detail !== undefined ? { detail: input.detail } : {}),
      ...(status ? { status } : {}),
      ...(input.operatorSessionId !== undefined ? { operatorSessionId: input.operatorSessionId } : {}),
      ...(input.resultSummary !== undefined ? { resultSummary: input.resultSummary } : {}),
    });
    if (!todo) throw new GoalServiceError(`Goal 不存在：${goalId}`, 404);

    this.emitGoalEvent(goalId, {
      kind: 'todo_updated',
      actor: 'runner',
      summary: `Todo「${todo.title}」→ ${todo.status}`,
      payload: { todoId: todo.id, status: todo.status },
    });
    this.syncLedger(goalId);
    this.broadcastGoal(goalId);
    return { ...todo, todo, goal: this.goalStore.getGoalDetail(goalId)! };
  }

  async recordCriterionResultFromRunner(
    goalId: string,
    input: RunnerCriterionInput,
  ): Promise<
    GoalCriterion & {
      criterion: GoalCriterion;
      goal: GoalDetail;
      autoAdvanced?: GoalAutoAdvanceInfo;
    }
  > {
    const detail = this.goalStore.getGoalDetail(goalId);
    if (!detail) throw new GoalServiceError(`Goal 不存在：${goalId}`, 404);
    const criterion = detail.criteria.find((item) => item.id === input.criterionId);
    if (!criterion) {
      throw new GoalServiceError(`验收标准不存在：${input.criterionId}`, 404);
    }
    const status = GoalCriterionStatusSchema.parse(input.status);
    let evidencePath = input.evidencePath;
    if (input.evidenceContent !== undefined) {
      const fileName = input.evidenceFileName?.trim() || `${criterion.id}.log`;
      evidencePath = this.goalFiles.writeEvidenceFile(
        detail.projectId,
        goalId,
        fileName,
        input.evidenceContent,
      );
    }
    const summary = input.summary;
    const recorded = this.goalStore.recordCriterionResult(goalId, input.criterionId, {
      status,
      ...(summary !== undefined ? { summary } : {}),
      ...(evidencePath !== undefined ? { evidencePath } : {}),
      ...(input.evidenceArtifacts !== undefined
        ? { evidenceArtifacts: input.evidenceArtifacts }
        : {}),
      ...(input.lastOutputExcerpt !== undefined
        ? { lastOutputExcerpt: input.lastOutputExcerpt }
        : {}),
    });
    if (!recorded) throw new GoalServiceError(`验收标准不存在：${input.criterionId}`, 404);

    this.emitGoalEvent(goalId, {
      kind: 'criterion_verified',
      actor: 'runner',
      summary: `验收标准「${criterion.title}」→ ${status}`,
      payload: {
        criterionId: criterion.id,
        status,
        ...(summary ? { summary } : {}),
        ...(evidencePath ? { evidencePath } : {}),
        ...(input.evidenceArtifacts && input.evidenceArtifacts.length > 0
          ? { evidenceArtifacts: input.evidenceArtifacts.map((ref) => ref.path) }
          : {}),
      },
    });

    const autoAdvanced =
      status === 'passed'
        ? await this.maybeAdvanceAutoPhase(goalId, criterion.phaseId ?? null)
        : undefined;
    this.syncLedger(goalId);
    this.broadcastGoal(goalId);
    return {
      ...recorded,
      criterion: recorded,
      goal: this.goalStore.getGoalDetail(goalId)!,
      ...(autoAdvanced ? { autoAdvanced } : {}),
    };
  }

  private async maybeAdvanceAutoPhase(
    goalId: string,
    criterionPhaseId: string | null,
  ): Promise<GoalAutoAdvanceInfo | undefined> {
    const detail = this.goalStore.getGoalDetail(goalId);
    if (!detail || detail.status !== 'running') return undefined;

    const sortedPhases = [...detail.phases].sort((a, b) => a.seq - b.seq);
    const runningPhase = sortedPhases.find((phase) => phase.status === 'running');
    if (!runningPhase) return undefined;
    if (criterionPhaseId && criterionPhaseId !== runningPhase.id) return undefined;
    if (runningPhase.gateType !== 'auto') return undefined;

    const phaseCriteria = detail.criteria.filter(
      (criterion) => criterion.phaseId === runningPhase.id && criterion.required,
    );
    if (phaseCriteria.length === 0) return undefined;
    if (!phaseCriteria.every((criterion) => criterion.status === 'passed')) return undefined;

    this.goalStore.updatePhaseStatus(goalId, runningPhase.id, { status: 'done' });
    this.emitGoalEvent(goalId, {
      kind: 'phase_changed',
      actor: 'system',
      summary: `阶段「${runningPhase.title}」自动门禁全部通过，已自动完成`,
      payload: { phaseId: runningPhase.id, status: 'done', auto: true },
    });

    const nextPhase = sortedPhases.find(
      (phase) => phase.seq > runningPhase.seq && phase.status === 'pending',
    );
    if (nextPhase) {
      this.goalStore.updatePhaseStatus(goalId, nextPhase.id, { status: 'running' });
      this.emitGoalEvent(goalId, {
        kind: 'phase_changed',
        actor: 'system',
        summary: `自动进入下一阶段：${nextPhase.title}`,
        payload: {
          phaseId: nextPhase.id,
          status: 'running',
          previousPhaseId: runningPhase.id,
          auto: true,
        },
      });
      this.syncLedger(goalId);
      this.broadcastGoal(goalId);
      try {
        await this.orchestrator.sendGoalRunnerWakeup(
          goalId,
          `自动门禁阶段「${runningPhase.title}」已全部通过，请进入下一阶段「${nextPhase.title}」并继续执行。`,
        );
      } catch (err) {
        console.warn('[goals] Failed to wake Goal Runner after auto phase advance:', err);
      }
      return { completedPhaseId: runningPhase.id, nextPhaseId: nextPhase.id };
    }

    const latest = this.goalStore.getGoalDetail(goalId);
    const allPhasesClosed =
      Boolean(latest) &&
      latest!.phases.every((phase) => phase.status === 'done' || phase.status === 'skipped');
    this.syncLedger(goalId);
    this.broadcastGoal(goalId);
    if (allPhasesClosed && this.goalStore.checkRequiredCriteriaPassed(goalId).ok) {
      await this.completeGoalFromRunner(
        goalId,
        `阶段「${runningPhase.title}」自动门禁全部通过，所有阶段已完成，等待人工合并`,
      );
      return {
        completedPhaseId: runningPhase.id,
        nextPhaseId: null,
        readyToMerge: true,
      };
    }
    return { completedPhaseId: runningPhase.id, nextPhaseId: null };
  }

  /**
   * Optional convenience shell runner. Phase advancement / completion is gated
   * ONLY by the recorded `status` of required criteria (any `kind`), so this is
   * never a prerequisite: an `agent`/`manual`/`artifact` criterion is judged via
   * `recordCriterionResultFromRunner` directly. `timeoutMs` is optional and
   * floored at `CRITERION_SHELL_TIMEOUT_FLOOR_MS` (>= 300s).
   */
  async verifyCriterionByCommand(
    goalId: string,
    criterionId: string,
    opts: { timeoutMs?: number } = {},
  ): Promise<
    GoalCriterion & {
      criterion: GoalCriterion;
      goal: GoalDetail;
      exitCode: number;
      autoAdvanced?: GoalAutoAdvanceInfo;
    }
  > {
    const detail = this.goalStore.getGoalDetail(goalId);
    if (!detail) throw new GoalServiceError(`Goal 不存在：${goalId}`, 404);
    const criterion = detail.criteria.find((item) => item.id === criterionId);
    if (!criterion) {
      throw new GoalServiceError(`验收标准不存在：${criterionId}`, 404);
    }
    const command = criterion.command?.trim() ?? '';
    if (!command) {
      throw new GoalServiceError('验收标准缺少可执行的 command，请直接用记录接口登记结果', 400);
    }
    const worktreePath = detail.integrationWorktreePath;
    if (!worktreePath || !fs.existsSync(worktreePath)) {
      throw new GoalServiceError('Goal 集成 worktree 尚未就绪，请先启动或恢复 Goal', 409);
    }

    const result = await runShellCommand(command, worktreePath, resolveShellTimeout(opts.timeoutMs));
    const status: GoalCriterionStatus = result.exitCode === 0 ? 'passed' : 'failed';
    const recorded = await this.recordCriterionResultFromRunner(goalId, {
      criterionId: criterion.id,
      status,
      summary: result.output.slice(0, 1500),
      evidenceContent: result.output,
      evidenceFileName: `${criterion.id}.log`,
      lastOutputExcerpt: result.output.slice(0, 1500),
    });
    return {
      ...recorded,
      criterion: recorded.criterion,
      goal: recorded.goal,
      exitCode: result.exitCode,
      ...(recorded.autoAdvanced ? { autoAdvanced: recorded.autoAdvanced } : {}),
    };
  }

  async requestHumanDecision(
    goalId: string,
    input: {
      reason: string;
      summary?: string;
      options?: Array<{ label?: string; action?: string } | string>;
    },
  ): Promise<GoalDetail> {
    const detail = this.goalStore.getGoalDetail(goalId);
    if (!detail) throw new GoalServiceError(`Goal 不存在：${goalId}`, 404);
    const reason = input.reason?.trim() || '需要人工确认';
    const summary = input.summary?.trim() || reason;

    this.goalStore.updateGoal(
      goalId,
      this.statusPatch(detail, 'waiting_human', { pauseReason: reason }),
    );
    this.emitGoalEvent(goalId, {
      kind: 'escalated',
      actor: 'runner',
      summary,
      payload: { reason, ...(input.options ? { options: input.options } : {}) },
    });
    this.syncLedger(goalId);
    this.broadcastGoal(goalId);
    this.broadcast({
      type: 'goal.approval_required',
      projectId: detail.projectId,
      goalId,
      reason: summary,
      actions: ['resume', 'pause', 'abort'],
    });
    const actions = normalizeAttentionActions(input.options, [
      { label: '恢复运行', action: 'resume' },
      { label: '暂停', action: 'pause' },
      { label: '终止', action: 'abort' },
    ]);
    this.notifyAttention({
      goalId,
      projectId: detail.projectId,
      title: detail.title,
      kind: 'waiting_human',
      summary,
      actions,
    });
    return this.goalStore.getGoalDetail(goalId)!;
  }

  async completeGoalFromRunner(goalId: string, summary?: string): Promise<GoalCompleteResult> {
    const detail = this.goalStore.getGoalDetail(goalId);
    if (!detail) throw new GoalServiceError(`Goal 不存在：${goalId}`, 404);

    // Hard gate: every required criterion must be `passed` before completion.
    const check = this.goalStore.checkRequiredCriteriaPassed(goalId);
    if (!check.ok) {
      const titles = check.unpassed.map((criterion) => `「${criterion.title}」`).join('、');
      return {
        ok: false,
        failedCriteria: check.unpassed,
        error: `必填验收标准未全部通过（剩余 ${check.unpassed.length} 项：${titles}），不能完成 Goal`,
      };
    }

    this.goalStore.updateGoal(
      goalId,
      this.statusPatch(detail, 'ready_to_merge', { pauseReason: null }),
    );
    this.goalPatrol?.cancelPendingForGoal(goalId);

    // Auto-close: zero source changes (or non-git target) archive straight to
    // `merged`; an `autoMerge` project merges into the base branch itself. A
    // merge conflict must never fail the completion call — it stays
    // `ready_to_merge` for the patrol / human to resolve.
    const autoClosed = await this.tryAutoMergeOnCompletion(goalId);
    if (autoClosed) return { ok: true, goal: autoClosed };

    const text = summary?.trim() || '所有必填验收标准已通过，等待人工合并';
    this.emitGoalEvent(goalId, {
      kind: 'escalated',
      actor: 'runner',
      summary: text,
      payload: { status: 'ready_to_merge' },
    });
    this.syncLedger(goalId);
    this.broadcastGoal(goalId);
    this.broadcast({
      type: 'goal.approval_required',
      projectId: detail.projectId,
      goalId,
      reason: text,
      actions: ['merge', 'pause', 'abort'],
    });
    this.notifyAttention({
      goalId,
      projectId: detail.projectId,
      title: detail.title,
      kind: 'ready_to_merge',
      summary: text,
      actions: [
        { label: '合并到基准分支', action: 'merge' },
        { label: '暂停', action: 'pause' },
        { label: '终止', action: 'abort' },
      ],
    });
    return { ok: true, goal: this.goalStore.getGoalDetail(goalId)! };
  }

  /* ==================== GUARDRAILS / 120K ROTATION ==================== */

  checkDispatchGuardrails(goalId: string): GoalDispatchGuardrailResult {
    const result = this.orchestrator.checkGoalDispatchGuardrails(goalId);
    if (result.ok) {
      return { ok: true, ...(result.goal ? { goal: result.goal } : {}) };
    }
    if (result.code === 'budget_limit' || result.code === 'consecutive_failures') {
      this.circuitBreak(goalId, result.code, result.error ?? 'Goal 护栏熔断');
      return {
        ok: false,
        circuitBroken: true,
        ...(result.code ? { code: result.code } : {}),
        ...(result.error ? { error: result.error } : {}),
      };
    }
    return {
      ok: false,
      ...(result.code ? { code: result.code } : {}),
      ...(result.error ? { error: result.error } : {}),
    };
  }

  async rotateGoalRunnerContext(
    goalId: string,
    input: { reason?: string; tacticalNotes?: string; expectedRunnerSessionId?: string },
  ): Promise<GoalRotationResult> {
    const detail = this.goalStore.getGoalDetail(goalId);
    if (!detail) throw new GoalServiceError(`Goal 不存在：${goalId}`, 404);
    if (detail.status === 'merged' || detail.status === 'aborted' || detail.status === 'failed') {
      throw new GoalServiceError(`Goal 当前状态为 ${detail.status}，无法轮转`, 409);
    }
    const oldRunnerSessionId = detail.runnerSessionId ?? null;
    if (
      input.expectedRunnerSessionId !== undefined &&
      input.expectedRunnerSessionId !== oldRunnerSessionId
    ) {
      console.warn(
        `[goals] Ignoring stale Goal Runner rotation for ${goalId}: expected=${input.expectedRunnerSessionId}, active=${oldRunnerSessionId ?? 'none'}`,
      );
      throw new GoalServiceError(
        `Goal Runner 已切换（期望 ${input.expectedRunnerSessionId}，当前 ${oldRunnerSessionId ?? '无'}），忽略陈旧轮转请求`,
        409,
      );
    }
    const project = this.db.getProject(detail.projectId);
    if (!project) throw new GoalServiceError(`项目不存在：${detail.projectId}`, 404);

    const reason = input.reason?.trim() || 'context_rotation';
    const tacticalSummary = truncateHandoverNotes(
      input.tacticalNotes ?? '',
      HANDOVER_TACTICAL_NOTES_MAX_CHARS,
    );
    const currentPhase = findCurrentGoalPhase(detail);
    const snapshot: GoalHandoverSnapshot = {
      goalId: detail.id,
      goalTitle: detail.title,
      status: detail.status,
      objective: detail.objective,
      planMd: detail.planMd,
      currentPhaseId: currentPhase?.id ?? null,
      phaseSummaries: detail.phases.map((phase) => ({
        phaseId: phase.id,
        title: phase.title,
        status: phase.status,
        ...(phase.summary ? { summary: phase.summary } : {}),
      })),
      openTodos: detail.todos.filter(
        (todo) =>
          todo.status === 'pending' || todo.status === 'in_progress' || todo.status === 'blocked',
      ),
      criteria: detail.criteria,
      tacticalSummary,
      generatedAt: new Date().toISOString(),
    };

    const handover = this.goalFiles.saveHandoverSnapshot(project.id, goalId, snapshot);
    this.appendReferencesToHandoverMarkdown(detail, handover.mdPath);

    if (oldRunnerSessionId) {
      const oldRunner = this.db.getSession(oldRunnerSessionId);
      if (oldRunner) {
        if (
          oldRunner.status === 'running' ||
          oldRunner.status === 'queued' ||
          oldRunner.status === 'waiting_approval'
        ) {
          try {
            this.orchestrator.cancelSession(oldRunner.id);
          } catch (err) {
            console.warn('[goals] Failed to cancel old Goal Runner during rotation:', err);
          }
        }
        this.db.updateSession(oldRunner.id, {
          summary: `已轮转（handover #${handover.seq}）`,
        });
      }
    }

    // `buildGoalHandoverRehydrationPrompt` re-anchors the baseline-reference
    // block, so a rotated Runner always sees the reference material again.
    const rehydrationPrompt = buildGoalHandoverRehydrationPrompt(detail, snapshot);
    const newRunner = await this.orchestrator.createAndRunGoalRunnerSession(goalId, rehydrationPrompt);

    // Rebind active/in-flight Operators (and any still pointing at the retired
    // Runner) to the new Runner so future receipts never wake a zombie session.
    const reboundOperatorIds: string[] = [];
    for (const s of this.db.listProjectSessions(project.id)) {
      if (s.role !== 'operator') continue;
      if (s.parentSessionId === newRunner.id) continue;
      const belongsToOldRunner =
        oldRunnerSessionId !== null && s.parentSessionId === oldRunnerSessionId;
      const belongsToGoal = s.goalId === goalId;
      if (!belongsToOldRunner && !belongsToGoal) continue;
      const isNonTerminal =
        s.status !== 'done' && s.status !== 'merged' && s.status !== 'failed';
      if (!isNonTerminal && !belongsToOldRunner) continue;
      const rebound = this.db.updateSession(s.id, { parentSessionId: newRunner.id });
      if (rebound) {
        reboundOperatorIds.push(rebound.id);
        this.broadcast({ type: 'session.updated', session: rebound });
      }
    }

    this.emitGoalEvent(goalId, {
      kind: 'handover',
      actor: 'system',
      summary: `上下文轮转：${reason}（handover #${handover.seq}）`,
      payload: {
        handoverSeq: handover.seq,
        handoverPath: handover.mdPath,
        reason,
        oldRunnerSessionId,
        newRunnerSessionId: newRunner.id,
        reboundOperatorIds,
      },
    });
    this.syncLedger(goalId);
    this.broadcastGoal(goalId);

    return {
      handover,
      snapshot,
      rehydrationPrompt,
      oldRunnerSessionId,
      runnerSessionId: newRunner.id,
    };
  }

  /* ==================== READ HELPERS ==================== */

  getGoalLedger(goalId: string): string | null {
    const goal = this.goalStore.getGoal(goalId);
    if (!goal) return null;
    const existing = this.goalFiles.readLedgerMarkdown(goal.projectId, goalId);
    if (existing !== null) return existing;
    this.syncLedger(goalId);
    return this.goalFiles.readLedgerMarkdown(goal.projectId, goalId);
  }

  getGoalEvidence(
    goalId: string,
    relPath: string,
  ): { path: string; content: string; mimeType: string } | null {
    const goal = this.goalStore.getGoal(goalId);
    if (!goal) return null;
    const content = this.goalFiles.readEvidenceFile(goal.projectId, goalId, relPath);
    if (content === null) return null;
    return { path: relPath, content, mimeType: guessMimeType(relPath) };
  }

  /**
   * Agent-authored free-form Markdown report: persisted as `reports/report.md`
   * and marked, so later ledger syncs and template fallbacks never overwrite it.
   */
  writeGoalReport(goalId: string, content: string): { goalId: string; reportPath: string } {
    const detail = this.goalStore.getGoalDetail(goalId);
    if (!detail) throw new GoalServiceError(`Goal 不存在：${goalId}`, 404);
    const markdown = typeof content === 'string' ? content : String(content ?? '');
    if (!markdown.trim()) {
      throw new GoalServiceError('报告内容不能为空', 400);
    }
    const project = this.db.getProject(detail.projectId);
    const rewritten = project
      ? this.ingestReportMarkdownAssets(detail, project, markdown)
      : markdown;
    const reportPath = this.goalFiles.writeAgentReport(detail.projectId, goalId, rewritten);
    this.broadcastGoal(goalId);
    return { goalId, reportPath };
  }

  /** Complete plan blueprint: always synthesized from the structured contract + planMd. */
  getGoalPlan(goalId: string): { goalId: string; planMd: string; planPath: string | null } | null {
    const detail = this.goalStore.getGoalDetail(goalId);
    if (!detail) return null;
    const file = this.goalFiles.readPlanFile(detail.projectId, goalId);
    return {
      goalId,
      planMd: renderGoalPlanMarkdown(detail),
      planPath: file ? file.path : null,
    };
  }

  getGoalReport(goalId: string): {
    goalId: string;
    title: string;
    status: string;
    path: string;
    markdown: string;
    updatedAt: string;
    assets: string[];
    hasAgentReport: boolean;
  } | null {
    const detail = this.goalStore.getGoalDetail(goalId);
    if (!detail) return null;
    const assets = this.goalFiles.listReportAssets(detail.projectId, goalId);
    const agentAuthored = this.goalFiles.isReportAgentAuthored(detail.projectId, goalId);
    const agentReport = agentAuthored
      ? this.goalFiles.readReportMarkdown(detail.projectId, goalId)
      : null;
    const hasAgentReport = Boolean(agentReport && agentReport.markdown.trim());
    let report = hasAgentReport ? agentReport : null;
    if (!report || !report.markdown.trim()) {
      // Minimal placeholder only: never synthesize a fake phase/criteria report.
      const markdown = renderMinimalGoalReport({ detail, assets });
      const reportPath =
        this.goalFiles.writeReportMarkdownFallback(detail.projectId, goalId, markdown) ??
        this.goalFiles.getReportMarkdownPath(detail.projectId, goalId);
      report = this.goalFiles.readReportMarkdown(detail.projectId, goalId) ?? {
        path: reportPath,
        markdown,
        updatedAt: new Date().toISOString(),
      };
    }
    return {
      goalId,
      title: detail.title,
      status: detail.status,
      path: report.path,
      markdown: report.markdown,
      updatedAt: report.updatedAt,
      assets,
      hasAgentReport,
    };
  }

  getGoalReportAsset(
    goalId: string,
    relPath: string,
  ): { buffer: Buffer; mimeType: string; absPath: string } | null {
    const goal = this.goalStore.getGoal(goalId);
    if (!goal) return null;
    return this.goalFiles.readReportAsset(goal.projectId, goalId, relPath);
  }
}
