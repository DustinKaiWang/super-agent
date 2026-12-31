import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { WebSocketServer, type WebSocket } from 'ws';
import { z } from 'zod';
import {
  ApprovalDecisionSchema,
  BrowserAttachInputSchema,
  BrowserModeSchema,
  CommanderCompactLevelSchema,
  CommanderContextCompactSettingsSchema,
  CommanderPoolEntrySchema,
  FeishuAsrProviderSchema,
  GLOBAL_PROJECT_ID,
  ROUTING_POLICY_MAX_LENGTH,
  HarnessModeSchema,
  FileAttachmentSchema,
  ImageAttachmentSchema,
  ModelTierSchema,
  PatrolSettingsSchema,
  PatchProjectCommanderEngineSchema,
  PermissionLevelSchema,
  ReasoningEffortSchema,
  RoleRouteConfigSchema,
  SkillScopeSchema,
  type BrowserMode,
  type HarnessEvent,
  type WsServerMessage,
} from '@super-agent/protocol';
import {
  collectWorkspaceUncommittedDiff,
  HarnessManager,
  resolveBundledSkillsEnv,
} from '@super-agent/node-runtime';
import {
  builtinSkillImportRejection,
  builtinSkillMutationRejection,
  cleanupLegacySeededBuiltinSkills,
  resolveBundledSkillsDir,
} from './builtin-skills.js';
import { BrowserService } from './browser-service.js';
import { createBranchRoutes } from './branch-routes.js';
import { createWorkspaceRoutes } from './workspace-routes.js';
import { createEngineRoutes, type EngineProbeCliRequest, type EngineProbeCliResult } from './engine-routes.js';
import { registerLocalImageRoute } from './local-image-route.js';
import { ChannelManager } from './channels/channel-manager.js';
import { SuperAgentDb, isKnownAdapterId } from './db.js';
import { setCredentialVault, collectDecryptedApiKeys } from './credentials/credential-store.js';
import { redactErrorSecrets } from './error-format.js';
import { createServerSecretVault } from './security/vault-bootstrap.js';
import { syncSharedSecretRedactor } from './security/shared-redactor.js';
import {
  LLM_PROXY_PREFIX,
  corsOriginResolver,
  createLlmProxyHandler,
  createOriginGuardMiddleware,
  resolveExtraAllowedOrigins,
  verifyWsOrigin,
} from './security/http-wiring.js';
import {
  Orchestrator,
  SessionBusyError,
  assertOperatorScope,
  harnessBindingNodeError,
} from './orchestrator.js';
import { resolveAppPaths } from './paths.js';
import { COMMANDER_BASE_PROMPT, OPERATOR_BASE_PROMPT } from './prompts.js';
import { createCredentialRoutes } from './routes/credentials.js';
import {
  isDisallowedCommanderNodeBinding,
  isRemoteNodeBinding,
  REMOTE_NODE_UNSUPPORTED_ERROR,
  validateCommanderRoleTargets,
  validateCommanderProjectMount,
} from './role-node-guard.js';
import { createCommanderResilienceRoutes } from './routes/commander-resilience.js';
import {
  McpOperatorPoolRequestSchema,
  applyOperatorPoolMutation,
  applyProjectOperatorPoolMutation,
  createOperatorPoolRoutes,
} from './routes/operator-pool.js';
import { mountUsageRoutes } from './routes/usage.js';
import { createWslContainerRoutes } from './routes/wsl-containers.js';
import { WslContainerManager } from './wsl-containers.js';
import { GoalStore } from './goals/goal-store.js';
import { GoalFileStore } from './goals/goal-files.js';
import { GoalService, GoalServiceError } from './goals/goal-service.js';
import { GoalPatrolService } from './goals/goal-patrol.js';
import { createGoalRoutes } from './goals/goal-routes.js';
import { PromptComposer } from './prompt-composer.js';
import { createPromptTemplateRoutes } from './prompt-routes.js';
import { syncManagedSdkHarnesses } from './harness-synthesizer.js';
import { seedRemoteNodeStatuses, updateRemoteNodeStatuses } from './remote-node-sync.js';
import { probeRemoteHarness } from './remote-node-client.js';
import { UsageLedger } from './usage/usage-ledger.js';
import {
  importSkillFromDirectory,
  normalizeSkillId,
  readSkillSafeFile,
} from './skills-service.js';
import {
  MAX_UPLOAD_FILE_BYTES,
  deleteProjectUploadedFiles,
  deleteUploadedFile,
  isFileTooLargeError,
  pruneUploadedFiles,
  resolveUploadedFilePath,
  saveStreamedUpload,
} from './uploads-store.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WORKSPACE_ROOT = path.resolve(__dirname, '../../..');

const IS_DEV = process.argv.includes('--dev') || process.env.SUPER_AGENT_ENV === 'dev';
const APP_ENV: 'dev' | 'prod' = IS_DEV ? 'dev' : 'prod';
const PORT = Number(process.env.PORT || (IS_DEV ? 4311 : 4310));

const appPaths = resolveAppPaths(IS_DEV);
const {
  appDataDir,
  dataDir,
  dbPath: DB_PATH,
  uploadsDir: UPLOADS_DIR,
  goalsDir: GOALS_DIR,
  worktreesRoot,
  globalWorkspaceDir,
  skillsDir,
} = appPaths;
const HARNESSES_ROOT = process.env.SUPER_AGENT_HARNESSES || path.join(WORKSPACE_ROOT, 'harnesses');
/**
 * Bundled-skill env for THIS machine's Operator/engine child processes. Remote
 * nodes resolve their own paths in `apps/node-daemon` — a control-plane path is
 * never forwarded over the wire.
 */
const LOCAL_SKILLS_ENV = resolveBundledSkillsEnv({ entryDir: __dirname });
const WEB_DIST_DIR = path.join(WORKSPACE_ROOT, 'apps', 'web', 'dist');

for (const dir of [appDataDir, dataDir, UPLOADS_DIR, GOALS_DIR, worktreesRoot, globalWorkspaceDir, skillsDir]) {
  fs.mkdirSync(dir, { recursive: true });
}

/**
 * One-time migration of legacy workspace-local data into the external app data
 * directory. Only runs when no explicit SUPER_AGENT_DB override is set, the new
 * database does not yet exist, and the legacy database is present.
 */
function migrateLegacyData(): void {
  if (process.env.SUPER_AGENT_DB) return;
  if (fs.existsSync(DB_PATH)) return;

  const legacyDataDir = path.join(WORKSPACE_ROOT, 'data');
  const legacyDbPath = path.join(legacyDataDir, 'super-agent.db');
  if (!fs.existsSync(legacyDbPath)) return;

  console.log(`[super-agent] Migrating legacy data from ${legacyDataDir} -> ${dataDir}`);

  // Flush any pending WAL pages into the main db file before copying.
  try {
    const legacyDb = new DatabaseSync(legacyDbPath);
    try {
      legacyDb.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } finally {
      legacyDb.close();
    }
  } catch (err) {
    console.warn('[super-agent] Legacy WAL checkpoint failed, copying as-is:', err);
  }

  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  for (const suffix of ['', '-wal', '-shm']) {
    const src = `${legacyDbPath}${suffix}`;
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, `${DB_PATH}${suffix}`);
    }
  }

  const legacyUploadsDir = path.join(legacyDataDir, 'uploads');
  if (fs.existsSync(legacyUploadsDir)) {
    fs.cpSync(legacyUploadsDir, UPLOADS_DIR, { recursive: true });
  }

  console.log(`[super-agent] Migration complete. Legacy data kept at ${legacyDataDir} as backup.`);
}

migrateLegacyData();

// 落盘加密：主密钥只驻留主控进程。读出后立刻从环境剔除，任何 Operator / Harness
// 子进程（env 继承自 process.env）都拿不到 SUPER_AGENT_MASTER_KEY。
const masterKeyEnv = process.env.SUPER_AGENT_MASTER_KEY;
delete process.env.SUPER_AGENT_MASTER_KEY;
const secretVault = createServerSecretVault({ dbPath: DB_PATH, dataDir, envMasterKey: masterKeyEnv });
setCredentialVault(secretVault);

const db = new SuperAgentDb(DB_PATH);
// 共享脱敏器：任何错误消息 / HTTP 异常体 / session_events 都不得出现明文真 Key。
const syncSecretRedactor = (): void => {
  syncSharedSecretRedactor([
    ...collectDecryptedApiKeys(db.getRawDb()),
    ...db.collectDecryptedRuntimeSecrets(),
  ]);
};
syncSecretRedactor();
// Bind the platform-exclusive skills folder as the source of truth so listSkills
// reads live directories instead of DB-only rows.
db.setSkillsDir(skillsDir);
const bundledSkillsDir = resolveBundledSkillsDir();
db.setBundledSkillsDir(bundledSkillsDir);

try {
  const { removed, preserved } = cleanupLegacySeededBuiltinSkills(skillsDir, db);
  if (removed.length > 0) {
    console.log(`[super-agent] Removed legacy seeded builtin skills: ${removed.join(', ')}`);
  }
  if (preserved.length > 0) {
    console.log(`[super-agent] Preserved modified legacy builtin skills: ${preserved.join(', ')}`);
  }
} catch (error) {
  console.warn('[super-agent] Failed to clean legacy seeded builtin skills:', error);
}

// Ensure the built-in global-chat workspace project + Commander session exist.
// Idempotent; keeping it out of `listProjects()` so normal project counts stay intact.
db.ensureGlobalProject(globalWorkspaceDir);

// Control-plane restart recovery: a fresh process owns no in-flight turn, so any
// session persisted as `running` is a zombie. Operators become `failed` with an
// interruption note; Commanders return to `idle` so their input is usable again.
const recovered = db.recoverStaleRunningSessions();
if (recovered.operators.length > 0 || recovered.commanders.length > 0) {
  console.log(
    `[super-agent] Recovered stale running sessions: ${recovered.operators.length} operator(s) → failed, ${recovered.commanders.length} commander(s) → idle`,
  );
}

// Append-only token usage ledger: create schema and one-time idempotent backfill
// of legacy session usage snapshots so historical totals survive the upgrade.
const usageLedger = new UsageLedger(db);
try {
  const backfilled = usageLedger.backfillFromLegacySessions();
  if (backfilled > 0) {
    console.log(`[super-agent] Usage ledger backfilled ${backfilled} legacy session(s)`);
  }
} catch (err) {
  console.warn('[super-agent] Usage ledger backfill failed:', err);
}

const wsClients = new Set<WebSocket>();

function broadcast(msg: WsServerMessage): void {
  const payload = JSON.stringify(msg);
  for (const ws of wsClients) {
    if (ws.readyState === ws.OPEN) {
      ws.send(payload);
    }
  }
}

function getHydratedHarness(harnessId: string) {
  return db.listHarnesses().find((harness) => harness.id === harnessId) ?? null;
}

function runManagedSdkHarnessSync(): void {
  try {
    const result = syncManagedSdkHarnesses({
      db,
      engines: orchestrator.listEngines(),
      getHydratedHarness,
      listCredentials: () => db.getCredentialStore().listCredentials(),
    });
    if (
      result.createdIds.length > 0 ||
      result.updatedIds.length > 0 ||
      result.disabledIds.length > 0
    ) {
      broadcast({ type: 'harnesses.updated', harnesses: db.listHarnesses() });
    }
  } catch (err) {
    console.warn('[super-agent] Managed SDK harness sync failed:', err);
  }
}

const knownRemoteStatuses = new Map<string, 'online' | 'offline'>();

function orchestratorBroadcast(msg: WsServerMessage): void {
  broadcast(msg);
  if (msg.type !== 'nodes.updated') return;
  if (updateRemoteNodeStatuses(knownRemoteStatuses, msg.nodes)) {
    runManagedSdkHarnessSync();
  }
}

function mapCliProbeResult(
  adapterId: string,
  cliPathInput: string,
  discoverModels: boolean,
  result: Extract<HarnessEvent, { type: 'probe_result' }>,
): EngineProbeCliResult {
  const available = result.cliStatus ? result.cliStatus.ok : result.models.length > 0;
  const models = discoverModels
    ? result.models.map((model) => ({ id: model.id, name: model.name, owner: adapterId }))
    : [];
  const cliPath = result.cliStatus?.binary?.trim() || cliPathInput;
  return {
    ok: available,
    available,
    cliPath,
    version: available ? (result.cliStatus?.version ?? result.version ?? null) : null,
    models,
    error: available ? null : result.cliStatus?.message || 'CLI 不可用',
  };
}

async function probeEngineCli(input: EngineProbeCliRequest): Promise<EngineProbeCliResult> {
  const failed = (error: string): EngineProbeCliResult => ({
    ok: false,
    available: false,
    cliPath: input.cliPath,
    version: null,
    models: [],
    error,
  });

  const node = db.getNode(input.nodeId);
  if (!node) return failed(`节点不存在: ${input.nodeId}`);

  const provider = {
    mode: 'cli' as const,
    ...(input.cliPath ? { cliPath: input.cliPath } : {}),
  };

  if (node.kind === 'remote') {
    if (node.status !== 'online') return failed('目标节点离线');
    const conn = db.getNodeConnection(node.id);
    if (!conn?.endpoint) return failed('远端节点连接信息缺失');
    try {
      const res = await probeRemoteHarness(conn.endpoint, conn.authToken, input.adapterId, provider);
      return mapCliProbeResult(input.adapterId, input.cliPath, input.discoverModels, res);
    } catch (err) {
      return failed(err instanceof Error ? err.message : String(err));
    }
  }

  const manager = new HarnessManager(HARNESSES_ROOT, { env: LOCAL_SKILLS_ENV });
  try {
    const res = await manager.probe(input.adapterId, provider);
    return mapCliProbeResult(input.adapterId, input.cliPath, input.discoverModels, res);
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  } finally {
    manager.disposeAll();
  }
}

