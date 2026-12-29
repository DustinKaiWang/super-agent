import fs from 'node:fs';
import { Readable } from 'node:stream';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import {
  CreateGoalInputSchema,
  FileAttachmentSchema,
  GoalArtifactRefInputSchema,
  GoalControlRequestSchema,
  GoalCriterionDraftSchema,
  GoalPlanResponseSchema,
  ImageAttachmentSchema,
  UpdateGoalInputSchema,
  WriteGoalReportInputSchema,
  isActiveGoalStatus,
  type GoalDetail,
  type Session,
} from '@super-agent/protocol';
import type { SuperAgentDb } from '../db.js';
import type { GoalStore } from './goal-store.js';
import {
  GoalServiceError,
  GoalDraftInputSchema,
  type GoalService,
  type RunnerPlanUpdateInput,
} from './goal-service.js';

export interface GoalRouteDeps {
  db: SuperAgentDb;
  goalStore: GoalStore;
  goalService: GoalService;
}

/**
 * Body of `POST /api/goals/:goalId/control` and the internal `goal_control`
 * route: the shared protocol control request (so `extend_duration` /
 * `takeover` and their `extraMinutes` / `maxDurationMinutes` / `wakeup`
 * options stay validated in exactly one place) plus the two console-only
 * actions that ride the same endpoint.
 */
const GoalControlBodySchema = GoalControlRequestSchema.extend({
  action: z.enum([
    'start',
    'pause',
    'resume',
    'abort',
    'approve_gate',
    'append_note',
    'merge',
    'extend_duration',
    'takeover',
  ]),
});

const PatchGoalBodySchema = UpdateGoalInputSchema.extend({
  criteria: z.array(GoalCriterionDraftSchema).optional(),
});

const DraftBodySchema = GoalDraftInputSchema;

/**
 * Body of `POST /api/goals/:goalId/messages`. Mirrors the
 * `GoalService.sendGoalMessage` input exactly so the parsed object can be
 * forwarded as-is.
 */
const GoalMessageBodySchema = z.object({
  text: z.string().optional(),
  prompt: z.string().optional(),
  attachments: z.array(ImageAttachmentSchema).optional(),
  files: z.array(FileAttachmentSchema).optional(),
  mode: z.enum(['queue', 'interrupt']).optional(),
  resume: z.boolean().optional(),
  noteOnly: z.boolean().optional(),
});

const MergeBodySchema = z.object({
  deleteWorktree: z.boolean().optional(),
});

function zodErrorMessage(error: z.ZodError): string {
  const issue = error.issues[0];
  const field = issue?.path.join('.') || 'body';
  return `参数无效：${field} ${issue?.message ?? ''}`.trim();
}

function handleError(c: Context, err: unknown): Response {
  if (err instanceof GoalServiceError) {
    return c.json(
      { error: err.message, ...(err.code ? { code: err.code } : {}) },
      err.status as 400 | 401 | 403 | 404 | 409 | 500,
    );
  }
  if (err instanceof z.ZodError) {
    return c.json({ error: zodErrorMessage(err) }, 400);
  }
  if (err instanceof SyntaxError) {
    return c.json({ error: '请求体不是合法的 JSON' }, 400);
  }
  return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
}

