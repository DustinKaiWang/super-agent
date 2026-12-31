import { ROUTING_POLICY_MAX_LENGTH } from '@super-agent/protocol';
import type {
  ApprovalDecision,
  ApprovalRecord,
  BrowserAttachInput,
  BrowserCdpDiscovery,
  BrowserChromeDetect,
  BrowserMode,
  BrowserSession,
  CommanderCompactLevel,
  CommanderContextCompactSettings,
  CommanderPoolEntry,
  CreateGoalInput,
  CreateWslContainerRequest,
  DiffFile,
  FileAttachment,
  Goal,
  GoalArtifactRef,
  GoalDetail,
  GoalDraftBlueprint,
  GoalEvent,
  GoalControlRequest,
  GoalGuardrails,
  GoalPlanResponse,
  GoalStatus,
  HarnessConfig,
  HarnessEngine,
  HarnessMode,
  ImageAttachment,
  MergeRecord,
  NodeInfo,
  OperatorPoolConfig,
  OperatorPoolSource,
  PatrolSettings,
  PermissionLevel,
  Project,
  ReasoningEffort,
  RecreateWslContainerRequest,
  RemoteModelOption,
  RoleRouteConfig,
  RoutingPolicy,
  Session,
  SessionEvent,
  SkillExternalSourceInfo,
  SkillExternalSources,
  SkillRecord,
  SkillScope,
  UpdateGoalInput,
  WorkspaceRepo,
  WorkspaceType,
  WslEnvStatus,
  WslManagedContainer,
  WsServerMessage,
} from '@super-agent/protocol';

export { ROUTING_POLICY_MAX_LENGTH };
export type { RoutingPolicy };
import type { FeishuChannelSavePayload, FeishuChannelStatusView } from './components/ChannelsView.tsx';
import { t } from './i18n/index.ts';