const browserService = new BrowserService({
  profilesRootDir: path.join(dataDir, 'browser-profiles'),
  // Keep @playwright/mcp scratch output (console logs, snapshot YAML) out of
  // project workspaces by pinning it to the app cache directory.
  outputDir: path.join(appPaths.cacheDir, 'playwright-mcp'),
  broadcast,
});

const promptComposer = new PromptComposer({
  getSetting: (key) => db.getSetting(key) || null,
  setSetting: (key, value) => db.setSetting(key, value),
});
const goalStore = new GoalStore(db.getRawDb());
const goalFiles = new GoalFileStore(GOALS_DIR);

const RUNTIME_SERVER_FILE = path.join(dataDir, 'runtime-server.json');

function writeRuntimeServerFile(apiBaseUrl: string): void {
  const tmpPath = `${RUNTIME_SERVER_FILE}.${process.pid}.${Date.now()}.tmp`;
  const payload = JSON.stringify(
    {
      apiBaseUrl,
      pid: process.pid,
      updatedAt: new Date().toISOString(),
    },
    null,
    2,
  );
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(tmpPath, payload, 'utf8');
    fs.renameSync(tmpPath, RUNTIME_SERVER_FILE);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore temp cleanup failure
    }
    console.warn('[super-agent] Failed to write runtime-server.json:', err);
  }
}

const wslContainerManagerRef: { current?: WslContainerManager } = {};

const orchestrator = new Orchestrator({
  db,
  harnessesRoot: HARNESSES_ROOT,
  uploadsDir: UPLOADS_DIR,
  worktreesRoot,
  apiBaseUrl: `http://127.0.0.1:${PORT}`,
  runtimeServerFile: RUNTIME_SERVER_FILE,
  broadcast: orchestratorBroadcast,
  browserService,
  usageLedger,
  promptComposer,
  goalStore,
  resolveRemoteControlUrl: async (nodeId) =>
    (await wslContainerManagerRef.current?.resolveControlPlaneUrl(nodeId)) ?? null,
});

const channelManager = new ChannelManager({
  db,
  orchestrator,
  uploadsDir: UPLOADS_DIR,
  broadcast,
});

const goalService = new GoalService({
  db,
  goalStore,
  goalFiles,
  promptComposer,
  orchestrator,
  worktreesRoot,
  uploadsDir: appPaths.uploadsDir,
  broadcast,
  onGoalAttention: (evt) =>
    channelManager.notifyGoalAttention(evt).then(() => undefined),
});

const reconciledGoals = goalService.reconcileRunningGoalsOnStartup();
if (reconciledGoals.length > 0) {
  console.info(
    `[goals] Reconciled ${reconciledGoals.length} running Goal(s) to paused after startup`,
  );
}

// Goal Patrol: watches running Goals for stalls / Runner anomalies and either
// heals them (nudge / retry / rotate) or escalates to the project's main
// Commander. Wired after both services exist; see attachGoalPatrol below.
const goalPatrol = new GoalPatrolService({
  isPatrolEnabled: () => orchestrator.isPatrolEnabled(),
  resolveRefereeProvider: () => orchestrator.resolveGoalPatrolRefereeProvider(),
  listRunningGoals: () => {
    const projectIds = db.listProjects().map((project) => project.id);
    if (db.getGlobalProject()) projectIds.push(GLOBAL_PROJECT_ID);
    return projectIds.flatMap((projectId) =>
      goalStore.listGoals(projectId, { status: 'running' }).flatMap((goal) => {
        const detail = goalStore.getGoalDetail(goal.id);
        return detail ? [detail] : [];
      }),
    );
  },
  getGoalDetail: (goalId) => goalStore.getGoalDetail(goalId),
  isGoalRotating: (goalId) => goalService.isGoalRotating(goalId),
  isGoalRunnerBusy: (goalId) => orchestrator.isGoalRunnerBusy(goalId),
  getGoalActiveOperatorCount: (goalId) => orchestrator.getGoalActiveOperatorCount(goalId),
  getGoalRunnerLastActivityAt: (goalId) => orchestrator.getGoalRunnerLastActivityAt(goalId),
  getGoalRecentEvents: (goalId, limit) => goalStore.listGoalEvents(goalId, limit),
  getGoalRunnerRecentMessages: (goalId, limit) =>
    orchestrator.getGoalRunnerRecentMessages(goalId, limit),
  isRunnerRouteUnhealthy: (goalId) => orchestrator.isGoalRunnerRouteUnhealthy(goalId),
  nudgeGoalRunner: (goalId, prompt) => goalService.nudgeGoalRunner(goalId, prompt),
  retryGoalRunner: (goalId, reason) => goalService.retryGoalRunner(goalId, reason),
  rotateGoalRunner: async (goalId, reason) => {
    try {
      await goalService.rotateGoalRunnerContext(goalId, { reason });
      return true;
    } catch (err) {
      console.warn('[goals] Patrol failed to rotate Goal Runner context:', err);
      return false;
    }
  },
  pauseGoalForEscalation: (goalId, reason) => goalService.pauseGoalForEscalation(goalId, reason),
  recordPatrolEvent: (goalId, kind, summary, payload) =>
    goalService.recordPatrolEvent(goalId, kind, summary, payload),
  escalateToMainCommander: (projectId, goalId, brief) =>
    orchestrator.wakeProjectMainCommander(projectId, brief),
});
goalService.attachGoalPatrol(goalPatrol);
goalPatrol.start();

channelManager.setGoalActionHandler(async (input) => {
  const goal = goalStore.getGoal(input.goalId);
  if (!goal || goal.projectId !== input.projectId) {
    return { ok: false, message: '目标与项目不匹配' };
  }
  try {
    if (input.action === 'merge') {
      await goalService.mergeGoalToBaseBranch(input.goalId);
      return { ok: true, message: '已确认合入默认分支' };
    }
    await goalService.controlGoal(input.goalId, { action: input.action });
    return { ok: true, message: '长程任务操作已执行' };
  } catch (err) {
    if (err instanceof GoalServiceError || err instanceof Error) {
      return { ok: false, message: err.message };
    }
    return { ok: false, message: String(err) };
  }
});

const extraAllowedOrigins = resolveExtraAllowedOrigins();
const app = new Hono();
// 浏览器跨站请求（携带非法 Origin）一律 403；无 Origin 的本机调用放行。
app.use('*', createOriginGuardMiddleware(extraAllowedOrigins));
app.use('/api/*', cors({ origin: corsOriginResolver(extraAllowedOrigins) }));
app.onError((err, c) => {
  console.error('[super-agent] Unhandled API error:', err);
  const message = err instanceof Error ? err.message : String(err);
  return c.json({ error: redactErrorSecrets(message) }, 500);
});

// 本机短命票据 LLM 代理：子进程只拿到 127.0.0.1 地址 + sa_ephem_* 票据。
// 注意：此路径上不得挂载任何会提前消费 body 的中间件。
const llmProxyHandler = createLlmProxyHandler(orchestrator.getCredentialProxy());
app.all(LLM_PROXY_PREFIX, llmProxyHandler);
app.all(`${LLM_PROXY_PREFIX}/*`, llmProxyHandler);

/* ==================== UNIFIED CREDENTIAL CENTER ==================== */

app.route(
  '/api/credentials',
  createCredentialRoutes({
    store: db.getCredentialStore(),
    discoverSubscriptionModels: async ({ adapterId, nodeId, cliPath }) => {
      const res = await probeEngineCli({
        adapterId,
        nodeId,
        cliPath: cliPath ?? '',
        discoverModels: true,
      });
      return {
        ok: res.ok,
        models: res.models.map((m) => ({ id: m.id, name: m.name || m.id })),
        error: res.error,
      };
    },
    // Credential mutations change which SDK models are dispatchable, so engine
    // capabilities must be re-broadcast (same 口径 as the harness routes above).
    onCredentialsChanged: () => {
      syncSecretRedactor();
      runManagedSdkHarnessSync();
      broadcast({ type: 'harnesses.updated', harnesses: db.listHarnesses() });
    },
  }),
);

/* ==================== MANAGED ENGINES ==================== */

app.route(
  '/',
  createEngineRoutes({
    db,
    engines: orchestrator.listEngines(),
    getHydratedHarness,
    listCredentials: () => db.getCredentialStore().listCredentials(),
    onMutated: () => broadcast({ type: 'harnesses.updated', harnesses: db.listHarnesses() }),
    probeCli: probeEngineCli,
  }),
);

/* ==================== COMMANDER HANDOVER / FAILOVER ==================== */
// GET/PUT /api/settings/commander-failover
// GET /api/sessions/:id/failover-status
// POST /api/sessions/:id/failover-switch-back
// commander_handover_status / commander_failover_status WS events are emitted
// through `broadcast` below (passed into Orchestrator).
app.route('/', createCommanderResilienceRoutes({ db, orchestrator }));
app.route('/', createOperatorPoolRoutes({ db, broadcast }));

/* ==================== TOKEN USAGE LEDGER & ANALYTICS ==================== */
// GET  /api/usage/summary   /api/usage/breakdown   /api/usage/sessions
// GET  /api/usage/sessions/:id/subtree   /api/usage/export.csv
// GET/PUT /api/usage/alerts   GET /api/usage/pricing-presets
mountUsageRoutes(app, { db, ledger: usageLedger });

/* ==================== PROMPT TEMPLATES ==================== */
app.route(
  '/',
  createPromptTemplateRoutes({
    composer: promptComposer,
    onUpdated: (templates) => broadcast({ type: 'settings.promptTemplates.updated', templates }),
  }),
);

/* ==================== GOAL MODE ==================== */
app.route('/', createGoalRoutes({ db, goalStore, goalService }));

/* ==================== WSL2 STATELESS DOCKER CONTAINERS ==================== */
const wslContainerManager = new WslContainerManager({
  db,
  orchestrator,
  workspaceRoot: WORKSPACE_ROOT,
  resolveProjectPath: (projectId) => db.getProject(projectId)?.repoPath ?? null,
  controlPlanePort: PORT,
});
wslContainerManagerRef.current = wslContainerManager;
// Warm the WSL env probe cache once on real Windows server startup (non-blocking).
if (process.platform === 'win32') {
  void wslContainerManager.getEnvStatus().catch(() => {});
}
app.route(
  '/api/wsl-containers',
  createWslContainerRoutes({
    manager: wslContainerManager,
    onNodesChanged: runManagedSdkHarnessSync,
  }),
);

/* ==================== HEALTH & BOOTSTRAP ==================== */

app.get('/api/health', (c) => c.json({ ok: true, env: APP_ENV, port: PORT, time: new Date().toISOString() }));

app.get('/api/bootstrap', (c) => {
  return c.json({
    env: APP_ENV,
    port: PORT,
    projects: db.listProjects(),
    // The built-in global-chat project is delivered separately from normal projects.
    globalProject: db.ensureGlobalProject(globalWorkspaceDir),
    nodes: db.listNodes(),
    engines: orchestrator.listEngines(),
    // Ghost engines (retired adapter + disabled) must never reach the console:
    // they cannot be dispatched to and would only invite binding to them.
    harnesses: db
      .listHarnesses()
      .filter((h) => h.enabled || isKnownAdapterId(h.adapterId)),
    pendingApprovals: db.listPendingApprovals(),
  });
});

// Dedicated endpoint so the frontend can sync the global-chat project on demand.
app.get('/api/global-project', (c) => {
  const project = db.ensureGlobalProject(globalWorkspaceDir);
  const commander = db.getCommanderSession(GLOBAL_PROJECT_ID) ?? db.ensureCommanderSession(project);
  return c.json({ project, commander });
});

/* ==================== PROJECTS ==================== */