async function readJsonObject(req: { text: () => Promise<string> }): Promise<Record<string, unknown>> {
  const raw = await req.text();
  if (!raw.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new SyntaxError('请求体不是合法的 JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new GoalServiceError('请求体必须是 JSON 对象', 400);
  }
  return parsed as Record<string, unknown>;
}

type InternalAuth =
  | { ok: true; session: Session; role: 'commander' | 'goal_runner'; goalId: string | null }
  | { ok: false; status: number; error: string };

function authenticateInternalCommander(
  db: SuperAgentDb,
  commanderSessionId: string,
): InternalAuth {
  const id = (commanderSessionId ?? '').trim();
  if (!id) return { ok: false, status: 400, error: '缺少 commanderSessionId' };
  const session = db.getSession(id);
  if (!session) return { ok: false, status: 404, error: '会话不存在' };
  if (session.role !== 'commander') {
    return { ok: false, status: 403, error: '仅 Commander 会话可访问 Goal 内部接口' };
  }
  const goalRunner = Boolean(session.goalId);
  return {
    ok: true,
    session,
    role: goalRunner ? 'goal_runner' : 'commander',
    goalId: session.goalId ?? null,
  };
}

function resolveInternalGoalId(
  goalStore: GoalStore,
  auth: Extract<InternalAuth, { ok: true }>,
  requestedGoalId: string | undefined,
): { ok: true; goalId: string } | { ok: false; status: number; error: string } {
  const requested = (requestedGoalId ?? '').trim();
  if (auth.role === 'goal_runner') {
    if (requested && requested !== auth.goalId) {
      return { ok: false, status: 403, error: 'Goal Runner 无权操作其他 Goal' };
    }
    const goalId = auth.goalId ?? '';
    if (!goalId) return { ok: false, status: 403, error: 'Goal Runner 会话缺少 goalId' };
    const goal = goalStore.getGoal(goalId);
    if (!goal) return { ok: false, status: 404, error: `Goal 不存在：${goalId}` };
    if (goal.projectId !== auth.session.projectId) {
      return { ok: false, status: 403, error: 'Goal 不属于当前项目' };
    }
    return { ok: true, goalId };
  }

  if (!requested) return { ok: false, status: 400, error: '缺少 goalId' };
  const goal = goalStore.getGoal(requested);
  if (!goal) return { ok: false, status: 404, error: `Goal 不存在：${requested}` };
  if (goal.projectId !== auth.session.projectId) {
    return { ok: false, status: 403, error: 'Goal 不属于当前项目' };
  }
  return { ok: true, goalId: requested };
}

/**
 * Resolve the Goal a ledger-writing internal route may touch.
 *
 * Both the Goal Runner (scoped to its own Goal) and the foreground Commander
 * (which may modify / optimise any Goal of its own project at any time, e.g.
 * after `takeover`) are allowed; a Commander that omits `goalId` falls back to
 * the project's active Goal. Cross-project access is refused by
 * `resolveInternalGoalId`.
 */
function resolveWritableGoalId(
  goalStore: GoalStore,
  auth: Extract<InternalAuth, { ok: true }>,
  requestedGoalId: string | undefined,
): { ok: true; goalId: string } | { ok: false; status: number; error: string } {
  const requested = (requestedGoalId ?? '').trim();
  if (auth.role === 'commander' && !requested) {
    return resolveInternalGoalId(goalStore, auth, goalStore.getActiveGoal(auth.session.projectId)?.id);
  }
  return resolveInternalGoalId(goalStore, auth, requested || undefined);
}

function bodySessionId(c: Context, body: Record<string, unknown>): string {
  const fromQuery = c.req.query('commanderSessionId') ?? c.req.query('sessionId') ?? '';
  if (fromQuery) return fromQuery;
  const raw = body.commanderSessionId ?? body.sessionId;
  return typeof raw === 'string' ? raw : '';
}

export function createGoalRoutes(deps: GoalRouteDeps): Hono {
  const { db, goalStore, goalService } = deps;
  const app = new Hono();

  /* ==================== USER REST API ==================== */

  app.get('/api/projects/:projectId/goals', (c) => {
    const projectId = c.req.param('projectId');
    if (!db.getProject(projectId)) {
      return c.json({ error: `项目不存在：${projectId}` }, 404);
    }
    const goals = goalStore.listGoals(projectId);
    const activeGoals = goalStore.listActiveGoals(projectId);
    // `activeGoal` is kept as a compatibility field (most recently updated
    // active Goal); `activeGoals` is the authoritative list now that a project
    // may run several Goals in parallel.
    const active = goalStore.getActiveGoal(projectId);
    const activeGoal: GoalDetail | null = active ? goalStore.getGoalDetail(active.id) : null;
    return c.json({ goals, activeGoal, activeGoals });
  });

  app.get('/api/projects/:projectId/goals/active', (c) => {
    const projectId = c.req.param('projectId');
    if (!db.getProject(projectId)) {
      return c.json({ error: `项目不存在：${projectId}` }, 404);
    }
    const active = goalStore.getActiveGoal(projectId);
    const goal = active ? goalStore.getGoalDetail(active.id) : null;
    return c.json({ goal });
  });

  app.post('/api/projects/:projectId/goals/draft', async (c) => {
    try {
      const projectId = c.req.param('projectId');
      const raw = await readJsonObject(c.req);
      const parsed = DraftBodySchema.safeParse(raw);
      if (!parsed.success) return c.json({ error: zodErrorMessage(parsed.error) }, 400);
      const draft = await goalService.draftGoalBlueprint(projectId, parsed.data);
      return c.json({ draft });
    } catch (err) {
      return handleError(c, err);
    }
  });

  app.post('/api/projects/:projectId/goals', async (c) => {
    try {
      const projectId = c.req.param('projectId');
      const raw = await readJsonObject(c.req);
      const parsed = CreateGoalInputSchema.safeParse(raw);
      if (!parsed.success) return c.json({ error: zodErrorMessage(parsed.error) }, 400);
      const autoStart = raw.autoStart === true;
      const goal = await goalService.createGoal(projectId, parsed.data, { autoStart });
      return c.json({ goal }, 201);
    } catch (err) {
      return handleError(c, err);
    }
  });

  app.get('/api/goals/:goalId', (c) => {
    const goalId = c.req.param('goalId');
    const goal = goalStore.getGoalDetail(goalId);
    if (!goal) return c.json({ error: `Goal 不存在：${goalId}` }, 404);
    return c.json({ goal });
  });

  app.patch('/api/goals/:goalId', async (c) => {
    try {
      const goalId = c.req.param('goalId');
      if (!goalStore.getGoal(goalId)) {
        return c.json({ error: `Goal 不存在：${goalId}` }, 404);
      }
      const raw = await readJsonObject(c.req);
      const parsed = PatchGoalBodySchema.safeParse(raw);
      if (!parsed.success) return c.json({ error: zodErrorMessage(parsed.error) }, 400);
      const goal = await goalService.updateGoal(goalId, parsed.data);
      return c.json({ goal });
    } catch (err) {
      return handleError(c, err);
    }
  });

  /**
   * Direct reference upload: `multipart/form-data` (`file` required, `label`
   * and `note` optional) or JSON `{ fileName, base64, label?, note? }`.
   * The file is persisted under `<goalDir>/references/` and appended to the
   * Goal's references (DB + plan.md).
   */
  app.post('/api/goals/:goalId/references/upload', async (c) => {
    try {
      const goalId = c.req.param('goalId');
      if (!goalStore.getGoal(goalId)) {
        return c.json({ error: `Goal 不存在：${goalId}` }, 404);
      }
      const contentType = (c.req.header('content-type') ?? '').toLowerCase();
      let fileName = '';
      let content: Buffer;
      let label: string | undefined;
      let note: string | undefined;
      if (contentType.includes('multipart/form-data')) {
        const body = (await c.req.parseBody()) as Record<string, unknown>;
        const rawFile = body.file;
        const file = Array.isArray(rawFile) ? rawFile[0] : rawFile;
        if (!file || typeof file === 'string') {
          return c.json({ error: '缺少上传文件字段 file' }, 400);
        }
        const blob = file as { arrayBuffer(): Promise<ArrayBuffer>; name?: string };
        content = Buffer.from(await blob.arrayBuffer());
        const nameFromFile = typeof blob.name === 'string' ? blob.name.trim() : '';
        const nameFromField = typeof body.fileName === 'string' ? body.fileName.trim() : '';
        fileName = nameFromFile || nameFromField;
        const rawLabel = body.label ?? body.title;
        label = typeof rawLabel === 'string' ? rawLabel : undefined;
        note = typeof body.note === 'string' ? body.note : undefined;
      } else {
        const raw = await readJsonObject(c.req);
        const base64 = typeof raw.base64 === 'string' ? raw.base64.trim() : '';
        if (!base64) return c.json({ error: '缺少 base64 文件内容' }, 400);
        const cleaned = base64.replace(/^data:[^;]+;base64,/i, '');
        content = Buffer.from(cleaned, 'base64');
        const rawFileName = raw.fileName ?? raw.file_name;
        fileName = typeof rawFileName === 'string' ? rawFileName.trim() : '';
        const rawLabel = raw.label ?? raw.title;
        label = typeof rawLabel === 'string' ? rawLabel : undefined;
        note = typeof raw.note === 'string' ? raw.note : undefined;
      }
      const result = await goalService.uploadGoalReference(goalId, {
        fileName,
        content,
        ...(label !== undefined ? { label } : {}),
        ...(note !== undefined ? { note } : {}),
      });
      return c.json({ ok: true, reference: result.reference, goal: result.goal }, 201);
    } catch (err) {
      return handleError(c, err);
    }
  });

  app.post('/api/goals/:goalId/control', async (c) => {
    try {
      const goalId = c.req.param('goalId');
      const raw = await readJsonObject(c.req);
      const parsed = GoalControlBodySchema.safeParse(raw);
      if (!parsed.success) return c.json({ error: zodErrorMessage(parsed.error) }, 400);
      const goal = await goalService.controlGoal(goalId, parsed.data);
      return c.json({ goal });
    } catch (err) {
      return handleError(c, err);
    }
  });

  app.post('/api/goals/:goalId/merge', async (c) => {
    try {
      const goalId = c.req.param('goalId');
      const raw = await readJsonObject(c.req);
      const parsed = MergeBodySchema.safeParse(raw);
      if (!parsed.success) return c.json({ error: zodErrorMessage(parsed.error) }, 400);
      const { goal, merge } = await goalService.mergeGoalToBaseBranch(goalId, parsed.data);
      return c.json({ goal, merge });
    } catch (err) {
      return handleError(c, err);
    }
  });

  app.get('/api/goals/:goalId/events', (c) => {
    const goalId = c.req.param('goalId');
    if (!goalStore.getGoal(goalId)) {
      return c.json({ error: `Goal 不存在：${goalId}` }, 404);
    }
    const limitRaw = c.req.query('limit');
    let limit: number | undefined;
    if (limitRaw !== undefined && Number.isFinite(Number(limitRaw))) {
      limit = Number(limitRaw);
    }
    const events = goalStore.listGoalEvents(goalId, limit);
    return c.json({ events });
  });

  app.get('/api/goals/:goalId/ledger', (c) => {
    const goalId = c.req.param('goalId');
    const ledgerMd = goalService.getGoalLedger(goalId);
    if (ledgerMd === null) return c.json({ error: `Goal 不存在：${goalId}` }, 404);
    return c.json({ ledgerMd });
  });

  app.get('/api/goals/:goalId/evidence', (c) => {
    const goalId = c.req.param('goalId');
    const relPath = (c.req.query('path') ?? '').trim();
    if (!relPath) return c.json({ error: '缺少证据路径参数 path' }, 400);
    const evidence = goalService.getGoalEvidence(goalId, relPath);
    if (!evidence) return c.json({ error: '证据文件不存在或路径非法' }, 404);
    return c.json({
      path: evidence.path,
      content: evidence.content,
      mimeType: evidence.mimeType,
    });
  });

  app.get('/api/goals/:goalId/report', (c) => {
    const goalId = c.req.param('goalId');
    const report = goalService.getGoalReport(goalId);
    if (!report) return c.json({ error: `Goal 不存在：${goalId}` }, 404);
    return c.json(report);
  });

  const serveReportAsset = (c: Context, relPathRaw: string): Response => {
    const goalId = c.req.param('goalId') ?? '';
    const relPath = (relPathRaw ?? '').trim();
    if (!relPath) return c.json({ error: '缺少资源路径参数 path' }, 400);
    const asset = goalService.getGoalReportAsset(goalId, relPath);
    if (!asset) return c.json({ error: '报告资源不存在或路径非法' }, 404);
    const headers: Record<string, string> = {
      'Content-Type': asset.mimeType,
      'Cache-Control': 'private, max-age=60',
      'X-Content-Type-Options': 'nosniff',
    };
    if (asset.mimeType === 'image/svg+xml' || asset.mimeType.startsWith('text/html')) {
      headers['Content-Security-Policy'] = "default-src 'none'; sandbox";
    }
    return new Response(new Uint8Array(asset.buffer), { status: 200, headers });
  };

  app.get('/api/goals/:goalId/report/asset', (c) => {
    return serveReportAsset(c, c.req.query('path') ?? '');
  });

  const wildcardPathAfter = (c: Context, marker: string): string => {
    const fullPath = c.req.path;
    const idx = fullPath.indexOf(marker);
    const raw = idx === -1 ? '' : fullPath.slice(idx + marker.length);
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  };
  // Wildcard compatibility for multi-level paths (e.g. `assets/sub/shot.png`).
  app.get('/api/goals/:goalId/report/assets/*', (c) => {
    return serveReportAsset(
      c,
      `assets/${wildcardPathAfter(c, '/report/assets/').replace(/^\/+/, '')}`,
    );
  });
  app.get('/api/goals/:goalId/report/asset/*', (c) => {
    return serveReportAsset(c, wildcardPathAfter(c, '/report/asset/').replace(/^\/+/, ''));
  });

  /**
   * Full Runner conversation transcript (all Runner session generations stitched
   * together). Read-only, so it is safe to poll while the Goal runs.
   */
  app.get('/api/goals/:goalId/transcript', (c) => {
    try {
      const goalId = c.req.param('goalId');
      const transcript = goalService.getGoalTranscript(goalId);
      return c.json(transcript);
    } catch (err) {
      return handleError(c, err);
    }
  });

  /**
   * Send a user message to the Goal's Runner. The message is always persisted as
   * a Goal Note first; delivery (and resuming a paused Goal) is opt-in via
   * `resume`, so a paused Goal never restarts implicitly.
   */
  app.post('/api/goals/:goalId/messages', async (c) => {
    try {
      const goalId = c.req.param('goalId');
      const raw = await readJsonObject(c.req);
      const parsed = GoalMessageBodySchema.safeParse(raw);
      if (!parsed.success) return c.json({ error: zodErrorMessage(parsed.error) }, 400);
      const result = await goalService.sendGoalMessage(goalId, parsed.data);
      return c.json(result);
    } catch (err) {
      return handleError(c, err);
    }
  });

  /**
   * Stream a whitelisted Goal artifact (screenshots, reports, HTML previews).
   * Markup artifacts are always served inside an opaque-origin sandbox so a
   * hostile generated report can never reach the control-plane origin.
   */
  const serveArtifact = async (c: Context, relPathRaw: string): Promise<Response> => {
    try {
      const goalId = c.req.param('goalId') ?? '';
      const relPath = (relPathRaw ?? '').trim();
      const resolved = await goalService.resolveGoalArtifactFile(goalId, relPath);
      const headers: Record<string, string> = {
        'Content-Type': resolved.contentType,
        'Cache-Control': 'private, max-age=60',
        'X-Content-Type-Options': 'nosniff',
      };
      if (resolved.contentType === 'image/svg+xml') {
        // SVG can embed scripts: serve it inert with no script execution.
        headers['Content-Security-Policy'] = "default-src 'none'; sandbox";
      } else if (resolved.isSandboxedMarkup) {
        // `sandbox` without `allow-same-origin` => unique opaque origin, no
        // cookies/localStorage/origin-scoped access to the control plane.
        headers['Content-Security-Policy'] = 'sandbox allow-scripts';
      }
      const stream = Readable.toWeb(
        fs.createReadStream(resolved.filePath),
      ) as unknown as ReadableStream<Uint8Array>;
      return new Response(stream, { status: 200, headers });
    } catch (err) {
      return handleError(c, err);
    }
  };

  app.get('/api/goals/:goalId/artifact', async (c) => {
    return serveArtifact(c, c.req.query('path') ?? '');
  });

  app.get('/api/goals/:goalId/artifact/*', async (c) => {
    const fullPath = c.req.path;
    const marker = '/artifact/';
    const idx = fullPath.indexOf(marker);
    const raw = idx === -1 ? '' : fullPath.slice(idx + marker.length);
    let decoded = raw;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      // keep raw
    }
    return serveArtifact(c, decoded.replace(/^\/+/, ''));
  });

  app.get('/api/goals/:goalId/plan', (c) => {
    const goalId = c.req.param('goalId');
    const plan = goalService.getGoalPlan(goalId);
    if (!plan) return c.json({ error: `Goal 不存在：${goalId}` }, 404);
    return c.json(GoalPlanResponseSchema.parse(plan));
  });

  /* ==================== INTERNAL MCP ROUTES ==================== */

  app.get('/api/internal/mcp/goal/state', (c) => {
    try {
      const auth = authenticateInternalCommander(
        db,
        c.req.query('commanderSessionId') ?? c.req.query('sessionId') ?? '',
      );
      if (!auth.ok) return c.json({ error: auth.error }, auth.status as 400 | 403 | 404);

      if (auth.role === 'goal_runner') {
        const resolved = resolveInternalGoalId(goalStore, auth, c.req.query('goalId'));
        if (!resolved.ok) {
          return c.json({ error: resolved.error }, resolved.status as 400 | 403 | 404);
        }
        return c.json({
          goal: goalStore.getGoalDetail(resolved.goalId),
          projectId: auth.session.projectId,
          activeGoals: goalStore.listActiveGoals(auth.session.projectId),
        });
      }

      const requested = (c.req.query('goalId') ?? '').trim();
      if (requested) {
        const resolved = resolveInternalGoalId(goalStore, auth, requested);
        if (!resolved.ok) {
          return c.json({ error: resolved.error }, resolved.status as 400 | 403 | 404);
        }
        return c.json({
          goal: goalStore.getGoalDetail(resolved.goalId),
          projectId: auth.session.projectId,
          activeGoals: goalStore.listActiveGoals(auth.session.projectId),
        });
      }
      const active = goalStore.getActiveGoal(auth.session.projectId);
      return c.json({
        goal: active ? goalStore.getGoalDetail(active.id) : null,
        projectId: auth.session.projectId,
        // A project may run several Goals in parallel; `goal` stays the
        // most-recently-updated one for backwards compatibility.
        activeGoals: goalStore.listActiveGoals(auth.session.projectId),
      });
    } catch (err) {
      return handleError(c, err);
    }
  });

  app.post('/api/internal/mcp/goal/draft', async (c) => {
    try {
      const body = await readJsonObject(c.req);
      const auth = authenticateInternalCommander(db, bodySessionId(c, body));
      if (!auth.ok) return c.json({ error: auth.error }, auth.status as 400 | 403 | 404);
      if (auth.role !== 'commander') {
        return c.json({ error: '仅前台 Commander 可调用 goal_draft' }, 403);
      }
      const requestedProjectId =
        typeof body.projectId === 'string' && body.projectId.trim()
          ? body.projectId.trim()
          : auth.session.projectId;
      if (requestedProjectId !== auth.session.projectId) {
        return c.json({ error: '无权为其他项目起草 Goal' }, 403);
      }
      const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
      const hasStructured =
        (typeof body.title === 'string' && body.title.trim().length > 0) ||
        (typeof body.objective === 'string' && body.objective.trim().length > 0) ||
        (Array.isArray(body.phases) && body.phases.length > 0) ||
        (Array.isArray(body.criteria) && body.criteria.length > 0);
      if (!prompt && !hasStructured) return c.json({ error: 'prompt 不能为空' }, 400);
      const parsed = DraftBodySchema.safeParse(body);
      if (!parsed.success) return c.json({ error: zodErrorMessage(parsed.error) }, 400);
      // Persist the blueprint as the project's `draft` Goal so the floating Goal
      // card shows it immediately and the user only needs to confirm "start".
      const { goal, draft } = await goalService.upsertDraftGoalFromBlueprint(
        requestedProjectId,
        parsed.data,
      );
      return c.json({ goal, draft });
    } catch (err) {
      return handleError(c, err);
    }
  });

  app.post('/api/internal/mcp/goal/control', async (c) => {
    try {
      const body = await readJsonObject(c.req);
      const auth = authenticateInternalCommander(db, bodySessionId(c, body));
      if (!auth.ok) return c.json({ error: auth.error }, auth.status as 400 | 403 | 404);
      if (auth.role !== 'commander') {
        return c.json({ error: '仅前台 Commander 可调用 goal_control' }, 403);
      }
      const goalIdRaw = typeof body.goalId === 'string' ? body.goalId.trim() : '';
      const goalId = goalIdRaw || goalStore.getActiveGoal(auth.session.projectId)?.id || '';
      const resolved = resolveInternalGoalId(goalStore, auth, goalId);
      if (!resolved.ok) {
        return c.json({ error: resolved.error }, resolved.status as 400 | 403 | 404);
      }
      const parsed = GoalControlBodySchema.safeParse(body);
      if (!parsed.success) return c.json({ error: zodErrorMessage(parsed.error) }, 400);
      const goal = await goalService.controlGoal(resolved.goalId, parsed.data);
      return c.json({ goal });
    } catch (err) {
      return handleError(c, err);
    }
  });

  app.post('/api/internal/mcp/goal/update-plan', async (c) => {
    try {
      const body = await readJsonObject(c.req);
      const auth = authenticateInternalCommander(db, bodySessionId(c, body));
      if (!auth.ok) return c.json({ error: auth.error }, auth.status as 400 | 403 | 404);
      const resolved = resolveWritableGoalId(
        goalStore,
        auth,
        typeof body.goalId === 'string' ? body.goalId : undefined,
      );
      if (!resolved.ok) {
        return c.json({ error: resolved.error }, resolved.status as 400 | 403 | 404);
      }

      const input: RunnerPlanUpdateInput = {};
      if (typeof body.planMd === 'string') input.planMd = body.planMd;
      if (typeof body.phaseId === 'string') input.phaseId = body.phaseId;
      const status = body.status ?? body.phaseStatus;
      if (typeof status === 'string') input.status = status as RunnerPlanUpdateInput['status'];
      if (body.summary === null || typeof body.summary === 'string') {
        input.summary = body.summary as string | null;
      }
      if (body.phaseSummary === null || typeof body.phaseSummary === 'string') {
        input.phaseSummary = body.phaseSummary as string | null;
      }
      if (Array.isArray(body.phases)) {
        input.phases = body.phases
          .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
          .map((item) => ({
            phaseId:
              typeof item.phaseId === 'string'
                ? item.phaseId
                : typeof item.id === 'string'
                  ? item.id
                  : '',
            ...(typeof item.status === 'string'
              ? { status: item.status as RunnerPlanUpdateInput['status'] }
              : {}),
            ...(typeof item.phaseStatus === 'string'
              ? { phaseStatus: item.phaseStatus as RunnerPlanUpdateInput['status'] }
              : {}),
            ...(item.summary === null || typeof item.summary === 'string'
              ? { summary: item.summary as string | null }
              : {}),
            ...(item.phaseSummary === null || typeof item.phaseSummary === 'string'
              ? { phaseSummary: item.phaseSummary as string | null }
              : {}),
          }))
          .filter((item) => item.phaseId);
      }

      const goal = await goalService.updatePlanFromRunner(resolved.goalId, input);
      return c.json({ goal });
    } catch (err) {
      return handleError(c, err);
    }
  });

  app.post('/api/internal/mcp/goal/upsert-todo', async (c) => {
    try {
      const body = await readJsonObject(c.req);
      const auth = authenticateInternalCommander(db, bodySessionId(c, body));
      if (!auth.ok) return c.json({ error: auth.error }, auth.status as 400 | 403 | 404);
      const resolved = resolveWritableGoalId(
        goalStore,
        auth,
        typeof body.goalId === 'string' ? body.goalId : undefined,
      );
      if (!resolved.ok) {
        return c.json({ error: resolved.error }, resolved.status as 400 | 403 | 404);
      }

      const result = await goalService.upsertTodoFromRunner(resolved.goalId, {
        ...(typeof body.id === 'string' ? { id: body.id } : {}),
        ...(typeof body.phaseId === 'string' || body.phaseId === null
          ? { phaseId: body.phaseId as string | null }
          : {}),
        ...(typeof body.seq === 'number' ? { seq: body.seq } : {}),
        ...(typeof body.title === 'string' ? { title: body.title } : {}),
        ...(body.detail === null || typeof body.detail === 'string'
          ? { detail: body.detail as string | null }
          : {}),
        ...(typeof body.status === 'string'
          ? { status: body.status as NonNullable<Parameters<GoalService['upsertTodoFromRunner']>[1]['status']> }
          : {}),
        ...(body.operatorSessionId === null || typeof body.operatorSessionId === 'string'
          ? { operatorSessionId: body.operatorSessionId as string | null }
          : {}),
        ...(body.resultSummary === null || typeof body.resultSummary === 'string'
          ? { resultSummary: body.resultSummary as string | null }
          : {}),
      });
      return c.json(result);
    } catch (err) {
      return handleError(c, err);
    }
  });

  app.post('/api/internal/mcp/goal/record-criterion', async (c) => {
    try {
      const body = await readJsonObject(c.req);
      const auth = authenticateInternalCommander(db, bodySessionId(c, body));
      if (!auth.ok) return c.json({ error: auth.error }, auth.status as 400 | 403 | 404);
      const resolved = resolveWritableGoalId(
        goalStore,
        auth,
        typeof body.goalId === 'string' ? body.goalId : undefined,
      );
      if (!resolved.ok) {
        return c.json({ error: resolved.error }, resolved.status as 400 | 403 | 404);
      }
      const criterionId = typeof body.criterionId === 'string' ? body.criterionId.trim() : '';
      if (!criterionId) return c.json({ error: '缺少 criterionId' }, 400);
      const status = typeof body.status === 'string' ? body.status : '';
      if (!status) return c.json({ error: '缺少 status' }, 400);

      const lastOutputExcerpt =
        typeof body.lastOutputExcerpt === 'string'
          ? body.lastOutputExcerpt
          : typeof body.outputExcerpt === 'string'
            ? body.outputExcerpt
            : undefined;
      const summary = typeof body.summary === 'string' ? body.summary : undefined;
      const evidenceArtifacts = z
        .array(GoalArtifactRefInputSchema)
        .optional()
        .parse(body.evidenceArtifacts);
      const result = await goalService.recordCriterionResultFromRunner(resolved.goalId, {
        criterionId,
        status: status as Parameters<GoalService['recordCriterionResultFromRunner']>[1]['status'],
        ...(summary !== undefined ? { summary } : {}),
        ...(evidenceArtifacts !== undefined ? { evidenceArtifacts } : {}),
        ...(lastOutputExcerpt !== undefined ? { lastOutputExcerpt } : {}),
        ...(typeof body.evidencePath === 'string' ? { evidencePath: body.evidencePath } : {}),
        ...(typeof body.evidenceContent === 'string'
          ? { evidenceContent: body.evidenceContent }
          : {}),
        ...(typeof body.evidenceFileName === 'string'
          ? { evidenceFileName: body.evidenceFileName }
          : {}),
      });
      return c.json(result);
    } catch (err) {
      return handleError(c, err);
    }
  });

  app.post('/api/internal/mcp/goal/write-report', async (c) => {
    try {
      const body = await readJsonObject(c.req);
      const auth = authenticateInternalCommander(db, bodySessionId(c, body));
      if (!auth.ok) return c.json({ error: auth.error }, auth.status as 400 | 403 | 404);
      const resolved = resolveWritableGoalId(
        goalStore,
        auth,
        typeof body.goalId === 'string' ? body.goalId : undefined,
      );
      if (!resolved.ok) {
        return c.json({ error: resolved.error }, resolved.status as 400 | 403 | 404);
      }
      const { content } = WriteGoalReportInputSchema.parse({ content: body.content });
      const result = goalService.writeGoalReport(resolved.goalId, content);
      return c.json({ ok: true, reportPath: result.reportPath });
    } catch (err) {
      return handleError(c, err);
    }
  });

  app.post('/api/internal/mcp/goal/request-human', async (c) => {
    try {
      const body = await readJsonObject(c.req);
      const auth = authenticateInternalCommander(db, bodySessionId(c, body));
      if (!auth.ok) return c.json({ error: auth.error }, auth.status as 400 | 403 | 404);
      if (auth.role !== 'goal_runner') {
        return c.json({ error: '仅 Goal Runner 可调用 goal_request_human' }, 403);
      }
      const resolved = resolveInternalGoalId(
        goalStore,
        auth,
        typeof body.goalId === 'string' ? body.goalId : undefined,
      );
      if (!resolved.ok) {
        return c.json({ error: resolved.error }, resolved.status as 400 | 403 | 404);
      }
      const reason =
        typeof body.reason === 'string' && body.reason.trim()
          ? body.reason.trim()
          : typeof body.summary === 'string'
            ? body.summary.trim()
            : '';
      if (!reason) return c.json({ error: '缺少 reason' }, 400);
      const options = Array.isArray(body.options)
        ? (body.options as Array<{ label?: string; action?: string } | string>)
        : undefined;
      const goal = await goalService.requestHumanDecision(resolved.goalId, {
        reason,
        ...(typeof body.summary === 'string' ? { summary: body.summary } : {}),
        ...(options ? { options } : {}),
      });
      return c.json({ goal });
    } catch (err) {
      return handleError(c, err);
    }
  });

  app.get('/api/internal/mcp/goal/list', (c) => {
    try {
      const auth = authenticateInternalCommander(
        db,
        c.req.query('commanderSessionId') ?? c.req.query('sessionId') ?? '',
      );
      if (!auth.ok) return c.json({ error: auth.error }, auth.status as 400 | 403 | 404);

      const limitRaw = c.req.query('limit');
      const parsedLimit = limitRaw === undefined ? NaN : Number(limitRaw);
      const limit =
        Number.isFinite(parsedLimit) && parsedLimit > 0
          ? Math.min(50, Math.floor(parsedLimit))
          : 10;
      const includeActiveRaw = (c.req.query('includeActive') ?? '').trim().toLowerCase();
      const includeActive = includeActiveRaw !== 'false' && includeActiveRaw !== '0';

      const goals = goalStore
        .listGoals(auth.session.projectId)
        .filter((goal) => includeActive || !isActiveGoalStatus(goal.status))
        .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
        .slice(0, limit)
        .map((goal) => {
          const detail = goalStore.getGoalDetail(goal.id);
          const phases = detail?.phases ?? [];
          const criteria = detail?.criteria ?? [];
          const currentPhase =
            phases.find((phase) => phase.status === 'running') ??
            phases.find((phase) => phase.status === 'pending') ??
            null;
          const reportPath = goalService.getGoalReport(goal.id)?.path ?? null;
          return {
            id: goal.id,
            title: goal.title,
            status: goal.status,
            objective: goal.objective,
            currentPhaseTitle: currentPhase?.title ?? null,
            phasesCount: phases.length,
            donePhasesCount: phases.filter((phase) => phase.status === 'done').length,
            criteriaCount: criteria.length,
            passedCriteriaCount: criteria.filter((criterion) => criterion.status === 'passed')
              .length,
            reportPath,
            createdAt: goal.createdAt,
            updatedAt: goal.updatedAt,
            finishedAt: goal.completedAt ?? null,
          };
        });

      return c.json({ projectId: auth.session.projectId, goals });
    } catch (err) {
      return handleError(c, err);
    }
  });

  app.get('/api/internal/mcp/goal/report', (c) => {
    try {
      const auth = authenticateInternalCommander(
        db,
        c.req.query('commanderSessionId') ?? c.req.query('sessionId') ?? '',
      );
      if (!auth.ok) return c.json({ error: auth.error }, auth.status as 400 | 403 | 404);

      const requestedGoalId = (c.req.query('goalId') ?? '').trim() || undefined;
      let targetGoalId = '';
      if (requestedGoalId || auth.role === 'goal_runner') {
        const resolved = resolveInternalGoalId(goalStore, auth, requestedGoalId);
        if (!resolved.ok) {
          return c.json({ error: resolved.error }, resolved.status as 400 | 403 | 404);
        }
        targetGoalId = resolved.goalId;
      } else {
        const active = goalStore.getActiveGoal(auth.session.projectId);
        if (active) {
          targetGoalId = active.id;
        } else {
          const latest = [...goalStore.listGoals(auth.session.projectId)].sort(
            (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
          )[0];
          if (!latest) {
            return c.json({ error: '当前项目尚未创建任何 Goal' }, 404);
          }
          targetGoalId = latest.id;
        }
      }

      const report = goalService.getGoalReport(targetGoalId);
      if (!report) return c.json({ error: `Goal 不存在：${targetGoalId}` }, 404);
      return c.json(report);
    } catch (err) {
      return handleError(c, err);
    }
  });

  app.post('/api/internal/mcp/goal/verify-criterion', async (c) => {
    try {
      const body = await readJsonObject(c.req);
      const auth = authenticateInternalCommander(db, bodySessionId(c, body));
      if (!auth.ok) return c.json({ error: auth.error }, auth.status as 400 | 403 | 404);
      const resolved = resolveWritableGoalId(
        goalStore,
        auth,
        typeof body.goalId === 'string' ? body.goalId : undefined,
      );
      if (!resolved.ok) {
        return c.json({ error: resolved.error }, resolved.status as 400 | 403 | 404);
      }
      const criterionId = typeof body.criterionId === 'string' ? body.criterionId.trim() : '';
      if (!criterionId) return c.json({ error: '缺少 criterionId' }, 400);

      const result = await goalService.verifyCriterionByCommand(resolved.goalId, criterionId);
      return c.json(result);
    } catch (err) {
      return handleError(c, err);
    }
  });

  app.post('/api/internal/mcp/goal/complete', async (c) => {
    try {
      const body = await readJsonObject(c.req);
      const auth = authenticateInternalCommander(db, bodySessionId(c, body));
      if (!auth.ok) return c.json({ error: auth.error }, auth.status as 400 | 403 | 404);
      if (auth.role !== 'goal_runner') {
        return c.json({ error: '仅 Goal Runner 可调用 goal_complete' }, 403);
      }
      const resolved = resolveInternalGoalId(
        goalStore,
        auth,
        typeof body.goalId === 'string' ? body.goalId : undefined,
      );
      if (!resolved.ok) {
        return c.json({ error: resolved.error }, resolved.status as 400 | 403 | 404);
      }
      const summary = typeof body.summary === 'string' ? body.summary : undefined;
      const result = await goalService.completeGoalFromRunner(resolved.goalId, summary);
      if (!result.ok) {
        return c.json(result, 409);
      }
      return c.json({ ok: true, goal: result.goal });
    } catch (err) {
      return handleError(c, err);
    }
  });

  return app;
}