async function req<T>(url: string, init?: RequestInit): Promise<T> {
  const isFormData = typeof FormData !== 'undefined' && init?.body instanceof FormData;
  const res = await fetch(url, {
    ...init,
    // Caller-supplied headers win; FormData needs the browser-generated multipart boundary.
    headers: isFormData
      ? { ...(init?.headers ?? {}) }
      : { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  });
  const text = await res.text();
  let data: Record<string, unknown> = {};
  try {
    data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    data = {};
  }
  if (!res.ok) {
    const errMsg =
      typeof data.error === 'string' && data.error
        ? data.error
        : typeof data.message === 'string' && data.message
          ? data.message
          : res.status === 500 && !text
            ? t('主控服务未响应，请检查后端终端是否已启动')
            : `Request failed (${res.status})`;
    throw new Error(errMsg);
  }
  return data as T;
}

/** A message waiting in a session's send queue (contract-locked shape from the backend). */
export interface QueuedMessageItem {
  id: string;
  sessionId: string;
  text: string;
  attachments?: unknown[];
  createdAt: string;
}

export type SendMode = 'queue' | 'interrupt';

/**
 * Session view plus the pin flag surfaced by `PATCH /api/sessions/:id`.
 * The shared protocol `Session` does not yet carry `pinned`, so the web layer
 * extends it locally (absent = not pinned).
 */
export type SessionWithPinned = Session & { pinned?: boolean };

/** Model routing tier chosen from the settings selector (`undefined` = auto). */
export type ModelTier = 'fast' | 'balanced' | 'strong';

export type { FileAttachment } from '@super-agent/protocol';

/** Front-end hard limit for a single uploaded file (200 MB). */
export const MAX_UPLOAD_FILE_BYTES = 200 * 1024 * 1024;

/** Human-readable byte size, e.g. `240 KB` / `12.4 MB`. */
export function formatFileBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

/* ============================================================
   PLATFORM SKILLS (directory-driven, read-only management)
   ============================================================ */

/** Patch for `PATCH /api/skills/:id`: toggle activation / applicable role. */
export interface UpdateSkillPatch {
  enabled?: boolean;
  scope?: SkillScope;
}

/** `GET /api/skills` — platform skills plus the two read-only host directories. */
export interface SkillsListResponse {
  skills: SkillRecord[];
  /** Platform skills directory (Super Agent exclusive install dir). */
  skillsDir: string;
  /** Per-directory scan info for `~/.agents/skills` and `~/.claude/skills`. */
  externalSources?: SkillExternalSourceInfo[];
}

/** `PUT /api/skills/sources` — toggles for the read-only host skill directories. */
export interface UpdateSkillExternalSourcesResponse {
  skills: SkillRecord[];
  externalSources: SkillExternalSourceInfo[];
}

export interface BootstrapResponse {
  env?: 'dev' | 'prod';
  port?: number;
  projects: Project[];
  /** Built-in global-chat workspace (`__global__`), delivered separately from normal projects. */
  globalProject?: ProjectWithProtection;
  nodes: NodeInfo[];
  engines: HarnessEngine[];
  harnesses: HarnessConfig[];
  pendingApprovals: ApprovalRecord[];
}

export interface ProjectStateResponse {
  project: Project;
  commander: SessionWithPinned;
  commanderSessions?: SessionWithPinned[];
  operators: SessionWithPinned[];
  harnesses: HarnessConfig[];
  merges: MergeRecord[];
  approvals: ApprovalRecord[];
  mainDiff: DiffFile[];
}

export interface ProjectBranchStatus {
  isGitRepo: boolean;
  currentBranch: string | null;
  branches: string[];
  hasChanges: boolean;
}

export interface CheckoutBranchResponse {
  ok: boolean;
  currentBranch: string;
}

/* ============================================================
   WORKSPACE TOPOLOGY (Wave 5A)
   ============================================================ */

export interface WorkspaceTopologyInfo {
  projectId: string;
  name: string;
  repoPath: string;
  workspaceType: WorkspaceType;
  defaultBranch: string;
  repos: WorkspaceRepo[];
  shadowGitDir: string | null;
  writeLockHolder: string | null;
}

export interface WorkspaceSnapshotResult {
  workspaceType: WorkspaceType;
  defaultBranch: string;
  repos: WorkspaceRepo[];
  truncated: boolean;
}

/**
 * `Project` plus the main-branch protection flag. The flag is being added to the
 * backend contract in parallel; treat it as optional here so the web bundle keeps
 * compiling before the protocol package catches up. Absent means protected.
 */
export type ProjectWithProtection = Project & { protectMainBranch?: boolean };

/**
 * Global Commander defaults. Route-shaped: the default route (and every
 * fallback) is keyed down to the credential so two same-named models on
 * different credentials never collide. `pool` / `poolHarnessIds` are legacy
 * fields the server still echoes; the UI no longer depends on them.
 */
export interface CommanderConfig {
  harnessId: string;
  modelId: string;
  /** Credential the default route resolves through (`null` = auto). */
  credentialId: string | null;
  /** Default route (`credentialId + harnessId + modelId`). */
  defaultRoute: RoleRouteConfig;
  /** Curated selectable route pool for the topbar Commander switcher. */
  allowedRoutes?: RoleRouteConfig[];
  /** Ordered fallback routes tried when the default route cannot serve. */
  fallbackRoutes: RoleRouteConfig[];
  permissionLevel: PermissionLevel;
  autoMerge: boolean;
  /** Legacy exact `(harnessId, modelId)` pool; no longer required by the UI. */
  pool?: CommanderPoolEntry[];
  /** Legacy harness-level pool ids; `null` = every configured harness was selectable. */
  poolHarnessIds?: string[] | null;
}

/* ============================================================
   OPERATOR DISPATCH POOL (credential-scoped, server-driven)
   ============================================================ */

/** One credential-backed dispatch route exposed by `GET /api/operator-pool`. */
export interface OperatorPoolRouteItem {
  credentialId: string;
  credentialName: string;
  credentialKind: 'api' | 'subscription' | 'legacy';
  harnessId: string;
  adapterId: string;
  nodeId: string;
  nodeName: string;
  modelId: string;
  modelName: string;
  /** Whether this exact route is currently admitted to the dispatch pool. */
  enabled: boolean;
  /** Real-time dispatch quota weight (0–100); absent on legacy servers means 50. */
  weight?: number;
  available: boolean;
  unavailableReason: string | null;
  updatedBy: OperatorPoolSource | null;
}

/** `GET /api/operator-pool` payload: persisted pool + resolved route view. */
export interface OperatorPoolSnapshot extends OperatorPoolConfig {
  routes: OperatorPoolRouteItem[];
}

/** Mutation payload accepted by the `/api/operator-pool*` endpoints. */
export interface OperatorPoolMutationEntry {
  credentialId?: string;
  harnessId?: string;
  modelId: string;
  enabled?: boolean;
  /** Real-time dispatch quota weight (0–100). */
  weight?: number;
  nodeId?: string;
  adapterId?: string;
  note?: string;
}

/** Independent Pelican assistant route (`GET/PUT /api/pelican-config`). */
export interface PelicanConfigResponse {
  /** Persisted route; `null` until the user pins one. */
  config: RoleRouteConfig | null;
  /** Route the server actually resolves right now. */
  effectiveRoute: RoleRouteConfig;
}

/* ============================================================
   LONG-RUNNING GOALS
   ============================================================ */

/** Lightweight Goal row returned by the project Goal list endpoint. */
export type GoalSummary = Pick<
  Goal,
  | 'id'
  | 'projectId'
  | 'title'
  | 'status'
  | 'objective'
  | 'baseBranch'
  | 'integrationBranch'
  | 'pauseReason'
  | 'createdAt'
  | 'updatedAt'
  | 'completedAt'
> & {
  /** Active-clock fields: optional so rows from older servers still typecheck. */
  activeElapsedMs?: number;
  activeStartedAt?: string | null;
  guardrails?: GoalGuardrails;
  runnerHarnessId?: string | null;
  runnerModelId?: string | null;
};

/** AI-drafted Goal blueprint (six-element form autofill payload). */
export type GoalDraft = GoalDraftBlueprint;

/**
 * Body of `POST /api/goals/:id/control`: the protocol control request plus the
 * two controller-only actions the console still sends through this endpoint.
 */
export type GoalControlInput = Omit<GoalControlRequest, 'action'> & {
  action: GoalControlRequest['action'] | 'start' | 'append_note';
};

export interface GoalEvidenceResponse {
  path: string;
  content: string;
  mimeType?: string;
}

/** Rendered long-running Goal report (markdown + relative assets). */
export interface GoalReportResponse {
  goalId: string;
  title: string;
  status: string;
  path: string;
  markdown: string;
  updatedAt: string;
  /** Report asset descriptors; strings are goal-report-asset relative paths. */
  assets?: Array<string | { path?: string; url?: string; name?: string }>;
}

/** One Runner generation of a Goal conversation (a context rotation starts a new one). */
export interface GoalTranscriptSession {
  sessionId: string;
  /** 1-based generation order, oldest first. */
  seq: number;
  status: string;
  createdAt: string;
  updatedAt: string;
  events: SessionEvent[];
  /** Text streamed by the engine that has not been persisted to an event yet. */
  streamingText: string;
}

/** Full Runner conversation for a Goal: every generation stitched together. */
export interface GoalTranscriptResponse {
  goalId: string;
  currentRunnerSessionId: string | null;
  sessions: GoalTranscriptSession[];
}

/** Outcome of `POST /api/goals/:id/messages`. */
export interface SendGoalMessageResponse {
  ok: true;
  /** True when the message reached a live Runner right away. */
  delivered: boolean;
  /** True when the message was persisted as a Goal Note (survives a missed wakeup). */
  noteRecorded: boolean;
  mode?: 'queue' | 'interrupt';
  resumed?: boolean;
  goalStatus?: GoalStatus;
  goal: GoalDetail;
  runnerSessionId?: string | null;
}

/** Body for `POST /api/goals/:id/messages`. */
export interface SendGoalMessageInput {
  text?: string;
  attachments?: ImageAttachment[];
  files?: FileAttachment[];
  /** `queue` appends to the running turn, `interrupt` preempts it. */
  mode?: 'queue' | 'interrupt';
  /** Resume a paused / waiting_human / failed Goal before delivering. */
  resume?: boolean;
  /** Record as a Goal Note only without delivering to the Runner. */
  noteOnly?: boolean;
}

/* ============================================================
   HOSTED BROWSER (Chrome capsule)
   ============================================================ */

export interface ProjectBrowserResponse {
  session: BrowserSession;
  install: { status: 'idle' | 'downloading' | 'error'; message: string | null };
}

/**
 * Result of `POST /api/projects/:id/browser/start`. The backend answers 400 with
 * `{ error, needsInstall: true, session }` when no Chrome binary is detected, so
 * the "needs install" payload is surfaced instead of being flattened into an Error.
 */
export type BrowserStartResult =
  | { ok: true; session: BrowserSession }
  | { ok: false; needsInstall: true; session: BrowserSession; error?: string }
  | { ok: false; error: string };

export type BrowserActionResult =
  | { ok: true; session: BrowserSession }
  | { ok: false; error: string; session?: BrowserSession };

async function postBrowserAction(url: string, body: unknown): Promise<BrowserActionResult> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let data: Record<string, unknown> = {};
  try {
    data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    data = {};
  }
  const session = (data.session as BrowserSession | undefined) ?? undefined;
  if (!res.ok) {
    const errMsg =
      typeof data.error === 'string' && data.error
        ? data.error
        : typeof data.message === 'string' && data.message
          ? data.message
          : `Request failed (${res.status})`;
    return session ? { ok: false, error: errMsg, session } : { ok: false, error: errMsg };
  }
  if (!session) return { ok: false, error: 'Malformed response (missing session)' };
  return { ok: true, session };
}