app.post('/api/projects', async (c) => {
  const body = z
    .object({
      name: z.string().min(1),
      repoPath: z.string().min(1),
    })
    .parse(await c.req.json());

  try {
    const project = await orchestrator.createProject(body);
    return c.json({ project }, 201);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.get('/api/projects/:id/state', async (c) => {
  const state = await orchestrator.getProjectState(c.req.param('id'));
  if (!state) return c.json({ error: 'Project not found' }, 404);
  return c.json(state);
});

app.patch('/api/projects/:id', async (c) => {
  try {
    const body = z
      .object({
        name: z.string().optional(),
        repoPath: z.string().optional(),
        autoMerge: z.boolean().optional(),
        commanderModelId: z.string().optional(),
        pinned: z.boolean().optional(),
        hidden: z.boolean().optional(),
        protectMainBranch: z.boolean().optional(),
        summary: z.string().nullable().optional(),
        aliases: z.array(z.string()).optional(),
      })
      .parse(await c.req.json());
    const { summary, aliases, ...projectPatch } = body;
    const id = c.req.param('id');
    if (id === GLOBAL_PROJECT_ID && projectPatch.hidden !== undefined) {
      return c.json({ error: 'Global workspace cannot be hidden' }, 400);
    }
    // Lightweight metadata lives outside the core project row; persist it first so
    // it is cached even when only metadata fields are provided.
    if (summary !== undefined || aliases !== undefined) {
      const updated = db.updateProjectMetadata(id, { summary, aliases });
      if (!updated) return c.json({ error: 'Project not found' }, 404);
    }
    const project = await orchestrator.updateProject(id, projectPatch);
    if (!project) return c.json({ error: 'Project not found' }, 404);
    return c.json({ project, projects: db.listProjects() });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

/**
 * Switch ONE project's Commander engine (same-engine model switch keeps the
 * conversation memory; cross-engine switch resets it). Works for `__global__`.
 * Global defaults and other projects are never touched.
 */
app.patch('/api/projects/:id/commander-engine', async (c) => {
  const id = c.req.param('id');
  let body: ReturnType<typeof PatchProjectCommanderEngineSchema.parse>;
  try {
    body = PatchProjectCommanderEngineSchema.parse(await c.req.json());
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
  // The built-in global-chat (鹈鹕) project is materialized lazily; creating it on
  // demand keeps the settings page from 404-ing on a freshly installed database.
  if (id === GLOBAL_PROJECT_ID) db.ensureGlobalProject(globalWorkspaceDir);
  if (!db.getProject(id)) return c.json({ error: 'Project not found' }, 404);
  let targetHarnessId = body.harnessId?.trim() || '';
  const targetCredentialId = body.credentialId?.trim() || '';
  if (!targetHarnessId && targetCredentialId) {
    const resolved = db.resolveHarnessByCredential(targetCredentialId, body.modelId);
    if (!resolved) {
      return c.json(
        { error: `未找到绑定凭据「${targetCredentialId}」且包含模型「${body.modelId}」的引擎` },
        400,
      );
    }
    targetHarnessId = resolved.id;
  }
  if (!targetHarnessId) {
    return c.json({ error: '必须提供 harnessId 或 credentialId' }, 400);
  }
  if (!db.listHarnesses().some((h) => h.id === targetHarnessId)) {
    return c.json({ error: `Harness not found: ${targetHarnessId}` }, 400);
  }
  const nodeRejected =
    id === GLOBAL_PROJECT_ID
      ? isRemoteNodeBinding(db, { harnessId: targetHarnessId })
      : isDisallowedCommanderNodeBinding(db, { harnessId: targetHarnessId });
  if (nodeRejected) {
    return c.json({ error: REMOTE_NODE_UNSUPPORTED_ERROR }, 400);
  }
  if (id !== GLOBAL_PROJECT_ID) {
    const mountError = validateCommanderProjectMount(
      db,
      { harnessId: targetHarnessId },
      id,
    );
    if (mountError) return c.json({ error: mountError }, 400);
  }

  const result = db.setProjectCommanderEngine(id, targetHarnessId, body.modelId);
  if (!result) return c.json({ error: 'Project not found' }, 404);
  // Keep independent pelican_model_config synced ONLY when caller explicitly targets __global__.
  if (id === GLOBAL_PROJECT_ID) {
    const targetHarness = db.listHarnesses().find((h) => h.id === targetHarnessId);
    const resolvedCredId =
      targetCredentialId ||
      targetHarness?.models.find((m) => m.id === body.modelId)?.credentialId ||
      targetHarness?.credentialId ||
      targetHarness?.preferredCredentialId ||
      null;
    db.setPelicanModelConfig({
      credentialId: resolvedCredId,
      harnessId: targetHarnessId,
      modelId: body.modelId,
    });
  }

  if (result.harnessChanged) {
    await orchestrator.switchCommanderEngineReset(id, result.oldHarnessId, targetHarnessId);
  }

  broadcast({ type: 'projects.updated', projects: db.listProjects() });
  for (const cmd of db.listCommanderSessions(id)) {
    broadcast({ type: 'session.updated', session: cmd });
  }
  return c.json({ ok: true, project: result.project, harnessChanged: result.harnessChanged });
});

app.delete('/api/projects/:id', (c) => {
  const id = c.req.param('id');
  if (id === GLOBAL_PROJECT_ID) {
    return c.json({ error: '全局对话为内置项目，禁止删除' }, 400);
  }
  db.deleteProject(id);
  // Best-effort: drop the project's local uploads along with the project itself.
  void deleteProjectUploadedFiles(UPLOADS_DIR, id).catch((err) => {
    console.warn('[super-agent] Failed to clean project uploads:', err);
  });
  const projects = db.listProjects();
  broadcast({ type: 'projects.updated', projects });
  return c.json({ ok: true, projects });
});

// Session list for a project (works for the global-chat project too).
app.get('/api/projects/:id/sessions', (c) => {
  const id = c.req.param('id');
  if (!db.getProject(id)) return c.json({ error: 'Project not found' }, 404);
  return c.json({ sessions: db.listProjectSessions(id) });
});

// Commander/project-level uncommitted diff. Non-git workspaces (e.g. the global
// chat dir) safely return an empty array instead of a 500.
app.get('/api/projects/:id/diff', async (c) => {
  const id = c.req.param('id');
  const project = db.getProject(id);
  if (!project) return c.json({ error: 'Project not found' }, 404);
  const diff = await collectWorkspaceUncommittedDiff(project.repoPath);
  return c.json({ diff });
});

app.put('/api/projects/:id/model-overrides', async (c) => {
  const body = z
    .object({
      harnessId: z.string(),
      modelId: z.string(),
      enabled: z.boolean(),
    })
    .parse(await c.req.json());
  db.setProjectModelOverride({ projectId: c.req.param('id'), ...body });
  const harnesses = db.listHarnesses(c.req.param('id'));
  return c.json({ harnesses });
});

app.get('/api/projects/:id/commander-sessions', (c) => {
  const projectId = c.req.param('id');
  if (!db.getProject(projectId)) return c.json({ error: 'Project not found' }, 404);
  return c.json({ sessions: db.listCommanderSessions(projectId) });
});

app.post('/api/projects/:id/commander-sessions', (c) => {
  const projectId = c.req.param('id');
  if (!db.getProject(projectId)) return c.json({ error: 'Project not found' }, 404);
  // Hard gate: no in-flight tasks may be bypassed by opening a new conversation.
  const activeCount = db.countProjectActiveSessions(projectId);
  if (activeCount > 0) {
    return c.json(
      { error: `当前项目仍有 ${activeCount} 个执行中的任务，请等待完成或停止后再开启新对话`, activeCount },
      409,
    );
  }
  try {
    const session = orchestrator.createCommanderSession(projectId);
    return c.json({ session, sessions: db.listCommanderSessions(projectId) }, 201);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

/* ==================== GIT BRANCHES ==================== */

app.route(
  '/',
  createBranchRoutes({
    getProject: (id) => db.getProject(id),
    setDefaultBranch: (projectId, branch) => {
      db.updateProject(projectId, { defaultBranch: branch });
    },
    broadcastProjects: () => broadcast({ type: 'projects.updated', projects: db.listProjects() }),
  }),
);

/* ==================== WORKSPACE TOPOLOGY ==================== */

app.route(
  '/',
  createWorkspaceRoutes({
    getProject: (id) => db.getProject(id),
    updateProject: (id, patch) => db.updateProject(id, patch),
    hasActiveWriteOperator: (projectId) => {
      const project = db.getProject(projectId);
      return Boolean(project?.writeLockHolder) || db.countProjectActiveOperators(projectId) > 0;
    },
    onProjectUpdated: () => broadcast({ type: 'projects.updated', projects: db.listProjects() }),
  }),
);

/* ==================== MANUAL OPERATORS ==================== */

app.post('/api/projects/:id/operators', async (c) => {
  const projectId = c.req.param('id');
  const body = z
    .object({
      title: z.string().optional(),
      nodeId: z.string(),
      harnessId: z.string(),
      modelId: z.string().optional(),
      permissionLevel: PermissionLevelSchema.optional(),
      prompt: z.string().optional(),
      repoId: z.string().optional(),
      writeAccess: z.enum(['readonly', 'write']).optional(),
    })
    .parse(await c.req.json());

  try {
    const session = await orchestrator.createManualOperator({ projectId, ...body });
    return c.json({ session }, 201);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

/* ==================== FILESYSTEM PICKER / BROWSER ==================== */

function runFile(command: string, args: string[], timeout = 120_000): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(error);
      else resolve({ stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

async function pickDirectory(initialDir?: string): Promise<{
  ok: boolean;
  canceled?: boolean;
  path?: string;
  fallbackRequired?: boolean;
  error?: string;
}> {
  const startDir = initialDir?.trim();

  if (process.platform === 'win32') {
    const esc = (s: string) => s.replace(/'/g, "''");
    const script = [
      'Add-Type -AssemblyName System.Windows.Forms;',
      '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog;',
      "$dlg.Description = '选择项目目录';",
      '$dlg.ShowNewFolderButton = $true;',
      startDir ? `$dlg.SelectedPath = '${esc(startDir)}';` : '',
      '$res = $dlg.ShowDialog();',
      'if ($res -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($dlg.SelectedPath) }',
    ]
      .filter(Boolean)
      .join(' ');
    try {
      const { stdout } = await runFile('powershell.exe', ['-NoProfile', '-STA', '-Command', script]);
      const picked = stdout.trim();
      if (!picked) return { ok: true, canceled: true };
      return { ok: true, canceled: false, path: picked };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { ok: false, fallbackRequired: true, error: '未找到 powershell.exe，无法唤起目录选择器' };
      }
      return { ok: false, fallbackRequired: true, error: err instanceof Error ? err.message : String(err) };
    }
  }

  if (process.platform === 'darwin') {
    const chooseCmd = startDir
      ? `choose folder with prompt "选择项目目录" default location (POSIX file ${JSON.stringify(startDir)})`
      : 'choose folder with prompt "选择项目目录"';
    try {
      const { stdout } = await runFile('osascript', [
        '-e',
        `set pickedFolder to ${chooseCmd}`,
        '-e',
        'POSIX path of pickedFolder',
      ]);
      const picked = stdout.trim().replace(/\/+$/, '');
      if (!picked) return { ok: true, canceled: true };
      return { ok: true, canceled: false, path: picked };
    } catch (err) {
      // osascript returns a non-zero numeric exit status when the user cancels
      if (typeof (err as { code?: unknown }).code === 'number') {
        return { ok: true, canceled: true };
      }
      return { ok: false, fallbackRequired: true, error: err instanceof Error ? err.message : String(err) };
    }
  }

  // Linux / other POSIX: prefer zenity, fall back to kdialog
  try {
    const args = ['--file-selection', '--directory', '--title=选择项目目录'];
    if (startDir) args.push(`--filename=${startDir}${startDir.endsWith(path.sep) ? '' : path.sep}`);
    const { stdout } = await runFile('zenity', args);
    const picked = stdout.trim();
    if (!picked) return { ok: true, canceled: true };
    return { ok: true, canceled: false, path: picked };
  } catch (zErr) {
    if ((zErr as NodeJS.ErrnoException).code !== 'ENOENT') {
      // zenity is installed but exited non-zero (user canceled)
      return { ok: true, canceled: true };
    }
    try {
      const { stdout } = await runFile('kdialog', ['--getexistingdirectory', startDir || os.homedir()]);
      const picked = stdout.trim();
      if (!picked) return { ok: true, canceled: true };
      return { ok: true, canceled: false, path: picked };
    } catch (kErr) {
      if ((kErr as NodeJS.ErrnoException).code === 'ENOENT') {
        return { ok: false, fallbackRequired: true, error: '未找到 zenity 或 kdialog，无法唤起目录选择器' };
      }
      return { ok: true, canceled: true };
    }
  }
}

function browseDirectory(dir: string): {
  currentPath: string;
  parentPath: string | null;
  entries: { name: string; path: string; isGit: boolean }[];
} {
  const resolved = path.resolve(dir);
  const entries: { name: string; path: string; isGit: boolean }[] = [];

  let dirents: fs.Dirent[] = [];
  try {
    dirents = fs.readdirSync(resolved, { withFileTypes: true });
  } catch {
    dirents = [];
  }

  for (const dirent of dirents) {
    if (!dirent.isDirectory()) continue;
    const entryPath = path.join(resolved, dirent.name);
    try {
      if (!fs.statSync(entryPath).isDirectory()) continue;
      entries.push({
        name: dirent.name,
        path: entryPath,
        isGit: fs.existsSync(path.join(entryPath, '.git')),
      });
    } catch {
      // Skip inaccessible / hidden system entries (e.g. System Volume Information)
    }
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));

  const parent = path.dirname(resolved);
  return {
    currentPath: resolved,
    parentPath: parent === resolved ? null : parent,
    entries,
  };
}

app.post('/api/fs/pick-directory', async (c) => {
  const body = z
    .object({ initialDir: z.string().optional() })
    .parse(await c.req.json().catch(() => ({})));
  const result = await pickDirectory(body.initialDir);
  return c.json(result, 200);
});

app.get('/api/fs/browse', (c) => {
  const rawPath = (c.req.query('path') ?? '').trim();

  if (!rawPath) {
    if (process.platform === 'win32') {
      const drives: { name: string; path: string; isGit: boolean }[] = [];
      for (let i = 65; i <= 90; i += 1) {
        const letter = String.fromCharCode(i);
        const driveRoot = `${letter}:\\`;
        try {
          if (fs.existsSync(driveRoot) && fs.statSync(driveRoot).isDirectory()) {
            drives.push({ name: driveRoot, path: driveRoot, isGit: false });
          }
        } catch {
          // Skip drives that cannot be stat'ed (empty optical/removable drives)
        }
      }
      return c.json({ currentPath: '', parentPath: null, entries: drives });
    }
    return c.json(browseDirectory(os.homedir()));
  }

  const target = path.resolve(rawPath);
  try {
    if (!fs.statSync(target).isDirectory()) {
      return c.json({ error: '路径不是目录' }, 400);
    }
  } catch {
    return c.json({ error: '目录不存在' }, 400);
  }
  return c.json(browseDirectory(target));
});

/* ==================== IMAGE UPLOADS ==================== */

const ALLOWED_IMAGE_MIME: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

app.post('/api/uploads', async (c) => {
  const body = z
    .object({
      name: z.string().default('image.png'),
      mimeType: z.string(),
      dataBase64: z.string().min(1),
    })
    .parse(await c.req.json());

  const mime = body.mimeType.toLowerCase().trim();
  const ext = ALLOWED_IMAGE_MIME[mime];
  if (!ext) {
    return c.json({ error: `不支持的图片类型: ${body.mimeType}` }, 400);
  }

  const rawBase64 = body.dataBase64.replace(/^data:[^;]+;base64,/, '');
  const buf = Buffer.from(rawBase64, 'base64');
  if (buf.length === 0) {
    return c.json({ error: '图片内容为空' }, 400);
  }
  if (buf.length > 15 * 1024 * 1024) {
    return c.json({ error: '图片过大（单张上限 15MB）' }, 400);
  }

  const now = new Date();
  const monthBucket = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const dayBucket = `${monthBucket}-${String(now.getDate()).padStart(2, '0')}`;
  const relativeDir = `${monthBucket}/${dayBucket}`;
  const targetDir = path.join(UPLOADS_DIR, monthBucket, dayBucket);
  fs.mkdirSync(targetDir, { recursive: true });

  const id = `img_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  const filename = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}.${ext}`;
  fs.writeFileSync(path.join(targetDir, filename), buf);

  return c.json({
    attachment: {
      id,
      name: body.name || filename,
      mimeType: mime === 'image/jpg' ? 'image/jpeg' : mime,
      url: `/api/uploads/${relativeDir}/${filename}`,
    },
  });
});

/* ==================== GENERIC FILE UPLOADS (streaming, ≤200MB) ==================== */

/**
 * Native binary streaming upload. The body is consumed straight off the socket as
 * a `Readable` — it is never JSON-parsed and never buffered in memory, so files up
 * to 200 MB pass through with constant memory usage.
 *
 * Headers: `x-file-name` (percent-encoded original name), `x-file-mime` (optional).
 * Query:  `?projectId=...` selects the storage scope (defaults to `global`).
 */
app.post('/api/uploads/file', async (c) => {
  const projectId = (c.req.query('projectId') ?? '').trim() || null;
  const rawNameHeader = c.req.header('x-file-name') ?? '';
  let originalName = rawNameHeader;
  try {
    originalName = decodeURIComponent(rawNameHeader);
  } catch {
    // keep the raw header when it is not valid percent-encoding
  }
  if (!originalName.trim()) {
    return c.json({ error: '缺少文件名（x-file-name 请求头）' }, 400);
  }
  const webBody = c.req.raw.body;
  if (!webBody) {
    return c.json({ error: '请求体为空' }, 400);
  }

  try {
    const stream = Readable.fromWeb(webBody as never);
    const attachment = await saveStreamedUpload(UPLOADS_DIR, stream, {
      projectId,
      originalName,
      mimeType: c.req.header('x-file-mime') ?? '',
      maxBytes: MAX_UPLOAD_FILE_BYTES,
    });
    return c.json(attachment, 201);
  } catch (err) {
    if (isFileTooLargeError(err)) {
      return c.json(
        { error: `文件超过上限（${Math.floor(MAX_UPLOAD_FILE_BYTES / (1024 * 1024))}MB）`, code: 'FILE_TOO_LARGE' },
        413,
      );
    }
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

/** Discard an uploaded file (e.g. the user removed it before sending). */
app.delete('/api/uploads/file/:projectScope/:storedName', async (c) => {
  const { projectScope, storedName } = c.req.param();
  const removed = await deleteUploadedFile(UPLOADS_DIR, projectScope, storedName);
  if (!removed) return c.json({ error: '文件不存在或路径非法' }, 404);
  return c.json({ ok: true });
});

/**
 * Serve an uploaded file as a download. Always `attachment` + `nosniff` +
 * `application/octet-stream` so a crafted upload can never execute in the SPA
 * origin (stored-XSS via `text/html` / `image/svg+xml` is impossible).
 */
app.get('/api/uploads/file/:projectScope/:storedName', async (c) => {
  const { projectScope, storedName } = c.req.param();
  const filePath = resolveUploadedFilePath(UPLOADS_DIR, projectScope, storedName);
  if (!filePath) return c.json({ error: '路径非法' }, 400);

  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return c.json({ error: '文件不存在' }, 404);
  }
  if (!stat.isFile()) return c.json({ error: '文件不存在' }, 404);

  const downloadName = path.basename(filePath).replace(/^[^_]+_[0-9a-f]{6}_/, '') || 'download';
  const encodedName = encodeURIComponent(downloadName).replace(
    /['()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  const nodeStream = fs.createReadStream(filePath);
  const body = Readable.toWeb(nodeStream) as unknown as ReadableStream<Uint8Array>;
  return new Response(body, {
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(stat.size),
      'Content-Disposition': `attachment; filename="download"; filename*=UTF-8''${encodedName}`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-store',
    },
  });
});

app.get('/api/uploads/*', (c) => {
  const raw = c.req.path.slice('/api/uploads/'.length);
  let relative = raw;
  try {
    relative = decodeURIComponent(raw);
  } catch {
    // keep raw path when it is not valid percent-encoding
  }
  const uploadsRoot = path.resolve(UPLOADS_DIR);
  const filePath = path.resolve(uploadsRoot, relative);
  if (filePath !== uploadsRoot && !filePath.startsWith(uploadsRoot + path.sep)) {
    return c.json({ error: 'Invalid path' }, 400);
  }
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    return c.json({ error: 'File not found' }, 404);
  }
  const ext = path.extname(filePath).toLowerCase();
  const contentType =
    ext === '.jpg' || ext === '.jpeg'
      ? 'image/jpeg'
      : ext === '.webp'
        ? 'image/webp'
        : ext === '.gif'
          ? 'image/gif'
          : 'image/png';
  const data = fs.readFileSync(filePath);
  return new Response(data, {
    headers: {
      'Content-Type': contentType,
      'Cache-Control': 'public, max-age=31536000, immutable',
    },
  });
});

/* ==================== LOCAL IMAGE PROXY ==================== */

/**
 * Serves work-artifact images (<25MB raster only) referenced by absolute,
 * `file://` or project-relative paths. Whitelisted roots + realpath check.
 */
registerLocalImageRoute(app, {
  db,
  worktreesRoot,
  globalWorkspaceDir,
  goalsDir: GOALS_DIR,
  uploadsDir: UPLOADS_DIR,
});

/* ==================== SESSIONS ==================== */

app.get('/api/sessions/:id/events', (c) => {
  const sessionId = c.req.param('id');
  const afterSeq = Number(c.req.query('afterSeq') || '0');
  const events = db.listSessionEvents(sessionId, afterSeq);
  const streamingText = orchestrator.getActiveStreamBuffer(sessionId);
  const queue = orchestrator.getSessionQueue(sessionId);
  return c.json({ events, streamingText, queue });
});

app.post('/api/sessions/:id/messages', async (c) => {
  const sessionId = c.req.param('id');
  const body = z
    .object({
      prompt: z.string().optional(),
      text: z.string().optional(),
      attachments: z.array(ImageAttachmentSchema).optional(),
      files: z.array(FileAttachmentSchema).optional(),
      mode: z.enum(['queue', 'interrupt']).optional(),
    })
    .parse(await c.req.json());

  const messageText = body.prompt?.trim() ? body.prompt : (body.text ?? body.prompt ?? '');

  if (
    !messageText.trim() &&
    (!body.attachments || body.attachments.length === 0) &&
    (!body.files || body.files.length === 0)
  ) {
    return c.json({ error: '请输入文本或附带至少一张图片/一个文件' }, 400);
  }

  try {
    const result = await orchestrator.sendUserMessage(sessionId, messageText, body.attachments, {
      mode: body.mode,
      // Source-routed: desktop/web console asks are explicitly bound to the
      // local channel so their replies can never be pushed to Feishu.
      replyChannel: { channel: 'local' },
      ...(body.files && body.files.length > 0 ? { files: body.files } : {}),
    });
    if (result.queued) {
      return c.json({ ok: true, queued: true, item: result.item, queue: result.queue }, 202);
    }
    return c.json({
      ok: true,
      session: result.session,
      ...(result.interrupted ? { interrupted: true } : {}),
      queue: result.queue,
    });
  } catch (err) {
    if (err instanceof SessionBusyError) {
      return c.json({ error: err.message }, 409);
    }
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.get('/api/sessions/:id/queue', (c) => {
  return c.json({ queue: orchestrator.getSessionQueue(c.req.param('id')) });
});

app.delete('/api/sessions/:id/queue/:itemId', (c) => {
  const queue = orchestrator.removeQueuedMessage(c.req.param('id'), c.req.param('itemId'));
  return c.json({ ok: true, queue });
});

app.post('/api/sessions/:id/queue/:itemId/steer', async (c) => {
  const result = await orchestrator.steerQueuedMessage(c.req.param('id'), c.req.param('itemId'));
  if (!result.ok) {
    return c.json({ error: '队列中不存在该消息', queue: result.queue }, 404);
  }
  return c.json({ ok: true, queue: result.queue });
});

app.post('/api/sessions/:id/compact', async (c) => {
  const result = await orchestrator.compactSession(c.req.param('id'));
  if (!result.ok) {
    return c.json({ error: result.error }, result.status as 400);
  }
  return c.json({ session: result.session, event: result.event });
});

// Same-timeline "new conversation": keep the session + full history, reset the
// underlying provider session memory and insert a divider. 409 while any task
// of the project is still in flight.
app.post('/api/sessions/:id/reset-context', async (c) => {
  const result = await orchestrator.resetCommanderContext(c.req.param('id'));
  if (!result.ok) {
    return c.json(
      { error: result.error, ...(result.activeCount !== undefined ? { activeCount: result.activeCount } : {}) },
      result.status as 404 | 400 | 409,
    );
  }
  return c.json({ ok: true, session: result.session, event: result.event });
});

// Pin / Unpin：置顶逻辑（含取消置顶优雅结束常驻）统一走 orchestrator。
app.patch('/api/sessions/:id/pin', async (c) => {
  const body = z.object({ pinned: z.boolean() }).parse(await c.req.json());
  const sessionId = c.req.param('id');
  if (!db.getSession(sessionId)) return c.json({ error: 'Session not found' }, 404);
  const session = await orchestrator.setSessionPinned(sessionId, body.pinned);
  return c.json({ session });
});

app.patch('/api/sessions/:id', async (c) => {
  const body = z
    .object({
      title: z.string().trim().min(1).max(120).optional(),
      modelId: z.string().optional(),
      permissionLevel: PermissionLevelSchema.optional(),
      reasoningEffort: ReasoningEffortSchema.optional(),
      pinned: z.boolean().optional(),
      contextCompactLevel: CommanderCompactLevelSchema.nullable().optional(),
    })
    .parse(await c.req.json());

  const sessionId = c.req.param('id');
  const existing = db.getSession(sessionId);
  if (!existing) return c.json({ error: 'Session not found' }, 404);

  if (body.contextCompactLevel !== undefined) {
    if (existing.role !== 'commander') {
      return c.json({ error: '仅 Commander 会话支持设置上下文压缩档位' }, 400);
    }
    const compactResult = orchestrator.updateCommanderSessionCompactLevel(
      sessionId,
      body.contextCompactLevel,
    );
    if (!compactResult.ok) {
      return c.json({ error: compactResult.error }, compactResult.status);
    }
    if (
      body.title === undefined &&
      body.pinned === undefined &&
      body.modelId === undefined &&
      body.permissionLevel === undefined &&
      body.reasoningEffort === undefined
    ) {
      return c.json({ ok: true, session: compactResult.session });
    }
  }

  // 手动重命名：trim/长度校验由 zod 保证，更新与广播统一走 orchestrator。
  if (body.title !== undefined) {
    const session = orchestrator.renameSession(sessionId, body.title);
    return c.json({ session });
  }

  // Pin / Unpin：置顶逻辑（含取消置顶优雅结束常驻）统一走 orchestrator。
  if (body.pinned !== undefined) {
    const session = await orchestrator.setSessionPinned(sessionId, body.pinned);
    return c.json({ ok: true, session });
  }

  if (body.modelId && body.modelId !== existing.modelId) {
    const ev = db.appendSessionEvent({
      sessionId,
      type: 'model_switched',
      payload: { from: existing.modelId, to: body.modelId },
    });
    broadcast({ type: 'session.event', sessionId, event: ev });
  }

  const { contextCompactLevel: _contextCompactLevel, ...sessionPatch } = body;
  const updated = db.updateSession(sessionId, sessionPatch)!;
  if (updated.role === 'commander') {
    // A single session's model switch only mirrors onto its OWN project, and
    // only when that project's Commander is bound to the same engine. It must
    // never rewrite the global default model (that would leak across projects).
    if (body.modelId) {
      const project = db.getProject(updated.projectId);
      if (project && project.commanderHarnessId === updated.harnessId) {
        db.updateProject(updated.projectId, { commanderModelId: body.modelId });
      }
    }
    if (body.permissionLevel) {
      db.setCommanderDefaults({ permissionLevel: body.permissionLevel });
    }
  }
  broadcast({ type: 'session.updated', session: updated });
  return c.json({ ok: true, session: updated });
});

app.delete('/api/sessions/:id', async (c) => {
  const sessionId = c.req.param('id');
  const result = await orchestrator.deleteOperatorSession(sessionId);
  if (!result.ok) {
    const status = (result.status ?? 400) as 400 | 404;
    return c.json({ error: result.error ?? '删除会话失败' }, status);
  }
  return c.json({ ok: true, id: sessionId });
});

app.post('/api/sessions/:id/cancel', (c) => {
  const session = orchestrator.cancelSession(c.req.param('id'));
  if (!session) return c.json({ error: 'Session not found' }, 404);
  return c.json({ session });
});

app.post('/api/sessions/:id/shadow-rollback', async (c) => {
  const res = await orchestrator.rollbackNoGitSession(c.req.param('id'));
  if (!res.ok) {
    const status = (res.status ?? 400) as 400 | 404 | 409;
    return c.json({ error: res.error ?? '回滚失败' }, status);
  }
  return c.json({
    ok: true,
    baselineRef: res.baselineRef,
    restoredFiles: res.restoredFiles ?? [],
  });
});

/* ==================== APPROVALS & MERGES ==================== */

app.post('/api/approvals/:id/resolve', async (c) => {
  const body = z.object({ decision: ApprovalDecisionSchema }).parse(await c.req.json());
  const approval = orchestrator.resolveApproval(c.req.param('id'), body.decision);
  if (!approval) return c.json({ error: 'Approval not found' }, 404);
  return c.json({ approval });
});

app.post('/api/merges/:id/revert', async (c) => {
  const res = await orchestrator.revertMerge(c.req.param('id'));
  if (!res.ok) return c.json(res, 400);
  return c.json(res);
});

/* ==================== OPERATOR CLEANUP ==================== */

app.post('/api/projects/:id/operators/cleanup', async (c) => {
  const body = z
    .object({ mode: z.enum(['auto', 'all_finished']).optional() })
    .parse(await c.req.json());
  const result = await orchestrator.cleanupProjectOperators(
    c.req.param('id'),
    body.mode ?? 'all_finished',
  );
  return c.json({ ok: true, ...result });
});

/* ==================== NODES ==================== */

app.post('/api/nodes/test', async (c) => {
  const body = z
    .object({
      endpoint: z.string().min(1),
      token: z.string().optional(),
    })
    .parse(await c.req.json());
  try {
    const info = await orchestrator.testRemoteNode(body.endpoint, body.token ?? '');
    return c.json({ ok: true, info });
  } catch (err) {
    return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.post('/api/nodes/remote', async (c) => {
  const body = z
    .object({
      endpoint: z.string().min(1),
      token: z.string().optional(),
      name: z.string().optional(),
      note: z.string().optional(),
      maxConcurrency: z.number().int().min(1).max(32).optional(),
    })
    .parse(await c.req.json());
  try {
    const node = await orchestrator.addRemoteNode(body);
    syncSecretRedactor();
    runManagedSdkHarnessSync();
    return c.json({ node, nodes: db.listNodes() }, 201);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.delete('/api/nodes/:id', (c) => {
  try {
    const id = c.req.param('id');
    const nodes = orchestrator.removeRemoteNode(id);
    db.deleteWslManagedContainer(id);
    return c.json({ ok: true, nodes });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.patch('/api/nodes/:id', async (c) => {
  const body = z
    .object({
      name: z.string().optional(),
      endpoint: z.string().optional(),
      token: z.string().optional(),
      note: z.string().optional(),
      maxConcurrency: z.number().int().min(1).max(32).optional(),
      enabled: z.boolean().optional(),
    })
    .parse(await c.req.json());
  const node = orchestrator.updateNode(c.req.param('id'), body);
  if (!node) return c.json({ error: 'Node not found' }, 404);
  syncSecretRedactor();
  const nodes = db.listNodes();
  return c.json({ node, nodes });
});

/* ==================== HARNESSES & MODELS ==================== */

app.post('/api/harnesses', async (c) => {
  const body = z
    .object({
      adapterId: z.string().min(1),
      nodeId: z.string().optional(),
      // Optional remark: empty is allowed and displayed as `Engine · SDK/CLI`.
      name: z.string(),
      mode: HarnessModeSchema.optional(),
      cliPath: z.string().optional(),
      baseUrl: z.string().optional(),
      apiKey: z.string().optional(),
      customHeaders: z.string().optional(),
      note: z.string().optional(),
      preferredCredentialId: z.string().nullable().optional(),
    })
    .parse(await c.req.json());

  const engines = orchestrator.listEngines();
  if (!engines.some((e) => e.id === body.adapterId)) {
    return c.json({ error: `未知的引擎类型: ${body.adapterId}` }, 400);
  }

  // New engine configs must bind to a concrete, existing node (方案 2 · 后端校验).
  const bindingError = harnessBindingNodeError(body.nodeId, (id) => Boolean(db.getNode(id)));
  if (bindingError) return c.json({ error: bindingError }, 400);

  const harness = db.createHarness(body);
  const harnesses = db.listHarnesses();
  broadcast({ type: 'harnesses.updated', harnesses });
  return c.json({ harness, harnesses }, 201);
});

const harnessPatchSchema = z.object({
  name: z.string().optional(),
  nodeId: z.string().optional(),
  mode: HarnessModeSchema.optional(),
  cliPath: z.string().optional(),
  enabled: z.boolean().optional(),
  note: z.string().optional(),
  baseUrl: z.string().optional(),
  apiKey: z.string().optional(),
  clearApiKey: z.boolean().optional(),
  customHeaders: z.string().optional(),
  preferredCredentialId: z.string().nullable().optional(),
});

app.patch('/api/harnesses/:id', async (c) => {
  const body = harnessPatchSchema.parse(await c.req.json());
  db.updateHarness(c.req.param('id'), body);
  const harnesses = db.listHarnesses();
  broadcast({ type: 'harnesses.updated', harnesses });
  return c.json({ harnesses });
});

app.put('/api/harnesses/:id', async (c) => {
  const body = harnessPatchSchema.parse(await c.req.json());
  db.updateHarness(c.req.param('id'), body);
  const harnesses = db.listHarnesses();
  broadcast({ type: 'harnesses.updated', harnesses });
  return c.json({ harnesses });
});

app.delete('/api/harnesses/:id', (c) => {
  db.deleteHarness(c.req.param('id'));
  const harnesses = db.listHarnesses();
  broadcast({ type: 'harnesses.updated', harnesses });
  return c.json({ ok: true, harnesses });
});

app.post('/api/harnesses/:id/check-cli', async (c) => {
  const harnessId = c.req.param('id');
  const rawBody = (await c.req.json().catch(() => ({}))) as { cliPath?: string };
  try {
    const res = await orchestrator.probeHarness(harnessId, { mode: 'cli', cliPath: rawBody.cliPath });
    return c.json({
      ok: res.cliStatus?.ok ?? true,
      binary: res.cliStatus?.binary,
      version: res.cliStatus?.version ?? res.version,
      message: res.cliStatus?.message,
      models: res.models.map((m) => ({ id: m.id, name: m.name, owner: harnessId })),
    });
  } catch (err) {
    return c.json({ ok: false, message: err instanceof Error ? err.message : String(err), models: [] }, 400);
  }
});

app.post('/api/harnesses/:id/refresh', async (c) => {
  try {
    const harnesses = await orchestrator.refreshHarnessModels(c.req.param('id'));
    return c.json({ harnesses });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
  }
});

app.post('/api/harnesses/:id/fetch-models', async (c) => {
  const harnessId = c.req.param('id');
  const rawBody = (await c.req.json().catch(() => ({}))) as {
    mode?: 'sdk' | 'cli';
    cliPath?: string;
    baseUrl?: string;
    apiKey?: string;
    customHeaders?: string;
  };
  const saved = db.resolveProviderConfig(harnessId);
  const mode = rawBody.mode ?? saved.mode;

  // CLI mode: delegate model discovery directly to the Harness subprocess (e.g. `agy models` / local `claude` config)
  if (mode === 'cli') {
    try {
      const res = await orchestrator.probeHarness(harnessId, {
        mode: 'cli',
        cliPath: rawBody.cliPath !== undefined ? rawBody.cliPath : saved.cliPath,
      });
      if (res.cliStatus && !res.cliStatus.ok) {
        return c.json({ error: res.cliStatus.message || '本机 CLI 不可用' }, 400);
      }
      return c.json({
        ok: true,
        endpoint: res.cliStatus?.binary || `${harnessId} cli`,
        models: res.models.map((m) => ({ id: m.id, name: m.name, owner: harnessId })),
      });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  }

  const adapterId = db.getHarnessAdapterId(harnessId);
  const defaultBaseMap: Record<string, string> = {
    antigravity: 'https://generativelanguage.googleapis.com',
    codex: 'https://api.openai.com/v1',
    'grok-build': 'https://api.x.ai/v1',
    'claude-code': 'https://api.anthropic.com',
  };
  const defaultBase = defaultBaseMap[adapterId] ?? 'https://api.anthropic.com';
  const baseUrl = (rawBody.baseUrl?.trim() || saved.baseUrl || defaultBase).replace(/\/+$/, '');
  const apiKey = rawBody.apiKey?.trim() || saved.apiKey;
  const rawHeaders = rawBody.customHeaders !== undefined ? rawBody.customHeaders : saved.customHeaders;

  if (!apiKey) {
    return c.json({ error: '请先填写 API Key 再获取模型列表' }, 400);
  }

  const extraHeaders: Record<string, string> = {};
  for (const line of rawHeaders.replace(/\{\{\s*session_id\s*\}\}/g, 'fetch-models').split(/\r?\n/)) {
    const m = line.trim().match(/^([^:]+?)\s*:\s*(.*?)$/);
    if (m && m[1]) extraHeaders[m[1]] = m[2];
  }

  const isGoogleGemini = baseUrl.includes('generativelanguage.googleapis.com');
  const candidateUrls = isGoogleGemini
    ? [`${baseUrl}/v1beta/models?key=${encodeURIComponent(apiKey)}`]
    : baseUrl.endsWith('/v1')
      ? [`${baseUrl}/models`]
      : [`${baseUrl}/v1/models`, `${baseUrl}/models`];

  const headers: Record<string, string> = isGoogleGemini
    ? { Accept: 'application/json', ...extraHeaders }
    : adapterId === 'codex' || adapterId === 'grok-build'
      ? {
          Authorization: `Bearer ${apiKey}`,
          Accept: 'application/json',
          ...extraHeaders,
        }
      : {
          'x-api-key': apiKey,
          Authorization: `Bearer ${apiKey}`,
          'anthropic-version': '2023-06-01',
          Accept: 'application/json',
          ...extraHeaders,
        };

  let lastError = '无法获取模型列表';
  for (const url of candidateUrls) {
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(10_000) });
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        lastError = `HTTP ${res.status}: ${errText.slice(0, 180)}`;
        if (res.status === 404) continue;
        return c.json({ error: lastError }, 400);
      }

      const json = (await res.json()) as {
        data?: Array<{ id?: string; display_name?: string; name?: string; owned_by?: string; provider?: string }>;
        models?: Array<{ id?: string; name?: string; displayName?: string; display_name?: string; owned_by?: string }>;
      };

      const rawList = Array.isArray(json.data)
        ? json.data
        : Array.isArray(json.models)
          ? json.models
          : [];

      const seen = new Set<string>();
      const models = rawList
        .map((item) => {
          const rawId = (item.id || item.name || '').trim();
          const id = rawId.replace(/^models\//, '');
          if (!id || seen.has(id)) return null;
          seen.add(id);
          return {
            id,
            name: ((item as { displayName?: string }).displayName || item.display_name || id).trim(),
            owner: (
              item.owned_by ||
              (item as { provider?: string }).provider ||
              (isGoogleGemini ? 'google' : 'models')
            ).trim(),
          };
        })
        .filter((x): x is { id: string; name: string; owner: string } => x !== null);

      return c.json({ ok: true, endpoint: url, models });
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  return c.json({ error: lastError }, 400);
});

app.post('/api/harnesses/:id/models', async (c) => {
  const body = z
    .object({
      id: z.string().min(1),
      name: z.string().optional(),
      requestModel: z.string().optional(),
      context1m: z.boolean().optional(),
      defaultPerm: PermissionLevelSchema.optional(),
      note: z.string().optional(),
      tier: ModelTierSchema.optional(),
      defaultReasoningEffort: ReasoningEffortSchema.optional(),
      baseUrl: z.string().optional(),
      apiKey: z.string().optional(),
      customHeaders: z.string().optional(),
      // Optional "join Operator dispatch pool" flag; defaults to false (catalog-only).
      enabled: z.boolean().optional(),
    })
    .parse(await c.req.json());
  db.addCustomModel({ harnessId: c.req.param('id'), ...body });
  const harnesses = db.listHarnesses();
  broadcast({ type: 'harnesses.updated', harnesses });
  return c.json({ harnesses }, 201);
});

app.patch('/api/harnesses/:id/models/:modelId', async (c) => {
  const body = z
    .object({
      name: z.string().optional(),
      requestModel: z.string().optional(),
      context1m: z.boolean().optional(),
      enabled: z.boolean().optional(),
      defaultPerm: PermissionLevelSchema.optional(),
      note: z.string().optional(),
      tier: ModelTierSchema.optional(),
      defaultReasoningEffort: ReasoningEffortSchema.optional(),
      baseUrl: z.string().optional(),
      apiKey: z.string().optional(),
      customHeaders: z.string().optional(),
    })
    .parse(await c.req.json());
  db.updateModel(c.req.param('id'), decodeURIComponent(c.req.param('modelId')), body);
  const harnesses = db.listHarnesses();
  broadcast({ type: 'harnesses.updated', harnesses });
  return c.json({ harnesses });
});

app.delete('/api/harnesses/:id/models/:modelId', (c) => {
  db.deleteModel(c.req.param('id'), decodeURIComponent(c.req.param('modelId')));
  const harnesses = db.listHarnesses();
  broadcast({ type: 'harnesses.updated', harnesses });
  return c.json({ harnesses });
});

app.post('/api/harnesses/:id/models/:modelId/test', async (c) => {
  const harnessId = c.req.param('id');
  const modelId = decodeURIComponent(c.req.param('modelId'));
  const rawBody = (await c.req.json().catch(() => ({}))) as {
    requestModel?: string;
    context1m?: boolean;
  };
  const result = await orchestrator.testModel(harnessId, modelId, rawBody);
  return c.json(result);
});

const CommanderConfigBodySchema = z.object({
  harnessId: z.string().optional(),
  modelId: z.string().optional(),
  credentialId: z.string().nullable().optional(),
  defaultRoute: RoleRouteConfigSchema.optional(),
  allowedRoutes: z.array(RoleRouteConfigSchema).optional(),
  fallbackRoutes: z.array(RoleRouteConfigSchema).optional(),
  permissionLevel: PermissionLevelSchema.optional(),
  autoMerge: z.boolean().optional(),
  poolHarnessIds: z.array(z.string().min(1)).nullable().optional(),
  pool: z.array(CommanderPoolEntrySchema).optional(),
});

const commanderConfigResponse = () => ({
  ...db.getCommanderDefaults(),
  pool: db.getCommanderPool(),
  // Legacy single-id pool list kept for backward compatibility.
  poolHarnessIds: db.getCommanderPoolHarnessIds(),
});

const handleUpdateCommanderConfig = async (c: import('hono').Context) => {
  const parsed = CommanderConfigBodySchema.safeParse(await c.req.json());
  if (!parsed.success) {
    return c.json(
      { error: parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ') },
      400,
    );
  }
  const body = parsed.data;
  const roleTargets: Array<{ harnessId?: string | null }> = [];
  if (body.harnessId) roleTargets.push({ harnessId: body.harnessId });
  if (body.defaultRoute?.harnessId) roleTargets.push({ harnessId: body.defaultRoute.harnessId });
  if (Array.isArray(body.allowedRoutes)) {
    for (const r of body.allowedRoutes) {
      if (r.harnessId) roleTargets.push({ harnessId: r.harnessId });
    }
  }
  if (Array.isArray(body.fallbackRoutes)) {
    for (const r of body.fallbackRoutes) {
      if (r.harnessId) roleTargets.push({ harnessId: r.harnessId });
    }
  }
  if (Array.isArray(body.pool)) {
    for (const entry of body.pool) {
      if (entry.harnessId) roleTargets.push({ harnessId: entry.harnessId });
    }
  }
  const remoteError = validateCommanderRoleTargets(db, roleTargets);
  if (remoteError) {
    return c.json({ error: remoteError }, 400);
  }
  const routeSignature = (defaults: ReturnType<typeof db.getCommanderDefaults>) =>
    JSON.stringify({
      defaultRoute: defaults.defaultRoute,
      allowedRoutes: defaults.allowedRoutes,
      harnessId: defaults.harnessId,
      modelId: defaults.modelId,
      credentialId: defaults.credentialId,
    });
  const beforeRoutes = routeSignature(db.getCommanderDefaults());
  db.setCommanderDefaults(body);
  const routeChanged = routeSignature(db.getCommanderDefaults()) !== beforeRoutes;
  // autoMerge rewrites the project rows themselves, so clients need a refresh.
  // Engine/pool/route changes never fan out onto existing projects or Pelican.
  if (routeChanged) {
    broadcast({ type: 'commander_config.updated' });
  }
  if (body.autoMerge !== undefined) {
    broadcast({ type: 'projects.updated', projects: db.listProjects() });
  }
  return c.json(commanderConfigResponse());
};

app.get('/api/commander-config', (c) => c.json(commanderConfigResponse()));

// Global Commander defaults only seed NEW projects. Saving them must never fan
// out onto existing projects, sessions, or the independent Pelican config.
app.patch('/api/commander-config', handleUpdateCommanderConfig);
app.put('/api/commander-config', handleUpdateCommanderConfig);

/* ==================== PELICAN MODEL CONFIG (INDEPENDENT) ==================== */

const pelicanConfigResponse = () => {
  const config = db.getPelicanModelConfig();
  const effectiveRoute = db.resolvePelicanEffectiveRoute();
  return { config, effectiveRoute };
};

const PelicanConfigBodySchema = z.object({
  credentialId: z.string().nullable().optional(),
  harnessId: z.string().min(1).optional(),
  modelId: z.string().min(1).optional(),
  route: RoleRouteConfigSchema.nullable().optional(),
});

const handleUpdatePelicanConfig = async (c: import('hono').Context) => {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return c.json({ error: '请求体必须是有效 JSON' }, 400);
  }
  const parsed = PelicanConfigBodySchema.safeParse(raw);
  if (!parsed.success) {
    return c.json(
      { error: parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ') },
      400,
    );
  }
  const body = parsed.data;
  if (body.route === null) {
    db.setPelicanModelConfig(null);
    return c.json(pelicanConfigResponse());
  }
  const targetModelId = body.route?.modelId ?? body.modelId?.trim() ?? '';
  const targetCredId =
    body.route !== undefined ? body.route.credentialId ?? null : body.credentialId?.trim() || null;
  let targetHarnessId = body.route?.harnessId ?? body.harnessId?.trim() ?? '';
  if (!targetModelId) {
    return c.json({ error: '必须提供 modelId' }, 400);
  }
  if (!targetHarnessId && targetCredId) {
    const resolved = db.resolveHarnessByCredential(targetCredId, targetModelId);
    if (!resolved) {
      return c.json(
        { error: `未找到绑定凭据「${targetCredId}」且包含模型「${targetModelId}」的引擎` },
        400,
      );
    }
    targetHarnessId = resolved.id;
  }
  if (!targetHarnessId) {
    return c.json({ error: '必须提供 harnessId 或 credentialId' }, 400);
  }
  if (!db.listHarnesses().some((h) => h.id === targetHarnessId)) {
    return c.json({ error: `Harness not found: ${targetHarnessId}` }, 400);
  }
  if (isRemoteNodeBinding(db, { harnessId: targetHarnessId })) {
    return c.json({ error: REMOTE_NODE_UNSUPPORTED_ERROR }, 400);
  }

  db.ensureGlobalProject(globalWorkspaceDir);
  const existingGlobal = db.getProject(GLOBAL_PROJECT_ID);
  const oldHarnessId = existingGlobal?.commanderHarnessId ?? '';
  const targetHarness = db.listHarnesses().find((h) => h.id === targetHarnessId);
  const resolvedCredId =
    targetCredId ||
    targetHarness?.models.find((m) => m.id === targetModelId)?.credentialId ||
    targetHarness?.credentialId ||
    targetHarness?.preferredCredentialId ||
    null;

  db.setPelicanModelConfig({
    credentialId: resolvedCredId,
    harnessId: targetHarnessId,
    modelId: targetModelId,
  });
  if (oldHarnessId && oldHarnessId !== targetHarnessId) {
    await orchestrator.switchCommanderEngineReset(GLOBAL_PROJECT_ID, oldHarnessId, targetHarnessId);
  }
  for (const cmd of db.listCommanderSessions(GLOBAL_PROJECT_ID)) {
    broadcast({ type: 'session.updated', session: cmd });
  }
  return c.json(pelicanConfigResponse());
};

app.get('/api/pelican-config', (c) => c.json(pelicanConfigResponse()));
app.put('/api/pelican-config', handleUpdatePelicanConfig);
app.get('/api/settings/pelican-model', (c) => c.json(pelicanConfigResponse()));
app.put('/api/settings/pelican-model', handleUpdatePelicanConfig);

app.get('/api/prompts', (c) => {
  return c.json({
    commanderBase: COMMANDER_BASE_PROMPT,
    operatorBase: OPERATOR_BASE_PROMPT,
    commanderCustom: db.getSetting('commander_custom_prompt'),
    operatorCustom: db.getSetting('operator_custom_prompt'),
    pelicanCustom: db.getSetting('pelican_custom_prompt'),
  });
});

app.patch('/api/prompts', async (c) => {
  const body = z
    .object({
      commanderCustom: z.string().optional(),
      operatorCustom: z.string().optional(),
      pelicanCustom: z.string().optional(),
    })
    .parse(await c.req.json());
  if (body.commanderCustom !== undefined) {
    db.setSetting('commander_custom_prompt', body.commanderCustom);
  }
  if (body.operatorCustom !== undefined) {
    db.setSetting('operator_custom_prompt', body.operatorCustom);
  }
  if (body.pelicanCustom !== undefined) {
    db.setSetting('pelican_custom_prompt', body.pelicanCustom);
  }
  return c.json({
    commanderBase: COMMANDER_BASE_PROMPT,
    operatorBase: OPERATOR_BASE_PROMPT,
    commanderCustom: db.getSetting('commander_custom_prompt'),
    operatorCustom: db.getSetting('operator_custom_prompt'),
    pelicanCustom: db.getSetting('pelican_custom_prompt'),
  });
});

/* ==================== COMMANDER CONTEXT COMPACT SETTINGS ==================== */

app.get('/api/settings/commander-compact', (c) => {
  return c.json(orchestrator.getCommanderCompactSettings());
});

app.put('/api/settings/commander-compact', async (c) => {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return c.json({ error: '请求体必须是有效 JSON' }, 400);
  }
  const parsed = CommanderContextCompactSettingsSchema.safeParse(raw);
  if (!parsed.success) {
    return c.json({ error: '无效的 Commander 上下文压缩设置', details: parsed.error.flatten() }, 400);
  }
  return c.json(orchestrator.updateCommanderCompactSettings(parsed.data.defaultLevel));
});

/* ==================== PATROL SETTINGS ==================== */

app.get('/api/settings/patrol', (c) => {
  return c.json({ patrol: orchestrator.getPatrolSettings() });
});

app.put('/api/settings/patrol', async (c) => {
  const patch = PatrolSettingsSchema.partial().parse(await c.req.json());
  return c.json({ patrol: orchestrator.savePatrolSettings(patch) });
});

/* ==================== ROUTING POLICY ==================== */

app.get('/api/settings/routing-policy', (c) => {
  return c.json(orchestrator.getRoutingPolicy());
});

app.put('/api/settings/routing-policy', async (c) => {
  let body: { content?: unknown; reason?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: '请求体必须是有效 JSON' }, 400);
  }
  if (typeof body?.content !== 'string') {
    return c.json({ error: 'content 必须是字符串' }, 400);
  }
  try {
    return c.json(
      orchestrator.updateRoutingPolicy({
        content: body.content,
        updatedBy: 'user',
        reason: typeof body.reason === 'string' ? body.reason : undefined,
      }).policy,
    );
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

/* ==================== INTERNAL MCP BRIDGE ROUTES ==================== */

app.post('/api/internal/mcp/capabilities', async (c) => {
  const body = (await c.req.json()) as { projectId: string; includeOffline?: boolean };
  return c.json(
    orchestrator.getCapabilitiesSnapshot(body.projectId, { includeOffline: body.includeOffline === true }),
  );
});

app.get('/api/internal/mcp/routing-policy', (c) => {
  return c.json({ ...orchestrator.getRoutingPolicy(), maxLength: ROUTING_POLICY_MAX_LENGTH });
});

app.post('/api/internal/mcp/routing-policy', async (c) => {
  let body: { content?: unknown; reason?: unknown; updatedBy?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: '请求体必须是有效 JSON' }, 400);
  }
  if (typeof body?.content !== 'string') {
    return c.json({ error: 'content 必须是字符串' }, 400);
  }
  if (
    body.updatedBy !== undefined &&
    body.updatedBy !== 'commander' &&
    body.updatedBy !== 'pelican' &&
    body.updatedBy !== 'user'
  ) {
    return c.json({ error: 'updatedBy 只能为 commander、pelican 或 user' }, 400);
  }
  try {
    const result = orchestrator.updateRoutingPolicy({
      content: body.content,
      updatedBy: body.updatedBy === undefined ? 'commander' : body.updatedBy,
      reason: typeof body.reason === 'string' ? body.reason : undefined,
    });
    return c.json({ ok: true, ...result, maxLength: ROUTING_POLICY_MAX_LENGTH });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.post('/api/internal/mcp/operator-pool', async (c) => {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return c.json({ error: '请求体必须是有效 JSON' }, 400);
  }
  const parsed = McpOperatorPoolRequestSchema.safeParse(raw);
  if (!parsed.success) {
    return c.json(
      {
        error: `拒绝非法或越权的 operator_pool 请求：${parsed.error.issues
          .map((i) => `${i.path.join('.') || 'body'}: ${i.message}`)
          .join('; ')}`,
      },
      400,
    );
  }
  try {
    if (parsed.data.scope === 'project') {
      const snapshot = applyProjectOperatorPoolMutation(db, broadcast, parsed.data);
      return c.json({ ok: true, ...snapshot });
    }
    const snapshot = applyOperatorPoolMutation(db, broadcast, parsed.data, 'commander');
    return c.json({ ok: true, ...snapshot });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.post('/api/internal/mcp/dispatch-operator', async (c) => {
  const body = z
    .object({
      projectId: z.string(),
      commanderSessionId: z.string(),
      title: z.string(),
      nodeId: z.string().optional(),
      harnessId: z.string().optional(),
      credentialId: z.string().optional(),
      modelId: z.string().optional(),
      permissionLevel: PermissionLevelSchema.optional(),
      reasoningEffort: ReasoningEffortSchema.optional(),
      tier: ModelTierSchema.optional(),
      preferOs: z.enum(['windows', 'linux', 'darwin']).optional(),
      prompt: z.string(),
      repoId: z.string().optional(),
      writeAccess: z.enum(['readonly', 'write']).optional(),
      /** Targeted dispatch: bind the Operator to a Goal integration branch. */
      goalId: z.string().optional(),
    })
    .parse(await c.req.json());

  try {
    const op = await orchestrator.dispatchOperatorFromCommander(body);
    return c.json({
      operatorId: op.id,
      status: op.status,
      branch: op.branch,
      nodeId: op.nodeId,
      harnessId: op.harnessId,
      modelId: op.modelId,
      repoId: op.repoId ?? null,
    });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.post('/api/internal/mcp/send-to-operator', async (c) => {
  const body = z
    .object({
      operatorId: z.string(),
      prompt: z.string(),
      projectId: z.string().optional(),
      modelId: z.string().trim().min(1).optional(),
    })
    .parse(await c.req.json());
  const scope = assertOperatorScope(db.getSession(body.operatorId), body.projectId);
  if (!scope.ok) return c.json({ error: scope.error }, scope.status);

  const session = db.getSession(body.operatorId)!;
  let effectiveModelId = session.modelId;
  let modelSwitched = false;
  if (body.modelId !== undefined) {
    // Same-harness, in-place model switch only: reuse the PATCH /api/sessions/:id
    // semantics (native session preserved, model_switched event + session.updated
    // broadcast) so the Operator top-bar selector refreshes live.
    const harness = db.listHarnesses(session.projectId).find((h) => h.id === session.harnessId);
    const enabledModels = (harness?.models ?? []).filter((m) => m.enabled !== false);
    const enabledModelIds = enabledModels.map((m) => m.id);
    const targetModel = enabledModels.find((m) => m.id === body.modelId);
    if (
      !harness ||
      harness.enabled === false ||
      harness.availability === 'unavailable' ||
      !targetModel
    ) {
      return c.json(
        {
          error:
            `Cannot switch Operator ${session.id} to model "${body.modelId}": send_to_operator only switches ` +
            `models within the Operator's current harness (cross-harness and cross-node switching is not supported). ` +
            `Available enabled modelIds on harness "${session.harnessId}": ${
              enabledModelIds.length ? enabledModelIds.join(', ') : '(none)'
            }.`,
          harnessId: session.harnessId,
          availableModelIds: enabledModelIds,
        },
        400,
      );
    }
    if (body.modelId !== session.modelId) {
      const ev = db.appendSessionEvent({
        sessionId: session.id,
        type: 'model_switched',
        payload: { from: session.modelId, to: body.modelId, source: 'commander' },
      });
      broadcast({ type: 'session.event', sessionId: session.id, event: ev });
      const updated = db.updateSession(session.id, { modelId: body.modelId })!;
      broadcast({ type: 'session.updated', session: updated });
      effectiveModelId = body.modelId;
      modelSwitched = true;
    }
  }
  const modelFields = {
    modelId: effectiveModelId,
    modelSwitched,
    ...(modelSwitched ? { previousModelId: session.modelId } : {}),
  };

  try {
    const result = await orchestrator.sendUserMessage(body.operatorId, body.prompt, undefined, {
      source: 'commander',
    });
    if (result.queued) {
      return c.json({ operatorId: body.operatorId, status: 'queued', queued: true, ...modelFields });
    }
    return c.json({ operatorId: result.session.id, status: result.session.status, ...modelFields });
  } catch (err) {
    if (err instanceof SessionBusyError) {
      return c.json({ error: err.message }, 409);
    }
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.post('/api/internal/mcp/inspect-operator', async (c) => {
  const body = z
    .object({
      operatorId: z.string(),
      projectId: z.string().optional(),
      recentMessages: z.number().int().min(0).max(10).optional(),
      includeDiff: z.boolean().optional(),
      file: z.string().optional(),
    })
    .parse(await c.req.json());
  const scope = assertOperatorScope(db.getSession(body.operatorId), body.projectId);
  if (!scope.ok) return c.json({ error: scope.error }, scope.status);
  return c.json(
    await orchestrator.inspectOperator(body.operatorId, {
      recentMessages: body.recentMessages,
      includeDiff: body.includeDiff,
      file: body.file,
    }),
  );
});

app.post('/api/internal/mcp/merge-operator', async (c) => {
  const body = z
    .object({
      operatorId: z.string(),
      commitMessage: z.string().optional(),
      projectId: z.string().optional(),
    })
    .parse(await c.req.json());
  const scope = assertOperatorScope(db.getSession(body.operatorId), body.projectId);
  if (!scope.ok) return c.json({ error: scope.error }, scope.status);
  return c.json(await orchestrator.mergeOperatorBranch(body));
});

app.post('/api/internal/mcp/stop-operator', async (c) => {
  const body = z
    .object({ operatorId: z.string(), projectId: z.string().optional() })
    .parse(await c.req.json());
  const scope = assertOperatorScope(db.getSession(body.operatorId), body.projectId);
  if (!scope.ok) return c.json({ error: scope.error }, scope.status);
  const op = orchestrator.cancelSession(body.operatorId);
  return c.json({ ok: Boolean(op), status: op?.status ?? 'not_found' });
});

/* ==================== INTERNAL MCP · GLOBAL CHAT TOOLS ==================== */

app.post('/api/internal/mcp/list-projects-metadata', (c) => {
  // Auto-fills missing summaries and returns ProjectMetadataItem[] for the
  // global-chat bridge (never exposes the '__global__' project itself).
  return c.json(orchestrator.listProjectsMetadata());
});

app.get('/api/internal/mcp/inspect-project-commander', async (c) => {
  const projectId = (c.req.query('projectId') ?? '').trim();
  const rawRecent = c.req.query('recentMessages');
  const parsedRecent = rawRecent !== undefined && rawRecent.trim() !== '' ? Number(rawRecent) : undefined;
  try {
    const result = await orchestrator.inspectProjectCommander(projectId, {
      recentMessages:
        parsedRecent !== undefined && Number.isFinite(parsedRecent) ? parsedRecent : undefined,
    });
    return c.json(result);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.post('/api/internal/mcp/dispatch-to-project-commander', async (c) => {
  const body = z
    .object({
      projectId: z.string(),
      prompt: z.string(),
      userConfirmed: z.boolean().optional(),
    })
    .parse(await c.req.json());

  // Server-side hard gate: never forward a task without explicit user consent.
  if (body.userConfirmed !== true) {
    return c.json({ error: '分发前必须先经用户明确确认（userConfirmed 必须为 true）' }, 400);
  }
  if (body.projectId === GLOBAL_PROJECT_ID) {
    return c.json({ error: '不能将任务分发给全局对话自身' }, 400);
  }
  if (!db.getProject(body.projectId)) {
    return c.json({ error: `目标项目不存在：${body.projectId}` }, 404);
  }

  try {
    const result = await orchestrator.dispatchToProjectCommander(body.projectId, body.prompt, {
      userConfirmed: true,
    });
    return c.json({ ok: true, ...result });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

/* ==================== PLATFORM SKILLS (public REST) ==================== */

app.get('/api/skills', (c) =>
  c.json({
    skills: db.listSkills(),
    skillsDir,
    externalSources: db.listSkillExternalSourceInfos(),
  }),
);

// Toggle the read-only host skill directories (~/.agents/skills, ~/.claude/skills).
app.put('/api/skills/sources', async (c) => {
  const parsed = z
    .object({ agents: z.boolean().optional(), claude: z.boolean().optional() })
    .safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    return c.json({ error: '请求体无效：需要 agents / claude 布尔开关' }, 400);
  }
  db.setSkillExternalSources(parsed.data);
  const skills = db.listSkills();
  const externalSources = db.listSkillExternalSourceInfos();
  broadcast({ type: 'skills.updated', skills, externalSources });
  return c.json({ skills, externalSources });
});

// Launch the OS file manager at the platform skills directory so users can
// browse/edit the folder-as-source-of-truth directly. The child is fully
// detached so the HTTP handler returns immediately.
app.post('/api/skills/open-dir', (c) => {
  try {
    fs.mkdirSync(skillsDir, { recursive: true });
    const command =
      process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
    const child = spawn(command, [skillsDir], { detached: true, stdio: 'ignore' });
    child.once('error', (err) => {
      console.error('[super-agent] Failed to open skills directory:', err);
    });
    child.unref();
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
  return c.json({ ok: true, skillsDir });
});

app.post('/api/skills', async (c) => {
  const parsed = z
    .object({
      id: z.string().optional(),
      name: z.string(),
      description: z.string().optional(),
      content: z.string(),
      enabled: z.boolean().optional(),
      scope: SkillScopeSchema.optional(),
      projectIds: z.array(z.string()).optional(),
    })
    .safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    return c.json({ error: '请求体无效：需要 name 与 content' }, 400);
  }
  const body = parsed.data;
  let id: string;
  try {
    id = normalizeSkillId(body.id ?? body.name);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
  const existing = db.getSkill(id);
  if (existing) {
    const rejection = builtinSkillImportRejection(existing, id);
    if (rejection) {
      return c.json({ error: rejection.error }, rejection.status);
    }
    return c.json({ error: `技能 ID 已存在：${id}` }, 409);
  }
  const skill = db.upsertSkill({
    id,
    name: body.name.trim() || id,
    description: (body.description ?? '').trim(),
    content: body.content,
    enabled: body.enabled ?? true,
    scope: body.scope ?? 'all',
    projectIds: body.projectIds ?? [],
  });
  const skills = db.listSkills();
  broadcast({ type: 'skills.updated', skills, externalSources: db.listSkillExternalSourceInfos() });
  return c.json({ skill, skills }, 201);
});

app.post('/api/skills/import-dir', async (c) => {
  const parsed = z
    .object({
      dirPath: z.string(),
      scope: SkillScopeSchema.optional(),
      projectIds: z.array(z.string()).optional(),
      enabled: z.boolean().optional(),
    })
    .safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    return c.json({ error: '请求体无效：需要 dirPath' }, 400);
  }
  const body = parsed.data;
  let imported: ReturnType<typeof importSkillFromDirectory>;
  try {
    imported = importSkillFromDirectory(body.dirPath);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
  // Re-importing an existing platform id refreshes content/files while
  // preserving enabled/scope/projectIds unless the caller overrides them.
  // Builtin ids are versioned with the app and cannot be shadowed by imports.
  const existing = db.getSkill(imported.id);
  const rejection = builtinSkillImportRejection(existing, imported.id);
  if (rejection) {
    return c.json({ error: rejection.error }, rejection.status);
  }
  const skill = db.upsertSkill({
    id: imported.id,
    name: imported.name,
    description: imported.description,
    content: imported.content,
    sourceDir: imported.sourceDir,
    files: imported.files,
    enabled: body.enabled ?? existing?.enabled ?? true,
    scope: body.scope ?? existing?.scope ?? 'all',
    projectIds: body.projectIds ?? existing?.projectIds ?? [],
  });
  const skills = db.listSkills();
  broadcast({ type: 'skills.updated', skills, externalSources: db.listSkillExternalSourceInfos() });
  return c.json({ skill, skills });
});

app.patch('/api/skills/:id', async (c) => {
  const id = c.req.param('id');
  const cur = db.getSkill(id);
  if (!cur) {
    return c.json({ error: `技能不存在：${id}` }, 404);
  }
  const rejection = builtinSkillMutationRejection(cur);
  if (rejection) {
    return c.json({ error: rejection.error }, rejection.status);
  }
  const parsed = z
    .object({
      name: z.string().optional(),
      description: z.string().optional(),
      content: z.string().optional(),
      enabled: z.boolean().optional(),
      scope: SkillScopeSchema.optional(),
      projectIds: z.array(z.string()).optional(),
      rescanFiles: z.boolean().optional(),
    })
    .safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    return c.json({ error: '请求体无效' }, 400);
  }
  const body = parsed.data;
  // External (host directory) skills are read-only: only enabled/scope toggles apply.
  const wantsContentEdit =
    body.name !== undefined ||
    body.description !== undefined ||
    body.content !== undefined ||
    body.projectIds !== undefined ||
    body.rescanFiles === true;
  if (cur.readOnly && wantsContentEdit) {
    return c.json(
      {
        error: `技能「${id}」来自只读外部目录，仅支持启用/适用范围切换，不能修改正文`,
      },
      403,
    );
  }
  const patch: {
    name?: string;
    description?: string;
    content?: string;
    files?: string[];
    enabled?: boolean;
    scope?: (typeof body)['scope'];
    projectIds?: string[];
  } = {};
  if (body.name !== undefined) patch.name = body.name;
  if (body.description !== undefined) patch.description = body.description;
  if (body.content !== undefined) patch.content = body.content;
  if (body.enabled !== undefined) patch.enabled = body.enabled;
  if (body.scope !== undefined) patch.scope = body.scope;
  if (body.projectIds !== undefined) patch.projectIds = body.projectIds;

  if (body.rescanFiles === true && cur.sourceDir) {
    try {
      const rescanned = importSkillFromDirectory(cur.sourceDir);
      patch.content = rescanned.content;
      patch.files = rescanned.files;
      if (body.name === undefined) patch.name = rescanned.name;
      if (body.description === undefined) patch.description = rescanned.description;
    } catch (err) {
      return c.json({ error: `重新扫描失败：${err instanceof Error ? err.message : String(err)}` }, 400);
    }
  }

  const skill = db.updateSkill(id, patch);
  const skills = db.listSkills();
  broadcast({ type: 'skills.updated', skills, externalSources: db.listSkillExternalSourceInfos() });
  return c.json({ skill, skills });
});

app.delete('/api/skills/:id', (c) => {
  const id = c.req.param('id');
  const cur = db.getSkill(id);
  const rejection = builtinSkillMutationRejection(cur);
  if (rejection) {
    return c.json({ error: rejection.error }, rejection.status);
  }
  if (cur?.readOnly) {
    return c.json(
      { error: `技能「${id}」来自只读外部目录，不能删除；请到对应宿主目录处理` },
      403,
    );
  }
  const ok = db.deleteSkill(id);
  const skills = db.listSkills();
  broadcast({ type: 'skills.updated', skills, externalSources: db.listSkillExternalSourceInfos() });
  return c.json({ ok, skills });
});

/* ==================== INTERNAL SKILLS (bridge / adapter) ==================== */

app.get('/api/internal/skills/index', (c) => {
  const projectId = c.req.query('projectId') || '';
  const role = c.req.query('role') === 'commander' ? 'commander' : 'operator';
  const active = db.listActiveSkillsForSession(projectId, role);
  return c.json({
    skillsDir,
    skills: active.map((s) => ({
      id: s.id,
      name: s.name,
      description: s.description,
      files: s.files,
      origin: s.origin,
      readOnly: s.readOnly,
    })),
  });
});

app.post('/api/internal/skills/read', async (c) => {
  const parsed = z
    .object({
      projectId: z.string().optional(),
      role: z.string().optional(),
      name: z.string(),
      file: z.string().optional(),
    })
    .safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    return c.json({ isError: true, content: [{ type: 'text', text: '请求体无效：需要 name' }] });
  }
  const body = parsed.data;
  const projectId = body.projectId ?? '';
  const role = body.role === 'commander' ? 'commander' : 'operator';
  const active = db.listActiveSkillsForSession(projectId, role);
  const target = body.name.toLowerCase();
  const skill = active.find(
    (s) => s.id.toLowerCase() === target || s.name.toLowerCase() === target,
  );
  if (!skill) {
    return c.json({
      isError: true,
      content: [{ type: 'text', text: `未找到可用的平台技能: ${body.name}` }],
    });
  }
  const result = readSkillSafeFile(skill, body.file);
  if (!result.ok) {
    return c.json({ isError: true, content: [{ type: 'text', text: result.error }] });
  }
  return c.json({ content: [{ type: 'text', text: result.text }] });
});

/* ==================== BROWSER (centralized local Chrome) ==================== */

app.get('/api/projects/:id/browser', async (c) => {
  const projectId = c.req.param('id');
  const session = await browserService.refreshSession(projectId);
  return c.json({ session, install: browserService.getInstallState() });
});

app.post('/api/projects/:id/browser/start', async (c) => {
  const projectId = c.req.param('id');
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
  let mode: BrowserMode | undefined;
  if (body && (body as { mode?: unknown }).mode !== undefined) {
    const parsed = BrowserModeSchema.safeParse((body as { mode?: unknown }).mode);
    if (!parsed.success) return c.json({ error: 'mode 必须为 headed 或 headless' }, 400);
    mode = parsed.data;
  }

  // Never download silently: probe first and tell the UI installation is required.
  const chrome = browserService.detect();
  if (!chrome.found) {
    return c.json(
      {
        error: chrome.hint ?? '未检测到本机 Chrome，请先安装 Chrome 或下载 Chromium',
        needsInstall: true,
        session: browserService.getSession(projectId),
      },
      400,
    );
  }

  try {
    const session = await browserService.start(projectId, mode);
    return c.json({ session });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.post('/api/projects/:id/browser/stop', async (c) => {
  try {
    const session = await browserService.stop(c.req.param('id'));
    return c.json({ session });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.post('/api/projects/:id/browser/mode', async (c) => {
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
  const parsed = BrowserModeSchema.safeParse((body as { mode?: unknown }).mode);
  if (!parsed.success) return c.json({ error: 'mode 必须为 headed 或 headless' }, 400);
  try {
    const session = await browserService.setMode(c.req.param('id'), parsed.data);
    return c.json({ session });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.post('/api/projects/:id/browser/takeover', async (c) => {
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
  const active = (body as { active?: unknown }).active;
  if (typeof active !== 'boolean') return c.json({ error: 'active 必须为布尔值' }, 400);
  try {
    return c.json({ session: browserService.setTakeover(c.req.param('id'), active) });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.get('/api/browser/detect', (c) => c.json({ chrome: browserService.detect() }));

app.get('/api/browser/discover-cdp', async (c) => {
  try {
    const discovery = await browserService.discoverExistingCdp();
    return c.json({ discovery });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
  }
});

app.post('/api/projects/:id/browser/attach', async (c) => {
  const projectId = c.req.param('id');
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
  const parsed = BrowserAttachInputSchema.safeParse(body);
  if (!parsed.success) {
    const message = parsed.error.issues[0]?.message ?? '附着参数无效';
    return c.json(
      { ok: false, error: message, session: browserService.getSession(projectId) },
      400,
    );
  }
  try {
    const session = await browserService.attach(projectId, parsed.data);
    return c.json({ ok: true, session });
  } catch (err) {
    return c.json(
      {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        session: browserService.getSession(projectId),
      },
      400,
    );
  }
});

app.post('/api/projects/:id/browser/devtools-mcp', async (c) => {
  const projectId = c.req.param('id');
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
  const enabled = (body as { enabled?: unknown }).enabled;
  if (typeof enabled !== 'boolean') {
    return c.json({ ok: false, error: 'enabled 必须为布尔值' }, 400);
  }
  const session = await browserService.setDevtoolsMcpEnabled(projectId, enabled);
  return c.json({ ok: true, session });
});

app.post('/api/browser/install', async (c) => {
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
  if ((body as { confirm?: unknown }).confirm !== true) {
    return c.json({ error: '下载 Chromium 需要用户明确确认（confirm: true）' }, 400);
  }
  try {
    return c.json(await browserService.installChromium({ confirm: true }));
  } catch (err) {
    return c.json(
      { error: err instanceof Error ? err.message : String(err), install: browserService.getInstallState() },
      500,
    );
  }
});

/* ==================== INTERNAL BROWSER BRIDGE ROUTES ==================== */

app.get('/api/internal/browser/tools', async (c) => {
  const projectId = c.req.query('projectId') || '';
  if (!projectId) return c.json({ error: '缺少 projectId' }, 400);
  try {
    return c.json({ tools: await browserService.listTools(projectId) });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.post('/api/internal/browser/call', async (c) => {
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
  const parsed = z
    .object({
      projectId: z.string(),
      name: z.string(),
      arguments: z.record(z.unknown()).optional(),
    })
    .safeParse(body);
  if (!parsed.success) {
    return c.json(
      { isError: true, content: [{ type: 'text', text: '请求体无效：需要 projectId 与 name' }] },
      400,
    );
  }
  try {
    const result = await browserService.callTool(
      parsed.data.projectId,
      parsed.data.name,
      (parsed.data.arguments ?? {}) as Record<string, unknown>,
    );
    return c.json(result as Record<string, unknown>);
  } catch (err) {
    return c.json({
      isError: true,
      content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
    });
  }
});

/* ==================== IM CHANNELS (FEISHU) ==================== */

app.get('/api/channels/feishu', (c) => {
  return c.json({ feishu: channelManager.getFeishuStatus() });
});

app.put('/api/channels/feishu', async (c) => {
  const body = z
    .object({
      enabled: z.boolean().optional(),
      appId: z.string().optional(),
      appSecret: z.string().optional(),
      notifyPatrolWarnings: z.boolean().optional(),
      asrProvider: FeishuAsrProviderSchema.optional(),
      asrBaseUrl: z.string().optional(),
      asrApiKey: z.string().optional(),
      asrModel: z.string().optional(),
    })
    .parse(await c.req.json());
  const feishu = await channelManager.updateFeishuConfig(body);
  syncSecretRedactor();
  return c.json({ feishu });
});

app.post('/api/channels/feishu/pairing-code', (c) => {
  return c.json({ feishu: channelManager.regeneratePairingCode() });
});

app.post('/api/channels/feishu/unbind', async (c) => {
  const body = z.object({ openId: z.string().min(1) }).parse(await c.req.json());
  return c.json({ feishu: channelManager.unbindOpenId(body.openId) });
});

app.post('/api/channels/feishu/notify', async (c) => {
  const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
  const parsed = z
    .object({
      markdown: z.string().optional(),
      text: z.string().optional(),
      title: z.string().optional(),
    })
    .safeParse(body);
  if (!parsed.success) {
    return c.json({ ok: false, error: '请求体无效' }, 400);
  }
  // Only markdown/text/title are forwarded; any external chatId is ignored.
  const result = await channelManager.notifyOwner(parsed.data);
  if (result.ok) {
    return c.json(
      {
        ok: true,
        chatId: result.chatId,
        ...(result.messageId ? { messageId: result.messageId } : {}),
      },
      200,
    );
  }
  return c.json({ ok: false, error: result.error ?? '通知发送失败' }, result.status);
});

/* ==================== STATIC SPA SERVING (PRODUCTION) ==================== */

if (fs.existsSync(WEB_DIST_DIR)) {
  const staticRoot = path.relative(process.cwd(), WEB_DIST_DIR).replace(/\\/g, '/') || '.';
  app.use('/assets/*', serveStatic({ root: staticRoot }));
  app.get('*', (c) => {
    const html = fs.readFileSync(path.join(WEB_DIST_DIR, 'index.html'), 'utf8');
    return c.html(html);
  });
}

/* ==================== STARTUP ==================== */

await orchestrator.init();
seedRemoteNodeStatuses(knownRemoteStatuses, db.listNodes());
runManagedSdkHarnessSync();
void channelManager.startEnabled();

// Upload retention governance: one silent pass at boot, then once a day.
// 30-day TTL first, then LRU trim down to 4 GB when the 5 GB cap is exceeded.
const runUploadPrune = (): void => {
  void pruneUploadedFiles(UPLOADS_DIR)
    .then((result) => {
      if (result.removedByTtl > 0 || result.removedByQuota > 0) {
        console.log(
          `[super-agent] Upload prune: ttl=${result.removedByTtl} quota=${result.removedByQuota} remaining=${result.remainingBytes} bytes`,
        );
      }
    })
    .catch((err) => {
      console.warn('[super-agent] Upload prune failed:', err);
    });
};
runUploadPrune();
const uploadPruneTimer = setInterval(runUploadPrune, 24 * 60 * 60 * 1000);
uploadPruneTimer.unref?.();

// Operator retention governance: one silent pass at boot (50-item / 14-day
// retention per project), then once a day. Running / pinned Operators are
// always protected by the shared cleanup engine.
const runOperatorAutoCleanup = (): void => {
  void orchestrator.cleanupAllProjectsAuto().catch((err) => {
    console.warn('[super-agent] Operator auto cleanup failed:', err);
  });
};
runOperatorAutoCleanup();
const operatorCleanupTimer = setInterval(runOperatorAutoCleanup, 24 * 60 * 60 * 1000);
operatorCleanupTimer.unref?.();

const httpServer = serve({
  fetch: app.fetch,
  port: PORT,
});

// 本机代理接线只在真实绑定端口后启用（纯内存单测保持 0 = 关闭）。
const bindListeningPort = (): void => {
  const address = (httpServer as unknown as { address(): { port?: number } | string | null }).address();
  const port = address && typeof address === 'object' ? Number(address.port ?? 0) : 0;
  const boundPort = Number.isFinite(port) && port > 0 ? Math.trunc(port) : 0;
  orchestrator.setListeningPort(boundPort);
  if (boundPort > 0) {
    writeRuntimeServerFile(`http://127.0.0.1:${boundPort}`);
  }
};
(httpServer as unknown as { on(event: string, cb: () => void): void }).on('listening', bindListeningPort);
bindListeningPort();

const wss = new WebSocketServer({
  server: httpServer as never,
  path: '/ws',
  // 非法跨站 Origin 的 WebSocket 握手直接拒绝（403）。
  verifyClient: (info, done) => {
    if (verifyWsOrigin(info.origin, extraAllowedOrigins)) return done(true);
    done(false, 403, 'Forbidden origin');
  },
});
wss.on('connection', (ws) => {
  wsClients.add(ws);
  ws.on('close', () => wsClients.delete(ws));
});

console.log(`[super-agent] Control Plane (${APP_ENV.toUpperCase()}) listening on http://127.0.0.1:${PORT}`);
console.log(`[super-agent] AppData: ${appDataDir}`);
console.log(`[super-agent] Database: ${DB_PATH}`);
console.log(`[super-agent] Uploads: ${UPLOADS_DIR}`);
console.log(`[super-agent] Worktrees: ${worktreesRoot}`);
console.log(`[super-agent] SkillsDir: ${skillsDir}`);
console.log(`[super-agent] Harnesses dir: ${HARNESSES_ROOT}`);

process.on('SIGINT', () => {
  goalPatrol.stop();
  void channelManager.stopAll();
  orchestrator.dispose();
  process.exit(0);
});
process.on('SIGTERM', () => {
  goalPatrol.stop();
  void channelManager.stopAll();
  orchestrator.dispose();
  process.exit(0);
});
