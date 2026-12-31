import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type CSSProperties, type DragEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import { DEFAULT_COMMANDER_COMPACT_LEVEL, GLOBAL_PROJECT_ID, isActiveGoalStatus } from '@super-agent/protocol';
import type {
  ApprovalDecision,
  ApprovalRecord,
  BrowserSession,
  CommanderCompactLevel,
  CommanderFailoverStatusEvent,
  CommanderHandoverState,
  CommanderHandoverStatusEvent,
  DiffFile,
  GoalDetail,
  GoalEvent,
  HarnessConfig,
  HarnessEngine,
  ImageAttachment,
  NodeInfo,
  OperatorWarning,
  PermissionLevel,
  Project,
  ReasoningEffort,
  RoleRouteConfig,
  RoutingPolicy,
  Session,
  SessionEvent,
  SessionStatus,
  SkillRecord,
} from '@super-agent/protocol';
import {
  api,
  connectWs,
  formatFileBytes,
  MAX_UPLOAD_FILE_BYTES,
  type FileAttachment,
  type GoalReportResponse,
  type GoalSummary,
  type GoalTranscriptResponse,
  type OperatorPoolSnapshot,
  type GoalTranscriptSession,
  type ProjectBrowserResponse,
  type ProjectWithProtection,
  type QueuedMessageItem,
  type SendMode,
  type SessionWithPinned,
  type UpdateSkillPatch,
} from './api.ts';
import { BrandLogo } from './components/BrandLogo.tsx';
import { BrowserCapsule } from './components/BrowserCapsule.tsx';
import { GlobalChatEntry } from './components/GlobalChatEntry.tsx';
import { ChipSelect } from './components/ChipSelect.tsx';
import { CommanderEngineSwitcher } from './components/CommanderEngineSwitcher.tsx';
import { ChatTimeline } from './components/ChatTimeline.tsx';
import { ChatTimelineErrorBoundary } from './components/ChatTimelineErrorBoundary.tsx';
import {
  appendGoalEventBounded,
  appendSessionEventBounded,
  appendStreamChunkBounded,
  deleteSessionsFromRecord,
  flushPendingDeltas,
  getNextAfterSeq,
  MAX_CACHED_SESSIONS,
  MAX_GOAL_EVENTS_IN_MEMORY,
  MAX_STREAM_CHARS,
  mergeIncrementalSessionEvents,
  mergeSessionEvents,
  selectEvictedSessionIds,
  touchSessionAccess,
} from './lib/session-events.ts';
import { DiffPanel } from './components/DiffPanel.tsx';
import { ImageLightbox } from './components/ImageLightbox.tsx';
import { NewOperatorModal } from './components/NewOperatorModal.tsx';
import { ProjectModelsModal } from './components/ProjectModelsModal.tsx';
import { OperatorDetailModal } from './components/OperatorDetailModal.tsx';
import { WorkspaceTopologyBadge } from './components/WorkspaceTopologyBadge.tsx';
import { GoalChatHeader } from './components/goal/GoalChatHeader.tsx';
import { GoalFloatingCard } from './components/goal/GoalFloatingCard.tsx';
import { GoalHistoryModal } from './components/goal/GoalHistoryModal.tsx';
import { GoalReportModal } from './components/goal/GoalReportModal.tsx';
import { GoalRunnerModal } from './components/goal/GoalRunnerModal.tsx';
import { GoalPlanModal } from './components/goal/GoalPlanModal.tsx';
import {
  goalChatComposerHint,
  goalHistoryGoals,
  isGoalChatResumable,
  selectVisibleGoals,
  summarizeFloatingGoals,
  type GoalControlAction,
  type GoalControlParams,
} from './components/goal/goal-helpers.ts';
import type { FeishuChannelStatusView } from './components/ChannelsView.tsx';
import { SessionUsageProvider } from './components/ContextBar.tsx';
import { SettingsView } from './components/SettingsView.tsx';
import { UsageView } from './components/UsageView.tsx';
import { PelicanMascot, PerchedPelicanMascot, type PelicanMascotState } from './components/PelicanMascot.tsx';
import { IconMore, IconPaperclip, IconPlus, IconSettings, IconShield } from './components/icons.tsx';
import { SlashSkillMenu } from './components/SlashSkillMenu.tsx';
import { platform } from './platform.ts';
import { t, toggleLang, useLang } from './i18n/index.ts';
import { engineDisplayName } from './lib/engine-label.ts';
import {
  commanderCompactLevelFromSelect,
  commanderCompactSelectOptions,
  commanderCompactSelectValue,
  supportsCommanderCompactOverride,
} from './lib/commander-compact.ts';
import { formatDuration } from './lib/duration.ts';
import { resolvePreviewImageSrc, type ImagePreviewItem } from './lib/image-preview.ts';
import { sortOperators } from './lib/operator-sort.ts';
import { extractFolderName } from './lib/path-name.ts';
import {
  resolveFallbackVisibleProjectId,
  splitProjectsByVisibility,
} from './lib/project-visibility.ts';
import {
  countProjectOperatorModels,
  getUsableProjectOperatorModels,
} from './lib/operator-pool.ts';
import {
  applySlashSkillSelection,
  detectSlashSkillQuery,
  expandSlashSkillForSend,
  filterSlashSkills,
  type SlashSkillItem,
} from './lib/skill-slash.ts';
import {
  addComposerDraftFile,
  addComposerDraftImage,
  clearComposerDraft,
  commanderDraftKey,
  migratePendingComposerDraft,
  operatorDraftKey,
  readComposerDraft,
  removeComposerDraftFile,
  removeComposerDraftImage,
  setComposerDraftText,
  settleComposerDraftFile,
  settleComposerDraftImage,
  writeComposerDraft,
  type ComposerDraftMap,
  type ComposerPendingFile,
} from './lib/composer-drafts.ts';
import {
  isDuplicateQuickEntryHandoff,
  planQuickEntryHandoff,
  type QuickEntryHandoffMark,
} from './lib/quick-entry-handoff.ts';

type ActiveView = 'commander' | 'operator' | 'settings' | 'usage';

function harnessAvailabilityBadge(h: HarnessConfig) {
  if (h.availability === 'unavailable') {
    const reason = h.unavailableReason ? t(h.unavailableReason) : t('无可用在线节点');
    return <span className="badge danger" title={reason}>{t('不可用：{reason}', { reason })}</span>;
  }
  return null;
}

/** Fixed Operators page size (sidebar pagination). */
const OPERATOR_PAGE_SIZE_DEFAULT = 8;
/** Fallback row height (px) used before a real row can be measured. */
const OPERATOR_ROW_HEIGHT_FALLBACK = 48;
const OPERATOR_ROW_GAP = 2;

/** Sidebar resize bounds + default + persistence key. */
const SIDEBAR_WIDTH_DEFAULT = 276;
const SIDEBAR_WIDTH_MIN = 240;
const SIDEBAR_WIDTH_MAX = 420;
const SIDEBAR_WIDTH_STORAGE_KEY = 'sa_sidebar_width';

/** Stable empties so the Goal HUD memos never re-create arrays per render. */
const EMPTY_GOAL_EVENTS: GoalEvent[] = [];
const EMPTY_GOAL_OPERATORS: SessionWithPinned[] = [];
const EMPTY_SESSION_EVENTS: SessionEvent[] = [];
const EMPTY_GOAL_TRANSCRIPT_SESSIONS: GoalTranscriptSession[] = [];
const EMPTY_QUEUE: QueuedMessageItem[] = [];

/** A handed-over quick-entry send is dropped (text kept as a draft) after this long. */
const QUICK_ENTRY_HANDOFF_SEND_TIMEOUT_MS = 15_000;

/** Compact 2-letter micro-badge for an engine adapter (CC / PI / CX / AG / …). */
function harnessBadgeState(adapterId: string): { text: string; cls: string } {
  const a = (adapterId || '').toLowerCase();
  if (a.includes('claude')) return { text: 'CC', cls: 'claude' };
  if (a.includes('pi')) return { text: 'PI', cls: 'pi' };
  if (a.includes('codex')) return { text: 'CX', cls: 'codex' };
  if (a.includes('antigravity')) return { text: 'AG', cls: 'antigravity' };
  if (a.includes('grok')) return { text: 'GB', cls: 'grok-build' };
  const letters = (adapterId || '').replace(/[^a-zA-Z]/g, '');
  return { text: (letters.slice(0, 2) || '??').toUpperCase(), cls: 'unknown' };
}

/** Short node label for the compact metadata row; full name stays in tooltip. */
function compactNodeName(nodeName: string): string {
  const s = (nodeName || '').trim();
  if (!s) return '';
  const parts = s.split(/[-_.\s]+/).filter(Boolean);
  if (parts.length >= 3) return parts[0];
  return s;
}

/** Strip provider/effort/date noise: `claude-opus-5-5-medium` → `opus-5.5`. */
function shortModelName(modelId: string): string {
  let s = (modelId || '').trim();
  if (!s) return '';
  s = s.replace(/^[^/]+\//, '');
  s = s.replace(/^claude[-_]/i, '');
  s = s.replace(/[-_]\d{4}-\d{2}-\d{2}$/i, '').replace(/[-_]\d{8}$/i, '');
  s = s.replace(/(?:[-_](?:medium|high|low|max|xhigh|minimal|thinking))+$/i, '');
  s = s.replace(/^([a-z]+)-(\d+)-(\d+)$/i, '$1-$2.$3');
  s = s.replace(/^(\d+)-(\d+)(?=$|-)/, '$1.$2');
  return s;
}

/** Compact relative timestamp for the Operator row (`2m`, `3h`, `4d`). */
function formatRelativeTime(iso: string | null | undefined): string {
  const ms = Date.parse(iso || '');
  if (!Number.isFinite(ms)) return '';
  const diff = Math.max(0, Date.now() - ms);
  if (diff < 60_000) return 'now';
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  return `${Math.floor(days / 7)}w`;
}

/* ============================================================
   COMMANDER RESILIENCE (handover / sticky failover) helpers
   ============================================================ */

const HANDOVER_STATES: ReadonlySet<string> = new Set([
  'running',
  'ready',
  'degraded',
  'failed',
  'completed',
  'idle',
]);

/** Minimal JSON request helper for the resilience endpoints not yet in `api.ts`. */
async function requestApiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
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
          : t('请求失败 ({status})', { status: res.status });
    throw new Error(errMsg);
  }
  return data as T;
}

/** Accept both flat and `event` / `status` wrapped handover status payloads. */
function normalizeHandoverStatus(
  raw: unknown,
  fallbackSessionId?: string,
): CommanderHandoverStatusEvent | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const sessionId =
    typeof r.sessionId === 'string' && r.sessionId
      ? r.sessionId
      : fallbackSessionId ?? '';
  if (!sessionId) return null;
  const state = typeof r.state === 'string' ? r.state : '';
  if (!HANDOVER_STATES.has(state)) return null;
  const startedAt =
    typeof r.startedAt === 'string' && r.startedAt ? r.startedAt : new Date().toISOString();
  const durationMs =
    typeof r.durationMs === 'number' && Number.isFinite(r.durationMs) ? r.durationMs : undefined;
  return {
    sessionId,
    projectId: typeof r.projectId === 'string' ? r.projectId : '',
    state: state as CommanderHandoverState,
    fromHarnessId: typeof r.fromHarnessId === 'string' ? r.fromHarnessId : '',
    toHarnessId: typeof r.toHarnessId === 'string' ? r.toHarnessId : '',
    reason: r.reason === 'failover' ? 'failover' : 'manual_switch',
    startedAt,
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(typeof r.usedFallback === 'boolean' ? { usedFallback: r.usedFallback } : {}),
    ...(typeof r.degraded === 'boolean' ? { degraded: r.degraded } : {}),
    ...(typeof r.error === 'string' ? { error: r.error } : {}),
  };
}

/** Accept both flat and `event` / `status` wrapped failover status payloads. */
function normalizeFailoverStatus(
  raw: unknown,
  fallbackSessionId?: string,
): CommanderFailoverStatusEvent | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const sessionId =
    typeof r.sessionId === 'string' && r.sessionId
      ? r.sessionId
      : fallbackSessionId ?? '';
  if (!sessionId || typeof r.stickyActive !== 'boolean') return null;
  return {
    sessionId,
    projectId: typeof r.projectId === 'string' ? r.projectId : '',
    stickyActive: r.stickyActive,
    ...(typeof r.primaryHarnessId === 'string' ? { primaryHarnessId: r.primaryHarnessId } : {}),
    ...(typeof r.activeHarnessId === 'string' ? { activeHarnessId: r.activeHarnessId } : {}),
    primaryRecovered: r.primaryRecovered === true,
    ...(typeof r.lastFailoverReason === 'string' ? { lastFailoverReason: r.lastFailoverReason } : {}),
    updatedAt:
      typeof r.updatedAt === 'string' && r.updatedAt ? r.updatedAt : new Date().toISOString(),
  };
}

/** Readable node name, falling back to the raw node id. */
function resolveNodeDisplayName(nodes: NodeInfo[], nodeId: string | null | undefined): string {
  const id = nodeId ?? '';
  if (!id) return '';
  return nodes.find((n) => n.id === id)?.name || id;
}

/** Readable harness label (engine name, never a `· SDK` / `· CLI` suffix). */
function resolveHarnessDisplayLabel(
  engines: HarnessEngine[],
  harnessById: Map<string, HarnessConfig>,
  harnessId: string | null | undefined,
): string {
  const id = harnessId ?? '';
  if (!id) return '';
  const harness = harnessById.get(id);
  if (!harness) return id;
  return engineDisplayName(engines, harness.adapterId, harness.name || harness.adapterId || id);
}

const WELCOME_SUBTITLE =
  '多节点多引擎 AI 编程调度平台：总控拆单路由，多代理隔离分支并行开发，支持代码审查与自动合并。';

/** Strip trailing path separators for display (never mutates the underlying data). */
function cleanDisplayPath(value: string | null | undefined): string {
  return (value ?? '').replace(/[\\/]+$/, '').trim();
}

/**
 * 8-color high-luminance pastel palette ("soft frosted light") for the persistent
 * project list. Hues jump ≥120° so adjacent slots never collide. Slots are assigned
 * by sidebar order (index % 8), guaranteeing the first 8 projects stay 100% distinct.
 */
const PROJECT_TINTS: Array<{ hex: string; rgb: string }> = [
  { hex: '#93C5FD', rgb: '147, 197, 253' }, // 冰川蓝 Ice Sky
  { hex: '#FDBA74', rgb: '253, 186, 116' }, // 香槟杏 Warm Apricot
  { hex: '#6EE7B7', rgb: '110, 231, 183' }, // 薄荷玉 Mint Jade
  { hex: '#FDA4AF', rgb: '253, 164, 175' }, // 樱花粉 Blossom Rose
  { hex: '#C4B5FD', rgb: '196, 181, 253' }, // 薰衣草紫 Soft Lavender
  { hex: '#FEF08A', rgb: '254, 240, 138' }, // 奶油黄 Soft Butter
  { hex: '#67E8F9', rgb: '103, 232, 249' }, // 松石青 Aqua Mist
  { hex: '#F9A8D4', rgb: '249, 168, 212' }, // 柔玫粉 Rose Petal
];

function toGoalSummary(goal: GoalDetail): GoalSummary {
  return {
    id: goal.id,
    projectId: goal.projectId,
    title: goal.title,
    status: goal.status,
    objective: goal.objective,
    baseBranch: goal.baseBranch,
    integrationBranch: goal.integrationBranch,
    pauseReason: goal.pauseReason,
    createdAt: goal.createdAt,
    updatedAt: goal.updatedAt,
    completedAt: goal.completedAt,
  };
}

/** Insert or update a Goal row in the floating-card list (new drafts included). */
function upsertGoalSummary(
  prev: GoalSummary[],
  goal: GoalDetail,
  activeProjectId: string,
): GoalSummary[] {
  if (prev.some((g) => g.id === goal.id)) {
    const next = toGoalSummary(goal);
    return prev.map((g) => (g.id === goal.id ? { ...g, ...next } : g));
  }
  if (goal.projectId !== activeProjectId) return prev;
  return [toGoalSummary(goal), ...prev];
}

function BrandEmptyState({ subtitle, children }: { subtitle: string; children?: ReactNode }) {
  return (
    <div className="brand-empty">
      <BrandLogo size={48} className="brand-empty-logo" title="Super Agent" />
      <p className="brand-empty-sub">{subtitle}</p>
      {children}
    </div>
  );
}

/**
 * Non-blocking handover progress strip above the composer. Reuses the subtle
 * breathing dot + tabular-nums timer style; input and send queue stay enabled.
 */
function HandoverProgressBar({ startedAt }: { startedAt: string }) {
  useLang();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [startedAt]);

  const startMs = Date.parse(startedAt);
  const hasStart = Number.isFinite(startMs);
  const elapsedSec = hasStart ? Math.max(0, Math.floor((now - startMs) / 1000)) : 0;

  return (
    <div className="handover-status-bar" role="status" aria-live="polite">
      <span className="thinking-dot" aria-hidden="true" />
      <span className="handover-status-label">{t('交接上下文中')}</span>
      {hasStart && (
        <>
          <span className="handover-status-sep" aria-hidden="true">·</span>
          <span className="handover-status-time">{formatDuration(elapsedSec)}</span>
        </>
      )}
    </div>
  );
}

/**
 * Pelican-branded welcome shown on the empty global-chat conversation (and while
 * its Commander is still loading): badge, title, and a one-line explanation.
 */
function GlobalChatWelcome() {
  useLang();
  return (
    <div className="chat-empty-hero global-chat-hero">
      <PelicanMascot size={60} className="chat-empty-logo" />
      <h2 className="chat-empty-title">{t('鹈鹕助理')}</h2>
    </div>
  );
}

function DirectoryBrowser({
  initialDir,
  onPick,
  onClose,
}: {
  initialDir?: string;
  onPick: (path: string) => void;
  onClose: () => void;
}) {
  useLang();
  const [currentPath, setCurrentPath] = useState('');
  const [parentPath, setParentPath] = useState<string | null>(null);
  const [entries, setEntries] = useState<Array<{ name: string; path: string; isGit: boolean }>>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const browse = useCallback(async (dirPath?: string) => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.browseDirectory(dirPath);
      setCurrentPath(res.currentPath);
      setParentPath(res.parentPath);
      setEntries(res.entries);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void browse(initialDir);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="dir-browser">
      <div className="dir-browser-bar">
        <button
          type="button"
          className="icon-btn"
          title={t('返回上级')}
          disabled={!parentPath || loading}
          onClick={() => parentPath && void browse(parentPath)}
        >
          ↑
        </button>
        <button
          type="button"
          className="icon-btn"
          title={t('盘符 / 根目录')}
          disabled={loading}
          onClick={() => void browse('')}
        >
          ⌂
        </button>
        <span className="mono dir-browser-path" title={currentPath}>
          {currentPath || '...'}
        </span>
      </div>
      <div className="dir-browser-list">
        {loading ? (
          <div className="empty-note dir-browser-note">{t('加载中...')}</div>
        ) : error ? (
          <div className="empty-note dir-browser-note">{error}</div>
        ) : entries.length === 0 ? (
          <div className="empty-note dir-browser-note">{t('没有子目录')}</div>
        ) : (
          entries.map((entry) => (
            <button
              key={entry.path}
              type="button"
              className="dir-browser-entry"
              title={entry.path}
              onClick={() => void browse(entry.path)}
            >
              <span className="dir-browser-icon">{entry.isGit ? '◆' : '▸'}</span>
              <span className="dir-browser-name">{entry.name}</span>
              {entry.isGit && <span className="dir-git-badge">git</span>}
            </button>
          ))
        )}
      </div>
      <div className="dir-browser-foot">
        <button type="button" className="btn btn-sm" onClick={onClose}>
          {t('取消')}
        </button>
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={!currentPath || loading}
          onClick={() => currentPath && onPick(currentPath)}
        >
          {t('使用此目录')}
        </button>
      </div>
    </div>
  );
}