/* ============================================================
   MANAGED ENGINES (Wave 1B routes — /api/engines/*)
   ============================================================ */

/** Body for POST /api/engines/ensure: get-or-create a managed harness. */
export interface EnsureEngineInput {
  adapterId: string;
  mode: HarnessMode;
  nodeId?: string;
  credentialId?: string | null;
  cliPath?: string;
}

/** A resolved managed harness plus whether this call created it. */
export interface EnsureEngineResponse {
  harnessId: string;
  harness: HarnessConfig;
  created: boolean;
}

/** Body for POST /api/engines/probe-cli: probe a CLI adapter on a node. */
export interface ProbeEngineCliInput {
  adapterId: string;
  nodeId?: string;
  cliPath?: string;
  discoverModels?: boolean;
}

/** Outcome of a CLI probe; never throws for a failed probe. */
export interface ProbeEngineCliResponse {
  ok: boolean;
  adapterId: string;
  nodeId: string;
  available: boolean;
  cliPath: string;
  version: string | null;
  models: RemoteModelOption[];
  error: string | null;
}

export const api = {
  bootstrap: () => req<BootstrapResponse>('/api/bootstrap'),

  /** Sync the built-in global-chat workspace and its Commander on demand. */
  getGlobalProject: () =>
    req<{ project: ProjectWithProtection; commander: Session }>('/api/global-project'),

  createProject: (name: string, repoPath: string) =>
    req<{ project: Project }>('/api/projects', {
      method: 'POST',
      body: JSON.stringify({ name, repoPath }),
    }),

  updateProject: (
    id: string,
    patch: {
      name?: string;
      repoPath?: string;
      /** @deprecated auto-merge is no longer surfaced in the UI; kept for back-compat. */
      autoMerge?: boolean;
      protectMainBranch?: boolean;
      commanderModelId?: string;
      pinned?: boolean;
      hidden?: boolean;
    },
  ) =>
    req<{ project: Project; projects?: Project[] }>(`/api/projects/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  pickDirectory: (initialDir?: string) =>
    req<{ ok: boolean; canceled?: boolean; path?: string; fallbackRequired?: boolean; error?: string }>(
      '/api/fs/pick-directory',
      {
        method: 'POST',
        body: JSON.stringify(initialDir ? { initialDir } : {}),
      },
    ),

  browseDirectory: (dirPath?: string) =>
    req<{
      currentPath: string;
      parentPath: string | null;
      entries: Array<{ name: string; path: string; isGit: boolean }>;
    }>(`/api/fs/browse${dirPath ? `?path=${encodeURIComponent(dirPath)}` : ''}`),

  deleteProject: (id: string) =>
    req<{ ok: boolean; projects: Project[] }>(`/api/projects/${id}`, {
      method: 'DELETE',
    }),

  getProjectState: (id: string) => req<ProjectStateResponse>(`/api/projects/${id}/state`),

  getProjectBranches: (projectId: string) =>
    req<ProjectBranchStatus>(`/api/projects/${projectId}/branches`),

  checkoutProjectBranch: (projectId: string, branch: string) =>
    req<CheckoutBranchResponse>(`/api/projects/${projectId}/checkout`, {
      method: 'POST',
      body: JSON.stringify({ branch }),
    }),

  getProjectWorkspace: (projectId: string) =>
    req<WorkspaceTopologyInfo>(`/api/projects/${projectId}/workspace`),

  rescanProjectWorkspace: (projectId: string) =>
    req<{ project: Project; workspace: WorkspaceSnapshotResult }>(
      `/api/projects/${projectId}/workspace/rescan`,
      { method: 'POST' },
    ),

  initProjectGit: (projectId: string) =>
    req<{ ok: boolean; project: Project; workspace: WorkspaceSnapshotResult }>(
      `/api/projects/${projectId}/workspace/git-init`,
      { method: 'POST' },
    ),

  createCommanderSession: (projectId: string) =>
    req<{ session: Session; sessions: Session[] }>(`/api/projects/${projectId}/commander-sessions`, {
      method: 'POST',
    }),

  listCommanderSessions: (projectId: string) =>
    req<{ sessions: Session[] }>(`/api/projects/${projectId}/commander-sessions`),

  createOperator: (
    projectId: string,
    payload: {
      title?: string;
      nodeId: string;
      harnessId: string;
      modelId?: string;
      permissionLevel?: PermissionLevel;
      prompt?: string;
      repoId?: string;
      writeAccess?: 'readonly' | 'write';
    },
  ) =>
    req<{ session: Session }>(`/api/projects/${projectId}/operators`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  compactSession: (sessionId: string) =>
    req<{ session: Session; event: SessionEvent }>(`/api/sessions/${sessionId}/compact`, {
      method: 'POST',
    }),

  resetSessionContext: (sessionId: string) =>
    req<{ ok: boolean; session: Session; event?: SessionEvent }>(
      `/api/sessions/${sessionId}/reset-context`,
      { method: 'POST' },
    ),

  rollbackNoGitSession: (sessionId: string) =>
    req<{ ok: boolean; restoredFiles?: string[] }>(
      `/api/sessions/${sessionId}/shadow-rollback`,
      { method: 'POST' },
    ),

  setProjectModelOverride: (projectId: string, harnessId: string, modelId: string, enabled: boolean) =>
    req<{ harnesses: HarnessConfig[] }>(`/api/projects/${projectId}/model-overrides`, {
      method: 'PUT',
      body: JSON.stringify({ harnessId, modelId, enabled }),
    }),

  getSessionEvents: (sessionId: string, afterSeq = 0) =>
    req<{ events: SessionEvent[]; streamingText: string; queue?: QueuedMessageItem[] }>(
      `/api/sessions/${sessionId}/events?afterSeq=${afterSeq}`,
    ),

  uploadImage: async (file: File): Promise<{ attachment: ImageAttachment }> => {
    const dataBase64 = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error(t('读取图片失败')));
      reader.readAsDataURL(file);
    });
    return req<{ attachment: ImageAttachment }>('/api/uploads', {
      method: 'POST',
      body: JSON.stringify({
        name: file.name || `image-${Date.now()}.png`,
        mimeType: file.type || 'image/png',
        dataBase64,
      }),
    });
  },

  /**
   * Upload any local file (≤ 200 MB) as a raw binary stream. The name and MIME
   * type travel in headers so the body stays a pure byte stream.
   */
  uploadFile: (file: File, projectId?: string): Promise<FileAttachment> =>
    req<FileAttachment>(
      '/api/uploads/file' + (projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''),
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-File-Name': encodeURIComponent(file.name),
          'X-File-Mime': file.type || 'application/octet-stream',
        },
        body: file,
      },
    ),

  /** Best-effort delete of a not-yet-sent uploaded temp file (cancel == delete). */
  deleteUploadedFile: async (projectScope: string, storedName: string): Promise<void> => {
    await fetch(
      `/api/uploads/file/${encodeURIComponent(projectScope)}/${encodeURIComponent(storedName)}`,
      { method: 'DELETE' },
    );
  },

  sendMessage: (
    sessionId: string,
    text: string,
    attachments?: ImageAttachment[],
    mode?: SendMode,
    files?: FileAttachment[],
  ) =>
    req<{
      session?: Session;
      ok?: boolean;
      queued?: boolean;
      interrupted?: boolean;
      item?: QueuedMessageItem;
      queue?: QueuedMessageItem[];
    }>(`/api/sessions/${sessionId}/messages`, {
      method: 'POST',
      body: JSON.stringify({
        text,
        ...(attachments && attachments.length > 0 ? { attachments } : {}),
        ...(files && files.length > 0 ? { files } : {}),
        ...(mode ? { mode } : {}),
      }),
    }),

  deleteQueuedMessage: (sessionId: string, itemId: string) =>
    req<{ ok: boolean; queue: QueuedMessageItem[] }>(
      `/api/sessions/${sessionId}/queue/${encodeURIComponent(itemId)}`,
      { method: 'DELETE' },
    ),

  steerQueuedMessage: (sessionId: string, itemId: string) =>
    req<{ ok: boolean; queue: QueuedMessageItem[] }>(
      `/api/sessions/${sessionId}/queue/${encodeURIComponent(itemId)}/steer`,
      { method: 'POST' },
    ),

  updateSession: (
    sessionId: string,
    patch: {
      modelId?: string;
      permissionLevel?: PermissionLevel;
      reasoningEffort?: ReasoningEffort;
      contextCompactLevel?: CommanderCompactLevel | null;
    },
  ) =>
    req<{ session: Session }>(`/api/sessions/${sessionId}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  /**
   * PATCH a session and return the updated Session itself.
   * Accepts both the locked raw `Session` response and the legacy `{ session }` envelope.
   */
  patchSession: async (
    sessionId: string,
    patch: {
      modelId?: string;
      permissionLevel?: PermissionLevel;
      reasoningEffort?: ReasoningEffort;
      contextCompactLevel?: CommanderCompactLevel | null;
    },
  ): Promise<Session> => {
    const res = await req<Session | { session: Session }>(`/api/sessions/${sessionId}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
    return 'session' in res ? res.session : res;
  },

  /** Pin / unpin an Operator session so it sorts to the top of the sidebar list. */
  pinSession: (sessionId: string, pinned: boolean) =>
    req<{ session?: SessionWithPinned; ok?: boolean }>(`/api/sessions/${sessionId}`, {
      method: 'PATCH',
      body: JSON.stringify({ pinned }),
    }),

  /** Rename an Operator session. */
  renameSession: (sessionId: string, title: string) =>
    req<{ session: Session }>(`/api/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ title }),
    }),

  /** Bulk-clean finished Operators of a project (running / pinned are protected). */
  cleanupProjectOperators: (projectId: string, mode: 'auto' | 'all_finished' = 'all_finished') =>
    req<{
      ok: boolean;
      deletedIds: string[];
      deletedCount: number;
      reclaimedWorktrees: number;
      deletedBranches: number;
      skippedDirtyWorktrees: number;
      protectedCount: number;
    }>(`/api/projects/${encodeURIComponent(projectId)}/operators/cleanup`, {
      method: 'POST',
      body: JSON.stringify({ mode }),
    }),

  /** Delete an Operator session permanently. */
  deleteOperatorSession: (sessionId: string) =>
    req<{ ok?: boolean }>(`/api/sessions/${sessionId}`, {
      method: 'DELETE',
    }),

  cancelSession: (sessionId: string) =>
    req<{ session: Session }>(`/api/sessions/${sessionId}/cancel`, { method: 'POST' }),

  resolveApproval: (approvalId: string, decision: ApprovalDecision) =>
    req<{ approval: ApprovalRecord }>(`/api/approvals/${approvalId}/resolve`, {
      method: 'POST',
      body: JSON.stringify({ decision }),
    }),

  updateNode: (
    nodeId: string,
    patch: {
      name?: string;
      endpoint?: string;
      token?: string;
      note?: string;
      enabled?: boolean;
    },
  ) =>
    req<{ node: NodeInfo; nodes: NodeInfo[] }>(`/api/nodes/${encodeURIComponent(nodeId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  testRemoteNode: (endpoint: string, token?: string) =>
    req<{
      ok: boolean;
      info?: {
        nodeId: string;
        name: string;
        workDir?: string | null;
        specs: NodeInfo['specs'];
        metrics: NodeInfo['metrics'];
        harnesses: string[];
      };
      error?: string;
    }>('/api/nodes/test', {
      method: 'POST',
      body: JSON.stringify({ endpoint, ...(token ? { token } : {}) }),
    }),

  addRemoteNode: (body: { endpoint: string; token?: string; name?: string; note?: string }) =>
    req<{ node: NodeInfo; nodes: NodeInfo[] }>('/api/nodes/remote', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  deleteNode: (nodeId: string) =>
    req<{ ok: boolean; nodes: NodeInfo[] }>(`/api/nodes/${encodeURIComponent(nodeId)}`, {
      method: 'DELETE',
    }),

  getWslContainerEnv: (options?: { refresh?: boolean }) =>
    req<{ env: WslEnvStatus }>(
      options?.refresh ? '/api/wsl-containers/env?refresh=1' : '/api/wsl-containers/env',
    ),

  listWslContainers: () =>
    req<{ containers: WslManagedContainer[] }>('/api/wsl-containers'),

  createWslContainer: (body: CreateWslContainerRequest) =>
    req<{ container: WslManagedContainer; node: NodeInfo }>('/api/wsl-containers', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  startWslContainer: (nodeId: string) =>
    req<{ container: WslManagedContainer }>(
      `/api/wsl-containers/${encodeURIComponent(nodeId)}/start`,
      { method: 'POST' },
    ),

  stopWslContainer: (nodeId: string) =>
    req<{ container: WslManagedContainer }>(
      `/api/wsl-containers/${encodeURIComponent(nodeId)}/stop`,
      { method: 'POST' },
    ),

  restartWslContainer: (nodeId: string) =>
    req<{ container: WslManagedContainer }>(
      `/api/wsl-containers/${encodeURIComponent(nodeId)}/restart`,
      { method: 'POST' },
    ),

  recreateWslContainer: (nodeId: string, body?: RecreateWslContainerRequest) =>
    req<{ container: WslManagedContainer }>(
      `/api/wsl-containers/${encodeURIComponent(nodeId)}/recreate`,
      { method: 'POST', body: JSON.stringify(body ?? {}) },
    ),

  updateWslContainerMounts: (nodeId: string, mountedProjectIds: string[]) =>
    req<{ container: WslManagedContainer }>(
      `/api/wsl-containers/${encodeURIComponent(nodeId)}/mounts`,
      { method: 'PUT', body: JSON.stringify({ mountedProjectIds }) },
    ),

  deleteWslContainer: (nodeId: string) =>
    req<{ ok: boolean }>(`/api/wsl-containers/${encodeURIComponent(nodeId)}`, {
      method: 'DELETE',
    }),

  createHarness: (body: {
    adapterId: string;
    nodeId?: string;
    name: string;
    mode?: HarnessMode;
    cliPath?: string;
    baseUrl?: string;
    apiKey?: string;
    customHeaders?: string;
    note?: string;
  }) =>
    req<{ harness: HarnessConfig; harnesses: HarnessConfig[] }>('/api/harnesses', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  updateHarness: (
    harnessId: string,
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
  ) =>
    req<{ harnesses: HarnessConfig[] }>(`/api/harnesses/${harnessId}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  deleteHarness: (harnessId: string) =>
    req<{ ok: boolean; harnesses: HarnessConfig[] }>(`/api/harnesses/${harnessId}`, {
      method: 'DELETE',
    }),

  /** Get-or-create the managed harness backing an engine × mode × node. */
  ensureEngine: (input: EnsureEngineInput) =>
    req<EnsureEngineResponse>('/api/engines/ensure', {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  /** Probe a CLI adapter on a node (optionally discovering its model list). */
  probeEngineCli: (input: ProbeEngineCliInput) =>
    req<ProbeEngineCliResponse>('/api/engines/probe-cli', {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  checkHarnessCli: (harnessId: string, cliPath?: string) =>
    req<{
      ok: boolean;
      binary?: string;
      version?: string;
      message?: string;
      models: RemoteModelOption[];
    }>(`/api/harnesses/${harnessId}/check-cli`, {
      method: 'POST',
      body: JSON.stringify({ cliPath }),
    }),

  refreshHarness: (harnessId: string) =>
    req<{ harnesses: HarnessConfig[] }>(`/api/harnesses/${harnessId}/refresh`, { method: 'POST' }),

  fetchRemoteModels: (
    harnessId: string,
    draft?: { mode?: HarnessMode; cliPath?: string; baseUrl?: string; apiKey?: string; customHeaders?: string },
  ) =>
    req<{ ok: boolean; endpoint: string; models: RemoteModelOption[] }>(
      `/api/harnesses/${harnessId}/fetch-models`,
      { method: 'POST', body: JSON.stringify(draft ?? {}) },
    ),

  addCustomModel: (
    harnessId: string,
    body: {
      id: string;
      name?: string;
      requestModel?: string;
      context1m?: boolean;
      defaultPerm?: PermissionLevel;
      note?: string;
      baseUrl?: string;
      apiKey?: string;
      customHeaders?: string;
    },
  ) =>
    req<{ harnesses: HarnessConfig[] }>(`/api/harnesses/${harnessId}/models`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  updateModel: (
    harnessId: string,
    modelId: string,
    patch: {
      name?: string;
      requestModel?: string;
      context1m?: boolean;
      enabled?: boolean;
      defaultPerm?: PermissionLevel;
      /** Default reasoning effort for Operator dispatch; `auto` resets to automatic. */
      defaultReasoningEffort?: ReasoningEffort;
      /** Routing tier: `fast` light / `balanced` regular / `strong` heavy; undefined = auto. */
      tier?: ModelTier;
      note?: string;
      baseUrl?: string;
      apiKey?: string;
      customHeaders?: string;
    },
  ) =>
    req<{ harnesses: HarnessConfig[] }>(
      `/api/harnesses/${harnessId}/models/${encodeURIComponent(modelId)}`,
      { method: 'PATCH', body: JSON.stringify(patch) },
    ),

  deleteCustomModel: (harnessId: string, modelId: string) =>
    req<{ harnesses: HarnessConfig[] }>(
      `/api/harnesses/${harnessId}/models/${encodeURIComponent(modelId)}`,
      { method: 'DELETE' },
    ),

  testModel: (
    harnessId: string,
    modelId: string,
    override?: { requestModel?: string; context1m?: boolean },
  ) =>
    req<{ ok: boolean; model: string; reply?: string; error?: string; durationMs: number }>(
      `/api/harnesses/${harnessId}/models/${encodeURIComponent(modelId)}/test`,
      {
        method: 'POST',
        body: JSON.stringify(override ?? {}),
      },
    ),

  revertMerge: (mergeId: string) =>
    req<{ ok: boolean; revertSha?: string; error?: string }>(`/api/merges/${mergeId}/revert`, {
      method: 'POST',
    }),

  getCommanderConfig: () => req<CommanderConfig>('/api/commander-config'),

  getFeishuChannel: () => req<{ feishu: FeishuChannelStatusView }>('/api/channels/feishu'),

  updateFeishuChannel: (patch: FeishuChannelSavePayload) =>
    req<{ feishu: FeishuChannelStatusView }>('/api/channels/feishu', {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),

  regenerateFeishuPairingCode: () =>
    req<{ feishu: FeishuChannelStatusView }>('/api/channels/feishu/pairing-code', {
      method: 'POST',
    }),

  unbindFeishuOpenId: (openId: string) =>
    req<{ feishu: FeishuChannelStatusView }>('/api/channels/feishu/unbind', {
      method: 'POST',
      body: JSON.stringify({ openId }),
    }),

  updateCommanderConfig: (patch: {
    harnessId?: string;
    modelId?: string;
    credentialId?: string | null;
    /** Default route (`credentialId + harnessId + modelId`); wins over the loose ids. */
    defaultRoute?: RoleRouteConfig;
    /** Curated selectable route pool for the topbar Commander switcher. */
    allowedRoutes?: RoleRouteConfig[];
    /** Ordered fallback routes; replaces the persisted list. */
    fallbackRoutes?: RoleRouteConfig[];
    permissionLevel?: PermissionLevel;
    autoMerge?: boolean;
    /** Legacy exact `(harnessId, modelId)` model pool; replaces the persisted list. */
    pool?: CommanderPoolEntry[];
    /** Legacy harness-level pool ids. */
    poolHarnessIds?: string[] | null;
  }) =>
    req<CommanderConfig>('/api/commander-config', {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),

  /** Switch a single project's (or __global__ Pelican's) Commander route. */
  setProjectCommanderEngine: (
    projectId: string,
    body: { credentialId?: string | null; harnessId: string; modelId: string },
  ) =>
    req<{ ok: boolean; project: Project; harnessChanged: boolean }>(
      `/api/projects/${encodeURIComponent(projectId)}/commander-engine`,
      {
        method: 'PATCH',
        body: JSON.stringify(body),
      },
    ),

  /* ---------------- Operator dispatch pool (credential-scoped) ---------------- */

  getOperatorPool: () => req<OperatorPoolSnapshot>('/api/operator-pool'),

  /** Replace the whole pool with an explicit entry list. */
  updateOperatorPool: (entries: OperatorPoolMutationEntry[]) =>
    req<OperatorPoolSnapshot>('/api/operator-pool', {
      method: 'PUT',
      body: JSON.stringify({ entries }),
    }),

  /** Admit one route (`enabled: false` disables instead of adding). */
  addOperatorPoolEntry: (entry: OperatorPoolMutationEntry) =>
    req<OperatorPoolSnapshot>('/api/operator-pool/entries', {
      method: 'POST',
      body: JSON.stringify(entry),
    }),

  /** Patch one route's `enabled` flag and/or `weight` (identity = credential + harness + model). */
  patchOperatorPoolEntry: (entry: OperatorPoolMutationEntry & { enabled?: boolean }) =>
    req<OperatorPoolSnapshot>('/api/operator-pool/entries', {
      method: 'PATCH',
      body: JSON.stringify(entry),
    }),

  /** Drop one persisted pool entry. */
  deleteOperatorPoolEntry: (entry: OperatorPoolMutationEntry) =>
    req<OperatorPoolSnapshot>('/api/operator-pool/entries', {
      method: 'DELETE',
      body: JSON.stringify(entry),
    }),

  resetOperatorPool: () =>
    req<OperatorPoolSnapshot>('/api/operator-pool/reset', {
      method: 'POST',
    }),

  /* ---------------- Pelican assistant route (independent of Commander) ---------------- */

  getPelicanConfig: () => req<PelicanConfigResponse>('/api/pelican-config'),

  updatePelicanConfig: (body: { route: RoleRouteConfig | null }) =>
    req<PelicanConfigResponse>('/api/pelican-config', {
      method: 'PUT',
      body: JSON.stringify(body),
    }),

  /* ---------------- Hosted browser (Chrome capsule) ---------------- */

  getProjectBrowser: (projectId: string) =>
    req<ProjectBrowserResponse>(`/api/projects/${projectId}/browser`),

  /** Start the hosted Chrome session; `needsInstall` is returned (not thrown) on 400. */
  startProjectBrowser: async (projectId: string, mode?: BrowserMode): Promise<BrowserStartResult> => {
    const res = await fetch(`/api/projects/${projectId}/browser/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(mode ? { mode } : {}),
    });
    const text = await res.text();
    let data: Record<string, unknown> = {};
    try {
      data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      data = {};
    }
    const session = (data.session as BrowserSession | undefined) ?? null;
    if (!res.ok) {
      if (res.status === 400 && data.needsInstall === true && session) {
        return {
          ok: false,
          needsInstall: true,
          session,
          error: typeof data.error === 'string' ? data.error : undefined,
        };
      }
      const errMsg =
        typeof data.error === 'string' && data.error
          ? data.error
          : typeof data.message === 'string' && data.message
            ? data.message
            : `Request failed (${res.status})`;
      return { ok: false, error: errMsg };
    }
    if (!session) return { ok: false, error: 'Malformed response (missing session)' };
    return { ok: true, session };
  },

  stopProjectBrowser: (projectId: string) =>
    req<{ session: BrowserSession }>(`/api/projects/${projectId}/browser/stop`, { method: 'POST' }),

  setProjectBrowserMode: (projectId: string, mode: BrowserMode) =>
    req<{ session: BrowserSession }>(`/api/projects/${projectId}/browser/mode`, {
      method: 'POST',
      body: JSON.stringify({ mode }),
    }),

  setProjectBrowserTakeover: (projectId: string, active: boolean) =>
    req<{ session: BrowserSession }>(`/api/projects/${projectId}/browser/takeover`, {
      method: 'POST',
      body: JSON.stringify({ active }),
    }),

  detectBrowserChrome: () => req<{ chrome: BrowserChromeDetect }>('/api/browser/detect'),

  discoverBrowserCdp: () => req<{ discovery: BrowserCdpDiscovery }>('/api/browser/discover-cdp'),

  attachProjectBrowser: (projectId: string, body: BrowserAttachInput): Promise<BrowserActionResult> =>
    postBrowserAction(`/api/projects/${projectId}/browser/attach`, body),

  setProjectBrowserDevtoolsMcp: (projectId: string, enabled: boolean): Promise<BrowserActionResult> =>
    postBrowserAction(`/api/projects/${projectId}/browser/devtools-mcp`, { enabled }),

  installBrowserChromium: () =>
    req<{ ok: boolean; chrome: BrowserChromeDetect; install?: { status: string; message: string | null } }>(
      '/api/browser/install',
      { method: 'POST', body: JSON.stringify({ confirm: true }) },
    ),

  /* ---------------- Operator patrol (Tier-0 rules + Tier-1 referee) ---------------- */

  getRoutingPolicy: () => req<RoutingPolicy>('/api/settings/routing-policy'),

  updateRoutingPolicy: (content: string, reason?: string) =>
    req<RoutingPolicy>('/api/settings/routing-policy', {
      method: 'PUT',
      body: JSON.stringify(reason === undefined ? { content } : { content, reason }),
    }),

  getPatrolSettings: () => req<{ patrol: PatrolSettings }>('/api/settings/patrol'),

  savePatrolSettings: (patrol: Partial<PatrolSettings>) =>
    req<{ patrol: PatrolSettings }>('/api/settings/patrol', {
      method: 'PUT',
      body: JSON.stringify(patrol),
    }),

  getCommanderCompactSettings: () =>
    req<CommanderContextCompactSettings>('/api/settings/commander-compact'),

  updateCommanderCompactSettings: (defaultLevel: CommanderCompactLevel) =>
    req<CommanderContextCompactSettings>('/api/settings/commander-compact', {
      method: 'PUT',
      body: JSON.stringify({ defaultLevel }),
    }),

  getPrompts: () =>
    req<{
      commanderBase: string;
      operatorBase: string;
      commanderCustom: string;
      operatorCustom: string;
      pelicanCustom: string;
    }>('/api/prompts'),

  updatePrompts: (patch: {
    commanderCustom?: string;
    operatorCustom?: string;
    pelicanCustom?: string;
  }) =>
    req<{
      commanderBase: string;
      operatorBase: string;
      commanderCustom: string;
      operatorCustom: string;
      pelicanCustom: string;
    }>('/api/prompts', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  /* ---------------- Platform skills (independently hosted) ---------------- */

  listSkills: () => req<SkillsListResponse>('/api/skills'),

  /** Enable/disable the read-only host skill directories (`~/.agents/skills`, `~/.claude/skills`). */
  updateSkillExternalSources: (patch: Partial<SkillExternalSources>) =>
    req<UpdateSkillExternalSourcesResponse>('/api/skills/sources', {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),

  /** Ask the backend to open the platform skills directory in the OS file manager. */
  openSkillsDir: () =>
    req<{ ok: boolean; skillsDir?: string; error?: string }>('/api/skills/open-dir', {
      method: 'POST',
    }),

  updateSkill: (id: string, patch: UpdateSkillPatch) =>
    req<{ skill: SkillRecord; skills: SkillRecord[] }>(`/api/skills/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  /* ---------------- Long-running Goals ---------------- */

  listProjectGoals: (projectId: string) =>
    req<{ goals: GoalSummary[]; activeGoal: GoalDetail | null }>(
      `/api/projects/${projectId}/goals`,
    ),

  getActiveProjectGoal: (projectId: string) =>
    req<{ goal: GoalDetail | null }>(`/api/projects/${projectId}/goals/active`),

  draftProjectGoal: (projectId: string, input: { prompt: string; baseBranch?: string }) =>
    req<{ draft: GoalDraft }>(`/api/projects/${projectId}/goals/draft`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  createProjectGoal: (projectId: string, input: CreateGoalInput & { autoStart?: boolean }) =>
    req<{ goal: GoalDetail }>(`/api/projects/${projectId}/goals`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  getGoalDetail: (goalId: string) =>
    req<{ goal: GoalDetail }>(`/api/goals/${encodeURIComponent(goalId)}`),

  updateGoal: (goalId: string, input: UpdateGoalInput) =>
    req<{ goal: GoalDetail }>(`/api/goals/${encodeURIComponent(goalId)}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    }),

  controlGoal: (goalId: string, input: GoalControlInput) =>
    req<{ goal: GoalDetail }>(`/api/goals/${encodeURIComponent(goalId)}/control`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  mergeGoal: (goalId: string, input?: { deleteWorktree?: boolean }) =>
    req<{ goal: GoalDetail; merge?: { commitSha?: string; targetBranch?: string } }>(
      `/api/goals/${encodeURIComponent(goalId)}/merge`,
      { method: 'POST', body: JSON.stringify(input ?? {}) },
    ),

  getGoalEvents: (goalId: string, limit?: number) =>
    req<{ events: GoalEvent[] }>(
      `/api/goals/${encodeURIComponent(goalId)}/events?limit=${limit ?? 200}`,
    ),

  getGoalLedger: (goalId: string) =>
    req<{ ledgerMd: string }>(`/api/goals/${encodeURIComponent(goalId)}/ledger`),

  getGoalEvidence: (goalId: string, evidencePath: string) =>
    req<GoalEvidenceResponse>(
      `/api/goals/${encodeURIComponent(goalId)}/evidence?path=${encodeURIComponent(evidencePath)}`,
    ),

  getGoalReport: (goalId: string) =>
    req<GoalReportResponse>(`/api/goals/${encodeURIComponent(goalId)}/report`),

  /** Upload a reference file (multipart) for a Goal and append it to its references. */
  uploadGoalReference: (
    goalId: string,
    payload: { file: File; label?: string; note?: string },
  ): Promise<{ ok: boolean; reference: GoalArtifactRef; goal: GoalDetail }> => {
    const form = new FormData();
    form.append('file', payload.file);
    if (payload.label !== undefined) form.append('label', payload.label);
    if (payload.note !== undefined) form.append('note', payload.note);
    return req<{ ok: boolean; reference: GoalArtifactRef; goal: GoalDetail }>(
      `/api/goals/${encodeURIComponent(goalId)}/references/upload`,
      { method: 'POST', body: form },
    );
  },

  getGoalPlan: (goalId: string) =>
    req<GoalPlanResponse>(`/api/goals/${encodeURIComponent(goalId)}/plan`),

  /** Full Runner conversation for a Goal, oldest generation first. */
  getGoalTranscript: (goalId: string) =>
    req<GoalTranscriptResponse>(`/api/goals/${encodeURIComponent(goalId)}/transcript`),

  /** Send a user message to the Goal's Runner (recorded as a Note first). */
  sendGoalMessage: (goalId: string, body: SendGoalMessageInput) =>
    req<SendGoalMessageResponse>(`/api/goals/${encodeURIComponent(goalId)}/messages`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
};

export function connectWs(
  onMessage: (msg: WsServerMessage) => void,
  onReconnect?: () => void,
): () => void {
  let closed = false;
  let hasConnectedOnce = false;
  let ws: WebSocket | null = null;
  let retryTimer: number | null = null;

  const connect = () => {
    if (closed) return;
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    ws = new WebSocket(`${proto}//${window.location.host}/ws`);
    ws.onopen = () => {
      if (hasConnectedOnce) {
        onReconnect?.();
      }
      hasConnectedOnce = true;
    };
    ws.onmessage = (ev) => {
      try {
        onMessage(JSON.parse(ev.data) as WsServerMessage);
      } catch {
        // ignore malformed
      }
    };
    ws.onclose = () => {
      if (!closed) {
        retryTimer = window.setTimeout(connect, 1800);
      }
    };
  };

  connect();

  return () => {
    closed = true;
    if (retryTimer !== null) window.clearTimeout(retryTimer);
    ws?.close();
  };
}
