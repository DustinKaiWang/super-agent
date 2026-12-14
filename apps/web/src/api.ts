import type {
  ApprovalDecision,
  ApprovalRecord,
  BrowserChromeDetect,
  BrowserMode,
  BrowserSession,
  DiffFile,
  HarnessConfig,
  HarnessEngine,
  HarnessMode,
  ImageAttachment,
  MergeRecord,
  NodeInfo,
  PatrolSettings,
  PermissionLevel,
  Project,
  ReasoningEffort,
  RemoteModelOption,
  Session,
  SessionEvent,
  SkillRecord,
  SkillScope,
  WsServerMessage,
} from '@super-agent/protocol';
import { t } from './i18n/index.ts';

async function req<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
    ...init,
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

/* ============================================================
   PLATFORM SKILLS (settings center request bodies)
   ============================================================ */

/** Body for `POST /api/skills`; `id` is optional (backend derives it from `name`). */
export interface CreateSkillBody {
  id?: string;
  name: string;
  description?: string;
  content: string;
  enabled?: boolean;
  scope?: SkillScope;
  projectIds?: string[];
}

/** Body for `POST /api/skills/import-dir`. */
export interface ImportSkillDirBody {
  dirPath: string;
  scope?: SkillScope;
  projectIds?: string[];
  enabled?: boolean;
}

/** Patch for `PATCH /api/skills/:id`; `rescanFiles` re-reads the source directory. */
export interface UpdateSkillPatch {
  name?: string;
  description?: string;
  content?: string;
  enabled?: boolean;
  scope?: SkillScope;
  projectIds?: string[];
  rescanFiles?: boolean;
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

/**
 * `Project` plus the main-branch protection flag. The flag is being added to the
 * backend contract in parallel; treat it as optional here so the web bundle keeps
 * compiling before the protocol package catches up. Absent means protected.
 */
export type ProjectWithProtection = Project & { protectMainBranch?: boolean };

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

  sendMessage: (sessionId: string, text: string, attachments?: ImageAttachment[], mode?: SendMode) =>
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

  updateSession: (sessionId: string, patch: { modelId?: string; permissionLevel?: PermissionLevel; reasoningEffort?: ReasoningEffort }) =>
    req<{ session: Session }>(`/api/sessions/${sessionId}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  /** Pin / unpin an Operator session so it sorts to the top of the sidebar list. */
  pinSession: (sessionId: string, pinned: boolean) =>
    req<{ session?: SessionWithPinned; ok?: boolean }>(`/api/sessions/${sessionId}`, {
      method: 'PATCH',
      body: JSON.stringify({ pinned }),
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
      customHeaders?: string;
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

  getCommanderConfig: () =>
    req<{
      harnessId: string;
      modelId: string;
      permissionLevel: PermissionLevel;
      autoMerge: boolean;
    }>('/api/commander-config'),

  updateCommanderConfig: (patch: {
    harnessId?: string;
    modelId?: string;
    permissionLevel?: PermissionLevel;
    autoMerge?: boolean;
  }) =>
    req<{
      harnessId: string;
      modelId: string;
      permissionLevel: PermissionLevel;
      autoMerge: boolean;
    }>('/api/commander-config', {
      method: 'PATCH',
      body: JSON.stringify(patch),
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

  installBrowserChromium: () =>
    req<{ ok: boolean; chrome: BrowserChromeDetect; install?: { status: string; message: string | null } }>(
      '/api/browser/install',
      { method: 'POST', body: JSON.stringify({ confirm: true }) },
    ),

  /* ---------------- Operator patrol (Tier-0 rules + Tier-1 referee) ---------------- */

  getPatrolSettings: () => req<{ patrol: PatrolSettings }>('/api/settings/patrol'),

  savePatrolSettings: (patrol: Partial<PatrolSettings>) =>
    req<{ patrol: PatrolSettings }>('/api/settings/patrol', {
      method: 'PUT',
      body: JSON.stringify(patrol),
    }),

  getPrompts: () =>
    req<{
      commanderBase: string;
      operatorBase: string;
      commanderCustom: string;
      operatorCustom: string;
    }>('/api/prompts'),

  updatePrompts: (patch: { commanderCustom?: string; operatorCustom?: string }) =>
    req<{
      commanderBase: string;
      operatorBase: string;
      commanderCustom: string;
      operatorCustom: string;
    }>('/api/prompts', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  /* ---------------- Platform skills (independently hosted) ---------------- */

  listSkills: () => req<{ skills: SkillRecord[] }>('/api/skills'),

  createSkill: (body: CreateSkillBody) =>
    req<{ skill: SkillRecord; skills: SkillRecord[] }>('/api/skills', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  importSkillDir: (body: ImportSkillDirBody) =>
    req<{ skill: SkillRecord; skills: SkillRecord[] }>('/api/skills/import-dir', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  updateSkill: (id: string, patch: UpdateSkillPatch) =>
    req<{ skill: SkillRecord; skills: SkillRecord[] }>(`/api/skills/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  deleteSkill: (id: string) =>
    req<{ ok: boolean; skills: SkillRecord[] }>(`/api/skills/${encodeURIComponent(id)}`, {
      method: 'DELETE',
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