export function App() {
  const lang = useLang();
  const [appEnv, setAppEnv] = useState<'dev' | 'prod'>(() => (import.meta.env.DEV ? 'dev' : 'prod'));
  const [serverPort, setServerPort] = useState<number>(import.meta.env.DEV ? 4311 : 4310);
  const [projects, setProjects] = useState<Project[]>([]);
  // Built-in global-chat workspace (`__global__`); kept apart from normal projects.
  const [globalProject, setGlobalProject] = useState<ProjectWithProtection | null>(null);
  const [globalCommanderStatus, setGlobalCommanderStatus] = useState<Session['status'] | null>(null);
  const [activeProjectId, setActiveProjectId] = useState<string>('');
  const [addProjectOpen, setAddProjectOpen] = useState(false);
  const [newOperatorOpen, setNewOperatorOpen] = useState(false);
  const [newProjName, setNewProjName] = useState('');
  const [newProjPath, setNewProjPath] = useState('');
  // Once the user hand-edits the name, re-picking a folder must not overwrite it.
  const [newProjNameTouched, setNewProjNameTouched] = useState(false);
  const [createBrowserOpen, setCreateBrowserOpen] = useState(false);
  const [creatingProject, setCreatingProject] = useState(false);
  const pickedPath = newProjPath.trim();

  const [editProjectId, setEditProjectId] = useState<string | null>(null);
  const [editProjName, setEditProjName] = useState('');
  const [editProjPath, setEditProjPath] = useState('');
  const [editProjPinned, setEditProjPinned] = useState(false);
  const [editBrowserOpen, setEditBrowserOpen] = useState(false);
  const [editProjSaving, setEditProjSaving] = useState(false);
  const [editProjSaved, setEditProjSaved] = useState(false);
  const [editProjNameError, setEditProjNameError] = useState('');
  const [editProjPathError, setEditProjPathError] = useState('');
  const [editProjFooterError, setEditProjFooterError] = useState('');

  // Resizable sidebar width (240–420px, default 276), persisted to localStorage.
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    try {
      const raw = localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY);
      const n = raw ? Number(raw) : NaN;
      if (Number.isFinite(n)) return Math.min(SIDEBAR_WIDTH_MAX, Math.max(SIDEBAR_WIDTH_MIN, n));
    } catch {
      /* storage unavailable */
    }
    return SIDEBAR_WIDTH_DEFAULT;
  });
  const [sidebarResizing, setSidebarResizing] = useState(false);

  const [nodes, setNodes] = useState<NodeInfo[]>([]);
  const [engines, setEngines] = useState<HarnessEngine[]>([]);
  const [globalHarnesses, setGlobalHarnesses] = useState<HarnessConfig[]>([]);
  const [projectHarnesses, setProjectHarnesses] = useState<HarnessConfig[]>([]);

  // Platform-hosted skills; synced on mount and via the `skills.updated` WS broadcast.
  const [skills, setSkills] = useState<SkillRecord[]>([]);
  /** Platform skills directory (empty = unknown until `GET /api/skills` reports it). */
  const [skillsDir, setSkillsDir] = useState('');
  const [feishuChannel, setFeishuChannel] = useState<FeishuChannelStatusView | null>(null);
  // Global routing policy; kept fresh via `settings.routingPolicy.updated` WS broadcasts.
  const [routingPolicy, setRoutingPolicy] = useState<RoutingPolicy | null>(null);

  const [commander, setCommander] = useState<Session | null>(null);
  const [commanderDefaultModelId, setCommanderDefaultModelId] = useState('');
  const [commanderDefaultHarnessId, setCommanderDefaultHarnessId] = useState('');
  // 全局 Commander 默认路由的凭据（顶栏切换器据此标记「默认」）。
  const [commanderDefaultCredentialId, setCommanderDefaultCredentialId] = useState<string | null>(null);
  // 全局 Commander 可选路由池（顶栏切换器严格按此池展示）。
  const [commanderAllowedRoutes, setCommanderAllowedRoutes] = useState<RoleRouteConfig[]>([]);
  // 服务端驱动的 Operator 可派发模型池（`GET /api/operator-pool`），由 WS
  // `operator_pool.updated` 广播实时刷新（Commander MCP 的改动会同步到这里）。
  const [operatorPool, setOperatorPool] = useState<OperatorPoolSnapshot | null>(null);
  // 顶栏切换 Commander 引擎期间的忙锁，避免重复提交。
  const [switchingCommanderEngine, setSwitchingCommanderEngine] = useState(false);
  const [commanderCompactDefault, setCommanderCompactDefault] = useState<CommanderCompactLevel>(
    DEFAULT_COMMANDER_COMPACT_LEVEL,
  );
  const [commanderSessions, setCommanderSessions] = useState<Session[]>([]);
  const [selectedCommanderId, setSelectedCommanderId] = useState<string | null>(null);
  const [resettingContext, setResettingContext] = useState(false);
  const [compactingSessionId, setCompactingSessionId] = useState<string | null>(null);
  const [operators, setOperators] = useState<SessionWithPinned[]>([]);
  const [mainDiff, setMainDiff] = useState<DiffFile[]>([]);
  const [approvals, setApprovals] = useState<ApprovalRecord[]>([]);
  // Hosted-browser (Chrome capsule) state, keyed per project: snapshots arrive via
  // silent REST sync and the WS `browser.session` broadcast.
  const [browserByProject, setBrowserByProject] = useState<Record<string, BrowserSession>>({});
  const [browserInstallByProject, setBrowserInstallByProject] = useState<Record<string, ProjectBrowserResponse['install']>>({});

  const [view, setView] = useState<ActiveView>('commander');
  const [settingsInitialTab, setSettingsInitialTab] = useState<string | undefined>(undefined);
  const [settingsReturnView, setSettingsReturnView] = useState<ActiveView>('commander');
  const [lastChatView, setLastChatView] = useState<'commander' | 'operator'>('commander');
  // Long-running Goal state: the project's Goal list, the Goal shown in the
  // floating card, and its detail. Timeline events stay synced for live updates.
  const [projectGoals, setProjectGoals] = useState<GoalSummary[]>([]);
  const [goalHistoryOpen, setGoalHistoryOpen] = useState(false);
  const [selectedGoalId, setSelectedGoalId] = useState<string | null>(null);
  const [selectedGoalDetail, setSelectedGoalDetail] = useState<GoalDetail | null>(null);
  const [loadingGoalDetail, setLoadingGoalDetail] = useState(false);
  const [reportGoalId, setReportGoalId] = useState<string | null>(null);
  // Goal Runner execution modal target (live Runner stream + Goal transitions).
  const [runnerModalGoalId, setRunnerModalGoalId] = useState<string | null>(null);
  // First-class Goal conversation view: while set, the chat area renders the
  // Goal's stitched Runner transcript and the composer sends Goal messages.
  const [activeGoalChatId, setActiveGoalChatId] = useState<string | null>(null);
  const [goalTranscript, setGoalTranscript] = useState<GoalTranscriptResponse | null>(null);
  const [goalChatBusy, setGoalChatBusy] = useState(false);
  const [switchingGoalRunnerEngine, setSwitchingGoalRunnerEngine] = useState(false);
  const activeGoalChatIdRef = useRef<string | null>(null);
  const goalTranscriptRequestRef = useRef(0);
  const goalTranscriptRefreshTimerRef = useRef<number | null>(null);
  const goalQueueSessionIdRef = useRef<string | null>(null);
  const [reportData, setReportData] = useState<GoalReportResponse | null>(null);
  const [reportLoading, setReportLoading] = useState(false);
  const [reportError, setReportError] = useState<string | null>(null);
  const [planGoalId, setPlanGoalId] = useState<string | null>(null);
  const [planMarkdown, setPlanMarkdown] = useState<string | null>(null);
  const [planPath, setPlanPath] = useState<string | null>(null);
  const [planLoading, setPlanLoading] = useState(false);
  const [goalEventsByGoal, setGoalEventsByGoal] = useState<Record<string, GoalEvent[]>>({});
  const [selectedOperatorId, setSelectedOperatorId] = useState<string | null>(null);
  const [operatorPage, setOperatorPage] = useState(1);
  // Page size adapts to the sidebar height so the list fills the available space.
  const [operatorPageSize, setOperatorPageSize] = useState(OPERATOR_PAGE_SIZE_DEFAULT);
  const operatorPageSizeRef = useRef(OPERATOR_PAGE_SIZE_DEFAULT);
  const operatorListRef = useRef<HTMLDivElement | null>(null);
  const [cleaningOps, setCleaningOps] = useState(false);
  // Centered "Operator 详情与管理" modal: holds the target Operator id so the
  // modal auto-closes when the session disappears from the list (delete /
  // cleanup / project switch). Renaming, pinning and deleting live in the modal.
  const [operatorDetailId, setOperatorDetailId] = useState<string | null>(null);

  // Sidebar warning radar: active patrol anomalies keyed by session id. Fed by
  // the `operator.warning` / `operator.warning.cleared` WS broadcasts; entries
  // are dropped as soon as a session leaves the `running` status.
  const [warningsBySession, setWarningsBySession] = useState<Record<string, OperatorWarning>>({});
  // Commander resilience state keyed by session id (WS pushes + failover-status seed).
  const [handoverBySession, setHandoverBySession] = useState<Record<string, CommanderHandoverStatusEvent>>({});
  const [failoverBySession, setFailoverBySession] = useState<Record<string, CommanderFailoverStatusEvent>>({});
  const [switchingBackSessionId, setSwitchingBackSessionId] = useState<string | null>(null);
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [taskCapsOpen, setTaskCapsOpen] = useState(false);

  const [eventsBySession, setEventsBySession] = useState<Record<string, SessionEvent[]>>({});
  const [streamBySession, setStreamBySession] = useState<Record<string, string>>({});
  const [queueBySession, setQueueBySession] = useState<Record<string, QueuedMessageItem[]>>({});
  const eventsBySessionRef = useRef<Record<string, SessionEvent[]>>({});
  const sessionAccessOrderRef = useRef<string[]>([]);
  const pendingDeltasRef = useRef<Map<string, string>>(new Map());
  const deltaFlushTimerRef = useRef<number | null>(null);
  const selectedOperatorIdRef = useRef<string | null>(null);
  const runnerModalSessionIdRef = useRef<string | null>(null);
  // Text + attachments are partitioned by target draft key so switching projects
  // or sessions never carries a draft into another conversation.
  const [composerDrafts, setComposerDrafts] = useState<ComposerDraftMap>({});
  const [composerCursor, setComposerCursor] = useState(0);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [slashActiveIndex, setSlashActiveIndex] = useState(0);
  const [composerFocused, setComposerFocused] = useState(false);
  const [composerLightbox, setComposerLightbox] = useState<{ images: ImagePreviewItem[]; index: number } | null>(null);
  const [composerDragOver, setComposerDragOver] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const chatScrollRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  const prevSessionIdRef = useRef<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const composerInputRef = useRef<HTMLTextAreaElement | null>(null);
  const pendingComposerFocusRef = useRef(false);
  // Quick-entry handoff (desktop:open-pelican): dedupe bookmark + the text that
  // still has to be sent once the Pelican conversation and its draft bucket
  // settle. The pending send is state (not a ref) so the flush effect always
  // gets a render to react to, even when the view was already on Pelican.
  const quickEntryHandoffMarkRef = useRef<QuickEntryHandoffMark | null>(null);
  const [pendingQuickEntrySend, setPendingQuickEntrySend] = useState<
    { text: string; at: number } | null
  >(null);
  const activeDraftKeyRef = useRef('');
  const composerDraftsRef = useRef<ComposerDraftMap>({});
  const toastTimerRef = useRef<number | null>(null);
  const activeProjectIdRef = useRef<string>('');
  const globalProjectRef = useRef<ProjectWithProtection | null>(null);
  const commanderRef = useRef<Session | null>(null);
  const selectedCommanderIdRef = useRef<string | null>(null);
  const activeSessionIdRef = useRef<string | null>(null);
  const editProjectIdRef = useRef<string | null>(null);
  const editCloseHandlerRef = useRef<() => void>(() => {});
  const editProjSavesRef = useRef(0);
  const editNameSaveInFlightRef = useRef(false);
  const editPathSaveInFlightRef = useRef(false);
  const editNameRetryRef = useRef<string | null>(null);
  const editPathRetryRef = useRef<string | null>(null);
  const editPinSaveSeqRef = useRef(0);

  const [showJumpBottom, setShowJumpBottom] = useState(false);

  const handleChatScroll = useCallback(() => {
    const el = chatScrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickToBottomRef.current = distance <= 80;
    setShowJumpBottom(distance > 320);
  }, []);

  const scrollChatToBottom = useCallback(() => {
    const el = chatScrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, []);

  /** User-initiated jump (floating button): smooth scroll and re-pin to bottom. */
  const jumpChatToBottom = useCallback(() => {
    const el = chatScrollRef.current;
    if (!el) return;
    stickToBottomRef.current = true;
    setShowJumpBottom(false);
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  }, []);

  // Attaching a fresh scroll element (initial mount / remount after switching views):
  // jump straight to the bottom without any smooth animation.
  const attachChatScroll = useCallback((el: HTMLDivElement | null) => {
    chatScrollRef.current = el;
    if (el) {
      stickToBottomRef.current = true;
      el.scrollTop = el.scrollHeight;
    }
  }, []);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 2200);
  }, []);

  // While the settings overlay is open, the workspace behind it keeps rendering
  // the last chat view; the active session must resolve through that view.
  const isSettingsOpen = view === 'settings';
  const isUsageOpen = view === 'usage';
  const workspaceView: 'commander' | 'operator' =
    view === 'commander' || view === 'operator' ? view : lastChatView;
  const isChatView = view !== 'usage';

  const activeSession = useMemo(() => {
    if (workspaceView === 'commander') return commander;
    if (workspaceView === 'operator') {
      return operators.find((o) => o.id === selectedOperatorId) ?? operators[0] ?? null;
    }
    return null;
  }, [workspaceView, commander, operators, selectedOperatorId]);

  const activeDraftKey = useMemo(() => {
    // Goal Chat keeps its own draft bucket, isolated from the Commander's.
    if (activeGoalChatId) return `goal:${activeGoalChatId}`;
    if (!activeProjectId) return '';
    if (workspaceView === 'operator') {
      return activeSession?.role === 'operator' ? operatorDraftKey(activeSession.id) : '';
    }
    const commanderSession =
      activeSession?.role === 'commander' && activeSession.projectId === activeProjectId
        ? activeSession
        : null;
    return commanderDraftKey(activeProjectId, commanderSession?.id);
  }, [activeProjectId, workspaceView, activeSession, activeGoalChatId]);

  const activeDraft = readComposerDraft(composerDrafts, activeDraftKey);
  const composerText = activeDraft.text;
  const pendingImages = activeDraft.images;
  const pendingFiles = activeDraft.files;
  activeDraftKeyRef.current = activeDraftKey;
  composerDraftsRef.current = composerDrafts;

  // A temporary project-level key is used while a project's Commander session
  // is still loading (and by quick-entry handoff); promote it once the session
  // resolves, then discard transient composer popovers and reset the textarea.
  useLayoutEffect(() => {
    if (!activeDraftKey) return;
    let nextText = activeDraft.text;
    if (workspaceView === 'commander' && !activeGoalChatId) {
      const projectKey = commanderDraftKey(activeProjectId);
      if (projectKey !== activeDraftKey && projectKey in composerDraftsRef.current) {
        nextText = composerDraftsRef.current[projectKey]?.text || nextText;
        setComposerDrafts((prev) => migratePendingComposerDraft(prev, projectKey, activeDraftKey));
      }
    }
    setSlashDismissed(true);
    setSlashActiveIndex(0);
    setComposerCursor(nextText.length);
    setComposerLightbox(null);
    setComposerDragOver(false);
    const el = composerInputRef.current;
    if (el) el.style.height = 'auto';
  }, [activeDraftKey, activeProjectId, workspaceView, activeGoalChatId]);

  // Release any preview URLs still held by inactive project/session drafts and
  // clear pending timers/buffers when the whole page unloads.
  useEffect(() => {
    return () => {
      if (deltaFlushTimerRef.current !== null) {
        window.clearTimeout(deltaFlushTimerRef.current);
        deltaFlushTimerRef.current = null;
      }
      if (goalTranscriptRefreshTimerRef.current !== null) {
        window.clearTimeout(goalTranscriptRefreshTimerRef.current);
        goalTranscriptRefreshTimerRef.current = null;
      }
      pendingDeltasRef.current.clear();
      for (const draft of Object.values(composerDraftsRef.current)) {
        for (const image of draft.images) URL.revokeObjectURL(image.previewUrl);
      }
    };
  }, []);

  const slashProjectId = activeProjectId === GLOBAL_PROJECT_ID ? null : activeProjectId;
  const slashMatch = useMemo(
    () => detectSlashSkillQuery(composerText, composerCursor),
    [composerText, composerCursor],
  );
  const slashCandidates = useMemo(
    () => (slashMatch ? filterSlashSkills(skills, slashMatch.query, slashProjectId) : []),
    [slashMatch, skills, slashProjectId],
  );
  const slashMenuOpen = Boolean(slashMatch && !slashDismissed);

  const slashDraftKeyRef = useRef(activeDraftKey);
  useEffect(() => {
    if (slashDraftKeyRef.current !== activeDraftKey) {
      slashDraftKeyRef.current = activeDraftKey;
      return;
    }
    setSlashDismissed(false);
  }, [activeDraftKey, composerText]);

  useEffect(() => {
    setSlashActiveIndex(0);
  }, [slashCandidates]);

  const syncComposerCursor = useCallback((el: HTMLTextAreaElement) => {
    setComposerCursor(el.selectionStart ?? el.value.length);
  }, []);

  const selectSlashSkill = useCallback(
    (skill: SlashSkillItem) => {
      if (!slashMatch) return;
      const { nextText, nextCursor } = applySlashSkillSelection(composerText, slashMatch, skill);
      setComposerDrafts((prev) => setComposerDraftText(prev, activeDraftKey, nextText));
      setComposerCursor(nextCursor);
      requestAnimationFrame(() => {
        const el = composerInputRef.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(nextCursor, nextCursor);
      });
    },
    [activeDraftKey, composerText, slashMatch],
  );

  useEffect(() => {
    document.title = appEnv === 'dev' ? `[DEV :${serverPort}] Super Agent` : 'Super Agent';
  }, [appEnv, serverPort]);

  // Mirror the active web theme onto the native window title bar / controls.
  // Reads `html[data-theme]` on mount and follows any later theme switch.
  useEffect(() => {
    if (!platform.isDesktop) return;
    const root = document.documentElement;
    const sync = () => {
      const theme = root.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
      platform.setTheme(theme);
    };
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(root, { attributes: true, attributeFilter: ['data-theme'] });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    void api
      .bootstrap()
      .then((res) => {
        if (res.env) setAppEnv(res.env);
        if (res.port) setServerPort(res.port);
        setProjects(res.projects);
        setNodes(res.nodes);
        setEngines(res.engines ?? []);
        setGlobalHarnesses(res.harnesses);
        setApprovals(res.pendingApprovals);
        if (res.globalProject) {
          setGlobalProject(res.globalProject);
        } else {
          // Older control plane: sync the global workspace on demand.
          void api
            .getGlobalProject()
            .then((g) => {
              setGlobalProject(g.project);
              if (res.projects.length === 0) {
                setActiveProjectId((cur) => cur || GLOBAL_PROJECT_ID);
              }
            })
            .catch(() => {});
        }
        if (res.projects[0]) {
          setActiveProjectId(res.projects[0].id);
        } else if (res.globalProject) {
          // No registered projects → open straight into the global chat.
          setActiveProjectId(GLOBAL_PROJECT_ID);
        }
      })
      .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
  }, [showToast]);

  // Load platform-hosted skills once on mount (silent on failure; WS keeps them fresh).
  useEffect(() => {
    void api
      .listSkills()
      .then((res) => {
        setSkills(res.skills);
        setSkillsDir(res.skillsDir ?? '');
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    void api.getFeishuChannel().then((res) => setFeishuChannel(res.feishu)).catch(() => {});
  }, []);

  useEffect(() => {
    void api.getRoutingPolicy().then(setRoutingPolicy).catch(() => {});
  }, []);

  useEffect(() => {
    let cancelled = false;
    void api
      .getCommanderCompactSettings()
      .then((settings) => {
        if (!cancelled && settings?.defaultLevel) setCommanderCompactDefault(settings.defaultLevel);
      })
      .catch(() => {
        // Keep the protocol default when the settings endpoint is unavailable.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  /** Re-fetch the platform skills list + directory (e.g. after the user drops a folder in). */
  const refreshSkills = useCallback(() => {
    void api
      .listSkills()
      .then((res) => {
        setSkills(res.skills);
        setSkillsDir(res.skillsDir ?? '');
      })
      .catch(() => {});
  }, []);

  const loadProjectState = useCallback(
    async (projectId: string) => {
      if (!projectId) return;
      try {
        const res = await api.getProjectState(projectId);
        const list =
          res.commanderSessions && res.commanderSessions.length > 0
            ? res.commanderSessions
            : res.commander
              ? [res.commander]
              : [];
        setCommanderSessions(list);
        // Preserve the user's current selection when it still exists in this project;
        // otherwise fall back to the server's newest Commander session.
        const prevId = selectedCommanderIdRef.current;
        const keep = prevId ? list.find((s) => s.id === prevId) : undefined;
        const active = keep ?? res.commander ?? list[0] ?? null;
        setCommander(active);
        setSelectedCommanderId(active?.id ?? null);
        if (projectId === GLOBAL_PROJECT_ID) setGlobalCommanderStatus(active?.status ?? null);
        setOperators(res.operators);
        setProjectHarnesses(res.harnesses);
        setMainDiff(res.mainDiff);
        setApprovals(res.approvals);
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err));
      }
    },
    [showToast],
  );

  const refreshProjectDiff = useCallback(async () => {
    if (!activeProjectId) return;
    await loadProjectState(activeProjectId);
  }, [activeProjectId, loadProjectState]);

  const handleWorkspaceProjectUpdated = useCallback(
    (updated: Project) => {
      setProjects((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
      if (updated.id === activeProjectIdRef.current) void loadProjectState(updated.id);
    },
    [loadProjectState],
  );

  const handleWorkspaceNotice = useCallback(
    (message: string) => {
      showToast(message);
    },
    [showToast],
  );

  useEffect(() => {
    if (activeProjectId) void loadProjectState(activeProjectId);
  }, [activeProjectId, loadProjectState]);

  // Fetch the project's Goal list (floating card) and default to the first
  // active Goal. Failures degrade silently so the main workspace is unaffected.
  const selectedGoalDetailRef = useRef<GoalDetail | null>(null);
  selectedGoalDetailRef.current = selectedGoalDetail;
  const goalDetailRequestRef = useRef(0);
  // Per-goal request sequence so a slow/old transition-log response is dropped
  // instead of overwriting fresher events (and so WS-appended events survive).
  const goalEventsRequestRef = useRef<Record<string, number>>({});
  // Sessions whose Runner transcript the modal already back-filled (a rotated
  // Goal Runner session gets a new id and is therefore fetched again).
  const runnerEventsLoadedRef = useRef<Set<string>>(new Set());
  const reportRequestSeqRef = useRef(0);
  const planRequestSeqRef = useRef(0);
  const applyGoalUpdate = useCallback((goal: GoalDetail) => {
    const current = selectedGoalDetailRef.current;
    const takeOver = isActiveGoalStatus(goal.status) && (!current || !isActiveGoalStatus(current.status));
    if (takeOver) setSelectedGoalId(goal.id);
    setSelectedGoalDetail((prev) => {
      if (takeOver) return goal;
      if (!prev) return goal;
      if (prev.id === goal.id) return goal;
      if (prev.projectId !== goal.projectId) return goal;
      return prev;
    });
    setProjectGoals((prev) => upsertGoalSummary(prev, goal, activeProjectIdRef.current));
  }, []);

  const getProtectedSessionIds = useCallback((): Set<string> => {
    const ids = new Set<string>();
    if (activeSessionIdRef.current) ids.add(activeSessionIdRef.current);
    if (selectedOperatorIdRef.current) ids.add(selectedOperatorIdRef.current);
    if (runnerModalSessionIdRef.current) ids.add(runnerModalSessionIdRef.current);
    if (goalQueueSessionIdRef.current) ids.add(goalQueueSessionIdRef.current);
    return ids;
  }, []);

  const clearPendingDelta = useCallback((sessionId: string) => {
    pendingDeltasRef.current.delete(sessionId);
  }, []);

  const flushPendingStreamDeltas = useCallback(() => {
    if (deltaFlushTimerRef.current !== null) {
      window.clearTimeout(deltaFlushTimerRef.current);
      deltaFlushTimerRef.current = null;
    }
    if (pendingDeltasRef.current.size === 0) return;
    const batch = new Map(pendingDeltasRef.current);
    pendingDeltasRef.current.clear();
    setStreamBySession((prev) => flushPendingDeltas(prev, batch, MAX_STREAM_CHARS));
  }, []);

  const queueStreamDelta = useCallback(
    (sessionId: string, text: string) => {
      if (!text) return;
      const pending = pendingDeltasRef.current;
      const prev = pending.get(sessionId) ?? '';
      pending.set(sessionId, appendStreamChunkBounded(prev, text, MAX_STREAM_CHARS));
      if (deltaFlushTimerRef.current === null) {
        deltaFlushTimerRef.current = window.setTimeout(flushPendingStreamDeltas, 50);
      }
    },
    [flushPendingStreamDeltas],
  );

  const applySessionEventsUpdate = useCallback(
    (sid: string, updater: (prevList: SessionEvent[]) => SessionEvent[]) => {
      sessionAccessOrderRef.current = touchSessionAccess(sessionAccessOrderRef.current, sid);
      const candidateKeys = new Set(Object.keys(eventsBySessionRef.current));
      candidateKeys.add(sid);
      const evictedIds = selectEvictedSessionIds(
        candidateKeys,
        sessionAccessOrderRef.current,
        getProtectedSessionIds(),
        MAX_CACHED_SESSIONS,
      );
      if (evictedIds.length > 0) {
        const evictedSet = new Set(evictedIds);
        sessionAccessOrderRef.current = sessionAccessOrderRef.current.filter(
          (id) => !evictedSet.has(id),
        );
        for (const id of evictedIds) {
          pendingDeltasRef.current.delete(id);
          runnerEventsLoadedRef.current.delete(id);
        }
        setStreamBySession((prev) => deleteSessionsFromRecord(prev, evictedIds));
        setQueueBySession((prev) => deleteSessionsFromRecord(prev, evictedIds));
      }
      setEventsBySession((prev) => {
        const current = prev[sid] ?? [];
        const updated = updater(current);
        const base = evictedIds.length > 0 ? deleteSessionsFromRecord(prev, evictedIds) : prev;
        if (updated === current && sid in base) return base;
        const next = { ...base, [sid]: updated };
        eventsBySessionRef.current = next;
        return next;
      });
    },
    [getProtectedSessionIds],
  );

  const removeSessionsFromCaches = useCallback((ids: readonly string[]) => {
    if (ids.length === 0) return;
    const removedSet = new Set(ids);
    sessionAccessOrderRef.current = sessionAccessOrderRef.current.filter(
      (id) => !removedSet.has(id),
    );
    for (const id of ids) {
      pendingDeltasRef.current.delete(id);
      runnerEventsLoadedRef.current.delete(id);
    }
    setEventsBySession((prev) => {
      const next = deleteSessionsFromRecord(prev, ids);
      eventsBySessionRef.current = next;
      return next;
    });
    setStreamBySession((prev) => deleteSessionsFromRecord(prev, ids));
    setQueueBySession((prev) => deleteSessionsFromRecord(prev, ids));
  }, []);

  const loadGoalEvents = useCallback((goalId: string) => {
    const seq = (goalEventsRequestRef.current[goalId] ?? 0) + 1;
    goalEventsRequestRef.current[goalId] = seq;
    void api
      .getGoalEvents(goalId, 20)
      .then((res) => {
        if (goalEventsRequestRef.current[goalId] !== seq) return;
        const sorted = [...(res.events ?? [])].sort((a, b) => a.seq - b.seq);
        const events =
          sorted.length > MAX_GOAL_EVENTS_IN_MEMORY
            ? sorted.slice(sorted.length - MAX_GOAL_EVENTS_IN_MEMORY)
            : sorted;
        setGoalEventsByGoal((prev) => {
          const current = prev[goalId] ?? [];
          const unchanged =
            current.length === events.length &&
            current.every((ev, idx) => ev.id === events[idx].id);
          if (unchanged) return prev;
          return { ...prev, [goalId]: events };
        });
      })
      .catch(() => undefined);
  }, []);

  const handleSelectGoal = useCallback((goalId: string) => {
    setSelectedGoalId(goalId);
    loadGoalEvents(goalId);
    setSelectedGoalDetail((prev) => (prev && prev.id === goalId ? prev : null));
    const requestId = ++goalDetailRequestRef.current;
    setLoadingGoalDetail(true);
    void api
      .getGoalDetail(goalId)
      .then((res) => {
        if (goalDetailRequestRef.current !== requestId) return;
        setSelectedGoalDetail(res.goal);
        setProjectGoals((prev) => upsertGoalSummary(prev, res.goal, activeProjectIdRef.current));
      })
      .catch(() => {
        if (goalDetailRequestRef.current !== requestId) return;
        setSelectedGoalDetail(null);
      })
      .finally(() => {
        if (goalDetailRequestRef.current !== requestId) return;
        setLoadingGoalDetail(false);
      });
  }, [loadGoalEvents]);

  /** Leave the Goal conversation view and drop its cached transcript. */
  const closeGoalChat = useCallback(() => {
    activeGoalChatIdRef.current = null;
    goalTranscriptRequestRef.current += 1;
    setActiveGoalChatId(null);
    setGoalTranscript(null);
    setGoalChatBusy(false);
  }, []);

  /** Pull the stitched Runner transcript of a Goal into the Goal Chat view. */
  const refreshGoalTranscript = useCallback((goalId: string) => {
    const requestId = ++goalTranscriptRequestRef.current;
    void api
      .getGoalTranscript(goalId)
      .then((res) => {
        if (goalTranscriptRequestRef.current !== requestId) return;
        if (activeGoalChatIdRef.current !== goalId) return;
        setGoalTranscript(res);
      })
      .catch(() => {
        if (goalTranscriptRequestRef.current !== requestId) return;
        if (activeGoalChatIdRef.current !== goalId) return;
        setGoalTranscript({ goalId, currentRunnerSessionId: null, sessions: [] });
      });
  }, []);

  /** Coalesce bursts of Goal events into one transcript refresh. */
  const scheduleGoalTranscriptRefresh = useCallback(
    (goalId: string) => {
      if (activeGoalChatIdRef.current !== goalId) return;
      if (goalTranscriptRefreshTimerRef.current !== null) {
        window.clearTimeout(goalTranscriptRefreshTimerRef.current);
      }
      goalTranscriptRefreshTimerRef.current = window.setTimeout(() => {
        goalTranscriptRefreshTimerRef.current = null;
        if (activeGoalChatIdRef.current === goalId) refreshGoalTranscript(goalId);
      }, 250);
    },
    [refreshGoalTranscript],
  );

  /** Open the Goal conversation view (detail + stitched transcript, in parallel). */
  const openGoalChat = useCallback(
    (goalId: string) => {
      activeGoalChatIdRef.current = goalId;
      goalTranscriptRequestRef.current += 1;
      setActiveGoalChatId(goalId);
      setGoalTranscript((prev) => (prev && prev.goalId === goalId ? prev : null));
      loadGoalEvents(goalId);
      if (selectedGoalDetailRef.current?.id !== goalId) handleSelectGoal(goalId);
      void Promise.all([
        api
          .getGoalDetail(goalId)
          .then((res) => {
            if (activeGoalChatIdRef.current !== goalId) return;
            setSelectedGoalId(goalId);
            setSelectedGoalDetail(res.goal);
            setProjectGoals((prev) => upsertGoalSummary(prev, res.goal, activeProjectIdRef.current));
            setLoadingGoalDetail(false);
          })
          .catch(() => undefined),
        api
          .getGoalTranscript(goalId)
          .then((res) => {
            if (activeGoalChatIdRef.current !== goalId) return;
            setGoalTranscript(res);
          })
          .catch(() => {
            if (activeGoalChatIdRef.current !== goalId) return;
            setGoalTranscript({ goalId, currentRunnerSessionId: null, sessions: [] });
          }),
      ]).then(() => undefined);
    },
    [handleSelectGoal, loadGoalEvents],
  );

  /** Send a Goal Chat message directly to the Goal Runner (recorded as a Note first). */
  const sendGoalChatMessage = useCallback(
    async (
      goalId: string,
      body: {
        text: string;
        attachments: ImageAttachment[];
        files: FileAttachment[];
        mode?: SendMode;
        resume?: boolean;
      },
    ) => {
      const prevRunnerSessionId =
        selectedGoalDetailRef.current?.id === goalId
          ? selectedGoalDetailRef.current.runnerSessionId ?? null
          : null;
      const res = await api.sendGoalMessage(goalId, {
        ...(body.text ? { text: body.text } : {}),
        ...(body.attachments.length > 0 ? { attachments: body.attachments } : {}),
        ...(body.files.length > 0 ? { files: body.files } : {}),
        ...(body.mode ? { mode: body.mode } : {}),
        ...(body.resume ? { resume: true } : {}),
      });
      applyGoalUpdate(res.goal);
      refreshGoalTranscript(goalId);
      const nextRunnerSessionId = res.runnerSessionId ?? res.goal.runnerSessionId ?? null;
      if (nextRunnerSessionId && nextRunnerSessionId !== prevRunnerSessionId) {
        const afterSeq = getNextAfterSeq(eventsBySessionRef.current[nextRunnerSessionId]);
        void api
          .getSessionEvents(nextRunnerSessionId, afterSeq)
          .then((ev) => {
            applySessionEventsUpdate(nextRunnerSessionId, (prevList) =>
              afterSeq > 0
                ? mergeIncrementalSessionEvents(prevList, ev.events)
                : mergeSessionEvents(prevList, ev.events),
            );
            clearPendingDelta(nextRunnerSessionId);
            setStreamBySession((prev) => ({
              ...prev,
              [nextRunnerSessionId]: appendStreamChunkBounded('', ev.streamingText, MAX_STREAM_CHARS),
            }));
            if (ev.queue) {
              setQueueBySession((prev) => ({ ...prev, [nextRunnerSessionId]: ev.queue ?? [] }));
            }
          })
          .catch(() => undefined);
      }
      return res;
    },
    [applyGoalUpdate, applySessionEventsUpdate, clearPendingDelta, refreshGoalTranscript],
  );

  /** Switch only the active Goal Runner's engine/model (never touches Commander defaults). */
  const handleSelectGoalRunnerEngine = useCallback(
    async (goalId: string, harnessId: string, modelId: string, _credentialId: string) => {
      setSwitchingGoalRunnerEngine(true);
      try {
        const res = await api.updateGoal(goalId, {
          runnerHarnessId: harnessId,
          runnerModelId: modelId,
        });
        applyGoalUpdate(res.goal);
        const pool = globalHarnesses.length ? globalHarnesses : projectHarnesses;
        const modelName =
          pool
            .find((h) => h.id === harnessId)
            ?.models.find((m) => m.id === modelId)?.name?.trim() || modelId;
        showToast(
          t('已切换 Goal Runner 为 {model}（仅影响当前长程任务）', { model: modelName }),
        );
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err));
      } finally {
        setSwitchingGoalRunnerEngine(false);
      }
    },
    [applyGoalUpdate, globalHarnesses, projectHarnesses, showToast],
  );

  // A Goal that vanished from the project list or was aborted closes its view.
  useEffect(() => {
    if (!activeGoalChatId) return;
    const goal = projectGoals.find((g) => g.id === activeGoalChatId) ?? null;
    const detail =
      selectedGoalDetail && selectedGoalDetail.id === activeGoalChatId ? selectedGoalDetail : null;
    if (goal?.status === 'aborted' || detail?.status === 'aborted') {
      closeGoalChat();
      return;
    }
    if (!goal && projectGoals.length > 0) closeGoalChat();
  }, [activeGoalChatId, projectGoals, selectedGoalDetail, closeGoalChat]);

  useEffect(() => {
    let cancelled = false;
    goalDetailRequestRef.current += 1;
    setRunnerModalGoalId(null);
    closeGoalChat();
    reportRequestSeqRef.current += 1;
    setReportGoalId(null);
    setReportData(null);
    setReportLoading(false);
    setReportError(null);
    planRequestSeqRef.current += 1;
    setPlanGoalId(null);
    setPlanMarkdown(null);
    setPlanPath(null);
    setPlanLoading(false);
    setGoalHistoryOpen(false);
    setProjectGoals([]);
    setSelectedGoalId(null);
    setSelectedGoalDetail(null);
    setLoadingGoalDetail(false);
    if (!activeProjectId || activeProjectId === GLOBAL_PROJECT_ID) return;
    void api
      .listProjectGoals(activeProjectId)
      .then((res) => {
        if (cancelled) return;
        const goals = res.goals ?? [];
        setProjectGoals(goals);
        const firstActive = goals.find((g) => isActiveGoalStatus(g.status));
        const defaultId = res.activeGoal?.id ?? firstActive?.id ?? goals[0]?.id ?? null;
        if (!defaultId) return;
        if (res.activeGoal && res.activeGoal.id === defaultId) {
          setSelectedGoalId(defaultId);
          setSelectedGoalDetail(res.activeGoal);
          setProjectGoals(upsertGoalSummary(goals, res.activeGoal, activeProjectId));
          setLoadingGoalDetail(false);
          loadGoalEvents(defaultId);
          return;
        }
        handleSelectGoal(defaultId);
      })
      .catch(() => {
        if (!cancelled) {
          setProjectGoals([]);
          setSelectedGoalId(null);
          setSelectedGoalDetail(null);
          setLoadingGoalDetail(false);
        }
      });
    return () => {
      cancelled = true;
      goalDetailRequestRef.current += 1;
    };
  }, [activeProjectId, handleSelectGoal, loadGoalEvents, closeGoalChat]);

  const loadGoalReport = useCallback((goalId: string) => {
    const requestId = ++reportRequestSeqRef.current;
    setReportGoalId(goalId);
    setReportLoading(true);
    setReportError(null);
    setReportData((prev) => (prev && prev.goalId === goalId ? prev : null));
    void api
      .getGoalReport(goalId)
      .then((data) => {
        if (reportRequestSeqRef.current !== requestId) return;
        setReportData(data);
      })
      .catch((err) => {
        if (reportRequestSeqRef.current !== requestId) return;
        setReportError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (reportRequestSeqRef.current !== requestId) return;
        setReportLoading(false);
      });
  }, []);

  const closeGoalReport = useCallback(() => {
    reportRequestSeqRef.current += 1;
    setReportGoalId(null);
    setReportData(null);
    setReportLoading(false);
    setReportError(null);
  }, []);

  /**
   * Back-fill a Goal Runner session transcript + live streaming tail into the shared
   * per-session caches so the execution modal can render it. Idempotent per session id
   * so a rotated Runner session (new id) is fetched on its own.
   */
  const loadRunnerSessionEvents = useCallback(
    (sid: string | null | undefined, force = false) => {
      if (!sid) return;
      if (!force && runnerEventsLoadedRef.current.has(sid)) return;
      runnerEventsLoadedRef.current.add(sid);
      const afterSeq = force ? 0 : getNextAfterSeq(eventsBySessionRef.current[sid]);
      void api
        .getSessionEvents(sid, afterSeq)
        .then((res) => {
          applySessionEventsUpdate(sid, (prevList) =>
            afterSeq > 0
              ? mergeIncrementalSessionEvents(prevList, res.events)
              : mergeSessionEvents(prevList, res.events),
          );
          clearPendingDelta(sid);
          setStreamBySession((prev) => ({
            ...prev,
            [sid]: appendStreamChunkBounded('', res.streamingText, MAX_STREAM_CHARS),
          }));
        })
        .catch(() => {
          // Session not persisted yet → allow a later open to retry the fetch.
          runnerEventsLoadedRef.current.delete(sid);
        });
    },
    [applySessionEventsUpdate, clearPendingDelta],
  );

  /** Open the Runner execution modal for a Goal (detail + transitions + stream). */
  const openGoalRunner = useCallback((goalId: string) => {
    setRunnerModalGoalId(goalId);
    loadGoalEvents(goalId);
    if (selectedGoalDetailRef.current?.id !== goalId) handleSelectGoal(goalId);
    const knownSid =
      selectedGoalDetailRef.current?.id === goalId
        ? selectedGoalDetailRef.current.runnerSessionId
        : null;
    loadRunnerSessionEvents(knownSid);
  }, [handleSelectGoal, loadGoalEvents, loadRunnerSessionEvents]);

  const closeGoalRunner = useCallback(() => {
    setRunnerModalGoalId(null);
  }, []);

  const loadGoalPlan = useCallback((goalId: string) => {
    const requestId = ++planRequestSeqRef.current;
    setPlanGoalId(goalId);
    setPlanLoading(true);
    setPlanPath(null);
    setPlanMarkdown(null);
    void api
      .getGoalPlan(goalId)
      .then((data) => {
        if (planRequestSeqRef.current !== requestId) return;
        setPlanMarkdown(data.planMd ?? '');
        setPlanPath(data.planPath ?? null);
      })
      .catch(() => {
        if (planRequestSeqRef.current !== requestId) return;
        // Endpoint may not exist yet: fall back to the plan already carried by
        // the Goal detail snapshot and hide the failure (stale/no plan is rare).
      })
      .finally(() => {
        if (planRequestSeqRef.current !== requestId) return;
        setPlanLoading(false);
      });
  }, []);

  const closeGoalPlan = useCallback(() => {
    planRequestSeqRef.current += 1;
    setPlanGoalId(null);
    setPlanMarkdown(null);
    setPlanPath(null);
    setPlanLoading(false);
  }, []);

  /**
   * Re-sync bootstrap data (nodes / engines / harnesses / approvals) plus the
   * active project's harness list and Commander defaults. Invoked after
   * credential or model edits so the chat model selector updates immediately.
   */
  const refreshEngineAndNodeData = useCallback(() => {
    // Credential/model edits change the resolved Operator dispatch routes too, so
    // refresh the pool snapshot in parallel with bootstrap (nav badge + pool card).
    void api
      .getOperatorPool()
      .then(setOperatorPool)
      .catch(() => {});
    void api
      .bootstrap()
      .then((res) => {
        if (res.env) setAppEnv(res.env);
        if (res.port) setServerPort(res.port);
        setProjects(res.projects);
        setNodes(res.nodes);
        setEngines(res.engines ?? []);
        setGlobalHarnesses(res.harnesses);
        setApprovals(res.pendingApprovals);
        if (res.globalProject) setGlobalProject(res.globalProject);
        const projId = activeProjectIdRef.current;
        if (projId) void loadProjectState(projId);
        void api
          .getCommanderConfig()
          .then((cfg) => {
            setCommanderDefaultHarnessId(cfg.harnessId ?? '');
            setCommanderDefaultModelId(cfg.modelId ?? '');
            setCommanderDefaultCredentialId(cfg.defaultRoute?.credentialId ?? cfg.credentialId ?? null);
            setCommanderAllowedRoutes(Array.isArray(cfg.allowedRoutes) ? cfg.allowedRoutes : []);
          })
          .catch(() => {});
      })
      .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
  }, [loadProjectState, showToast]);

  // Keep the globally configured Commander default model fresh so the topbar
  // selector can mark it, including after the user saves settings.
  useEffect(() => {
    let cancelled = false;
    void api
      .getCommanderConfig()
      .then((cfg) => {
        if (cancelled) return;
        setCommanderDefaultHarnessId(cfg.harnessId ?? '');
        setCommanderDefaultModelId(cfg.modelId ?? '');
        setCommanderDefaultCredentialId(cfg.defaultRoute?.credentialId ?? cfg.credentialId ?? null);
        setCommanderAllowedRoutes(Array.isArray(cfg.allowedRoutes) ? cfg.allowedRoutes : []);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [view]);

  // Initial Operator dispatch pool snapshot; WS keeps it fresh afterwards.
  useEffect(() => {
    let cancelled = false;
    void api
      .getOperatorPool()
      .then((pool) => {
        if (!cancelled) setOperatorPool(pool);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  /** Silent browser-state sync (project switch / focus / WS reconnect); failures stay quiet. */
  const syncProjectBrowser = useCallback(async (projectId: string) => {
    if (!projectId) return;
    try {
      const res = await api.getProjectBrowser(projectId);
      setBrowserByProject((prev) => ({ ...prev, [projectId]: res.session }));
      setBrowserInstallByProject((prev) => ({ ...prev, [projectId]: res.install }));
    } catch {
      // Never nag the user for a background sync failure.
    }
  }, []);

  useEffect(() => {
    void syncProjectBrowser(activeProjectId);
  }, [activeProjectId, syncProjectBrowser]);

  useEffect(() => {
    if (!activeProjectId) return;
    const refreshOnReturn = () => {
      if (document.visibilityState === 'hidden') return;
      void syncProjectBrowser(activeProjectId);
    };
    window.addEventListener('focus', refreshOnReturn);
    document.addEventListener('visibilitychange', refreshOnReturn);
    return () => {
      window.removeEventListener('focus', refreshOnReturn);
      document.removeEventListener('visibilitychange', refreshOnReturn);
    };
  }, [activeProjectId, syncProjectBrowser]);

  activeProjectIdRef.current = activeProjectId;
  globalProjectRef.current = globalProject;
  editProjectIdRef.current = editProjectId;
  commanderRef.current = commander;
  selectedCommanderIdRef.current = selectedCommanderId;
  activeSessionIdRef.current = activeSession?.id ?? null;
  selectedOperatorIdRef.current = selectedOperatorId;
  eventsBySessionRef.current = eventsBySession;

  /** Optimistically switch the active session's thinking effort, then persist via PATCH. */
  const changeReasoningEffort = useCallback(
    async (next: ReasoningEffort) => {
      const s = activeSession;
      if (!s || (s.reasoningEffort ?? 'auto') === next) return;
      const prev = s.reasoningEffort ?? 'auto';
      const apply = (v: ReasoningEffort) => {
        if (workspaceView === 'commander') {
          setCommander((cur) => (cur && cur.id === s.id ? { ...cur, reasoningEffort: v } : cur));
          setCommanderSessions((list) => list.map((c) => (c.id === s.id ? { ...c, reasoningEffort: v } : c)));
        } else {
          setOperators((list) => list.map((o) => (o.id === s.id ? { ...o, reasoningEffort: v } : o)));
        }
      };
      apply(next);
      try {
        await api.updateSession(s.id, { reasoningEffort: next });
        showToast(t('已更新思考强度'));
      } catch (err) {
        apply(prev);
        showToast(err instanceof Error ? err.message : String(err));
      }
    },
    [activeSession, workspaceView, showToast],
  );

  /** Persist the active Commander session's compaction tier override (null = follow global). */
  const changeCommanderCompactLevel = useCallback(
    async (next: CommanderCompactLevel | null) => {
      const s = activeSession;
      if (!s || !supportsCommanderCompactOverride(s.role)) return;
      if ((s.contextCompactLevel ?? null) === next) return;
      try {
        const updated = await api.patchSession(s.id, { contextCompactLevel: next });
        setCommander((cur) => (cur && cur.id === updated.id ? updated : cur));
        setCommanderSessions((list) => list.map((c) => (c.id === updated.id ? updated : c)));
        showToast(t('已更新 Commander 上下文压缩阈值'));
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err));
      }
    },
    [activeSession, showToast],
  );

  useEffect(() => {
    if (!activeSession) return;
    const sid = activeSession.id;
    const afterSeq = getNextAfterSeq(eventsBySessionRef.current[sid]);
    void api
      .getSessionEvents(sid, afterSeq)
      .then((res) => {
        applySessionEventsUpdate(sid, (prevList) =>
          afterSeq > 0
            ? mergeIncrementalSessionEvents(prevList, res.events)
            : mergeSessionEvents(prevList, res.events),
        );
        clearPendingDelta(sid);
        setStreamBySession((prev) => ({
          ...prev,
          [sid]: appendStreamChunkBounded('', res.streamingText, MAX_STREAM_CHARS),
        }));
        if (res.queue) setQueueBySession((prev) => ({ ...prev, [sid]: res.queue ?? [] }));
      })
      .catch((err) => {
        console.warn(`[web] failed to load events for session ${sid}:`, err);
      });
  }, [activeSession?.id, applySessionEventsUpdate, clearPendingDelta]);

  // Seed Sticky Failover state whenever the active Commander session changes.
  const activeSessionId = activeSession?.id ?? null;
  const activeSessionRole = activeSession?.role ?? null;
  useEffect(() => {
    if (!activeSessionId || activeSessionRole !== 'commander') return;
    let cancelled = false;
    void requestApiJson<Record<string, unknown>>(
      `/api/sessions/${encodeURIComponent(activeSessionId)}/failover-status`,
    )
      .then((data) => {
        if (cancelled) return;
        const status =
          normalizeFailoverStatus(data.status, activeSessionId) ??
          normalizeFailoverStatus(data.failover, activeSessionId) ??
          normalizeFailoverStatus(data, activeSessionId);
        if (status) {
          setFailoverBySession((prev) => ({ ...prev, [status.sessionId]: status }));
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [activeSessionId, activeSessionRole]);

  useEffect(() => {
    return connectWs(
      (msg) => {
        // `session.queue` is part of the locked backend contract but not yet in
        // the shared protocol union; handle it before the typed switch.
        const queueMsg = msg as { type?: string; sessionId?: string; queue?: QueuedMessageItem[] };
        if (queueMsg.type === 'session.queue' && queueMsg.sessionId) {
          const queueSessionId = queueMsg.sessionId;
          setQueueBySession((prev) => ({ ...prev, [queueSessionId]: queueMsg.queue ?? [] }));
          return;
        }
        const channelMsg = msg as { type?: unknown; feishu?: unknown };
        if (
          channelMsg.type === 'channel.status' &&
          !!channelMsg.feishu &&
          typeof channelMsg.feishu === 'object' &&
          (channelMsg.feishu as { channel?: unknown }).channel === 'feishu'
        ) {
          setFeishuChannel(channelMsg.feishu as FeishuChannelStatusView);
          return;
        }
        // Handle `session.deleted` if broadcast by the server to free caches promptly.
        const deletedMsg = msg as { type?: string; sessionId?: string };
        if (deletedMsg.type === 'session.deleted' && deletedMsg.sessionId) {
          removeSessionsFromCaches([deletedMsg.sessionId]);
          return;
        }
        switch (msg.type) {
          case 'session.delta':
            queueStreamDelta(msg.sessionId, msg.text);
            break;

          case 'session.event':
            if (msg.event.type === 'assistant_msg' || msg.event.type === 'error') {
              clearPendingDelta(msg.sessionId);
              setStreamBySession((prev) => (prev[msg.sessionId] ? { ...prev, [msg.sessionId]: '' } : prev));
            }
            applySessionEventsUpdate(msg.sessionId, (list) =>
              appendSessionEventBounded(list, msg.event),
            );
            break;

          case 'session.updated': {
            const s = msg.session;
            // Some WS payloads omit `contextStats`; never let a partial payload
            // wipe a context snapshot we already know about.
            const keepContextStats = (prev: Session, next: Session): Session =>
              next.contextStats || !prev.contextStats
                ? next
                : { ...next, contextStats: prev.contextStats };
            if (s.role === 'commander' && s.projectId === GLOBAL_PROJECT_ID) {
              setGlobalCommanderStatus(s.status);
            }
            if (s.status !== 'running' && s.status !== 'queued') {
              clearPendingDelta(s.id);
              setStreamBySession((prev) => (prev[s.id] ? { ...prev, [s.id]: '' } : prev));
            }
            // Warning radar: a session that is no longer running has no active
            // anomaly worth top-pinning in the sidebar.
            if (s.status !== 'running') {
              setWarningsBySession((prev) => {
                if (!(s.id in prev)) return prev;
                const next = { ...prev };
                delete next[s.id];
                return next;
              });
            }
            // Lists are project-scoped: only fold updates that belong to the
            // currently open project so a background Commander (e.g. the global
            // chat) never leaks into another project's sidebar.
            if (s.role === 'commander') {
              // Goal Runner sessions are `commander` role carrying a goalId: they
              // belong to the Goal transcript, never to the project's Commander list.
              if (s.goalId) break;
              if (s.projectId !== activeProjectIdRef.current) break;
              setCommanderSessions((prev) => {
                const idx = prev.findIndex((c) => c.id === s.id);
                if (idx >= 0) {
                  const copy = [...prev];
                  copy[idx] = keepContextStats(prev[idx], s);
                  return copy;
                }
                return [s, ...prev];
              });
              // Only refresh the active session object; never hijack the user's
              // current selection when another Commander conversation updates.
              setCommander((cur) => (cur && cur.id === s.id ? keepContextStats(cur, s) : cur));
            } else {
              if (s.projectId !== activeProjectIdRef.current) break;
              setOperators((prev) => {
                const idx = prev.findIndex((o) => o.id === s.id);
                if (idx >= 0) {
                  const copy = [...prev];
                  const prevOp = copy[idx];
                  // Some WS session payloads omit `pinned` / `contextStats`; keep the local values.
                  copy[idx] = {
                    ...prevOp,
                    ...s,
                    pinned: s.pinned ?? prevOp.pinned ?? false,
                    contextStats: keepContextStats(prevOp, s).contextStats,
                  };
                  return copy;
                }
                return [s, ...prev];
              });
            }
            break;
          }

          case 'session.diff':
            setOperators((prev) =>
              prev.map((o) => (o.id === msg.sessionId ? { ...o, diff: msg.diff, branch: msg.branch } : o)),
            );
            setCommanderSessions((prev) =>
              prev.map((c) => (c.id === msg.sessionId ? { ...c, diff: msg.diff, branch: msg.branch } : c)),
            );
            setCommander((cur) => (cur && cur.id === msg.sessionId ? { ...cur, diff: msg.diff } : cur));
            break;

          case 'approval.created':
            setApprovals((prev) => (prev.some((a) => a.id === msg.approval.id) ? prev : [...prev, msg.approval]));
            break;

          case 'approval.resolved':
            setApprovals((prev) => prev.filter((a) => a.id !== msg.approval.id));
            break;

          case 'nodes.updated':
            setNodes(msg.nodes);
            break;

          case 'projects.updated':
            setProjects(msg.projects);
            break;

          case 'skills.updated':
            setSkills(msg.skills);
            break;

          case 'settings.routingPolicy.updated':
            setRoutingPolicy(msg.policy);
            break;

          case 'settings.promptTemplates.updated':
            // Let SettingsView (owned by a parallel track) re-fetch its templates.
            window.dispatchEvent(new CustomEvent('sa:prompt-templates-updated'));
            break;

          case 'operator_pool.updated':
            // Commander's MCP edits the dispatch pool too: re-resolve the route
            // view so the settings page reflects them without a manual refresh.
            void api
              .getOperatorPool()
              .then(setOperatorPool)
              .catch(() => {});
            break;

          case 'commander_config.updated':
            void api
              .getCommanderConfig()
              .then((cfg) => {
                setCommanderDefaultHarnessId(cfg.harnessId ?? '');
                setCommanderDefaultModelId(cfg.modelId ?? '');
                setCommanderDefaultCredentialId(cfg.defaultRoute?.credentialId ?? cfg.credentialId ?? null);
                setCommanderAllowedRoutes(Array.isArray(cfg.allowedRoutes) ? cfg.allowedRoutes : []);
              })
              .catch(() => {});
            window.dispatchEvent(new CustomEvent('sa:commander-config-updated'));
            break;

          case 'goal.updated': {
            if (msg.projectId !== activeProjectIdRef.current) break;
            const nextGoal = msg.goal;
            if (!nextGoal) break;
            applyGoalUpdate(nextGoal);
            if (activeGoalChatIdRef.current === nextGoal.id) {
              scheduleGoalTranscriptRefresh(nextGoal.id);
            }
            break;
          }

          case 'goal.event': {
            if (msg.projectId !== activeProjectIdRef.current) break;
            const ev = msg.event;
            setGoalEventsByGoal((prev) => {
              const list = prev[msg.goalId] ?? [];
              const next = appendGoalEventBounded(list, ev);
              if (next === list) return prev;
              return { ...prev, [msg.goalId]: next };
            });
            if (activeGoalChatIdRef.current === msg.goalId) {
              scheduleGoalTranscriptRefresh(msg.goalId);
            }
            break;
          }

          case 'goal.approval_required': {
            if (msg.projectId !== activeProjectIdRef.current) break;
            const reason = msg.reason?.trim() || t('长程目标需要人工确认');
            const nextStatus = Array.isArray(msg.actions) && msg.actions.includes('merge')
              ? 'ready_to_merge'
              : 'waiting_human';
            setSelectedGoalDetail((prev) =>
              prev && prev.id === msg.goalId
                ? {
                    ...prev,
                    status: nextStatus,
                    pauseReason: nextStatus === 'ready_to_merge' ? null : (prev.pauseReason ?? reason),
                  }
                : prev,
            );
            setProjectGoals((prev) =>
              prev.map((g) =>
                g.id === msg.goalId
                  ? {
                      ...g,
                      status: nextStatus,
                      pauseReason: nextStatus === 'ready_to_merge' ? null : (g.pauseReason ?? reason),
                    }
                  : g,
              ),
            );
            showToast(t('长程目标需要人工确认：{reason}', { reason }));
            platform.notify({
              title: t('长程目标需要人工确认'),
              body: reason,
              tag: `goal-${msg.goalId}`,
              onClick: () => {
                setView('commander');
              },
            });
            break;
          }

          case 'browser.session':
            setBrowserByProject((prev) => ({ ...prev, [msg.session.projectId]: msg.session }));
            break;

          case 'harnesses.updated': {
            setGlobalHarnesses(msg.harnesses);
            const projId = activeProjectIdRef.current;
            if (projId) {
              void api.getProjectState(projId).then((res) => setProjectHarnesses(res.harnesses));
            }
            break;
          }

          case 'operator.warning':
            setWarningsBySession((prev) => ({ ...prev, [msg.warning.sessionId]: msg.warning }));
            break;

          case 'operator.warning.cleared':
            setWarningsBySession((prev) => {
              if (!(msg.sessionId in prev)) return prev;
              const next = { ...prev };
              delete next[msg.sessionId];
              return next;
            });
            break;

          case 'commander_handover_status': {
            const rec = msg as unknown as Record<string, unknown>;
            const status =
              normalizeHandoverStatus(rec.event, msg.sessionId) ??
              normalizeHandoverStatus(rec.status, msg.sessionId) ??
              normalizeHandoverStatus(rec, msg.sessionId);
            if (status) {
              setHandoverBySession((prev) => ({ ...prev, [status.sessionId]: status }));
            }
            break;
          }

          case 'commander_failover_status': {
            const rec = msg as unknown as Record<string, unknown>;
            const status =
              normalizeFailoverStatus(rec.event, msg.sessionId) ??
              normalizeFailoverStatus(rec.status, msg.sessionId) ??
              normalizeFailoverStatus(rec, msg.sessionId);
            if (status) {
              setFailoverBySession((prev) => ({ ...prev, [status.sessionId]: status }));
            }
            break;
          }

          case 'notification':
            platform.notify({
              title: msg.title,
              body: msg.body,
              tag: msg.tag,
              onClick: () => {
                if (!msg.sessionId) return;
                const curCommander = commanderRef.current;
                if (curCommander && msg.sessionId === curCommander.id) {
                  setView('commander');
                  setLastChatView('commander');
                } else {
                  setSelectedOperatorId(msg.sessionId);
                  setView('operator');
                  setLastChatView('operator');
                }
              },
            });
            break;
        }
      },
      () => {
        // Re-sync project & active session state after a real WS reconnect
        const projId = activeProjectIdRef.current;
        if (projId) {
          void loadProjectState(projId);
          void syncProjectBrowser(projId);
          if (projId !== GLOBAL_PROJECT_ID) {
            void api
              .getActiveProjectGoal(projId)
              .then((res) => {
                if (activeProjectIdRef.current !== projId || !res.goal) return;
                applyGoalUpdate(res.goal);
              })
              .catch(() => {});
          }
        }
        const sid = activeSessionIdRef.current;
        if (sid) {
          const afterSeq = getNextAfterSeq(eventsBySessionRef.current[sid]);
          void api
            .getSessionEvents(sid, afterSeq)
            .then((res) => {
              applySessionEventsUpdate(sid, (prevList) =>
                afterSeq > 0
                  ? mergeIncrementalSessionEvents(prevList, res.events)
                  : mergeSessionEvents(prevList, res.events),
              );
              clearPendingDelta(sid);
              setStreamBySession((prev) => ({
                ...prev,
                [sid]: appendStreamChunkBounded('', res.streamingText, MAX_STREAM_CHARS),
              }));
              if (res.queue) setQueueBySession((prev) => ({ ...prev, [sid]: res.queue ?? [] }));
            })
            .catch((err) => {
              console.warn(`[web] failed to resync events for session ${sid}:`, err);
            });
        }
      },
    );
  }, [
    loadProjectState,
    syncProjectBrowser,
    showToast,
    applyGoalUpdate,
    applySessionEventsUpdate,
    clearPendingDelta,
    queueStreamDelta,
    removeSessionsFromCaches,
    scheduleGoalTranscriptRefresh,
  ]);

  const openSettings = (initialTab?: string, returnView?: ActiveView) => {
    if (view === 'settings') return;
    if (view === 'commander' || view === 'operator') setLastChatView(view);
    setSettingsInitialTab(initialTab);
    setSettingsReturnView(returnView ?? view);
    setView('settings');
  };

  const closeSettings = () => {
    setSettingsInitialTab(undefined);
    setView(settingsReturnView === 'settings' ? lastChatView : settingsReturnView);
    // 引擎池可能在设置页里被改动；关掉设置后静默同步一次，顶栏切换器立刻生效。
    void api
      .getCommanderConfig()
      .then((cfg) => {
        setCommanderDefaultCredentialId(cfg.defaultRoute?.credentialId ?? cfg.credentialId ?? null);
        setCommanderDefaultHarnessId(cfg.harnessId ?? '');
        setCommanderDefaultModelId(cfg.modelId ?? '');
        setCommanderAllowedRoutes(Array.isArray(cfg.allowedRoutes) ? cfg.allowedRoutes : []);
      })
      .catch(() => {});
  };

  const toggleSettings = () => {
    if (view === 'settings') closeSettings();
    else openSettings(undefined, view);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (operatorDetailId) setOperatorDetailId(null);
      else if (newOperatorOpen) setNewOperatorOpen(false);
      else if (createBrowserOpen) setCreateBrowserOpen(false);
      else if (addProjectOpen) closeAddProject();
      else if (editBrowserOpen) setEditBrowserOpen(false);
      else if (editProjectId) editCloseHandlerRef.current();
      else if (taskCapsOpen) setTaskCapsOpen(false);
      else if (view === 'settings') {
        setSettingsInitialTab(undefined);
        setView(settingsReturnView === 'settings' ? lastChatView : settingsReturnView);
      } else if (view === 'usage') {
        const target = e.target as HTMLElement | null;
        const focusedEditable = Boolean(
          target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)),
        );
        const hasOpenOverlay = Boolean(
          document.querySelector(
            '[aria-modal="true"], [role="dialog"], [role="listbox"], .modal',
          ),
        );
        if (focusedEditable || hasOpenOverlay || e.defaultPrevented) return;
        setView(lastChatView);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [operatorDetailId, newOperatorOpen, createBrowserOpen, addProjectOpen, editBrowserOpen, editProjectId, taskCapsOpen, view, settingsReturnView, lastChatView]);

  const openCommander = () => {
    closeGoalChat();
    setLastChatView('commander');
    setView('commander');
  };

  const openOperator = (opId: string) => {
    closeGoalChat();
    // Jump to the page that contains this Operator so the selection is visible.
    const idx = sortOperators(operators, warningsBySession).findIndex((o) => o.id === opId);
    if (idx >= 0) setOperatorPage(Math.floor(idx / operatorPageSize) + 1);
    setSelectedOperatorId(opId);
    setLastChatView('operator');
    setView('operator');
  };

  const handleGoalAction = async (
    goalId: string,
    action: GoalControlAction,
    params?: GoalControlParams,
  ) => {
    const toastByAction: Record<GoalControlAction, string> = {
      start: '已启动长程任务',
      pause: '已暂停长程任务',
      resume: '已继续长程任务',
      approve_gate: '已批准人工门禁',
      merge: '已合入主分支',
      abort: '已终止长程任务',
      extend_duration: '已延长时长上限',
      takeover: '已交接回 Commander，正在唤醒主对话',
    };
    try {
      if (action === 'merge') {
        await api.mergeGoal(goalId);
      } else {
        await api.controlGoal(goalId, { action, ...params });
      }
      if (activeProjectId && activeProjectId !== GLOBAL_PROJECT_ID) {
        const res = await api.listProjectGoals(activeProjectId);
        setProjectGoals(res.goals ?? []);
      }
      const detailRequestId = ++goalDetailRequestRef.current;
      const detail = await api.getGoalDetail(goalId);
      if (goalDetailRequestRef.current === detailRequestId) {
        setSelectedGoalId(goalId);
        setSelectedGoalDetail(detail.goal);
        setProjectGoals((prev) => upsertGoalSummary(prev, detail.goal, activeProjectIdRef.current));
        setLoadingGoalDetail(false);
      }
      if (action === 'takeover') {
        closeGoalChat();
        setLastChatView('commander');
        setView('commander');
      }
      showToast(t(toastByAction[action]));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(msg);
      throw err;
    }
  };

  /**
   * Stop button: a running Goal is paused (never `cancelSession`, which would
   * kill the Goal Runner session outside the Goal state machine).
   */
  const handleStopActive = () => {
    const goalChatId = activeGoalChatIdRef.current;
    if (goalChatId) {
      void handleGoalAction(goalChatId, 'pause').catch(() => undefined);
      return;
    }
    if (!activeSession) return;
    void api.cancelSession(activeSession.id);
  };

  /** Open the centered detail / manage modal for an Operator row. */
  const openOperatorDetail = (op: SessionWithPinned) => {
    setOperatorDetailId(op.id);
  };

  /** Live-activity strip in the Goal HUD → open that Operator in the detail modal. */
  const openGoalOperator = useCallback((opId: string) => {
    setOperatorDetailId(opId);
  }, []);

  // The modal target vanished from the project's operator list (deleted in the
  // modal, bulk cleanup, or a project switch) → close it automatically.
  useEffect(() => {
    if (operatorDetailId && !operators.some((o) => o.id === operatorDetailId)) {
      setOperatorDetailId(null);
    }
  }, [operatorDetailId, operators]);

  /** Copy text to the clipboard: async API first, execCommand fallback second. */
  const copyText = useCallback(async (text: string): Promise<boolean> => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      /* fall through to the legacy path */
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }, []);

  /** Copy an Operator ID and surface a short toast confirmation. */
  const copyOperatorId = useCallback(
    async (id: string) => {
      const ok = await copyText(id);
      showToast(ok ? t('已复制 {id}', { id }) : t('复制失败'));
    },
    [copyText, showToast],
  );

  const handleTogglePinOperator = async (op: SessionWithPinned) => {
    const next = !op.pinned;
    // Optimistic flip; revert if the request fails.
    setOperators((prev) => prev.map((o) => (o.id === op.id ? { ...o, pinned: next } : o)));
    try {
      const res = await api.pinSession(op.id, next);
      setOperators((prev) =>
        prev.map((o) => (o.id === op.id ? { ...o, ...(res.session ?? {}), pinned: next } : o)),
      );
    } catch (err) {
      setOperators((prev) => prev.map((o) => (o.id === op.id ? { ...o, pinned: !next } : o)));
      showToast(err instanceof Error ? err.message : String(err));
    }
  };

  /** Merge a renamed Operator session (from the detail modal) into the list. */
  const handleOperatorRenamed = useCallback(
    (session: Session) => {
      setOperators((prev) =>
        prev.map((o) =>
          o.id === session.id ? { ...o, ...session, title: session.title || o.title } : o,
        ),
      );
      showToast(t('已重命名'));
    },
    [showToast],
  );

  /** The detail modal's delete succeeded: drop the row (and close the modal). */
  const handleOperatorDeleted = useCallback(
    (opId: string) => {
      setOperators((prev) => prev.filter((o) => o.id !== opId));
      removeSessionsFromCaches([opId]);
      setOperatorDetailId((cur) => (cur === opId ? null : cur));
      if (selectedOperatorId === opId) {
        // Deleted the active Operator → fall back to that project's Commander.
        setSelectedOperatorId(null);
        setLastChatView('commander');
        setView('commander');
      }
      showToast(t('已删除任务'));
    },
    [removeSessionsFromCaches, selectedOperatorId, showToast],
  );

  const selectCommanderSession = (sessionId: string) => {
    closeGoalChat();
    const target = commanderSessions.find((s) => s.id === sessionId);
    if (!target) return;
    setCommander(target);
    setSelectedCommanderId(sessionId);
    setLastChatView('commander');
    setView('commander');
  };

  /**
   * Topbar Commander engine switch: persists via `/api/projects/:id/commander-engine`
   * (works for the global pelican project too). The project/session state is
   * patched optimistically and reconciled by the WS `session.updated` broadcast.
   */
  const handleSelectCommanderEngine = useCallback(
    async (harnessId: string, modelId: string, credentialId?: string) => {
      const projectId = activeSession?.projectId ?? '';
      if (!projectId || switchingCommanderEngine) return;
      setSwitchingCommanderEngine(true);
      try {
        const res = await api.setProjectCommanderEngine(projectId, {
          harnessId,
          modelId,
          ...(credentialId ? { credentialId } : {}),
        });
        const nextHarnessId = res.project.commanderHarnessId || harnessId;
        const nextModelId = res.project.commanderModelId || modelId;
        setProjects((prev) => prev.map((p) => (p.id === res.project.id ? res.project : p)));
        const patch = (s: Session): Session =>
          s.projectId === projectId ? { ...s, harnessId: nextHarnessId, modelId: nextModelId } : s;
        setCommander((cur) => (cur ? patch(cur) : cur));
        setCommanderSessions((prev) => prev.map(patch));
        showToast(
          res.harnessChanged ? t('已切换 Commander 引擎 · 对话记忆重新开始') : t('已切换模型'),
        );
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err));
      } finally {
        setSwitchingCommanderEngine(false);
      }
    },
    [activeSession?.projectId, switchingCommanderEngine, showToast],
  );

  // Reset the current Commander conversation context in place: history stays in the
  // timeline, a divider marks the new boundary, and the backend starts a fresh memory.
  const handleResetContext = async () => {
    if (!activeSession) return;
    if (resettingContext) return;
    const sid = activeSession.id;
    setResettingContext(true);
    try {
      const res = await api.resetSessionContext(sid);
      const ev = res.event;
      if (ev) {
        applySessionEventsUpdate(sid, (list) => appendSessionEventBounded(list, ev));
        stickToBottomRef.current = true;
      }
      clearPendingDelta(sid);
      setStreamBySession((prev) => (prev[sid] ? { ...prev, [sid]: '' } : prev));
      setCommanderSessions((prev) => prev.map((c) => (c.id === res.session.id ? res.session : c)));
      setCommander((cur) => (cur && cur.id === res.session.id ? res.session : cur));
      showToast(t('已开启新对话'));
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('开启新对话失败，请稍后重试'));
    } finally {
      setResettingContext(false);
    }
  };

  /** Manually switch a sticky-failover Commander session back to its primary engine. */
  const handleSwitchBackPrimary = async () => {
    const session = activeSession;
    if (!session || session.role !== 'commander') return;
    if (switchingBackSessionId === session.id) return;
    const sid = session.id;
    setSwitchingBackSessionId(sid);
    try {
      const data = await requestApiJson<Record<string, unknown>>(
        `/api/sessions/${encodeURIComponent(sid)}/failover-switch-back`,
        { method: 'POST' },
      );
      const status =
        normalizeFailoverStatus(data.status, sid) ??
        normalizeFailoverStatus(data.failover, sid) ??
        normalizeFailoverStatus(data, sid);
      if (status) {
        setFailoverBySession((prev) => ({ ...prev, [status.sessionId]: status }));
      }
      const nextSession =
        data.session && typeof data.session === 'object'
          ? (data.session as Session)
          : null;
      if (nextSession && nextSession.id) {
        setCommander((cur) => (cur && cur.id === nextSession.id ? nextSession : cur));
        setCommanderSessions((prev) =>
          prev.map((c) => (c.id === nextSession.id ? nextSession : c)),
        );
      }
      showToast(t('已切回主引擎'));
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('回切主引擎失败'));
    } finally {
      setSwitchingBackSessionId((cur) => (cur === sid ? null : cur));
    }
  };

  const handleOperatorCreated = (session: Session, started: boolean) => {
    setOperators((prev) => {
      const idx = prev.findIndex((o) => o.id === session.id);
      if (idx >= 0) {
        const copy = [...prev];
        const prevOp = copy[idx];
        copy[idx] = { ...prevOp, ...session, pinned: session.pinned ?? prevOp.pinned ?? false };
        return copy;
      }
      return [session, ...prev];
    });
    // Jump to the page that will contain the freshly created Operator.
    const nextIdx = sortOperators(
      [...operators.filter((o) => o.id !== session.id), session],
      warningsBySession,
    ).findIndex((o) => o.id === session.id);
    if (nextIdx >= 0) setOperatorPage(Math.floor(nextIdx / operatorPageSize) + 1);
    setSelectedOperatorId(session.id);
    setLastChatView('operator');
    setView('operator');
    setNewOperatorOpen(false);
    if (!started) pendingComposerFocusRef.current = true;
    showToast(started ? t('已创建并启动 Operator') : t('已创建 Operator'));
  };

  const isGlobalActive = activeProjectId === GLOBAL_PROJECT_ID;
  const activeProject = isGlobalActive
    ? globalProject
    : projects.find((p) => p.id === activeProjectId) ?? projects[0] ?? null;
  const editingProject = editProjectId ? projects.find((p) => p.id === editProjectId) ?? null : null;

  const reportGoal =
    reportGoalId
      ? projectGoals.find((goal) => goal.id === reportGoalId) ??
        (selectedGoalDetail?.id === reportGoalId ? selectedGoalDetail : null)
      : null;

  const planGoal =
    planGoalId
      ? projectGoals.find((goal) => goal.id === planGoalId) ??
        (selectedGoalDetail?.id === planGoalId ? selectedGoalDetail : null)
      : null;
  // Fallback plan text when GET /goals/:id/plan is unavailable (404 today).
  const planFallbackMarkdown =
    planGoalId && selectedGoalDetail?.id === planGoalId
      ? selectedGoalDetail.planMd ?? null
      : null;

  // Main-branch protection defaults to ON when the backend omits the flag.
  const protectMainBranch = (activeProject as ProjectWithProtection | null)?.protectMainBranch !== false;

  const handleToggleProtectMainBranch = async (next: boolean) => {
    if (!activeProject) return;
    try {
      const res = await api.updateProject(activeProject.id, { protectMainBranch: next });
      setProjects((prev) => prev.map((p) => (p.id === res.project.id ? res.project : p)));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCleanupOperators = async () => {
    if (!activeProject || cleaningOps || cleanableOpCount === 0) return;
    const confirmed = window.confirm(
      t('确定清理 {n} 条已结束的执行者吗？（运行中与已置顶的常驻项会保留）', { n: cleanableOpCount }),
    );
    if (!confirmed) return;
    setCleaningOps(true);
    try {
      const res = await api.cleanupProjectOperators(activeProject.id, 'all_finished');
      const deleted = new Set(res.deletedIds);
      setOperators((prev) => prev.filter((o) => !deleted.has(o.id)));
      removeSessionsFromCaches(res.deletedIds);
      if (workspaceView === 'operator' && activeSession && deleted.has(activeSession.id)) {
        setSelectedOperatorId(null);
        setLastChatView('commander');
        setView('commander');
      }
      setOperatorDetailId((cur) => (cur && deleted.has(cur) ? null : cur));
      showToast(t('已清理 {n} 条执行者', { n: res.deletedCount }));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setCleaningOps(false);
    }
  };

  const browserSession = activeProject ? browserByProject[activeProject.id] ?? null : null;
  const browserInstall = activeProject ? browserInstallByProject[activeProject.id] ?? null : null;

  // Dedupe by id and hide user-hidden projects from the left sidebar only;
  // full `projects` stays intact for SettingsView and other consumers.
  const { boundProjects, visibleProjects, hiddenProjects } = useMemo(
    () => splitProjectsByVisibility(projects),
    [projects],
  );

  const orderedProjects = useMemo(
    () => [...visibleProjects].sort((a, b) => Number(b.pinned) - Number(a.pinned)),
    [visibleProjects],
  );

  const handleToggleProjectHidden = async (projectId: string, hidden: boolean) => {
    const res = await api.updateProject(projectId, { hidden });
    const nextProjects =
      Array.isArray(res.projects) && res.projects.length > 0
        ? res.projects
        : projects.map((p) => (p.id === res.project.id ? res.project : p));
    setProjects(nextProjects);
    if (hidden) {
      const fallbackId = resolveFallbackVisibleProjectId(nextProjects, activeProjectId);
      if (fallbackId) {
        await switchProject(fallbackId);
      }
    }
  };

  const handleShowAllHiddenProjects = async () => {
    const toRestore = projects.filter((p) => Boolean(p.hidden) && !p.isGlobal && p.id !== GLOBAL_PROJECT_ID);
    if (toRestore.length === 0) return;
    let latestProjects: Project[] | null = null;
    for (const proj of toRestore) {
      const res = await api.updateProject(proj.id, { hidden: false });
      latestProjects =
        Array.isArray(res.projects) && res.projects.length > 0
          ? res.projects
          : (latestProjects ?? projects).map((p) => (p.id === res.project.id ? res.project : p));
    }
    if (latestProjects) setProjects(latestProjects);
  };

  // Usage page project filter: registered projects plus the Pelican workspace.
  const usageProjects = useMemo(() => {
    const list = projects.map((p) => ({ id: p.id, name: cleanDisplayPath(p.name) }));
    if (!list.some((p) => p.id === GLOBAL_PROJECT_ID)) {
      list.push({ id: GLOBAL_PROJECT_ID, name: t('鹈鹕助理') });
    }
    return list;
  }, [projects, lang]);

  // Goal HUD: mirror the card's own focus-goal resolution so the transition log
  // and live Operators always describe the goal that is actually on screen.
  const goalHudFocusId = useMemo(() => {
    const active = summarizeFloatingGoals(projectGoals).activeGoals;
    const focus =
      active.find((goal) => goal.id === selectedGoalId) ?? active[0] ?? null;
    return focus?.id ?? null;
  }, [projectGoals, selectedGoalId]);

  const goalHudEvents = useMemo(
    () =>
      goalHudFocusId
        ? goalEventsByGoal[goalHudFocusId] ?? EMPTY_GOAL_EVENTS
        : EMPTY_GOAL_EVENTS,
    [goalHudFocusId, goalEventsByGoal],
  );

  const goalHudOperators = useMemo(
    () =>
      goalHudFocusId
        ? operators.filter((op) => op.goalId === goalHudFocusId)
        : EMPTY_GOAL_OPERATORS,
    [goalHudFocusId, operators],
  );

  // Goal Runner execution modal: the detail may not have been fetched yet when the
  // modal is opened from a goal row, so derive everything from the live caches.
  const runnerModalGoal = useMemo(
    () =>
      runnerModalGoalId && selectedGoalDetail?.id === runnerModalGoalId
        ? selectedGoalDetail
        : null,
    [runnerModalGoalId, selectedGoalDetail],
  );
  const runnerModalSessionId = runnerModalGoal?.runnerSessionId ?? null;
  runnerModalSessionIdRef.current = runnerModalSessionId;
  const runnerModalEvents = useMemo(
    () =>
      runnerModalSessionId
        ? eventsBySession[runnerModalSessionId] ?? EMPTY_SESSION_EVENTS
        : EMPTY_SESSION_EVENTS,
    [runnerModalSessionId, eventsBySession],
  );
  const runnerModalStream = runnerModalSessionId
    ? streamBySession[runnerModalSessionId] ?? ''
    : '';
  const runnerModalOperators = useMemo(
    () =>
      runnerModalGoalId
        ? operators.filter((op) => op.goalId === runnerModalGoalId)
        : EMPTY_GOAL_OPERATORS,
    [runnerModalGoalId, operators],
  );

  useEffect(() => {
    if (!runnerModalGoalId) return;
    // Detail (Runner status / bound session) may lag behind a freshly opened modal.
    if (selectedGoalDetail?.id !== runnerModalGoalId) {
      loadGoalEvents(runnerModalGoalId);
      return;
    }
    // A rotated Goal Runner session carries a new id → back-fill its transcript.
    loadRunnerSessionEvents(selectedGoalDetail.runnerSessionId);
  }, [
    runnerModalGoalId,
    selectedGoalDetail?.id,
    selectedGoalDetail?.runnerSessionId,
    loadGoalEvents,
    loadRunnerSessionEvents,
  ]);

  // Operators: pinned first, then running warning-radar hits, then newest; page size
  // follows the available sidebar height.
  const orderedOperators = useMemo(
    () => sortOperators(operators, warningsBySession),
    [operators, warningsBySession],
  );
  // Live view of the modal's target Operator; disappears → auto-close (effect above).
  const detailOperator = useMemo(
    () => (operatorDetailId ? operators.find((o) => o.id === operatorDetailId) ?? null : null),
    [operatorDetailId, operators],
  );
  const operatorRunningCount = useMemo(
    () => operators.filter((o) => o.status === 'running' || o.status === 'queued' || o.status === 'waiting_approval').length,
    [operators],
  );
  const cleanableOpCount = useMemo(
    () =>
      operators.filter(
        (o) =>
          o.role === 'operator' &&
          !o.pinned &&
          o.status !== 'running' &&
          o.status !== 'queued' &&
          o.status !== 'waiting_approval',
      ).length,
    [operators],
  );
  const operatorPageCount = Math.max(1, Math.ceil(orderedOperators.length / operatorPageSize));
  const pagedOperators = useMemo(
    () => orderedOperators.slice((operatorPage - 1) * operatorPageSize, operatorPage * operatorPageSize),
    [orderedOperators, operatorPage, operatorPageSize],
  );

  useEffect(() => {
    const el = operatorListRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      const row = el.querySelector<HTMLElement>('.operator-item');
      const rowH = row?.offsetHeight || OPERATOR_ROW_HEIGHT_FALLBACK;
      const fit = Math.floor((el.clientHeight + OPERATOR_ROW_GAP) / (rowH + OPERATOR_ROW_GAP));
      const next = Math.max(3, fit);
      const cur = operatorPageSizeRef.current;
      if (cur === next) return;
      operatorPageSizeRef.current = next;
      // Keep the first visible task on screen when the page size changes.
      setOperatorPage((page) => Math.floor(((page - 1) * cur) / next) + 1);
      setOperatorPageSize(next);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
    // Re-measure when the OPERATORS section remounts (e.g. leaving the global view).
  }, [operators.length > 0, isGlobalActive]);

  // Keep the page in range (project switch resets to 1; deleting empties a page → step back).
  useEffect(() => {
    setOperatorPage(1);
    setOperatorDetailId(null);
  }, [activeProjectId]);

  useEffect(() => {
    setOperatorPage((cur) => Math.min(Math.max(1, cur), operatorPageCount));
  }, [operatorPageCount]);

  const switchProject = (projectId: string) => {
    setActiveProjectId(projectId);
    setView('commander');
    setLastChatView('commander');
  };

  /** Enter the project-less global workspace: drop into its Commander chat. The
   *  right rail stays available (tools + nodes; Git sections hidden). Clicking any
   *  project below switches back. */
  const openGlobalChat = () => {
    setActiveProjectId(GLOBAL_PROJECT_ID);
    setView('commander');
    setLastChatView('commander');
    if (!globalProject) {
      void api
        .getGlobalProject()
        .then((g) => setGlobalProject(g.project))
        .catch(() => {});
    }
  };

  // Quick-entry handoff (desktop:open-pelican): jump back to Pelican, close any
  // overlays, then either send the submitted text or prefill the leftover draft
  // into the composer. Drafts stay bucketed by the active draft key (global
  // Commander session vs. its project-level pending key), never a shared slot.
  useEffect(() => {
    return platform.onOpenPelicanFromQuickEntry((payload) => {
      const now = Date.now();
      const plan = planQuickEntryHandoff(payload);
      // Guards a repeated delivery of the very same handoff (the switch state
      // updates are async, so a duplicate can otherwise send twice).
      if (isDuplicateQuickEntryHandoff(quickEntryHandoffMarkRef.current, plan.signature, now)) {
        return;
      }
      quickEntryHandoffMarkRef.current = plan.signature
        ? { signature: plan.signature, at: now }
        : null;
      setActiveProjectId(GLOBAL_PROJECT_ID);
      setView('commander');
      setLastChatView('commander');
      closeGoalChat();
      setSelectedOperatorId(null);
      setSettingsInitialTab(undefined);
      setOperatorDetailId(null);
      setNewOperatorOpen(false);
      setAddProjectOpen(false);
      setCreateBrowserOpen(false);
      setTaskCapsOpen(false);
      setComposerLightbox(null);
      editCloseHandlerRef.current?.();
      if (!globalProjectRef.current) {
        void api
          .getGlobalProject()
          .then((g) => setGlobalProject(g.project))
          .catch(() => {});
      }
      if (plan.kind === 'draft') {
        const currentCommander = commanderRef.current;
        const targetKey =
          currentCommander?.projectId === GLOBAL_PROJECT_ID
            ? commanderDraftKey(GLOBAL_PROJECT_ID, currentCommander.id)
            : commanderDraftKey(GLOBAL_PROJECT_ID);
        setComposerDrafts((prev) => setComposerDraftText(prev, targetKey, plan.draft));
        setComposerCursor(plan.draft.length);
      } else if (plan.kind === 'send') {
        // Sending needs the Pelican conversation + its draft key resolved first;
        // the flush effect below picks this up on the next committed render.
        setPendingQuickEntrySend({ text: plan.text, at: now });
      }
      pendingComposerFocusRef.current = true;
      requestAnimationFrame(() => {
        const el = composerInputRef.current;
        if (!el) return;
        pendingComposerFocusRef.current = false;
        el.focus();
        const end = el.value.length;
        el.setSelectionRange(end, end);
      });
    });
  }, []);

  const applyEditedProject = (updated: Project) => {
    setProjects((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
  };

  const editProjectErrorText = (err: unknown): string =>
    err instanceof Error ? err.message : String(err);

  const beginEditProjectSave = () => {
    editProjSavesRef.current += 1;
    setEditProjSaving(true);
    setEditProjSaved(false);
    setEditProjFooterError('');
  };

  const endEditProjectSave = (projectId: string, ok: boolean) => {
    editProjSavesRef.current = Math.max(0, editProjSavesRef.current - 1);
    if (editProjectIdRef.current !== projectId) return;
    if (editProjSavesRef.current === 0) setEditProjSaving(false);
    setEditProjSaved(ok);
  };

  const openEditProject = (project: Project) => {
    setEditProjectId(project.id);
    setEditProjName(project.name);
    setEditProjPath(project.repoPath);
    setEditProjPinned(project.pinned);
    setEditBrowserOpen(false);
    setEditProjSaving(false);
    setEditProjSaved(false);
    setEditProjNameError('');
    setEditProjPathError('');
    setEditProjFooterError('');
    editNameRetryRef.current = null;
    editPathRetryRef.current = null;
  };

  const commitEditProjectName = async (rawName: string): Promise<void> => {
    const projectId = editProjectId;
    const original = projectId ? projects.find((p) => p.id === projectId) : null;
    if (!projectId || !original) return;
    const trimmed = rawName.trim();
    const nextName = trimmed.replace(/[\\/]+$/, '').trim();
    if (!nextName) {
      setEditProjNameError(t('项目名称不能为空'));
      return;
    }
    if (nextName === original.name) {
      setEditProjNameError('');
      if (rawName !== original.name) setEditProjName(original.name);
      return;
    }
    if (editNameSaveInFlightRef.current) {
      editNameRetryRef.current = rawName;
      return;
    }
    editNameSaveInFlightRef.current = true;
    setEditProjNameError('');
    beginEditProjectSave();
    try {
      const res = await api.updateProject(projectId, { name: nextName });
      applyEditedProject(res.project);
      if (editProjectIdRef.current === projectId) {
        setEditProjName((cur) => (cur.trim() === trimmed ? res.project.name : cur));
        setEditProjNameError('');
      }
      if (projectId === activeProjectIdRef.current && res.project.name !== original.name) {
        void loadProjectState(projectId);
      }
      endEditProjectSave(projectId, true);
    } catch (err) {
      const message = editProjectErrorText(err);
      if (editProjectIdRef.current === projectId) setEditProjNameError(message);
      endEditProjectSave(projectId, false);
    } finally {
      editNameSaveInFlightRef.current = false;
      const queued = editNameRetryRef.current;
      editNameRetryRef.current = null;
      if (queued !== null && queued.trim() !== trimmed && editProjectIdRef.current === projectId) {
        void commitEditProjectName(queued);
      }
    }
  };

  const commitEditProjectPath = async (rawPath: string): Promise<void> => {
    const projectId = editProjectId;
    const original = projectId ? projects.find((p) => p.id === projectId) : null;
    if (!projectId || !original) return;
    const trimmed = rawPath.trim();
    if (!trimmed) {
      setEditProjPathError(t('请输入本地路径'));
      return;
    }
    if (trimmed === original.repoPath) {
      setEditProjPathError('');
      if (rawPath !== original.repoPath) setEditProjPath(original.repoPath);
      return;
    }
    if (editPathSaveInFlightRef.current) {
      editPathRetryRef.current = rawPath;
      return;
    }
    editPathSaveInFlightRef.current = true;
    setEditProjPathError('');
    beginEditProjectSave();
    try {
      const res = await api.updateProject(projectId, { repoPath: trimmed });
      applyEditedProject(res.project);
      if (editProjectIdRef.current === projectId) {
        setEditProjPath((cur) => (cur.trim() === trimmed ? res.project.repoPath : cur));
        setEditProjPathError('');
      }
      if (projectId === activeProjectIdRef.current && res.project.repoPath !== original.repoPath) {
        void loadProjectState(projectId);
      }
      endEditProjectSave(projectId, true);
    } catch (err) {
      const message = editProjectErrorText(err);
      if (editProjectIdRef.current === projectId) setEditProjPathError(message);
      endEditProjectSave(projectId, false);
    } finally {
      editPathSaveInFlightRef.current = false;
      const queued = editPathRetryRef.current;
      editPathRetryRef.current = null;
      if (queued !== null && queued.trim() !== trimmed && editProjectIdRef.current === projectId) {
        void commitEditProjectPath(queued);
      }
    }
  };

  const handleEditProjectPinChange = async (nextPinned: boolean) => {
    const projectId = editProjectId;
    const original = projectId ? projects.find((p) => p.id === projectId) : null;
    if (!projectId || !original) return;
    setEditProjPinned(nextPinned);
    const seq = ++editPinSaveSeqRef.current;
    beginEditProjectSave();
    try {
      const res = await api.updateProject(projectId, { pinned: nextPinned });
      if (seq === editPinSaveSeqRef.current) applyEditedProject(res.project);
      endEditProjectSave(projectId, true);
    } catch (err) {
      if (editProjectIdRef.current === projectId && seq === editPinSaveSeqRef.current) {
        setEditProjPinned(original.pinned);
        setEditProjFooterError(editProjectErrorText(err));
      }
      endEditProjectSave(projectId, false);
    }
  };

  const handleCloseEditProject = () => {
    const projectId = editProjectId;
    const original = projectId ? projects.find((p) => p.id === projectId) : null;
    if (projectId && original) {
      const nextName = editProjName.trim().replace(/[\\/]+$/, '').trim();
      if (nextName && nextName !== original.name) void commitEditProjectName(editProjName);
      const nextPath = editProjPath.trim();
      if (nextPath && nextPath !== original.repoPath) void commitEditProjectPath(editProjPath);
    }
    setEditProjectId(null);
    setEditBrowserOpen(false);
  };
  editCloseHandlerRef.current = handleCloseEditProject;

  const handleDeleteProject = async (project: Project) => {
    if (!window.confirm(t('确定移除项目「{name}」吗？', { name: cleanDisplayPath(project.name) }))) return;
    try {
      const res = await api.deleteProject(project.id);
      setProjects(res.projects);
      if (activeProjectId === project.id) {
        const nextId = res.projects[0]?.id ?? '';
        setActiveProjectId(nextId);
        if (!nextId) {
          setCommander(null);
          setOperators([]);
          setMainDiff([]);
        }
      }
      setEditProjectId(null);
      showToast(t('已移除 {name}', { name: cleanDisplayPath(project.name) }));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  };

  // Apply a picked directory: always update the path, and sync the derived
  // project name unless the user has already typed (or is keeping) their own.
  const applyCreateDir = (path: string) => {
    setNewProjPath(path);
    // Keep a name the user typed; an empty or auto-filled name follows the path.
    const userOwnsName = newProjNameTouched && newProjName.trim().length > 0;
    if (!userOwnsName) {
      setNewProjName(extractFolderName(path));
      setNewProjNameTouched(false);
    }
  };

  // Closing the add-project modal always drops the draft (path + auto name).
  const closeAddProject = () => {
    setAddProjectOpen(false);
    setCreateBrowserOpen(false);
    setNewProjName('');
    setNewProjPath('');
    setNewProjNameTouched(false);
  };

  const handlePickCreateDir = async () => {
    try {
      const res = await api.pickDirectory(newProjPath.trim() || undefined);
      if (res.ok && res.path) {
        applyCreateDir(res.path);
      } else if (res.fallbackRequired) {
        setCreateBrowserOpen(true);
      }
    } catch {
      setCreateBrowserOpen(true);
    }
  };

  const handlePickEditDir = async () => {
    try {
      const res = await api.pickDirectory(editProjPath.trim() || undefined);
      if (res.ok && res.path) {
        setEditProjPath(res.path);
        setEditProjPathError('');
        void commitEditProjectPath(res.path);
      } else if (res.fallbackRequired) {
        setEditBrowserOpen(true);
      }
    } catch {
      setEditBrowserOpen(true);
    }
  };

  // Desktop (Electron) native folder pickers — bypass the server-side picker and
  // open the OS dialog straight from the shell. Auto-fill the project name from
  // the chosen folder when the name field is still empty.
  const handleDesktopPickCreateDir = async () => {
    const picked = await platform.pickDirectory(newProjPath.trim() || undefined);
    if (!picked) return;
    applyCreateDir(picked);
  };

  const handleDesktopPickEditDir = async () => {
    const picked = await platform.pickDirectory(editProjPath.trim() || undefined);
    if (!picked) return;
    setEditProjPath(picked);
    setEditProjPathError('');
    void commitEditProjectPath(picked);
  };

  // Single entry point for both the read-only path field and its browse button.
  const pickCreateDir = platform.isDesktop ? handleDesktopPickCreateDir : handlePickCreateDir;

  const enabledModelCount = useMemo(
    () =>
      projectHarnesses
        .filter((h) => h.enabled && h.availability !== 'unavailable')
        .reduce((sum, h) => sum + h.models.filter((m) => m.enabled).length, 0),
    [projectHarnesses],
  );

  // Global Operator whitelist pool (Settings → Operator 配置): harness/model pairs
  // whose global model record is enabled. Project harness ids mirror global ones.
  const operatorPoolModelIds = useMemo(() => {
    const ids = new Set<string>();
    for (const h of globalHarnesses) {
      for (const m of h.models) {
        if (m.enabled) ids.add(`${h.id}::${m.id}`);
      }
    }
    return ids;
  }, [globalHarnesses]);

  // Modal list keeps project-disabled models so unchecking one does not hide it
  // from the modal (users can re-check it later).
  const modalProjectOperatorModels = useMemo(
    () =>
      getUsableProjectOperatorModels(projectHarnesses, nodes, operatorPoolModelIds, {
        includeProjectDisabled: true,
      }),
    [projectHarnesses, nodes, operatorPoolModelIds],
  );
  const projectOperatorPoolModelIds = useMemo(() => {
    const ids = new Set<string>();
    for (const entry of modalProjectOperatorModels) {
      ids.add(`${entry.harness.id}::${entry.model.id}`);
    }
    return ids;
  }, [modalProjectOperatorModels]);
  const usableProjectHarnesses = useMemo(() => {
    const modelsByHarness = new Map<string, Set<string>>();
    for (const entry of modalProjectOperatorModels) {
      const set = modelsByHarness.get(entry.harness.id) ?? new Set<string>();
      set.add(entry.model.id);
      modelsByHarness.set(entry.harness.id, set);
    }
    return projectHarnesses
      .map((harness) => {
        const allowed = modelsByHarness.get(harness.id);
        if (!allowed) return null;
        const models = harness.models.filter((model) => allowed.has(model.id));
        return models.length > 0 ? { ...harness, models } : null;
      })
      .filter((harness): harness is HarnessConfig => harness !== null);
  }, [projectHarnesses, modalProjectOperatorModels]);

  // Single source of truth for the topbar count: deduplicated
  // `(credentialId, modelId)` count matching ProjectModelsModal group sums.
  const projectOperatorModelCounts = useMemo(
    () => countProjectOperatorModels(usableProjectHarnesses, nodes, projectOperatorPoolModelIds),
    [usableProjectHarnesses, nodes, projectOperatorPoolModelIds],
  );

  // Reverse lookup harness id → config so each Operator row can show which
  // engine (CC/DS/CX/AG) backs it. Project configs win over global ones.
  const harnessById = useMemo(() => {
    const map = new Map<string, HarnessConfig>();
    for (const h of globalHarnesses) map.set(h.id, h);
    for (const h of projectHarnesses) map.set(h.id, h);
    return map;
  }, [globalHarnesses, projectHarnesses]);

  // Drag the sidebar's right edge to resize (240–420px); persist on release.
  const beginSidebarResize = (e: ReactMouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = sidebarWidth;
    let next = startWidth;
    setSidebarResizing(true);
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'col-resize';
    const onMove = (ev: MouseEvent) => {
      next = Math.min(SIDEBAR_WIDTH_MAX, Math.max(SIDEBAR_WIDTH_MIN, startWidth + (ev.clientX - startX)));
      setSidebarWidth(next);
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
      setSidebarResizing(false);
      try {
        localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(next));
      } catch {
        /* storage unavailable */
      }
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const resetSidebarWidth = () => {
    setSidebarWidth(SIDEBAR_WIDTH_DEFAULT);
    try {
      localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(SIDEBAR_WIDTH_DEFAULT));
    } catch {
      /* storage unavailable */
    }
  };

  const addImageFiles = useCallback(
    (files: File[], draftKeyOverride?: string) => {
      const imageFiles = files.filter((f) => f.type.startsWith('image/'));
      const originDraftKey = draftKeyOverride ?? activeDraftKeyRef.current;
      if (imageFiles.length === 0 || !originDraftKey) return;

      for (const file of imageFiles) {
        const localId = `pimg_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        const previewUrl = URL.createObjectURL(file);
        setComposerDrafts((prev) =>
          addComposerDraftImage(prev, originDraftKey, {
            localId,
            name: file.name || 'clipboard-image.png',
            previewUrl,
            uploading: true,
          }),
        );
        void api
          .uploadImage(file)
          .then(({ attachment }) => {
            setComposerDrafts((prev) =>
              settleComposerDraftImage(prev, originDraftKey, localId, attachment),
            );
          })
          .catch((err) => {
            URL.revokeObjectURL(previewUrl);
            setComposerDrafts(
              (prev) => removeComposerDraftImage(prev, originDraftKey, localId).drafts,
            );
            showToast(err instanceof Error ? err.message : t('图片上传失败'));
          });
      }
    },
    [showToast],
  );

  const removePendingImage = useCallback((localId: string) => {
    setComposerLightbox(null);
    const draftKey = activeDraftKeyRef.current;
    const target = readComposerDraft(composerDraftsRef.current, draftKey).images.find(
      (item) => item.localId === localId,
    );
    if (target) URL.revokeObjectURL(target.previewUrl);
    setComposerDrafts((prev) => removeComposerDraftImage(prev, draftKey, localId).drafts);
  }, []);
  const closeComposerLightbox = useCallback(() => setComposerLightbox(null), []);
  const changeComposerLightboxIndex = useCallback((index: number) => {
    setComposerLightbox((prev) => (prev ? { ...prev, index } : prev));
  }, []);
  const openPendingImageLightbox = useCallback(
    (index: number) => {
      if (pendingImages.length === 0) return;
      setComposerLightbox({
        images: pendingImages.map((img) => ({ src: resolvePreviewImageSrc(img), name: img.name })),
        index,
      });
    },
    [pendingImages],
  );

  /**
   * Composer entry point for any picked / dropped / pasted file batch: images
   * keep the existing base64 preview flow, everything else uploads as a raw
   * binary stream and joins the pending-file capsule list. Oversized files are
   * rejected up front without firing a request.
   */
  const addComposerFiles = useCallback(
    (files: File[]) => {
      const originDraftKey = activeDraftKeyRef.current;
      if (!originDraftKey) return;
      const projectId = activeProject?.id;
      for (const file of files) {
        if (file.size > MAX_UPLOAD_FILE_BYTES) {
          showToast(t('单个文件不能超过 200 MB'));
          continue;
        }
        if (file.type.startsWith('image/')) {
          addImageFiles([file], originDraftKey);
          continue;
        }
        const localId = `pfile_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        setComposerDrafts((prev) =>
          addComposerDraftFile(prev, originDraftKey, {
            localId,
            name: file.name || 'file',
            size: file.size,
            uploading: true,
          }),
        );
        void api
          .uploadFile(file, projectId)
          .then((att) => {
            setComposerDrafts((prev) =>
              settleComposerDraftFile(prev, originDraftKey, localId, att),
            );
          })
          .catch((err) => {
            setComposerDrafts(
              (prev) => removeComposerDraftFile(prev, originDraftKey, localId).drafts,
            );
            showToast(err instanceof Error ? err.message : t('文件上传失败'));
          });
      }
    },
    [addImageFiles, activeProject?.id, showToast],
  );

  /** Remove a pending file chip and silently delete its not-yet-sent upload. */
  const removePendingFile = useCallback(
    (item: ComposerPendingFile) => {
      if (item.att?.storedName && item.att.projectScope) {
        void api.deleteUploadedFile(item.att.projectScope, item.att.storedName).catch(() => {});
      }
      const draftKey = activeDraftKeyRef.current;
      setComposerDrafts((prev) => removeComposerDraftFile(prev, draftKey, item.localId).drafts);
    },
    [],
  );

  const handleComposerPaste = useCallback(
    (e: ClipboardEvent<HTMLTextAreaElement>) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      const pastedImages: File[] = [];
      for (const item of Array.from(items)) {
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const f = item.getAsFile();
          if (f) pastedImages.push(f);
        }
      }
      if (pastedImages.length > 0) {
        const hasText = Boolean(e.clipboardData.getData('text/plain'));
        if (!hasText) e.preventDefault();
        addImageFiles(pastedImages);
      }
    },
    [addImageFiles],
  );

  const handleComposerDrop = useCallback(
    (e: DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      setComposerDragOver(false);
      const files = Array.from(e.dataTransfer.files || []);
      if (files.length > 0) addComposerFiles(files);
    },
    [addComposerFiles],
  );

  const handleSend = async (mode?: SendMode, overrideText?: string, resumeGoalChat?: boolean) => {
    const sendDraftKey = activeDraftKeyRef.current;
    // `overrideText` comes from the quick-entry handoff: that text was never
    // typed into this composer, so the current draft (text/images/files) is
    // only read when no override is passed and is never rewritten for it.
    const isOverride = typeof overrideText === 'string';
    const rawText = typeof overrideText === 'string' ? overrideText : composerText;
    const attachedImages = isOverride ? [] : pendingImages;
    const attachedFiles = isOverride ? [] : pendingFiles;
    const text = rawText.trim();
    if (!activeSession || !sendDraftKey) return;
    if (compactingSessionId === activeSession.id) {
      showToast(t('正在压缩当前对话，请稍候再发送'));
      return;
    }
    if (!text && attachedImages.length === 0 && attachedFiles.length === 0) return;
    if (attachedImages.some((p) => p.uploading)) {
      showToast(t('图片上传中，请稍候'));
      return;
    }
    if (attachedFiles.some((p) => p.uploading)) {
      showToast(t('文件上传中，请稍候'));
      return;
    }

    // Goal Chat: the message is posted to the Goal (persisted as a Goal Note
    // first, delivered to the live Runner when running) instead of the Commander.
    const goalChatId = activeGoalChatIdRef.current;
    if (goalChatId) {
      const goalText = expandSlashSkillForSend(text, skills, slashProjectId).text;
      const goalImages = attachedImages
        .map((p) => p.attachment)
        .filter((a): a is ImageAttachment => Boolean(a));
      const goalFiles = attachedFiles.map((p) => p.att).filter((f): f is FileAttachment => Boolean(f));
      const goalSnapshot = { text: composerText, images: pendingImages, files: pendingFiles };
      const goalRunning = goalChatStatus === 'running';
      if (!isOverride) setComposerDrafts((prev) => clearComposerDraft(prev, sendDraftKey));
      setComposerLightbox(null);
      stickToBottomRef.current = true;
      scrollChatToBottom();
      setGoalChatBusy(true);
      try {
        await sendGoalChatMessage(goalChatId, {
          text: goalText,
          attachments: goalImages,
          files: goalFiles,
          ...(goalRunning ? { mode: mode ?? 'queue' } : {}),
          ...(resumeGoalChat === true ? { resume: true } : {}),
        });
        for (const p of goalSnapshot.images) URL.revokeObjectURL(p.previewUrl);
      } catch (err) {
        if (!isOverride) {
          setComposerDrafts((prev) => writeComposerDraft(prev, sendDraftKey, goalSnapshot));
        }
        showToast(err instanceof Error ? err.message : String(err));
      } finally {
        setGoalChatBusy(false);
      }
      return;
    }

    const outgoingText = expandSlashSkillForSend(text, skills, slashProjectId).text;
    const sessionId = activeSession.id;
    const busy = activeSession.status === 'running' || activeSession.status === 'queued';
    // While a turn is executing, sending defaults to queueing; Ctrl/Cmd+Enter
    // passes an explicit 'interrupt' to force the new message in.
    const effectiveMode: SendMode | undefined = busy ? mode ?? 'queue' : undefined;

    const readyAttachments = attachedImages
      .map((p) => p.attachment)
      .filter((a): a is ImageAttachment => Boolean(a));
    const readyFiles = attachedFiles
      .map((p) => p.att)
      .filter((f): f is FileAttachment => Boolean(f));
    const snapshotDraft = { text: composerText, images: pendingImages, files: pendingFiles };

    // A handed-over quick-entry text never lived in the draft bucket, so the
    // composer draft of the current conversation stays exactly as it was.
    if (!isOverride) setComposerDrafts((prev) => clearComposerDraft(prev, sendDraftKey));
    setComposerLightbox(null);
    // User-initiated send: re-pin to the bottom and follow incoming output.
    stickToBottomRef.current = true;
    scrollChatToBottom();
    try {
      const res = await api.sendMessage(sessionId, outgoingText, readyAttachments, effectiveMode, readyFiles);
      if (res.queue) {
        const queue = res.queue;
        setQueueBySession((prev) => ({ ...prev, [sessionId]: queue }));
      } else if (res.item) {
        const item = res.item;
        setQueueBySession((prev) => ({ ...prev, [sessionId]: [...(prev[sessionId] ?? []), item] }));
      }
      for (const p of snapshotDraft.images) URL.revokeObjectURL(p.previewUrl);
    } catch (err) {
      if (!isOverride) {
        setComposerDrafts((prev) => writeComposerDraft(prev, sendDraftKey, snapshotDraft));
      }
      showToast(err instanceof Error ? err.message : String(err));
    }
  };

  // Quick-entry send handoff: the listener above only switched views and parked
  // the submitted text in state. Once the Pelican (global Commander) conversation
  // and its draft key are resolved, hand the text to the regular send path and
  // clear the pending entry immediately so no later render can send it twice.
  // Guarded on the session actually belonging to the global project — while the
  // global workspace is still loading, `commander` may still hold another
  // project's session and must never receive this text.
  useEffect(() => {
    if (!pendingQuickEntrySend) return;
    if (activeProjectId !== GLOBAL_PROJECT_ID || workspaceView !== 'commander') return;
    if (!activeSession || activeSession.role !== 'commander') return;
    if (activeSession.projectId !== GLOBAL_PROJECT_ID || !activeDraftKey) return;
    if (Date.now() - pendingQuickEntrySend.at > QUICK_ENTRY_HANDOFF_SEND_TIMEOUT_MS) {
      setPendingQuickEntrySend(null);
      showToast(t('快捷窗消息未能在当前对话发出，请重新输入'));
      return;
    }
    const { text } = pendingQuickEntrySend;
    setPendingQuickEntrySend(null);
    void handleSend(undefined, text);
  });

  const handleRemoveQueued = async (itemId: string) => {
    const sessionId = goalQueueSessionIdRef.current ?? activeSession?.id ?? null;
    if (!sessionId) return;
    try {
      const res = await api.deleteQueuedMessage(sessionId, itemId);
      setQueueBySession((prev) => ({ ...prev, [sessionId]: res.queue }));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  };

  const steeringQueueIdRef = useRef<string | null>(null);
  const handleSteerQueued = async (itemId: string) => {
    const sessionId = goalQueueSessionIdRef.current ?? activeSession?.id ?? null;
    if (!sessionId) return;
    if (steeringQueueIdRef.current === itemId) return;
    steeringQueueIdRef.current = itemId;
    try {
      const res = await api.steerQueuedMessage(sessionId, itemId);
      setQueueBySession((prev) => ({ ...prev, [sessionId]: res.queue }));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      if (steeringQueueIdRef.current === itemId) steeringQueueIdRef.current = null;
    }
  };

  const handleResolveApproval = async (approvalId: string, decision: ApprovalDecision) => {
    try {
      await api.resolveApproval(approvalId, decision);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCreateProject = async () => {
    if (creatingProject) return;
    if (!newProjPath.trim()) {
      showToast(t('请输入本地路径'));
      return;
    }
    setCreatingProject(true);
    try {
      const { project } = await api.createProject(
        newProjName.trim() || extractFolderName(newProjPath) || 'project',
        newProjPath.trim(),
      );
      // Idempotent merge: a racing `projects.updated` broadcast may already
      // have delivered the same project, so never append a duplicate id.
      setProjects((prev) =>
        prev.some((p) => p.id === project.id)
          ? prev.map((p) => (p.id === project.id ? project : p))
          : [...prev, project],
      );
      setActiveProjectId(project.id);
      setAddProjectOpen(false);
      setCreateBrowserOpen(false);
      setNewProjName('');
      setNewProjPath('');
      setNewProjNameTouched(false);
      showToast(t('已添加 {name}', { name: project.name }));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingProject(false);
    }
  };

  // Focus the composer after creating a blank Operator (no initial prompt).
  useEffect(() => {
    if (pendingComposerFocusRef.current && isChatView && activeSession) {
      pendingComposerFocusRef.current = false;
      composerInputRef.current?.focus();
    }
  }, [isChatView, activeSession?.id]);

  const pendingApproval = approvals[0] ?? null;

  // Sidebar settings-button alert dot: offline nodes or pending approvals.
  const hasSidebarAlert = approvals.length > 0 || nodes.some((n) => n.status === 'offline');

  const currentDiffBranch =
    workspaceView === 'operator' && activeSession
      ? activeSession.branch
      : activeProject?.defaultBranch ?? 'main';

  // Commander view shows only the main-repo working diff; each Operator view
  // shows just its own session diff (never a mixed, cross-operator aggregate).
  const currentDiffFiles: DiffFile[] = useMemo(() => {
    if (workspaceView === 'operator' && activeSession) return activeSession.diff;
    return mainDiff;
  }, [workspaceView, activeSession, mainDiff]);

  const activeHarness = activeSession
    ? projectHarnesses.find((h) => h.id === activeSession.harnessId) ??
      globalHarnesses.find((h) => h.id === activeSession.harnessId)
    : null;

  /** 节点 id → 友好名称，供顶栏 Commander 引擎切换器展示绑定节点。 */
  const nodeNameMap = useMemo(() => {
    const map: Record<string, string> = {};
    for (const node of nodes) {
      if (node?.id) map[node.id] = node.name || node.id;
    }
    return map;
  }, [nodes]);

  const historyGoals = useMemo(() => goalHistoryGoals(projectGoals), [projectGoals]);

  // ---- Goal Chat: stitched Runner transcript across context rotations --------
  const isGoalChatOpen = Boolean(activeGoalChatId) && workspaceView === 'commander';
  const goalChatGoal = useMemo(
    () =>
      activeGoalChatId ? projectGoals.find((g) => g.id === activeGoalChatId) ?? null : null,
    [activeGoalChatId, projectGoals],
  );
  const goalChatDetail =
    activeGoalChatId && selectedGoalDetail?.id === activeGoalChatId ? selectedGoalDetail : null;
  const goalChatHeaderGoal: GoalSummary | null = goalChatGoal ?? goalChatDetail;
  const goalChatStatus = goalChatDetail?.status ?? goalChatGoal?.status ?? null;
  const goalChatSessions = useMemo(
    () =>
      goalTranscript && goalTranscript.goalId === activeGoalChatId
        ? [...goalTranscript.sessions].sort((a, b) => a.seq - b.seq)
        : EMPTY_GOAL_TRANSCRIPT_SESSIONS,
    [goalTranscript, activeGoalChatId],
  );
  const goalChatCurrentSessionId =
    goalTranscript && goalTranscript.goalId === activeGoalChatId
      ? goalTranscript.currentRunnerSessionId
      : null;
  const goalChatLatestSession =
    goalChatSessions.length > 0 ? goalChatSessions[goalChatSessions.length - 1] : null;
  const goalChatLatestSessionId =
    goalChatCurrentSessionId ?? goalChatLatestSession?.sessionId ?? null;
  goalQueueSessionIdRef.current = isGoalChatOpen ? goalChatLatestSessionId : null;

  // Generations are stitched oldest-first with a divider per context handover;
  // the newest generation also merges live WS events (deduped by event id).
  const goalChatEvents = useMemo<SessionEvent[]>(() => {
    if (!activeGoalChatId) return EMPTY_SESSION_EVENTS;
    const out: SessionEvent[] = [];
    for (const gen of goalChatSessions) {
      if (gen.seq > 1) {
        out.push({
          id: `goal-chat-handover-${gen.sessionId}`,
          sessionId: gen.sessionId,
          seq: 0,
          type: 'divider',
          payload: {},
          usage: null,
          createdAt: gen.createdAt,
          dividerKind: 'new_conversation',
          dividerText: t('上下文交接 #{n}', { n: gen.seq - 1 }),
        });
      }
      const live = eventsBySession[gen.sessionId] ?? [];
      const seen = new Set(gen.events.map((e) => e.id));
      out.push(...gen.events, ...live.filter((e) => !seen.has(e.id)));
    }
    return out;
  }, [activeGoalChatId, goalChatSessions, eventsBySession, lang]);

  const goalChatStreamingText =
    isGoalChatOpen && goalChatLatestSessionId
      ? streamBySession[goalChatLatestSessionId] ??
        (goalChatCurrentSessionId === goalChatLatestSessionId
          ? goalChatLatestSession?.streamingText ?? ''
          : '')
      : '';
  const goalChatOperators = useMemo(
    () =>
      activeGoalChatId
        ? operators.filter((o) => o.goalId === activeGoalChatId)
        : EMPTY_GOAL_OPERATORS,
    [operators, activeGoalChatId],
  );
  const goalChatResumable = isGoalChatOpen && isGoalChatResumable(goalChatStatus);
  const goalChatHint = isGoalChatOpen ? goalChatComposerHint(goalChatStatus) : null;
  const goalChatTimelineStatus: SessionStatus =
    goalChatStatus === 'running' ? 'running' : 'idle';

  const sessionEvents = isGoalChatOpen
    ? goalChatEvents
    : activeSession
      ? eventsBySession[activeSession.id] ?? []
      : EMPTY_SESSION_EVENTS;
  const streamingText = isGoalChatOpen
    ? goalChatStreamingText
    : activeSession
      ? streamBySession[activeSession.id] ?? ''
      : '';
  const activeQueue = isGoalChatOpen
    ? goalChatLatestSessionId
      ? queueBySession[goalChatLatestSessionId] ?? EMPTY_QUEUE
      : EMPTY_QUEUE
    : activeSession
      ? queueBySession[activeSession.id] ?? []
      : EMPTY_QUEUE;
  const sessionRunning = isGoalChatOpen
    ? goalChatStatus === 'running'
    : activeSession?.status === 'running' || activeSession?.status === 'queued';
  const sessionPendingApproval = activeSession
    ? approvals.find((a) => a.sessionId === activeSession.id) ?? null
    : null;

  // Commander resilience views for the active session.
  const isCommanderSession = activeSession?.role === 'commander';
  const activeHandoverStatus = activeSession ? handoverBySession[activeSession.id] ?? null : null;

  // Readable node / harness binding for the Operator topbar and approval chip.
  const activeNodeDisplayName = activeSession
    ? resolveNodeDisplayName(nodes, activeSession.nodeId)
    : '';
  const activeSessionHarnessLabel = activeSession
    ? resolveHarnessDisplayLabel(engines, harnessById, activeSession.harnessId)
    : '';
  const pendingApprovalNodeName = sessionPendingApproval
    ? resolveNodeDisplayName(nodes, sessionPendingApproval.nodeId)
    : '';

  // Global-chat entry dot: use the live session status while the workspace is
  // open, otherwise the status tracked from WS updates in the background.
  const globalRunning =
    (isGlobalActive ? commander?.status : globalCommanderStatus) === 'running';
  // Show the pelican welcome instead of the generic timeline when the global
  // conversation has no visible history yet (and is not actively working).
  const globalChatEmpty =
    isGlobalActive &&
    sessionEvents.length === 0 &&
    !streamingText &&
    !sessionRunning &&
    !sessionPendingApproval;

  // Executing/queued/awaiting-approval work in the current project blocks opening a
  // new conversation: count Operator sessions plus the current Commander.
  const projectActiveCount = useMemo(() => {
    const isActive = (s: Session['status']) =>
      s === 'running' || s === 'queued' || s === 'waiting_approval';
    const operatorActive = operators.filter((o) => isActive(o.status)).length;
    const commanderActive = commander && isActive(commander.status) ? 1 : 0;
    return operatorActive + commanderActive;
  }, [operators, commander]);

  const isSessionWorking = activeSession?.status === 'running' || activeSession?.status === 'queued';
  const isSessionEmpty =
    !isSessionWorking && sessionEvents.length === 0 && !streamingText && !sessionPendingApproval;
  const isChatEmpty = isChatView && (!activeSession || isSessionEmpty);

  // Perched-mascot state + floating-capsule context strip data.
  const mascotState: PelicanMascotState = isSessionWorking ? 'working' : composerFocused ? 'focus' : 'idle';
  const onlineNodeCount = nodes.filter((n) => n.status === 'online').length;
  const composerBranch =
    activeSession?.role === 'operator' ? activeSession.branch : activeProject?.defaultBranch ?? 'main';
  const composerProjectName = cleanDisplayPath(activeProject?.name) || t('未选择项目');
  const composerContextTitle = isGlobalActive
    ? `${composerProjectName} · ${cleanDisplayPath(globalProject?.repoPath)} · ${t('{n} 个在线节点', { n: onlineNodeCount })}`
    : `${composerProjectName} · ${protectMainBranch ? '🔒 ' : ''}${composerBranch} · ${t('{n} 个在线节点', { n: onlineNodeCount })}`;
  const hasComposerDraft =
    composerText.trim().length > 0 || pendingImages.length > 0 || pendingFiles.length > 0;

  const handleQuickPrompt = useCallback((text: string) => {
    const draftKey = activeDraftKeyRef.current;
    if (!draftKey) return;
    setComposerDrafts((prev) => setComposerDraftText(prev, draftKey, text));
    composerInputRef.current?.focus();
  }, []);

  const compacting = Boolean(activeSession && compactingSessionId === activeSession.id);
  const compactSupported = activeHarness?.supportsCompact === true;
  const isBlankConversation = !activeSession?.providerSessionId;
  const compactDisabledReason = !activeSession
    ? t('请先选择对话')
    : !compactSupported
      ? (activeHarness?.compactUnsupportedReason ? t(activeHarness.compactUnsupportedReason) : t('当前引擎不支持原生会话压缩'))
      : compacting
        ? t('正在压缩当前对话...')
        : isSessionWorking
          ? t('会话正在运行中，请等待本轮完成或先停止后再压缩')
          : isBlankConversation
            ? t('空白对话无需压缩')
            : null;

  const handleCompactSession = async () => {
    if (!activeSession) return;
    if (compactingSessionId) return;
    if (isSessionWorking) {
      showToast(t('当前对话正在执行中，请等待完成或先停止后再压缩'));
      return;
    }
    if (isBlankConversation) {
      showToast(t('空白对话无需压缩'));
      return;
    }
    if (!activeHarness?.supportsCompact) {
      showToast(activeHarness?.compactUnsupportedReason ? t(activeHarness.compactUnsupportedReason) : t('当前引擎不支持原生会话压缩'));
      return;
    }
    const sid = activeSession.id;
    setCompactingSessionId(sid);
    try {
      const res = await api.compactSession(sid);
      // Merge the returned event optimistically; the WS broadcast dedupes by id.
      applySessionEventsUpdate(sid, (list) => appendSessionEventBounded(list, res.event));
      setCommanderSessions((prev) => prev.map((c) => (c.id === res.session.id ? res.session : c)));
      setCommander((cur) => (cur && cur.id === res.session.id ? res.session : cur));
      showToast(t('对话已压缩'));
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('压缩失败，请稍后重试'));
    } finally {
      setCompactingSessionId((cur) => (cur === sid ? null : cur));
    }
  };

  // Switching sessions: reset the "stick to bottom" intent and jump to the bottom
  // instantly (before paint) so we never animate from the top.
  useLayoutEffect(() => {
    const sid = activeSession?.id ?? null;
    if (sid && sid !== prevSessionIdRef.current) {
      prevSessionIdRef.current = sid;
      stickToBottomRef.current = true;
      scrollChatToBottom();
    }
  }, [activeSession?.id, scrollChatToBottom]);

  // New events / first history load / streaming increments / status transitions
  // (e.g. running|queued mounting the ThinkingIndicator): only follow the bottom
  // when the user is already pinned there, and use an instant jump (no smooth).
  useLayoutEffect(() => {
    if (stickToBottomRef.current) scrollChatToBottom();
  }, [activeSession?.id, activeSession?.status, sessionEvents.length, streamingText, scrollChatToBottom]);

  // Hide the jump-to-bottom button whenever the session changes.
  useEffect(() => {
    setShowJumpBottom(false);
  }, [activeSession?.id]);

  // Composer auto-grow: fit the textarea to its content (capped by CSS max-height).
  useLayoutEffect(() => {
    const el = composerInputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
  }, [composerText, activeDraftKey, activeSession?.id]);

  // Press "/" anywhere (outside inputs) to focus the composer.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !e.isComposing) {
        const target = e.target as HTMLElement | null;
        const focusedEditable = Boolean(target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)));
        const canSteerNext = !hasComposerDraft && activeQueue.length > 0 && !newOperatorOpen && !addProjectOpen && !editProjectId && !taskCapsOpen && view !== 'settings';
        if (!focusedEditable && canSteerNext) {
          e.preventDefault();
          void handleSteerQueued(activeQueue[0].id);
        }
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key !== '/') return;
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      const input = composerInputRef.current;
      if (!input) return;
      e.preventDefault();
      input.focus();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [addProjectOpen, activeQueue, editProjectId, hasComposerDraft, handleSteerQueued, newOperatorOpen, taskCapsOpen, view]);

  // Expose the frameless desktop chrome-bar height to body-portaled overlays
  // (e.g. ImageLightbox), which sit outside the .app-shell subtree.
  useEffect(() => {
    const root = document.documentElement;
    root.style.setProperty(
      '--desktop-titlebar-height',
      platform.isDesktop ? '40px' : '0px',
    );
    return () => {
      root.style.removeProperty('--desktop-titlebar-height');
    };
  }, [platform.isDesktop]);

  // Desktop shell marker + per-OS class drives the frameless title-bar drag regions.
  const desktopPlatformClass =
    platform.desktopPlatform === 'darwin'
      ? 'desktop-mac'
      : platform.desktopPlatform === 'win32'
        ? 'desktop-win'
        : platform.desktopPlatform === 'linux'
          ? 'desktop-linux'
          : '';
  const desktopShellClass = platform.isDesktop
    ? `is-desktop ${desktopPlatformClass}`.trim()
    : '';
  const commanderHarness = commander ? harnessById.get(commander.harnessId) : undefined;
  const commanderModelName = commander
    ? commanderHarness?.models.find((m) => m.id === commander.modelId)?.name ?? commander.modelId
    : '';

  // Restrained inline status for the auto-saving project edit modal.
  const editFieldError = editProjNameError || editProjPathError;
  const editSaveHint = editProjSaving
    ? { text: t('保存中…'), error: false, title: '' }
    : editProjFooterError
      ? { text: editProjFooterError, error: true, title: editProjFooterError }
      : editFieldError
        ? null
        : editProjSaved
          ? { text: t('已自动保存'), error: false, title: '' }
          : null;

  return (
    <div
      className={`app-shell ${appEnv === 'dev' ? 'is-dev-env' : ''} ${!inspectorOpen ? 'inspector-collapsed' : ''} ${isUsageOpen ? 'is-usage-view' : ''} ${sidebarResizing ? 'is-resizing' : ''} ${desktopShellClass}`}
      style={{ '--sidebar-w': `${sidebarWidth}px` } as CSSProperties}
    >
      {/* ==================== 40px FULL-WIDTH WINDOW CHROME BAR ==================== */}
      <header className="app-chrome-bar">
        <div className="app-chrome-left">
          <button
            type="button"
            className="brand-home"
            title={t('Super Agent · 多节点多引擎 AI 编程调度平台')}
            onClick={openCommander}
          >
            <BrandLogo size={18} />
            <span className="brand-name">Super Agent</span>
          </button>
        </div>
        <div className="app-chrome-actions">
          <button
            type="button"
            className="lang-toggle"
            title={t('切换语言')}
            aria-label={t('切换语言')}
            onClick={toggleLang}
          >
            <span className={lang === 'zh' ? 'on' : ''}>中</span>
            <span className={lang === 'en' ? 'on' : ''}>EN</span>
          </button>
        </div>
      </header>

      <div className="app-body">
      {/* ==================== SINGLE-COLUMN SIDEBAR (276px) ==================== */}
      <aside className="sidebar" aria-label={t('项目与会话导航')}>
        {/* Hidden drag handle on the right edge: drag to resize (240–420px),
            double-click to reset to the 276px default. */}
        <div
          className={`sidebar-resizer ${sidebarResizing ? 'is-dragging' : ''}`}
          role="separator"
          aria-orientation="vertical"
          aria-label={t('调整侧边栏宽度')}
          title={t('拖动调整宽度，双击重置')}
          onMouseDown={beginSidebarResize}
          onDoubleClick={resetSidebarWidth}
        />

        {/* Pelican-themed global-chat entry — sits above the project list;
            not counted among projects. */}
        <section className="sidebar-global-chat" aria-label={t('鹈鹕助理')}>
          <GlobalChatEntry active={isGlobalActive && workspaceView === 'commander'} running={globalRunning} onClick={openGlobalChat} />
        </section>

        {/* Persistent project area (capped height with internal scroll) */}
        <section className="sidebar-projects" aria-label={t('项目')}>
          <div className="sidebar-section-head">
            <span className="section-label">
              {t('项目')}
              <span className="section-count">{orderedProjects.length}</span>
            </span>
            <button
              type="button"
              className="sec-add-btn"
              title={t('新建 / 导入项目')}
              aria-label={t('新建 / 导入项目')}
              onClick={() => setAddProjectOpen(true)}
            >
              <IconPlus size={14} />
            </button>
          </div>
          <div className="project-list">
            {orderedProjects.map((p, idx) => {
              const slot = idx % PROJECT_TINTS.length;
              const tint = PROJECT_TINTS[slot];
              const isActive = p.id === activeProjectId;
              return (
                <button
                  key={p.id}
                  type="button"
                  className={`project-item ${isActive ? 'active' : ''}`}
                  data-proj-color={slot}
                  style={{ '--proj-accent': tint.hex, '--proj-rgb': tint.rgb } as CSSProperties}
                  title={t('{name}\n分支：{branch}\n路径：{path}', {
                    name: cleanDisplayPath(p.name),
                    branch: p.defaultBranch,
                    path: cleanDisplayPath(p.repoPath),
                  })}
                  onClick={() => switchProject(p.id)}
                >
                  <span className="project-dot" aria-hidden="true" />
                  <span className="project-label">{cleanDisplayPath(p.name)}</span>
                  {p.runningCount > 0 && (
                    <span className="project-badge" title={t('{n} 个任务运行中', { n: p.runningCount })}>
                      <span className="project-badge-pulse" aria-hidden="true" />
                      <span className="project-badge-count">{p.runningCount > 99 ? '99+' : p.runningCount}</span>
                    </span>
                  )}
                  <span
                    className="project-edit"
                    role="button"
                    title={t('编辑项目')}
                    onClick={(e) => {
                      e.stopPropagation();
                      openEditProject(p);
                    }}
                  >
                    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
                      <path d="M12 20h9" />
                      <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z" />
                    </svg>
                  </span>
                </button>
              );
            })}
            {boundProjects.length === 0 ? (
              <div className="empty-note sidebar-empty-note">
                {t('暂无项目')}
              </div>
            ) : orderedProjects.length === 0 ? (
              <div className="empty-note sidebar-empty-note sidebar-empty-projects">
                <span>{t('所有项目已隐藏')}</span>
                <button
                  type="button"
                  className="sidebar-empty-projects-btn"
                  onClick={() => openSettings('projects', view)}
                >
                  {t('前往项目管理')}
                </button>
              </div>
            ) : hiddenProjects.length > 0 ? (
              <button
                type="button"
                className="sidebar-hidden-projects-btn"
                title={t('点击打开设置中的项目管理')}
                onClick={() => openSettings('projects', view)}
              >
                {t('已隐藏 {n}', { n: hiddenProjects.length })}
              </button>
            ) : null}
          </div>
        </section>

        {/* Project-level Commander + project Operators; global view shows only */}
        {/* the Operators list so it can be inspected without leaving Pelican. */}
        {(!isGlobalActive || operators.length > 0) && (
        <>
          {isGlobalActive ? null : (
            <>
            {/* Commander — single primary entry; history switching lives in the topbar */}
            <section className="sidebar-conversations" aria-label="Commander">
              <div className="conversation-list">
                {commander ? (
                  <button
                    type="button"
                    className={`commander-card ${workspaceView === 'commander' ? 'active' : ''}`}
                    title={`Commander · ${commanderModelName}`}
                    onClick={openCommander}
                  >
                    <span className="commander-icon" aria-hidden="true">
                      <IconShield size={16} />
                    </span>
                    <span className="commander-title">Commander</span>
                    {(commander.status === 'running' ||
                      commander.status === 'waiting_approval' ||
                      commander.status === 'failed') && (
                      <span className={`commander-status ${commander.status}`} aria-hidden="true" />
                    )}
                    <span className="commander-model" title={commanderModelName}>
                      {commanderModelName}
                    </span>
                  </button>
                ) : (
                  <div className="conversation-empty">{t('暂无对话')}</div>
                )}
              </div>
            </section>
            </>
          )}

        {/* OPERATORS task area fills all remaining vertical space */}
        <section className="sidebar-operators" aria-label="Operators">
          <div className="sidebar-section-head">
            <span className="section-label op-section-label">
              {t('执行者')}
              <span className="section-count">{operators.length}</span>
              {operatorRunningCount > 0 && (
                <span className="op-live" title={t('{n} 个任务运行中', { n: operatorRunningCount })}>
                  <span className="op-status running" aria-hidden="true" />
                  {operatorRunningCount}
                </span>
              )}
            </span>
            <div className="op-head-actions">
              <button
                type="button"
                className="sec-clean-btn"
                title={t('清理已结束的执行者（保留运行中与已置顶）')}
                aria-label={t('清理已结束的执行者（保留运行中与已置顶）')}
                disabled={cleanableOpCount === 0 || cleaningOps}
                onClick={() => void handleCleanupOperators()}
              >
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M14 3l7 7" />
                  <path d="M11.5 5.5l7 7" />
                  <path d="M10 7l-6 6c-.6.6-.6 1.5 0 2l5 5c.6.6 1.5.6 2 0l6-6" />
                  <path d="M6 14l4 4" />
                </svg>
              </button>
              <button
                type="button"
                className="sec-add-btn"
                title={t('手动新建 Operator')}
                aria-label={t('手动新建 Operator')}
                disabled={!activeProject}
                onClick={() => setNewOperatorOpen(true)}
              >
                <IconPlus size={14} />
              </button>
            </div>
          </div>
          <div className="operator-list" ref={operatorListRef}>
            {operators.length === 0 ? (
              <div className="empty-note sidebar-empty-note">
                {t('暂无任务')}
              </div>
            ) : (
              pagedOperators.map((op) => {
                const nodeName = resolveNodeDisplayName(nodes, op.nodeId);
                const compactNode = compactNodeName(nodeName);
                const opHarness = harnessById.get(op.harnessId);
                const opAdapterId = opHarness?.adapterId ?? '';
                const engineName = engineDisplayName(
                  engines,
                  opAdapterId,
                  opHarness?.name || opAdapterId || op.harnessId,
                );
                const badge = harnessBadgeState(opAdapterId || op.harnessId);
                const shortModel = shortModelName(op.modelId);
                const updatedAt = op.updatedAt || op.createdAt;
                const relativeTime = formatRelativeTime(updatedAt);
                const isRunning = op.status === 'running';
                // Long-running Goal ownership: only Goal-bound Operators carry the badge.
                const goalId = op.goalId ?? '';
                const goalName = op.goalTitle || goalId;
                const goalBadgeTitle = t('长程任务：{title} ({id})', {
                  title: op.goalTitle || '',
                  id: goalId,
                });
                // Warning radar: only a still-running Operator keeps the amber top boost.
                const opWarned = Boolean(warningsBySession[op.id]) && op.status === 'running';
                return (
                  <div
                    key={op.id}
                    className={`operator-item op-item ${view === 'operator' && selectedOperatorId === op.id ? 'active' : ''} ${opWarned ? 'op-item-warned' : ''}`}
                    onClick={() => openOperator(op.id)}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      openOperatorDetail(op);
                    }}
                  >
                    {/* Row 1: status dot + title; hover reveals 2 icon buttons
                        (pin toggle + details) that overlay the right side. */}
                    <div className="op-row-1">
                      <span className={`op-status ${op.status}`} aria-hidden="true" />
                      {op.pinned && (
                        <span className="op-pin-flag" title={t('已置顶')} aria-label={t('已置顶')}>
                          <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                            <path d="M12 17v5" />
                            <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6h1a2 2 0 0 0 0-4H8a2 2 0 0 0 0 4h1z" />
                          </svg>
                        </span>
                      )}
                      <span className="op-title" title={op.title}>
                        {op.title}
                      </span>
                      {isRunning ? (
                        <span className="op-spinner" aria-hidden="true" />
                      ) : relativeTime ? (
                        <span className="op-time" title={updatedAt}>{relativeTime}</span>
                      ) : null}
                      <div className="op-actions" onClick={(e) => e.stopPropagation()}>
                        <button
                          type="button"
                          className={`op-action ${op.pinned ? 'is-pinned' : ''}`}
                          title={op.pinned ? t('取消置顶') : t('置顶')}
                          aria-label={op.pinned ? t('取消置顶') : t('置顶')}
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleTogglePinOperator(op);
                          }}
                        >
                          <svg width="12" height="12" viewBox="0 0 24 24" fill={op.pinned ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <path d="M12 17v5" />
                            <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6h1a2 2 0 0 0 0-4H8a2 2 0 0 0 0 4h1z" />
                          </svg>
                        </button>
                        <button
                          type="button"
                          className="op-action"
                          title={t('详情与管理')}
                          aria-label={t('详情与管理')}
                          onClick={(e) => {
                            e.stopPropagation();
                            openOperatorDetail(op);
                          }}
                        >
                          <IconMore size={12} />
                        </button>
                      </div>
                    </div>
                    {/* Row 2: low-saturation engine pill + compact node · short model. */}
                    <div
                      className="op-row-2"
                      title={`${engineName} · ${nodeName} · ${op.modelId}\n${t('节点')} ${op.nodeId} · ${t('引擎')} ${op.harnessId}`}
                    >
                      <span
                        className={`op-engine-pill is-${badge.cls}`}
                        title={`${engineName} (${op.harnessId})`}
                      >
                        {badge.text}
                      </span>
                      <span className="op-node-name" title={`${nodeName} (${op.nodeId})`}>{compactNode}</span>
                      {shortModel && (
                        <>
                          <span className="op-meta-sep" aria-hidden="true">·</span>
                          <span className="op-model-name" title={op.modelId}>{shortModel}</span>
                        </>
                      )}
                      {op.pinned && (
                        <span
                          className="op-resident-badge"
                          title={t('常驻专家：Commander 可重复调用，取消置顶即结束')}
                        >
                          {t('常驻')}
                        </span>
                      )}
                      {goalId && (
                        <span className="op-goal-badge" title={goalBadgeTitle}>
                          {t('长程')} · {goalName}
                        </span>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
          {operatorPageCount > 1 && (
            <div className="op-pager" aria-label={t('任务分页')}>
              <button
                type="button"
                className="op-pager-btn"
                title={t('上一页')}
                disabled={operatorPage <= 1}
                onClick={() => setOperatorPage((p) => Math.max(1, p - 1))}
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="m15 18-6-6 6-6" />
                </svg>
              </button>
              <span className="op-pager-label" title={t('第 {page} / {total} 页', { page: operatorPage, total: operatorPageCount })}>
                <span className="op-pager-cur">{operatorPage}</span>
                <span className="op-pager-sep">/</span>
                <span>{operatorPageCount}</span>
              </span>
              <button
                type="button"
                className="op-pager-btn"
                title={t('下一页')}
                disabled={operatorPage >= operatorPageCount}
                onClick={() => setOperatorPage((p) => Math.min(operatorPageCount, p + 1))}
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="m9 18 6-6-6-6" />
                </svg>
              </button>
            </div>
          )}
        </section>
        </>
        )}

        {/* Bottom-aligned footer: usage + settings ghost rows sunk to the lower-left corner. */}
        <div className="sidebar-footer">
          <button
            type="button"
            className={`sidebar-settings-btn ${view === 'usage' ? 'active' : ''}`}
            title={t('用量统计 · Token 消耗与费用')}
            onClick={() => setView('usage')}
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M4 20V10" />
              <path d="M10 20V4" />
              <path d="M16 20v-7" />
              <path d="M21 20H3" />
            </svg>
            <span className="sidebar-settings-label">{t('用量统计')}</span>
          </button>
          <button
            type="button"
            className={`sidebar-settings-btn ${view === 'settings' ? 'active' : ''}`}
            title={t('设置 · 凭据与模型 / 执行节点 / 通知（{n} 个可用模型）{alert}', {
              n: enabledModelCount,
              alert: hasSidebarAlert ? t(' · 有离线节点或待审批') : '',
            })}
            onClick={toggleSettings}
          >
            <IconSettings size={15} />
            <span className="sidebar-settings-label">{t('设置')}</span>
            {hasSidebarAlert && <span className="settings-alert-dot" aria-hidden="true" />}
          </button>
        </div>
      </aside>

      {/* Centered "Operator 详情与管理" modal (plan A). */}
      {detailOperator &&
        (() => {
          const node = nodes.find((n) => n.id === detailOperator.nodeId);
          const harness = harnessById.get(detailOperator.harnessId);
          return (
            <OperatorDetailModal
              op={detailOperator}
              engines={engines}
              harness={harness}
              node={node}
              workspaceType={activeProject?.workspaceType}
              onRolledBack={() => void refreshProjectDiff()}
              onCopy={copyText}
              onTogglePin={handleTogglePinOperator}
              onRenamed={handleOperatorRenamed}
              onDeleted={handleOperatorDeleted}
              onClose={() => setOperatorDetailId(null)}
            />
          );
        })()}

      {/* ==================== CENTER MAIN PANEL ==================== */}
      <main className={`main-panel ${isChatEmpty ? 'is-empty' : ''}`}>
        {isUsageOpen && (
          <UsageView
            projects={usageProjects}
            onOpenCredentials={() => openSettings('credentials', 'usage')}
            onToast={showToast}
          />
        )}

        {view === 'commander' && activeProject && (
          <GoalFloatingCard
            goals={projectGoals}
            selectedGoalId={selectedGoalId}
            selectedGoalDetail={selectedGoalDetail}
            loadingDetail={loadingGoalDetail}
            onSelectGoal={handleSelectGoal}
            onGoalAction={handleGoalAction}
            onOpenReport={loadGoalReport}
            onOpenPlan={loadGoalPlan}
            onOpenRunner={openGoalRunner}
            onOpenGoalChat={openGoalChat}
            hidden={Boolean(activeGoalChatId)}
            goalEvents={goalHudEvents}
            goalOperators={goalHudOperators}
            onSelectOperator={openGoalOperator}
          />
        )}

        {isChatView && !activeSession && !isGlobalActive && (
          <div className="chat-empty-wrap">
            <BrandEmptyState subtitle={t(WELCOME_SUBTITLE)}>
              <button className="btn btn-primary btn-sm" onClick={() => setAddProjectOpen(true)}>
                {t('+ 添加本地项目')}
              </button>
            </BrandEmptyState>
          </div>
        )}

        {isChatView && !activeSession && isGlobalActive && (
          <GlobalChatWelcome />
        )}

        {isChatView && activeSession && (
          <>
            <header className="topbar">
              <div className="topbar-left">
                <span
                  className={`topbar-title${activeSession.role === 'commander' ? ' topbar-title-fixed' : ''}`}
                >
                  {isGlobalActive && activeSession.role === 'commander' ? (
                    <span className="topbar-global-title">
                      <PelicanMascot size={20} className="topbar-global-logo" />
                      <span>{t('鹈鹕助理')}</span>
                    </span>
                  ) : activeSession.role === 'commander' ? (
                    'Commander'
                  ) : (
                    activeSession.title
                  )}
                </span>
                {!isGlobalActive && activeProject && (
                  <WorkspaceTopologyBadge
                    project={activeProject}
                    onProjectUpdated={handleWorkspaceProjectUpdated}
                    onNotice={handleWorkspaceNotice}
                  />
                )}
                {activeSession.role === 'commander' ? (
                  // Commander / 鹈鹕助理：可直接跨引擎切换（含池成员过滤 + 跨引擎二次确认）。
                  <CommanderEngineSwitcher
                    harnesses={globalHarnesses.length ? globalHarnesses : projectHarnesses}
                    nodes={nodes}
                    engines={engines}
                    allowedRoutes={commanderAllowedRoutes}
                    projectId={isGlobalActive ? undefined : activeSession.projectId}
                    defaultHarnessId={commanderDefaultHarnessId}
                    defaultModelId={commanderDefaultModelId}
                    defaultCredentialId={commanderDefaultCredentialId}
                    currentHarnessId={activeSession.harnessId}
                    currentModelId={activeSession.modelId}
                    nodeNameMap={nodeNameMap}
                    title={isGlobalActive ? t('鹈鹕助理') : t('当前项目')}
                    disabled={isSessionWorking || switchingCommanderEngine}
                    onSelect={(harnessId, modelId, credentialId) => {
                      void handleSelectCommanderEngine(harnessId, modelId, credentialId);
                    }}
                    onManagePool={() => openSettings('commander', view)}
                  />
                ) : (
                  (() => {
                    // Operators only ever see the enabled subset of the engine's models.
                    const baseModels = (activeHarness?.models ?? []).filter((m) => m.enabled);
                    const seen = new Set(baseModels.map((m) => m.id));
                    const isDefaultForEngine = (id: string) =>
                      id === commanderDefaultModelId &&
                      (!commanderDefaultHarnessId || activeHarness?.id === commanderDefaultHarnessId);
                    const labelFor = (id: string, name: string) =>
                      isDefaultForEngine(id) ? `${name} · ${t('默认')}` : name;
                    const modelOptions: Array<{ value: string; label: string }> = baseModels.map((m) => ({
                      value: m.id,
                      label: labelFor(m.id, m.name),
                    }));
                    if (activeSession.modelId && !seen.has(activeSession.modelId)) {
                      modelOptions.unshift({
                        value: activeSession.modelId,
                        label: labelFor(activeSession.modelId, activeSession.modelId),
                      });
                    }
                    if (modelOptions.length <= 1) {
                      return (
                        <span
                          className="chip mono"
                          title={activeHarness?.unavailableReason ? t(activeHarness.unavailableReason) : undefined}
                        >
                          {modelOptions[0]?.label ?? activeSession.modelId}
                        </span>
                      );
                    }
                    return (
                      <ChipSelect
                        mono
                        value={activeSession.modelId}
                        disabled={activeHarness?.availability === 'unavailable'}
                        title={activeHarness?.unavailableReason ? t(activeHarness.unavailableReason) : undefined}
                        menuTitle={t('切换模型')}
                        options={modelOptions}
                        onChange={(modelId) => {
                          void api.updateSession(activeSession.id, { modelId });
                        }}
                      />
                    );

                  })()
                )}
                {activeHarness && harnessAvailabilityBadge(activeHarness)}
                {activeSession.role === 'commander' && (
                  <button
                    className="chip clickable mono"
                    title={t(
                      '当前项目可用 {models} 个 Operator 模型（{routes} 条可执行路由），点击配置模型与调度策略',
                      {
                        models: projectOperatorModelCounts.enabledModelCount,
                        routes: projectOperatorModelCounts.routeCount,
                      },
                    )}
                    onClick={() => setTaskCapsOpen(true)}
                  >
                    {t('Operator 模型 ({n})', { n: projectOperatorModelCounts.enabledModelCount })}
                  </button>
                )}
                {activeSession.role === 'operator' && (
                  <>
                    {/* One-click Operator ID copy pill (mono, next to the title). */}
                    <button
                      type="button"
                      className="chip clickable mono topbar-id-chip"
                      title={t('点击复制 Operator ID')}
                      onClick={() => void copyOperatorId(activeSession.id)}
                    >
                      {activeSession.id}
                      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <rect x="9" y="9" width="12" height="12" rx="2" />
                        <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                      </svg>
                    </button>
                    <span
                      className="topbar-operator-binding"
                      title={t('节点：{node}（{nodeId}） · 引擎：{harness}（{harnessId}）', {
                        node: activeNodeDisplayName,
                        nodeId: activeSession.nodeId,
                        harness: activeSessionHarnessLabel,
                        harnessId: activeSession.harnessId,
                      })}
                    >
                      <span className="topbar-operator-node">{activeNodeDisplayName}</span>
                      <span className="topbar-operator-sep" aria-hidden="true">·</span>
                      <span className="topbar-operator-harness">{activeSessionHarnessLabel}</span>
                    </span>
                  </>
                )}
              </div>

              <div className="topbar-right">
                {historyGoals.length > 0 && (
                  <button
                    type="button"
                    className="chip clickable compact-action"
                    title={t('查看本项目长程任务历史')}
                    onClick={() => setGoalHistoryOpen(true)}
                  >
                    {t('长程历史 ({n})', { n: historyGoals.length })}
                  </button>
                )}
                {activeSession.role === 'commander' && commanderSessions.length >= 2 && (
                  <ChipSelect
                    className="topbar-history"
                    align="end"
                    value={selectedCommanderId ?? commanderSessions[0]?.id ?? ''}
                    title={t('历史会话切换')}
                    menuTitle={t('历史会话切换')}
                    options={commanderSessions.map((cs) => ({ value: cs.id, label: cs.title || 'Commander' }))}
                    onChange={(id) => selectCommanderSession(id)}
                  />
                )}
                {supportsCommanderCompactOverride(activeSession.role) && (
                  <ChipSelect
                    align="end"
                    value={commanderCompactSelectValue(activeSession.contextCompactLevel ?? null)}
                    title={t('Commander 上下文压缩阈值')}
                    menuTitle={t('Commander 上下文压缩阈值')}
                    options={commanderCompactSelectOptions(commanderCompactDefault)}
                    onChange={(value) => {
                      void changeCommanderCompactLevel(commanderCompactLevelFromSelect(value));
                    }}
                  />
                )}
                {activeSession.role === 'commander' && (
                  <button
                    type="button"
                    className={`chip clickable compact-action ${resettingContext ? 'is-busy' : ''}`}
                    disabled={!activeProject || resettingContext || projectActiveCount > 0}
                    title={
                      !activeProject
                        ? t('请先选择项目')
                        : projectActiveCount > 0
                          ? t('当前项目仍有 {n} 个执行中的任务，请等待完成或停止后再开启新对话', { n: projectActiveCount })
                          : t('开启新对话（保留历史消息，重置上下文）')
                    }
                    onClick={() => void handleResetContext()}
                  >
                    {resettingContext ? t('重置中…') : t('+ 新对话')}
                  </button>
                )}
                <button
                  type="button"
                  className={`chip clickable compact-action ${compacting ? 'is-busy' : ''}`}
                  disabled={compactDisabledReason !== null}
                  title={compactDisabledReason ?? t('使用当前引擎原生能力压缩对话上下文')}
                  onClick={() => void handleCompactSession()}
                >
                  {compacting && <span className="spinning compact-spinner" aria-hidden="true">⟳</span>}
                  {compacting ? t('压缩中…') : t('压缩对话')}
                </button>
                <button
                  className="icon-btn"
                  onClick={() => setInspectorOpen((v) => !v)}
                  title={isGlobalActive ? t('切换右侧面板') : t('切换 Diff 面板')}
                >
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <rect x="3" y="3" width="18" height="18" rx="2" />
                    <line x1="15" y1="3" x2="15" y2="21" />
                  </svg>
                </button>
              </div>
            </header>

            {isGoalChatOpen && goalChatHeaderGoal && (
              <GoalChatHeader
                goal={goalChatHeaderGoal}
                detail={goalChatDetail}
                goals={selectVisibleGoals(projectGoals)}
                goalEvents={goalEventsByGoal[activeGoalChatId ?? ''] ?? EMPTY_GOAL_EVENTS}
                goalOperators={goalChatOperators}
                busyAction={goalChatBusy}
                runnerHarnesses={globalHarnesses.length ? globalHarnesses : projectHarnesses}
                runnerNodes={nodes}
                runnerEngines={engines}
                runnerAllowedRoutes={commanderAllowedRoutes}
                defaultRunnerHarnessId={commanderDefaultHarnessId}
                defaultRunnerModelId={commanderDefaultModelId}
                defaultRunnerCredentialId={commanderDefaultCredentialId}
                runnerNodeNameMap={nodeNameMap}
                switchingRunnerEngine={switchingGoalRunnerEngine}
                onSelectRunnerEngine={(harnessId, modelId, credentialId) => {
                  void handleSelectGoalRunnerEngine(
                    goalChatHeaderGoal.id,
                    harnessId,
                    modelId,
                    credentialId,
                  );
                }}
                onManageRunnerPool={() => openSettings('commander', view)}
                onBackToCommander={closeGoalChat}
                onSelectGoal={(goalId) => openGoalChat(goalId)}
                onGoalAction={handleGoalAction}
                onOpenPlan={loadGoalPlan}
                onOpenReport={loadGoalReport}
                onSelectOperator={(sessionId) => {
                  closeGoalChat();
                  openOperator(sessionId);
                }}
              />
            )}

            <div className="chat-scroll-stage">
              <div className="chat-scroll" ref={attachChatScroll} onScroll={handleChatScroll}>
                <div className="chat-inner">
                  {globalChatEmpty ? (
                    <GlobalChatWelcome />
                  ) : (
                    <ChatTimelineErrorBoundary
                      resetKey={activeSession.id}
                      onReload={() => {
                        const sid = activeSession.id;
                        void api
                          .getSessionEvents(sid, 0)
                          .then((res) => {
                            applySessionEventsUpdate(sid, (prevList) =>
                              mergeSessionEvents(prevList, res.events),
                            );
                            clearPendingDelta(sid);
                            setStreamBySession((prev) => ({
                              ...prev,
                              [sid]: appendStreamChunkBounded('', res.streamingText, MAX_STREAM_CHARS),
                            }));
                            if (res.queue) {
                              setQueueBySession((prev) => ({ ...prev, [sid]: res.queue ?? [] }));
                            }
                          })
                          .catch((err) => {
                            console.warn(`[web] failed to reload events for session ${sid}:`, err);
                          });
                      }}
                    >
                      <ChatTimeline
                        events={sessionEvents}
                        streamingText={streamingText}
                        status={isGoalChatOpen ? goalChatTimelineStatus : activeSession.status}
                        onQuickPrompt={handleQuickPrompt}
                        projectId={activeSession?.projectId ?? activeProject?.id ?? null}
                      />
                    </ChatTimelineErrorBoundary>
                  )}

                {activeSession.role === 'operator' && sessionPendingApproval && (
                  <div className="inline-approval">
                    <div className="inline-approval-head">
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 600, fontSize: 13 }}>
                        <span className="dot waiting_approval" />
                        <span>{t('等待执行确认')}</span>
                      </div>
                      <span
                        className="empty-note"
                        style={{ fontSize: 'var(--fs-micro)' }}
                        title={`${pendingApprovalNodeName} (${sessionPendingApproval.nodeId})`}
                      >
                        {pendingApprovalNodeName}
                      </span>
                    </div>
                    <div className="inline-approval-body">
                      <div className="cmd-box">
                        <div className="cmd-preview">
                          <span className="cmd-prompt">$</span>
                          {sessionPendingApproval.command}
                        </div>
                      </div>
                    </div>
                    <div className="inline-approval-foot">
                      <span className="empty-note">{sessionPendingApproval.tool}</span>
                      <div style={{ display: 'flex', gap: 6 }}>
                        <button
                          className="btn btn-sm btn-ghost-danger"
                          onClick={() => void handleResolveApproval(sessionPendingApproval.id, 'deny')}
                        >
                          {t('拒绝')}
                        </button>
                        <button
                          className="btn btn-sm"
                          onClick={() => void handleResolveApproval(sessionPendingApproval.id, 'allow_session')}
                        >
                          {t('本会话放行')}
                        </button>
                        <button
                          className="btn btn-sm btn-primary"
                          onClick={() => void handleResolveApproval(sessionPendingApproval.id, 'allow')}
                        >
                          {t('允许')}
                        </button>
                      </div>
                    </div>
                  </div>
                )}
                </div>
              </div>
            </div>

            {pendingApproval && !(activeSession.role === 'operator' && sessionPendingApproval?.id === pendingApproval.id) && (
              <div className="approval-dock">
                <div className="approval-banner">
                  <div className="approval-info">
                    <div className="approval-meta">
                      <span className="dot waiting_approval" />
                      <span style={{ fontWeight: 600, color: 'var(--text-primary)' }}>{t('等待确认')}</span>
                      <span>·</span>
                      <span className="approval-link" onClick={() => openOperator(pendingApproval.sessionId)}>
                        {pendingApproval.sessionId}
                      </span>
                    </div>
                    <div className="approval-cmd-inline" title={pendingApproval.command}>
                      <span className="cmd-prompt">$</span>
                      {pendingApproval.command}
                    </div>
                  </div>
                  <div className="approval-actions">
                    <button
                      className="btn btn-sm btn-ghost-danger"
                      onClick={() => void handleResolveApproval(pendingApproval.id, 'deny')}
                    >
                      {t('拒绝')}
                    </button>
                    <button
                      className="btn btn-sm"
                      onClick={() => void handleResolveApproval(pendingApproval.id, 'allow_session')}
                    >
                      {t('本会话放行')}
                    </button>
                    <button
                      className="btn btn-sm btn-primary"
                      onClick={() => void handleResolveApproval(pendingApproval.id, 'allow')}
                    >
                      {t('允许')}
                    </button>
                  </div>
                </div>
              </div>
            )}

            <div className="composer-wrap">
              {showJumpBottom && (
                <button type="button" className="jump-bottom" title={t('回到最新消息')} onClick={jumpChatToBottom}>
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M12 5v14" />
                    <path d="m19 12-7 7-7-7" />
                  </svg>
                  {t('最新消息')}
                </button>
              )}
              {isCommanderSession && activeHandoverStatus?.state === 'running' && (
                <HandoverProgressBar startedAt={activeHandoverStatus.startedAt} />
              )}
              {/* Shared shell: optional queue header + input area in one rounded frame. */}
              <div className={`composer-shell ${composerDragOver ? 'drag-over' : ''}`}>
              {/* Embedded pending-queue header, flush with the shell edges. */}
              {activeQueue.length > 0 && (
                <div
                  className={`queue-tray ${isGlobalActive ? 'has-mascot' : ''}`}
                  role="region"
                  aria-label={t('待发队列')}
                  onDragOver={(e) => {
                    e.preventDefault();
                    if (!composerDragOver) setComposerDragOver(true);
                  }}
                  onDragLeave={() => setComposerDragOver(false)}
                  onDrop={handleComposerDrop}
                >
                  <div className="queue-tray-list">
                    {activeQueue.map((item, idx) => {
                      const hasImage = Boolean(item.attachments && item.attachments.length > 0);
                      const source = (
                        item as QueuedMessageItem & {
                          source?: 'user' | 'commander' | 'patrol' | 'system';
                        }
                      ).source;
                      const sourceLabel =
                        source === 'commander'
                          ? t('Commander 追问')
                          : source === 'patrol'
                            ? t('巡查官')
                            : source === 'system'
                              ? t('系统')
                              : null;
                      return (
                        <div key={item.id} className={`queue-item ${idx === 0 ? 'is-next' : ''}`}>
                          <span className="queue-index" aria-hidden="true">{idx + 1}</span>
                          {sourceLabel && (
                            <span
                              className={`queue-source-badge is-${source}`}
                              title={sourceLabel}
                            >
                              {sourceLabel}
                            </span>
                          )}
                          <span className="queue-text" title={item.text}>
                            {item.text}
                          </span>
                          {hasImage && (
                            <span className="queue-attach-badge" title={t('图片')}>
                              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                <rect x="3" y="3" width="18" height="18" rx="2" />
                                <circle cx="8.5" cy="8.5" r="1.5" />
                                <path d="m21 15-5-5L5 21" />
                              </svg>
                              {item.attachments!.length}
                            </span>
                          )}
                          <div className="queue-actions">
                            <button
                              type="button"
                              className="queue-action queue-action-steer"
                              title={t('立即中止当前并发送')}
                              onClick={() => void handleSteerQueued(item.id)}
                            >
                              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                <path d="M13 2 3 14h9l-1 8 10-12h-9z" />
                              </svg>
                              {t('插队')}
                            </button>
                            <button
                              type="button"
                              className="queue-action queue-action-cancel"
                              title={t('取消排队')}
                              aria-label={t('取消排队')}
                              onClick={() => void handleRemoveQueued(item.id)}
                            >
                              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true">
                                <path d="M18 6 6 18M6 6l12 12" />
                              </svg>
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
              <div
                className={`composer ${composerDragOver ? 'drag-over' : ''}`}
                onDragOver={(e) => {
                  e.preventDefault();
                  if (!composerDragOver) setComposerDragOver(true);
                }}
                onDragLeave={() => setComposerDragOver(false)}
                onDrop={handleComposerDrop}
              >
                {/* Perched pelican on the capsule's top-right edge (global assistant view only). */}
                {isGlobalActive && <PerchedPelicanMascot state={mascotState} hidden={isSessionEmpty} />}

                {pendingFiles.length > 0 && (
                  <div className="composer-files">
                    {pendingFiles.map((f) => (
                      <div
                        key={f.localId}
                        className={`composer-file-chip ${f.uploading ? 'uploading' : ''}`}
                        title={f.name}
                      >
                        <IconPaperclip size={12} className="composer-file-icon" />
                        <span className="composer-file-name">{f.name}</span>
                        <span className="composer-file-size">{formatFileBytes(f.size)}</span>
                        <button
                          type="button"
                          className="composer-file-remove"
                          title={t('移除文件')}
                          aria-label={t('移除文件')}
                          onClick={() => removePendingFile(f)}
                        >
                          ✕
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                {pendingImages.length > 0 && (
                  <div className="composer-attachments">
                    {pendingImages.map((img, index) => (
                      <div
                        key={img.localId}
                        className={`composer-thumb ${img.uploading ? 'uploading' : ''}`}
                        onClick={() => openPendingImageLightbox(index)}
                      >
                        <img src={resolvePreviewImageSrc(img)} alt={img.name} />
                        <button
                          type="button"
                          className="composer-thumb-remove"
                          title={t('移除图片')}
                          aria-label={t('移除图片')}
                          onClick={(event) => {
                            event.stopPropagation();
                            removePendingImage(img.localId);
                          }}
                        >
                          ✕
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                {composerLightbox && (
                  <ImageLightbox
                    images={composerLightbox.images}
                    index={composerLightbox.index}
                    onClose={closeComposerLightbox}
                    onIndexChange={changeComposerLightboxIndex}
                  />
                )}

                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    const files = Array.from(e.target.files || []);
                    if (files.length > 0) addComposerFiles(files);
                    e.target.value = '';
                  }}
                />

                <textarea
                  ref={composerInputRef}
                  value={composerText}
                  onChange={(e) => {
                    const draftKey = activeDraftKeyRef.current;
                    const nextText = e.target.value;
                    if (draftKey) {
                      setComposerDrafts((prev) => setComposerDraftText(prev, draftKey, nextText));
                    }
                    syncComposerCursor(e.target);
                  }}
                  onClick={(e) => syncComposerCursor(e.currentTarget)}
                  onKeyUp={(e) => syncComposerCursor(e.currentTarget)}
                  onSelect={(e) => syncComposerCursor(e.currentTarget)}
                  onPaste={handleComposerPaste}
                  onFocus={() => setComposerFocused(true)}
                  onBlur={() => setComposerFocused(false)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing) return; // 中文输入法组词中，回车不触发发送

                    if (slashMenuOpen) {
                      if (e.key === 'Escape') {
                        e.preventDefault();
                        setSlashDismissed(true);
                        return;
                      }
                      if (slashCandidates.length > 0) {
                        if (e.key === 'ArrowDown') {
                          e.preventDefault();
                          setSlashActiveIndex((cur) => (cur + 1) % slashCandidates.length);
                          return;
                        }
                        if (e.key === 'ArrowUp') {
                          e.preventDefault();
                          setSlashActiveIndex((cur) => (cur - 1 + slashCandidates.length) % slashCandidates.length);
                          return;
                        }
                        const plainEnter = e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey;
                        if (plainEnter || e.key === 'Tab') {
                          e.preventDefault();
                          const skill = slashCandidates[slashActiveIndex] ?? slashCandidates[0];
                          if (skill) selectSlashSkill(skill);
                          return;
                        }
                      }
                    }
                    if (e.key !== 'Enter') return;
                    if (e.shiftKey) return; // Shift+Enter 换行
                    const forceInterrupt = e.ctrlKey || e.metaKey;
                    if (forceInterrupt && !hasComposerDraft && activeQueue.length > 0) {
                      e.preventDefault();
                      void handleSteerQueued(activeQueue[0].id);
                      return;
                    }
                    e.preventDefault();
                    if (sessionRunning) {
                      void handleSend(forceInterrupt ? 'interrupt' : 'queue');
                    } else {
                      void handleSend();
                    }
                  }}
                  rows={1}
                  placeholder={
                    activeSession.role === 'commander'
                      ? t('输入指令，按 / 查看 Skill，支持 Ctrl+V 粘贴图片')
                      : t('补充指令…（支持 Ctrl+V 粘贴图片）')
                  }
                />
                <SlashSkillMenu
                  open={slashMenuOpen}
                  skills={slashCandidates}
                  query={slashMatch?.query ?? ''}
                  activeIndex={slashActiveIndex}
                  onHoverIndex={setSlashActiveIndex}
                  onSelect={selectSlashSkill}
                  onClose={() => setSlashDismissed(true)}
                />
                <div className="composer-bar">
                  <div className="composer-left">
                    <button
                      type="button"
                      className="icon-btn"
                      title={t('上传图片或文件（≤200MB，支持拖拽与粘贴截图）')}
                      onClick={() => fileInputRef.current?.click()}
                    >
                      <IconPaperclip size={15} />
                    </button>
                    {activeSession.role === 'commander' ? (
                      <ChipSelect<PermissionLevel>
                        className={`perm-select perm-${activeSession.permissionLevel}`}
                        placement="up"
                        title={t('全局权限档位（Operators 默认继承）')}
                        prefix={t('权限')}
                        menuTitle={t('全局权限（Operators 默认继承）')}
                        value={activeSession.permissionLevel}
                        options={[
                          { value: 'workspace-auto', label: t('工作区自动'), hint: t('仅可读写项目工作区内的文件') },
                          { value: 'full-auto', label: t('全自动'), hint: t('不受限执行命令与修改文件') },
                          { value: 'read-only', label: t('只读'), hint: t('只能读取，不做任何修改') },
                        ]}
                        onChange={async (permissionLevel) => {
                          await api.updateSession(activeSession.id, { permissionLevel });
                          showToast(t('已更新全局权限（Operators 将默认继承）'));
                        }}
                      />
                    ) : (
                      <span className="composer-inherit-perm">
                        {t('继承权限: ')}
                        {activeSession.permissionLevel === 'full-auto'
                          ? t('全自动')
                          : activeSession.permissionLevel === 'read-only'
                            ? t('只读')
                            : t('工作区自动')}
                      </span>
                    )}
                    <ChipSelect<ReasoningEffort>
                      placement="up"
                      title="Reasoning Effort"
                      prefix="Effort"
                      menuTitle="Reasoning Effort"
                      value={activeSession.reasoningEffort ?? 'auto'}
                      options={[
                        { value: 'auto', label: 'Auto' },
                        { value: 'low', label: 'Low' },
                        { value: 'medium', label: 'Medium' },
                        { value: 'high', label: 'High' },
                        { value: 'max', label: 'Max' },
                      ]}
                      onChange={(effort) => void changeReasoningEffort(effort)}
                    />
                    {goalChatHint && (
                      <span
                        className="composer-goal-note"
                        title={goalChatHint}
                      >
                        {goalChatHint}
                      </span>
                    )}
                    <span className="composer-hint" aria-hidden="true">
                      {sessionRunning ? t(!hasComposerDraft && activeQueue.length > 0 ? 'Ctrl+Enter 强发队列第 1 条' : 'Enter 加入队列 · Ctrl+Enter 强制插队') : t('Enter 发送 · Shift+Enter 换行')}
                    </span>
                  </div>
                  <div className="composer-right">
                    {goalChatResumable && hasComposerDraft && (
                      <button
                        type="button"
                        className="chip clickable composer-goal-resume"
                        disabled={Boolean(compacting) || goalChatBusy}
                        title={t('发送并继续')}
                        onClick={() => void handleSend(undefined, undefined, true)}
                      >
                        {t('发送并继续')}
                      </button>
                    )}
                    {sessionRunning && hasComposerDraft && (
                      <button
                        type="button"
                        className="icon-btn composer-stop-btn"
                        title={isGoalChatOpen ? t('暂停任务') : t('停止当前运行')}
                        onClick={handleStopActive}
                      >
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                          <rect x="7" y="7" width="10" height="10" rx="2" />
                        </svg>
                      </button>
                    )}
                    <button
                      type="button"
                      className={`composer-send ${hasComposerDraft ? 'is-ready' : ''} ${sessionRunning && !hasComposerDraft ? 'is-stop' : ''}`}
                      disabled={compacting}
                      title={
                        compacting
                          ? t('正在压缩当前对话，请稍候')
                          : sessionRunning && !hasComposerDraft
                            ? t('停止当前运行')
                            : sessionRunning
                              ? t('加入队列（Ctrl+Enter 强制插队）')
                              : t('发送')
                      }
                      onClick={() => {
                        // Running with an empty draft: the capsule button becomes Stop.
                        if (sessionRunning && !hasComposerDraft) {
                          handleStopActive();
                          return;
                        }
                        void handleSend();
                      }}
                    >
                      {sessionRunning && !hasComposerDraft ? (
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                          <rect x="7" y="7" width="10" height="10" rx="2" />
                        </svg>
                      ) : (
                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="M12 19V5" />
                          <path d="m5 12 7-7 7 7" />
                        </svg>
                      )}
                    </button>
                  </div>
                </div>
              </div>
              </div>
              {/* Borderless metadata line: project · working branch · online nodes */}
              <div className="composer-context" title={composerContextTitle}>
                <span className="composer-context-item composer-context-project">{composerProjectName}</span>
                {/* The global workspace is not a Git repo: show no branch segment. */}
                {!isGlobalActive && (
                  <>
                    <span className="composer-context-sep">·</span>
                    <span className="composer-context-item mono">
                      {protectMainBranch && (
                        <svg
                          className="composer-lock"
                          width="11"
                          height="11"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="2.2"
                          aria-hidden="true"
                        >
                          <rect x="4" y="11" width="16" height="10" rx="2" />
                          <path d="M8 11V7a4 4 0 0 1 8 0v4" />
                        </svg>
                      )}
                      {composerBranch}
                    </span>
                  </>
                )}
                <span className="composer-context-sep">·</span>
                <span className="composer-context-item composer-context-nodes">{t('{n} 个在线节点', { n: onlineNodeCount })}</span>
              </div>
            </div>
          </>
        )}
      </main>

      {/* ==================== RIGHT DIFF PANEL ==================== */}
      {isChatView && inspectorOpen && (
        <SessionUsageProvider value={activeSession?.usage ?? null}>
        <DiffPanel
          projectId={activeProject?.id ?? null}
          fallbackBranch={currentDiffBranch}
          diffs={currentDiffFiles}
          nodes={nodes}
          workspaceType={activeProject?.workspaceType}
          protectMainBranch={protectMainBranch}
          onProtectMainBranchChange={(next) => void handleToggleProtectMainBranch(next)}
          onAfterCheckout={() => {
            if (activeProjectId) void loadProjectState(activeProjectId);
          }}
          hideGitSection={isGlobalActive && activeSession?.role === 'commander'}
          hideBranchSection={isGlobalActive}
          contextStats={activeSession?.contextStats ?? null}
          toolsSlot={
            activeProject ? (
              <BrowserCapsule
                projectId={activeProject.id}
                session={browserSession}
                install={browserInstall}
                placement="row"
                onSession={(next) =>
                  setBrowserByProject((prev) => ({ ...prev, [activeProject.id]: next }))
                }
                onSync={() => void syncProjectBrowser(activeProject.id)}
                onToast={showToast}
              />
            ) : undefined
          }
        />
        </SessionUsageProvider>
      )}
      </div>

      {/* ==================== OVERLAY: SETTINGS CENTER ==================== */}
      {/* SettingsView renders its own single .sm-overlay backdrop + centered panel;
          closing is handled by outside click, the × button and the Esc handler. */}
      {isSettingsOpen && (
        <>
          <SettingsView
            nodes={nodes}
            engines={engines}
            harnesses={globalHarnesses}
            operatorPool={operatorPool}
            onOperatorPoolChange={setOperatorPool}
            onUpdateNode={async (nid, patch) => {
              const res = await api.updateNode(nid, patch);
              setNodes(res.nodes);
              showToast(patch.endpoint !== undefined || patch.token ? t('已保存并正在重连节点') : t('已保存'));
            }}
            onAddRemoteNode={async (body) => {
              const res = await api.addRemoteNode(body);
              setNodes(res.nodes);
              showToast(t('已接入节点 {name}', { name: res.node.name }));
            }}
            onDeleteNode={async (nid) => {
              const res = await api.deleteNode(nid);
              setNodes(res.nodes);
              showToast(t('已移除远程节点'));
            }}
            onCreateHarness={async (body) => {
              const res = await api.createHarness(body);
              setGlobalHarnesses(res.harnesses);
              if (activeProjectId) void loadProjectState(activeProjectId);
              showToast(t('已新增配置 {name}', { name: res.harness.name }));
              return res.harness;
            }}
            onUpdateHarness={async (hid, patch) => {
              const res = await api.updateHarness(hid, patch);
              setGlobalHarnesses(res.harnesses);
              if (activeProjectId) void loadProjectState(activeProjectId);
              if (patch.mode) showToast(t('已切换为 {mode}', { mode: patch.mode === 'cli' ? t('CLI 模式') : t('SDK 模式') }));
              else if (patch.nodeId !== undefined) showToast(t('已更新绑定节点'));
              else if (patch.name) showToast(t('已更新名称'));
              else if (patch.cliPath !== undefined) showToast(t('已保存 CLI 路径'));
              else if (patch.apiKey !== undefined || patch.baseUrl !== undefined || patch.customHeaders !== undefined) showToast(t('已保存连接'));
            }}
            onDeleteHarness={async (hid) => {
              const res = await api.deleteHarness(hid);
              setGlobalHarnesses(res.harnesses);
              if (activeProjectId) void loadProjectState(activeProjectId);
              showToast(t('已删除配置'));
            }}
            onFetchRemoteModels={async (hid, draft) => {
              try {
                const res = await api.fetchRemoteModels(hid, draft);
                showToast(t('已获取 {n} 个模型', { n: res.models.length }));
                return res.models;
              } catch (err) {
                showToast(err instanceof Error ? err.message : String(err));
                return [];
              }
            }}
            onAddCustomModel={async (hid, body) => {
              const res = await api.addCustomModel(hid, body);
              setGlobalHarnesses(res.harnesses);
              if (activeProjectId) void loadProjectState(activeProjectId);
              showToast(t('已添加 {name}', { name: body.name || body.id }));
            }}
            onUpdateModel={async (hid, mid, patch) => {
              const res = await api.updateModel(hid, mid, patch);
              setGlobalHarnesses(res.harnesses);
              if (activeProjectId) void loadProjectState(activeProjectId);
              if (patch.baseUrl !== undefined || patch.apiKey !== undefined || patch.customHeaders !== undefined) showToast(t('已保存端点'));
            }}
            onDeleteModel={async (hid, mid) => {
              const res = await api.deleteCustomModel(hid, mid);
              setGlobalHarnesses(res.harnesses);
              if (activeProjectId) void loadProjectState(activeProjectId);
              showToast(t('已删除 {id}', { id: mid }));
            }}
            skills={skills}
            skillsDir={skillsDir}
            projects={projects}
            activeProjectId={activeProjectId}
            onUpdateProjectVisibility={handleToggleProjectHidden}
            onShowAllHiddenProjects={handleShowAllHiddenProjects}
            onUpdateSkill={async (id: string, patch: UpdateSkillPatch) => {
              const res = await api.updateSkill(id, patch);
              setSkills(res.skills);
              return res.skill;
            }}
            onRefreshSkills={refreshSkills}
            onToast={showToast}
            initialTab={settingsInitialTab}
            onCredentialsChanged={refreshEngineAndNodeData}
            commanderCompactDefault={commanderCompactDefault}
            onCommanderCompactDefaultChange={setCommanderCompactDefault}
            feishuChannel={feishuChannel}
            onFeishuChannelChange={setFeishuChannel}
            routingPolicy={routingPolicy}
            onRoutingPolicyChange={setRoutingPolicy}
            onCopyText={(text, toastLabel) => {
              void copyText(text).then((ok) => {
                if (!ok) {
                  showToast(t('复制失败'));
                  return;
                }
                showToast(toastLabel ?? t('已复制'));
              });
            }}
            onClose={closeSettings}
          />
        </>
      )}

      {/* ==================== MODAL: TASK CAPABILITIES ==================== */}
      {taskCapsOpen && activeProject && (
        <ProjectModelsModal
          projectId={activeProject.id}
          harnesses={usableProjectHarnesses}
          nodes={nodes}
          operatorPoolModelIds={projectOperatorPoolModelIds}
          routingPolicy={routingPolicy}
          onRoutingPolicyChange={setRoutingPolicy}
          onToast={showToast}
          onHarnessesChange={setProjectHarnesses}
          onClose={() => setTaskCapsOpen(false)}
        />
      )}

      {/* ==================== MODAL: ADD PROJECT ==================== */}
      {addProjectOpen && (
        <div className="backdrop" onClick={closeAddProject}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <span>{t('添加本地项目')}</span>
              <button className="icon-btn" onClick={closeAddProject}>
                ✕
              </button>
            </div>
            <div className="modal-body">
              <div className="field">
                <label>{t('本地路径')}</label>
                <div className="path-input-row">
                  <button
                    type="button"
                    className="note-input mono path-picker-field"
                    title={pickedPath || t('点击选择本地项目目录')}
                    onClick={() => void pickCreateDir()}
                  >
                    {pickedPath ? (
                      <span className="path-picker-text">{pickedPath}</span>
                    ) : (
                      <span className="path-picker-placeholder">{t('点击选择本地项目目录')}</span>
                    )}
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm desktop-browse-btn"
                    onClick={() => void pickCreateDir()}
                  >
                    {platform.isDesktop ? t('浏览…') : t('选择目录')}
                  </button>
                </div>
              </div>
              <div className="field">
                <label>{t('项目名称')}</label>
                <input
                  className="note-input"
                  placeholder="my-project"
                  value={newProjName}
                  onChange={(e) => {
                    const next = e.target.value;
                    setNewProjName(next);
                    // Clearing the field hands naming back to the auto-sync rule.
                    setNewProjNameTouched(next.trim().length > 0);
                  }}
                />
                <span className="field-hint">{t('默认取所选目录的最后一级名称，可自行修改')}</span>
              </div>
              {createBrowserOpen && (
                <DirectoryBrowser
                  initialDir={newProjPath.trim() || undefined}
                  onPick={(path) => {
                    applyCreateDir(path);
                    setCreateBrowserOpen(false);
                  }}
                  onClose={() => setCreateBrowserOpen(false)}
                />
              )}
            </div>
            <div className="modal-foot">
              <button className="btn btn-sm" onClick={closeAddProject}>
                {t('取消')}
              </button>
              <button
                className="btn btn-primary btn-sm"
                disabled={creatingProject || !newProjPath.trim()}
                onClick={() => void handleCreateProject()}
              >
                {t('添加')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ==================== MODAL: EDIT PROJECT ==================== */}
      {editProjectId && (
        <div className="backdrop" onClick={handleCloseEditProject}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <span>{t('编辑项目')}</span>
              <button className="icon-btn" onClick={handleCloseEditProject}>
                ✕
              </button>
            </div>
            <div className="modal-body">
              <div className="field">
                <label>{t('项目名称')}</label>
                <input
                  className="note-input"
                  placeholder="my-project"
                  value={editProjName}
                  onChange={(e) => {
                    setEditProjName(e.target.value);
                    setEditProjNameError('');
                    setEditProjSaved(false);
                  }}
                  onBlur={() => void commitEditProjectName(editProjName)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void commitEditProjectName(editProjName);
                    }
                  }}
                />
                {editProjNameError && (
                  <span
                    role="alert"
                    title={editProjNameError}
                    style={{ fontSize: 'var(--fs-meta)', color: 'var(--danger)' }}
                  >
                    {editProjNameError}
                  </span>
                )}
              </div>
              <div className="field">
                <label>{t('本地路径')}</label>
                <div className="path-input-row">
                  <input
                    className="note-input mono"
                    placeholder="C:\projects\my-app"
                    value={editProjPath}
                    onChange={(e) => {
                      setEditProjPath(e.target.value);
                      setEditProjPathError('');
                      setEditProjSaved(false);
                    }}
                    onBlur={() => void commitEditProjectPath(editProjPath)}
                  />
                  {platform.isDesktop ? (
                    <button
                      type="button"
                      className="btn btn-sm desktop-browse-btn"
                      onClick={() => void handleDesktopPickEditDir()}
                    >
                      {t('浏览…')}
                    </button>
                  ) : (
                    <button type="button" className="btn btn-sm" onClick={() => void handlePickEditDir()}>
                      {t('选择目录')}
                    </button>
                  )}
                </div>
                {editProjPathError && (
                  <span
                    role="alert"
                    title={editProjPathError}
                    style={{ fontSize: 'var(--fs-meta)', color: 'var(--danger)' }}
                  >
                    {editProjPathError}
                  </span>
                )}
              </div>
              <label className="check-row">
                <input
                  type="checkbox"
                  checked={editProjPinned}
                  onChange={(e) => void handleEditProjectPinChange(e.target.checked)}
                />
                <span>{t('Pin 到侧边栏顶部')}</span>
              </label>
              {editBrowserOpen && (
                <DirectoryBrowser
                  initialDir={editProjPath.trim() || undefined}
                  onPick={(path) => {
                    setEditProjPath(path);
                    setEditProjPathError('');
                    setEditBrowserOpen(false);
                    void commitEditProjectPath(path);
                  }}
                  onClose={() => setEditBrowserOpen(false)}
                />
              )}
            </div>
            <div className="modal-foot">
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 'var(--sp-3)',
                  marginRight: 'auto',
                  minWidth: 0,
                }}
              >
                {editingProject && (
                  <button
                    className="btn btn-sm btn-ghost-danger"
                    style={{ flexShrink: 0 }}
                    onClick={() => void handleDeleteProject(editingProject)}
                  >
                    {t('移除项目')}
                  </button>
                )}
                {editSaveHint && (
                  <span
                    role="status"
                    aria-live="polite"
                    title={editSaveHint.title || undefined}
                    style={{
                      fontSize: 'var(--fs-meta)',
                      color: editSaveHint.error ? 'var(--danger)' : 'var(--text-muted)',
                      whiteSpace: 'nowrap',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      minWidth: 0,
                    }}
                  >
                    {editSaveHint.text}
                  </span>
                )}
              </div>
              <button className="btn btn-primary btn-sm" onClick={handleCloseEditProject}>
                {t('完成')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ==================== MODAL: NEW OPERATOR ==================== */}
      {newOperatorOpen && activeProject && (
        <NewOperatorModal
          projectId={activeProject.id}
          harnesses={projectHarnesses.length > 0 ? projectHarnesses : globalHarnesses}
          nodes={nodes}
          workspaceType={activeProject?.workspaceType}
          repos={activeProject?.repos}
          onCreated={handleOperatorCreated}
          onClose={() => setNewOperatorOpen(false)}
        />
      )}

      {goalHistoryOpen && (
        <GoalHistoryModal
          open
          goals={historyGoals}
          onOpenReport={loadGoalReport}
          onOpenPlan={loadGoalPlan}
          onOpenGoalChat={openGoalChat}
          onClose={() => setGoalHistoryOpen(false)}
        />
      )}

      {reportGoalId && (
        <GoalReportModal
          open
          goalId={reportGoalId}
          goalTitle={reportData?.title ?? reportGoal?.title ?? ''}
          markdown={reportData?.markdown ?? null}
          loading={reportLoading}
          error={reportError}
          reportPath={reportData?.path ?? null}
          assets={reportData?.assets}
          goal={selectedGoalDetail?.id === reportGoalId ? selectedGoalDetail : null}
          onRefresh={() => loadGoalReport(reportGoalId)}
          onClose={closeGoalReport}
          onToast={showToast}
        />
      )}

      {planGoalId && (
        <GoalPlanModal
          open
          goalId={planGoalId}
          goalTitle={planGoal?.title ?? ''}
          markdown={planMarkdown ?? planFallbackMarkdown}
          loading={planLoading}
          planPath={planPath}
          goal={selectedGoalDetail?.id === planGoalId ? selectedGoalDetail : null}
          onGoalUpdated={(updated) => {
            setSelectedGoalDetail((prev) => (prev && prev.id === updated.id ? updated : prev));
            setProjectGoals((prev) => upsertGoalSummary(prev, updated, activeProjectIdRef.current));
          }}
          onRefresh={() => loadGoalPlan(planGoalId)}
          onClose={closeGoalPlan}
          onToast={showToast}
        />
      )}

      {runnerModalGoalId && (
        <GoalRunnerModal
          open
          goal={runnerModalGoal}
          goalTitle={
            runnerModalGoal?.title ??
            projectGoals.find((g) => g.id === runnerModalGoalId)?.title ??
            ''
          }
          loadingDetail={loadingGoalDetail}
          goalEvents={goalEventsByGoal[runnerModalGoalId] ?? EMPTY_GOAL_EVENTS}
          runnerEvents={runnerModalEvents}
          runnerStreamText={runnerModalStream}
          goalOperators={runnerModalOperators}
          onRefresh={() => {
            loadGoalEvents(runnerModalGoalId);
            loadRunnerSessionEvents(runnerModalSessionId, true);
          }}
          onSelectOperator={openGoalOperator}
          onGoalAction={handleGoalAction}
          onClose={closeGoalRunner}
        />
      )}

      {toast && (
        <div className="toast" role="status" key={toast}>
          {toast}
        </div>
      )}
    </div>
  );
}
