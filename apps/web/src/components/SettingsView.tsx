import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { DEFAULT_COMMANDER_COMPACT_LEVEL, engineCompactCapability } from '@super-agent/protocol';
import type {
  CommanderCompactLevel,
  HarnessConfig,
  HarnessEngine,
  HarnessMode,
  NodeInfo,
  PatrolSettings,
  PermissionLevel,
  Project,
  ReasoningEffort,
  RemoteModelOption,
  SkillRecord,
} from '@super-agent/protocol';
import {
  api,
  type ModelTier,
  type OperatorPoolSnapshot,
  type RoutingPolicy,
  type UpdateSkillPatch,
} from '../api.ts';
import { commanderCompactOptionMetas } from '../lib/commander-compact.ts';
import { countAggregatedPoolModels } from '../lib/operator-pool.ts';
import { platform } from '../platform.ts';
import { ChannelsView, type FeishuChannelStatusView } from './ChannelsView.tsx';
import { CredentialsView } from './CredentialsView.tsx';
import { OperatorPoolCard } from './OperatorPoolCard.tsx';
import { CommanderRouteSection } from './settings/CommanderRouteSection.tsx';
import { PelicanModelSection } from './settings/PelicanModelSection.tsx';
import { ProjectsSettingsSection } from './settings/ProjectsSettingsSection.tsx';
import { NodesView } from './NodesView.tsx';
import { GlobalInstructionsCard } from './GlobalInstructionsCard.tsx';
import { QuickEntryShortcutCard } from './QuickEntryShortcutCard.tsx';
import { RoutingPolicyPanel } from './RoutingPolicyPanel.tsx';
import { SkillsView } from './SkillsView.tsx';
import { t, useLang } from '../i18n/index.ts';
import { tokenizeInlineMarkdown } from '../lib/markdown-links.ts';
import './settings-modal.css';

type SettingsSection =
  | 'credentials'
  | 'commander'
  | 'pelican'
  | 'operator'
  | 'routing-policy'
  | 'projects'
  | 'nodes'
  | 'skills'
  | 'channels'
  | 'notifications';

/** Auto-save feedback scopes shown in the header hint slot / patrol card. */
type AutoSaveScope = 'commander' | 'pelican' | 'operator' | 'patrol';

type AutoSaveStatus = {
  scope: AutoSaveScope;
  kind: 'saving' | 'saved' | 'error';
  message?: string;
} | null;

interface SettingsViewProps {
  nodes: NodeInfo[];
  engines: HarnessEngine[];
  harnesses: HarnessConfig[];
  onUpdateNode: (
    nodeId: string,
    patch: {
      name?: string;
      endpoint?: string;
      token?: string;
      enabled?: boolean;
    },
  ) => Promise<void> | void;
  onAddRemoteNode: (body: {
    endpoint: string;
    token?: string;
    name?: string;
  }) => Promise<void>;
  onDeleteNode: (nodeId: string) => Promise<void>;
  onCreateHarness: (body: {
    adapterId: string;
    nodeId?: string;
    name: string;
    mode?: HarnessMode;
    cliPath?: string;
    baseUrl?: string;
    apiKey?: string;
    customHeaders?: string;
    note?: string;
  }) => Promise<HarnessConfig>;
  onUpdateHarness: (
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
  ) => Promise<void>;
  onDeleteHarness: (harnessId: string) => Promise<void>;
  onFetchRemoteModels: (
    harnessId: string,
    draft?: { mode?: HarnessMode; cliPath?: string; baseUrl?: string; apiKey?: string; customHeaders?: string },
  ) => Promise<RemoteModelOption[]>;
  onAddCustomModel: (
    harnessId: string,
    body: {
      id: string;
      name?: string;
      requestModel?: string;
      context1m?: boolean;
      note: string;
      baseUrl?: string;
      apiKey?: string;
      customHeaders?: string;
    },
  ) => Promise<void>;
  onUpdateModel: (
    harnessId: string,
    modelId: string,
    patch: {
      name?: string;
      requestModel?: string;
      context1m?: boolean;
      enabled?: boolean;
      defaultPerm?: PermissionLevel;
      defaultReasoningEffort?: ReasoningEffort;
      /** Routing tier; undefined = auto. */
      tier?: ModelTier;
      note?: string;
      baseUrl?: string;
      apiKey?: string;
      customHeaders?: string;
    },
  ) => Promise<void>;
  onDeleteModel: (harnessId: string, modelId: string) => Promise<void>;
  /** Platform-hosted skills (independently stored, progressive disclosure). */
  skills: SkillRecord[];
  /** Platform skills directory (empty = unknown). */
  skillsDir: string;
  projects: Project[];
  onUpdateSkill: (id: string, patch: UpdateSkillPatch) => Promise<SkillRecord>;
  /** Re-fetch the skills list (e.g. the user just dropped a folder into the directory). */
  onRefreshSkills: () => void;
  feishuChannel: FeishuChannelStatusView | null;
  onFeishuChannelChange: (channel: FeishuChannelStatusView | null) => void;
  /** Latest global routing policy (kept fresh by the App WS handler). */
  routingPolicy?: RoutingPolicy | null;
  onRoutingPolicyChange?: (policy: RoutingPolicy) => void;
  onCopyText?: (text: string, toastLabel?: string) => void;
  onToast: (msg: string) => void;
  /** Optional: lets the host re-sync engine/model lists after credential edits. */
  onCredentialsChanged?: () => void;
  commanderCompactDefault?: CommanderCompactLevel;
  onCommanderCompactDefaultChange?: (level: CommanderCompactLevel) => void;
  /** Optional initial section key; legacy `failover` maps to `commander`. */
  initialTab?: string;
  /** Optional: when provided, the panel renders a close (×) button. */
  onClose?: () => void;
  /** Latest Operator dispatch pool snapshot (kept fresh by the App WS handler). */
  operatorPool?: OperatorPoolSnapshot | null;
  /** Called with every fresh pool snapshot (mutation response or manual refresh). */
  onOperatorPoolChange?: (snapshot: OperatorPoolSnapshot) => void;
  /** Currently active project id (highlighted inside Settings → Project Management). */
  activeProjectId?: string | null;
  /** Toggle whether a project is hidden from the left sidebar. */
  onUpdateProjectVisibility?: (projectId: string, hidden: boolean) => Promise<void>;
  /** Restore visibility for all currently hidden projects. */
  onShowAllHiddenProjects?: () => Promise<void>;
}



/** Patrol defaults mirrored from the protocol schema (used before/without a load). */
const DEFAULT_PATROL: PatrolSettings = {
  refereeEnabled: true,
  refereeHarnessId: '',
  refereeModelId: '',
  doomLoopWindow: 12,
  doomLoopThreshold: 4,
  maxToolCallsPerTurn: 60,
  maxTurnDurationMs: 1_200_000,
};

const FALLBACK_ENGINES: HarnessEngine[] = [
  {
    id: 'claude-code',
    name: 'Claude Code',
    description:
      'Anthropic 官方工程引擎；SDK 模式独立隔离凭据（不与本机 ~/.claude 订阅冲突），需目标节点安装外部 @anthropic-ai/claude-code CLI（Linux 节点镜像已预装）；CLI 模式复用本机 claude CLI 订阅登录态',
    defaultMode: 'sdk',
    defaultBaseUrl: 'https://api.anthropic.com',
    supports1m: true,
    cliBinaryHint: 'claude',
    ...engineCompactCapability('claude-code', 'sdk'),
  },
  {
    id: 'antigravity',
    name: 'Antigravity',
    description: 'Google Antigravity 引擎，复用已登录 agy CLI（Pro/Ultra 账号）',
    defaultMode: 'cli',
    supportedModes: ['cli'],
    defaultBaseUrl: 'https://generativelanguage.googleapis.com',
    supports1m: false,
    cliBinaryHint: 'agy',
    ...engineCompactCapability('antigravity', 'cli'),
  },
  {
    id: 'codex',
    name: 'Codex',
    description:
      'OpenAI Codex 引擎；SDK 模式独立隔离凭据（不与本机 ~/.codex 订阅冲突），需目标节点安装外部 @openai/codex CLI（Linux 节点镜像已预装）；CLI 模式复用本机 codex CLI 订阅登录态',
    defaultMode: 'cli',
    defaultBaseUrl: 'https://api.openai.com/v1',
    supports1m: false,
    cliBinaryHint: 'codex',
    ...engineCompactCapability('codex', 'cli'),
  },
  {
    id: 'pi',
    name: 'Pi',
    description:
      'Pi Harness 引擎（仅 SDK 模式）：已内置纯 Node SDK，独立隔离凭据，无需安装外部 CLI；支持 Anthropic / OpenAI Chat / Responses 多协议凭据',
    defaultMode: 'sdk',
    supportedModes: ['sdk'],
    defaultBaseUrl: '',
    supports1m: false,
    cliBinaryHint: '',
    ...engineCompactCapability('pi', 'sdk'),
  },
  {
    id: 'grok-build',
    name: 'Grok Build',
    description:
      'xAI Grok Build CLI 引擎；需目标节点安装 grok CLI（@xai-official/grok 或官方安装脚本），支持订阅登录态（grok login）或 OpenAI 兼容 API Key',
    defaultMode: 'cli',
    supportedModes: ['cli'],
    defaultBaseUrl: 'https://api.x.ai/v1',
    supports1m: false,
    cliBinaryHint: 'grok',
    ...engineCompactCapability('grok-build', 'cli'),
  },
];


const SETTINGS_SECTION_KEYS: readonly SettingsSection[] = [
  'credentials',
  'commander',
  'pelican',
  'operator',
  'routing-policy',
  'projects',
  'nodes',
  'skills',
  'channels',
  'notifications',
];

/** Resolve an optional initial tab, mapping legacy `failover` onto Commander. */
function normalizeSectionKey(raw?: string): SettingsSection {
  if (raw === 'failover') return 'commander';
  // The legacy 引擎配置 tab is merged into 凭据与模型.
  if (raw === 'engines') return 'credentials';
  if (raw && (SETTINGS_SECTION_KEYS as readonly string[]).includes(raw)) {
    return raw as SettingsSection;
  }
  return 'credentials';
}

/**
 * Resolve the user-facing remark for a stored harness name. Returns an empty
 * string for blank names and legacy auto-generated labels that merely repeat
 * the engine + mode (e.g. `Claude Code · SDK`, `Codex · CLI`, or a name equal to
 * the engine name / adapter id) so the card never shows redundant text like
 * `Claude Code · SDK [Claude Code] [SDK]`.
 */
function harnessRemark(name: string, engineName: string, adapterId: string): string {
  const trimmed = name.trim();
  if (!trimmed) return '';
  const lower = trimmed.toLowerCase();
  const engine = engineName.trim().toLowerCase();
  const adapter = adapterId.trim().toLowerCase();
  if (lower === engine || lower === adapter) return '';
  const base = stripModeSuffix(trimmed).toLowerCase();
  if (!base || base === engine || base === adapter) return '';
  return trimmed;
}

/**
 * Effective single-line label for selects/labels: user remark, else engine name.
 * When the harness is bound to a node, append the resolved node name so two
 * harnesses from the same credential/engine on different nodes (e.g. local vs.
 * remote/WSL) stay distinguishable in the dropdown.
 */
function harnessLabel(harness: HarnessConfig, engineName: string, nodeName?: string): string {
  const base = harnessRemark(harness.name, engineName, harness.adapterId) || engineName;
  const node = (nodeName ?? '').trim();
  if (!node || base.includes(node)) return base;
  return `${base} · ${node}`;
}

/**
 * Strip a trailing auto-generated mode suffix (` · SDK`, ` · CLI`, legacy
 * ` · 本机 CLI` / ` · Local CLI`). Custom names without these suffixes pass
 * through unchanged (base stays empty or differs from the input).
 */
function stripModeSuffix(name: string): string {
  return name.replace(/\s*·\s*(?:本机 CLI|Local CLI|SDK|CLI)$/u, '').trimEnd();
}


/**
 * 12px low-saturation auto-save status hint that replaced the manual "save"
 * buttons. Renders an empty fixed-width slot while idle so the neighboring
 * close (×) never shifts.
 */
function AutoSaveHint({ status, scope }: { status: AutoSaveStatus; scope: AutoSaveScope }) {
  useLang();
  if (!status || status.scope !== scope) {
    return <span className="autosave-hint" aria-hidden="true" />;
  }
  if (status.kind === 'saving') {
    return (
      <span className="autosave-hint" role="status">
        {t('保存中…')}
      </span>
    );
  }
  if (status.kind === 'saved') {
    return (
      <span className="autosave-hint" role="status">
        {t('已自动保存')}
      </span>
    );
  }
  return (
    <span className="autosave-hint error" role="alert">
      {status.message || t('自动保存失败')}
    </span>
  );
}


export function SettingsView({
  nodes,
  engines,
  harnesses,
  onUpdateNode,
  onAddRemoteNode,
  onDeleteNode,
  onCreateHarness,
  onUpdateHarness,
  onDeleteHarness,
  onFetchRemoteModels,
  onAddCustomModel,
  onUpdateModel,
  onDeleteModel,
  skills,
  skillsDir,
  projects,
  activeProjectId = null,
  onUpdateProjectVisibility,
  onShowAllHiddenProjects,
  onUpdateSkill,
  onRefreshSkills,
  feishuChannel,
  onFeishuChannelChange,
  routingPolicy,
  onRoutingPolicyChange,
  onCopyText,
  onToast,
  onCredentialsChanged,
  commanderCompactDefault,
  onCommanderCompactDefaultChange,
  initialTab,
  onClose,
  operatorPool,
  onOperatorPoolChange,
}: SettingsViewProps) {
  useLang();
  const engineList = engines.length > 0 ? engines : FALLBACK_ENGINES;
  const engineById = useMemo(() => new Map(engineList.map((e) => [e.id, e])), [engineList]);

  const [section, setSection] = useState<SettingsSection>(() => normalizeSectionKey(initialTab));
  const [notifPerm, setNotifPerm] = useState(() => platform.getNotificationPermission());

  // Landing on the Skills section always re-syncs the list, so a folder the user
  // just dropped into the platform directory shows up without manual refresh.
  useEffect(() => {
    if (section === 'skills') onRefreshSkills();
  }, [section, onRefreshSkills]);

  // Operator dispatch pool follows credential edits: re-pull the resolved route
  // view on entering the Operator tab (and after credential mutations) so the
  // nav badge and pool card never show a stale snapshot until manual Refresh.
  const refreshOperatorPool = useCallback(async () => {
    if (!onOperatorPoolChange) return;
    try {
      onOperatorPoolChange(await api.getOperatorPool());
    } catch {
      /* keep the last snapshot; the manual Refresh button remains available */
    }
  }, [onOperatorPoolChange]);

  useEffect(() => {
    if (section === 'operator') void refreshOperatorPool();
  }, [section, refreshOperatorPool]);

  const [feishuLoading, setFeishuLoading] = useState(false);
  const refreshFeishuChannel = useCallback(async () => {
    setFeishuLoading(true);
    try {
      const res = await api.getFeishuChannel();
      onFeishuChannelChange(res.feishu);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setFeishuLoading(false);
    }
  }, [onFeishuChannelChange, onToast]);

  useEffect(() => {
    if (section === 'channels' && !feishuChannel) void refreshFeishuChannel();
  }, [section, feishuChannel, refreshFeishuChannel]);


  // Commander defaults + prompts state
  const [savedGlobalPerm, setSavedGlobalPerm] = useState<PermissionLevel>('workspace-auto');
  const [savedAutoMerge, setSavedAutoMerge] = useState(true);
  const [savedOperatorCustom, setSavedOperatorCustom] = useState('');
  const [savedPelicanCustom, setSavedPelicanCustom] = useState('');
  const promptsDirtyRef = useRef({ operator: false, pelican: false });
  // Latest prompt values / saved baselines mirrored into refs so the
  // blur / tab-switch / unmount flush always reads current values without
  // stale closures.
  const operatorCustomRef = useRef('');
  const pelicanCustomRef = useRef('');
  const savedOperatorCustomRef = useRef('');
  const savedPelicanCustomRef = useRef('');
  const [globalPerm, setGlobalPerm] = useState<PermissionLevel>('workspace-auto');
  const [autoMerge, setAutoMerge] = useState(true);
  const [commanderCompactLevel, setCommanderCompactLevel] = useState<CommanderCompactLevel>(
    commanderCompactDefault ?? DEFAULT_COMMANDER_COMPACT_LEVEL,
  );
  const [commanderCompactSaving, setCommanderCompactSaving] = useState(false);
  const commanderCompactInFlightRef = useRef(false);
  const onCommanderCompactDefaultChangeRef = useRef(onCommanderCompactDefaultChange);
  onCommanderCompactDefaultChangeRef.current = onCommanderCompactDefaultChange;
  const [operatorCustom, setOperatorCustom] = useState('');
  const [pelicanCustom, setPelicanCustom] = useState('');
  // Auto-save status shown in the header hint slot / patrol card.
  const [autoSave, setAutoSave] = useState<AutoSaveStatus>(null);
  const cmdCfgInFlightRef = useRef(false);
  const promptsInFlightRef = useRef(false);

  // Operator patrol (Tier-0 rules + Tier-1 cheap-model referee). Loaded on
  // mount; an unreachable endpoint silently keeps the defaults so the settings
  // page never errors just because the patrol backend is not up yet.
  const [patrol, setPatrol] = useState<PatrolSettings>(DEFAULT_PATROL);
  const patrolLoadedRef = useRef(false);
  const patrolInFlightRef = useRef(false);
  // Baseline of the last persisted patrol settings (for change detection).
  const savedPatrolRef = useRef<PatrolSettings>(DEFAULT_PATROL);


  useEffect(() => {
    void api.getCommanderConfig().then((cfg) => {
      setGlobalPerm(cfg.permissionLevel);
      setSavedGlobalPerm(cfg.permissionLevel);
      setAutoMerge(cfg.autoMerge);
      setSavedAutoMerge(cfg.autoMerge);
    });
    void api.getPrompts().then((p) => {
      // Never clobber text the user typed while this initial request was in flight.
      if (!promptsDirtyRef.current.operator) setOperatorCustom(p.operatorCustom);
      if (!promptsDirtyRef.current.pelican) setPelicanCustom(p.pelicanCustom);
      setSavedOperatorCustom(p.operatorCustom);
      setSavedPelicanCustom(p.pelicanCustom);
    });
    void api
      .getPatrolSettings()
      .then((res) => {
        if (res.patrol) {
          const merged = { ...DEFAULT_PATROL, ...res.patrol };
          setPatrol(merged);
          savedPatrolRef.current = merged;
        }
        // Only after the initial load do dropdown changes auto-save; before
        // that the derived defaults must never be written back.
        patrolLoadedRef.current = true;
      })
      .catch(() => {
        /* patrol backend not up yet — keep defaults, no auto-save */
      });
  }, []);

  useEffect(() => {
    let cancelled = false;
    void api
      .getCommanderCompactSettings()
      .then((settings) => {
        if (cancelled || !settings?.defaultLevel) return;
        setCommanderCompactLevel(settings.defaultLevel);
        onCommanderCompactDefaultChangeRef.current?.(settings.defaultLevel);
      })
      .catch(() => {
        // Keep the default tier when the settings endpoint is unavailable.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (commanderCompactDefault) setCommanderCompactLevel(commanderCompactDefault);
  }, [commanderCompactDefault]);



  // Mirror the latest prompt values / saved baselines into refs (re-render
  // keeps them current for the blur / tab-switch / unmount flush).
  operatorCustomRef.current = operatorCustom;
  pelicanCustomRef.current = pelicanCustom;
  savedOperatorCustomRef.current = savedOperatorCustom;
  savedPelicanCustomRef.current = savedPelicanCustom;

  /** Silent auto-save of Commander config fields (in-flight guarded). */
  const saveCommanderConfig = useCallback(
    async (
      patch: {
        permissionLevel?: PermissionLevel;
        autoMerge?: boolean;
      },
      scope: AutoSaveScope = 'commander',
    ) => {
      if (cmdCfgInFlightRef.current) return;
      cmdCfgInFlightRef.current = true;
      setAutoSave({ scope, kind: 'saving' });
      try {
        const cfg = await api.updateCommanderConfig(patch);
        // Only sync the fields we actually sent so a newer local edit that is
        // waiting for its own save round is never clobbered by the response.
        if (patch.permissionLevel !== undefined) {
          setGlobalPerm(cfg.permissionLevel);
          setSavedGlobalPerm(cfg.permissionLevel);
        }
        if (patch.autoMerge !== undefined) {
          setAutoMerge(cfg.autoMerge);
          setSavedAutoMerge(cfg.autoMerge);
        }
        setAutoSave({ scope, kind: 'saved' });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setAutoSave({ scope, kind: 'error', message: msg });
        onToast(msg);
      } finally {
        cmdCfgInFlightRef.current = false;
      }
    },
    [onToast],
  );

  /**
   * Save dirty appended-prompt edits. Triggered on textarea blur, on tab
   * switch and on close/unmount so text typed just before clicking × is
   * never lost. Only fields that really changed are sent.
   */
  const flushPrompts = useCallback(
    async (scope: AutoSaveScope | null) => {
      const dirty = promptsDirtyRef.current;
      const patch: { operatorCustom?: string; pelicanCustom?: string } = {};
      if (dirty.operator && operatorCustomRef.current !== savedOperatorCustomRef.current) {
        patch.operatorCustom = operatorCustomRef.current;
      }
      if (dirty.pelican && pelicanCustomRef.current !== savedPelicanCustomRef.current) {
        patch.pelicanCustom = pelicanCustomRef.current;
      }
      if (Object.keys(patch).length === 0) {
        promptsDirtyRef.current = { operator: false, pelican: false };
        return;
      }
      if (promptsInFlightRef.current) return;
      promptsInFlightRef.current = true;
      promptsDirtyRef.current = { operator: false, pelican: false };
      if (scope) setAutoSave({ scope, kind: 'saving' });
      try {
        const res = await api.updatePrompts(patch);
        setSavedOperatorCustom(res.operatorCustom);
        setSavedPelicanCustom(res.pelicanCustom);
        // Never clobber text typed while the request was in flight.
        if (!promptsDirtyRef.current.operator) setOperatorCustom(res.operatorCustom);
        if (!promptsDirtyRef.current.pelican) setPelicanCustom(res.pelicanCustom);
        if (scope) setAutoSave({ scope, kind: 'saved' });
      } catch (err) {
        // Re-mark attempted fields dirty so a later blur / tab switch retries.
        promptsDirtyRef.current.operator = promptsDirtyRef.current.operator || patch.operatorCustom !== undefined;
        promptsDirtyRef.current.pelican = promptsDirtyRef.current.pelican || patch.pelicanCustom !== undefined;
        const msg = err instanceof Error ? err.message : String(err);
        if (scope) setAutoSave({ scope, kind: 'error', message: msg });
        onToast(msg);
      } finally {
        promptsInFlightRef.current = false;
      }
    },
    [onToast],
  );

  // Flush dirty prompt edits when leaving the page (close / unmount).
  useEffect(
    () => () => {
      void flushPrompts(null);
    },
    [flushPrompts],
  );


  /** Global permission dropdown (Commander / Operator tab): change → auto-save. */
  const handleGlobalPermChange = (next: PermissionLevel, scope: AutoSaveScope) => {
    setGlobalPerm(next);
    if (next !== savedGlobalPerm) void saveCommanderConfig({ permissionLevel: next }, scope);
  };

  /** Auto-merge toggle: change → auto-save. */
  const handleAutoMergeChange = (next: boolean) => {
    setAutoMerge(next);
    if (next !== savedAutoMerge) void saveCommanderConfig({ autoMerge: next });
  };

  /** Commander compaction tier: change -> auto-save via the dedicated settings endpoint. */
  const handleCommanderCompactLevelChange = async (next: CommanderCompactLevel) => {
    if (commanderCompactInFlightRef.current || next === commanderCompactLevel) return;
    const prev = commanderCompactLevel;
    setCommanderCompactLevel(next);
    commanderCompactInFlightRef.current = true;
    setCommanderCompactSaving(true);
    setAutoSave({ scope: 'commander', kind: 'saving' });
    try {
      const saved = await api.updateCommanderCompactSettings(next);
      const persisted = saved?.defaultLevel ?? next;
      setCommanderCompactLevel(persisted);
      onCommanderCompactDefaultChangeRef.current?.(persisted);
      setAutoSave({ scope: 'commander', kind: 'saved' });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setCommanderCompactLevel(prev);
      setAutoSave({ scope: 'commander', kind: 'error', message: msg });
      onToast(msg);
    } finally {
      commanderCompactInFlightRef.current = false;
      setCommanderCompactSaving(false);
    }
  };

  const patchPatrol = (patch: Partial<PatrolSettings>) => setPatrol((prev) => ({ ...prev, ...patch }));

  /** Silent auto-save of the patrol referee selection (in-flight guarded). */
  const savePatrolAuto = useCallback(async () => {
    if (patrolInFlightRef.current || !patrol.refereeHarnessId || !patrol.refereeModelId) return;
    patrolInFlightRef.current = true;
    setAutoSave({ scope: 'patrol', kind: 'saving' });
    try {
      const res = await api.savePatrolSettings({ ...patrol, refereeEnabled: true });
      if (res.patrol) {
        const merged = { ...DEFAULT_PATROL, ...res.patrol };
        setPatrol(merged);
        savedPatrolRef.current = merged;
      }
      setAutoSave({ scope: 'patrol', kind: 'saved' });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setAutoSave({ scope: 'patrol', kind: 'error', message: msg });
      onToast(msg);
    } finally {
      patrolInFlightRef.current = false;
    }
  }, [patrol, onToast]);


  /** Tab switch: flush dirty prompt edits first so nothing is lost. */
  const changeSection = (next: SettingsSection) => {
    void flushPrompts(null);
    setSection(next);
  };
  // Close (×): flush dirty prompts, then close — everything else auto-saves.
  const handleRequestClose = () => {
    if (!onClose) return;
    void flushPrompts(null);
    onClose();
  };
  // True once the user picks a different Commander engine but hasn't saved yet.

  // Badge = deduplicated model rows in the Operator pool, i.e. exactly the rows
  // the settings card lists (never the underlying harness-route count).
  const operatorPoolRouteCount = useMemo(
    () => countAggregatedPoolModels(operatorPool?.routes ?? []),
    [operatorPool],
  );

  // Patrol referee candidates: enabled SDK harnesses with at least one model
  // already added to the Operator pool.
  const patrolHarnesses = useMemo(
    () => harnesses.filter((h) => h.enabled && h.mode === 'sdk' && h.models.some((m) => m.enabled)),
    [harnesses],
  );
  // Referee models follow the selected engine and include enabled pool models only.
  const patrolModelOptions = useMemo(() => {
    const pool = patrolHarnesses.find((h) => h.id === patrol.refereeHarnessId);
    if (!pool) return [];
    return pool.models
      .filter((m) => m.enabled)
      .map((m) => ({ key: `${pool.id}::${m.id}`, value: m.id, label: m.name }));
  }, [patrolHarnesses, patrol.refereeHarnessId]);
  const patrolSelectionValid =
    patrolHarnesses.some((h) => h.id === patrol.refereeHarnessId) &&
    patrolModelOptions.some((o) => o.value === patrol.refereeModelId);

  // Auto-save the patrol referee selection once it is valid and differs from
  // the persisted baseline (replaces the manual "保存巡视配置" button).
  useEffect(() => {
    if (!patrolLoadedRef.current) return;
    if (!patrolSelectionValid) return;
    const prev = savedPatrolRef.current;
    if (
      patrol.refereeEnabled === prev.refereeEnabled &&
      patrol.refereeHarnessId === prev.refereeHarnessId &&
      patrol.refereeModelId === prev.refereeModelId
    ) {
      return;
    }
    void savePatrolAuto();
  }, [patrol, patrolSelectionValid, savePatrolAuto]);

  useEffect(() => {
    if (!patrolHarnesses.length) return;
    const harness = patrolHarnesses.find((h) => h.id === patrol.refereeHarnessId);
    if (!harness) {
      patchPatrol({ refereeHarnessId: patrolHarnesses[0].id, refereeModelId: '' });
      return;
    }
    if (!harness.models.some((m) => m.enabled && m.id === patrol.refereeModelId)) {
      const model = harness.models.find((m) => m.enabled);
      if (model) patchPatrol({ refereeModelId: model.id });
    }
  }, [patrolHarnesses, patrol.refereeHarnessId, patrol.refereeModelId]);

  const sectionMeta: { title: string; desc: string } = (() => {
    switch (section) {
      case 'commander':
        return {
          title: t('Commander 配置'),
          desc: t('设置主调度器使用的引擎、默认模型、分支合并策略与全局附加指令'),
        };
      case 'pelican':
        return {
          title: t('鹈鹕助理'),
          desc: t('配置鹈鹕助理专属的追加系统提示词与协作偏好'),
        };
      case 'operator':
        return {
          title: t('Operator 配置'),
          desc: t('管理可派发给 Operator 的模型池、默认执行权限与追加提示词'),
        };
      case 'routing-policy':
        return {
          title: t('模型与 Harness 调度策略'),
          desc: t(
            '全局共享，自动注入项目 Commander 与鹈鹕助理系统提示词（不注入 Operator）。你可在此直接编辑，也可让 Commander / 鹈鹕在评测后调用 `routing_policy` 工具自动沉淀。',
          ),
        };
      case 'projects':
        return {
          title: t('项目管理'),
          desc: t('隐藏仅控制左侧边栏是否展示，不会删除任何文件、会话或配置'),
        };
      case 'nodes':
        return { title: t('执行节点'), desc: t('管理本机与远程执行节点的接入与运行状态') };
      case 'notifications':
        return { title: t('通知设置'), desc: t('启用桌面通知后，任务完成或需要审批时会弹出系统提醒') };
      case 'channels':
        return { title: t('消息通道'), desc: t('配置飞书机器人长连接，实现消息提醒与主人绑定') };
      default:
        return { title: t('设置'), desc: '' };
    }
  })();

  return (
    <div
      className="sm-overlay"
      onClick={onClose ? (e) => e.target === e.currentTarget && handleRequestClose() : undefined}
    >
      <div className="sm-panel">
        <aside className="sm-nav">
          <div className="sm-nav-group">
            <div className="sm-nav-group-title">{t('设置')}</div>
            <button
              type="button"
              className={`sm-nav-item ${section === 'credentials' ? 'active' : ''}`}
              onClick={() => changeSection('credentials')}
            >
              <span className="sm-nav-item-label">{t('凭据与模型')}</span>
            </button>
            <button
              type="button"
              className={`sm-nav-item ${section === 'commander' ? 'active' : ''}`}
              onClick={() => changeSection('commander')}
            >
              <span className="sm-nav-item-label">{t('Commander 配置')}</span>
            </button>
            <button
              type="button"
              className={`sm-nav-item ${section === 'pelican' ? 'active' : ''}`}
              onClick={() => changeSection('pelican')}
            >
              <span className="sm-nav-item-label">{t('鹈鹕助理')}</span>
            </button>
            <button
              type="button"
              className={`sm-nav-item ${section === 'operator' ? 'active' : ''}`}
              onClick={() => changeSection('operator')}
            >
              <span className="sm-nav-item-label">{t('Operator 配置')}</span>
              <span className="sm-nav-badge">{operatorPoolRouteCount}</span>
            </button>
            <button
              type="button"
              className={`sm-nav-item ${section === 'routing-policy' ? 'active' : ''}`}
              onClick={() => changeSection('routing-policy')}
            >
              <span className="sm-nav-item-label">{t('调度策略')}</span>
            </button>
          </div>
          <div className="sm-nav-group">
            <div className="sm-nav-group-title">{t('系统')}</div>
            <button
              type="button"
              className={`sm-nav-item ${section === 'skills' ? 'active' : ''}`}
              onClick={() => changeSection('skills')}
            >
              <span className="sm-nav-item-label">{t('技能中心')}</span>
              <span className="sm-nav-badge">{skills.filter((s) => s.enabled).length}</span>
            </button>
            <button
              type="button"
              className={`sm-nav-item ${section === 'channels' ? 'active' : ''}`}
              onClick={() => changeSection('channels')}
            >
              <span className="sm-nav-item-label">{t('消息通道')}</span>
              {feishuChannel?.state === 'connected' && <span className="sm-nav-badge">●</span>}
            </button>
            <button
              type="button"
              className={`sm-nav-item ${section === 'projects' ? 'active' : ''}`}
              onClick={() => changeSection('projects')}
            >
              <span className="sm-nav-item-label">{t('项目管理')}</span>
              <span className="sm-nav-badge">{projects.length}</span>
            </button>
            <button
              type="button"
              className={`sm-nav-item ${section === 'nodes' ? 'active' : ''}`}
              onClick={() => changeSection('nodes')}
            >
              <span className="sm-nav-item-label">{t('执行节点')}</span>
              <span className="sm-nav-badge">{nodes.length}</span>
            </button>
            <button
              type="button"
              className={`sm-nav-item ${section === 'notifications' ? 'active' : ''}`}
              onClick={() => changeSection('notifications')}
            >
              <span className="sm-nav-item-label">{t('通知设置')}</span>
            </button>
          </div>
        </aside>

        <section className="sm-main">
          {section === 'credentials' ? (
            <CredentialsView
              onToast={onToast}
              onChanged={() => {
                onCredentialsChanged?.();
                void refreshOperatorPool();
              }}
              onClose={handleRequestClose}
            />
          ) : section === 'skills' ? (
            <SkillsView
              skills={skills}
              skillsDir={skillsDir}
              onUpdateSkill={onUpdateSkill}
              onRefreshSkills={onRefreshSkills}
              onToast={onToast}
              onClose={handleRequestClose}
            />
          ) : (
            <>
          <header className="sm-header">
            <div className="sm-header-text">
              <h1 className="sm-title">{sectionMeta.title}</h1>
              <p className="sm-sub">
                {tokenizeInlineMarkdown(sectionMeta.desc).map((tok, i) =>
                  tok.kind === 'code' ? (
                    <code key={i}>{tok.text}</code>
                  ) : tok.kind === 'image' ? (
                    tok.alt
                  ) : (
                    tok.text
                  ),
                )}
              </p>
            </div>
            <div className="sm-header-actions">
              {section === 'commander' && <AutoSaveHint status={autoSave} scope="commander" />}
              {section === 'pelican' && <AutoSaveHint status={autoSave} scope="pelican" />}
              {section === 'operator' && <AutoSaveHint status={autoSave} scope="operator" />}
              {onClose && (
                <button className="sm-close" onClick={handleRequestClose} title={t('关闭设置 (Esc)')}>
                  ×
                </button>
              )}
            </div>
          </header>

          <div className="sm-body">

          {/* ---------- PELICAN ASSISTANT ---------- */}
          {section === 'pelican' && (
            <>
              <QuickEntryShortcutCard />
              <PelicanModelSection
                harnesses={harnesses}
                nodes={nodes}
                engines={engineList}
                onToast={onToast}
              />
              <div className="sm-group">
                <div className="sm-row sm-row-stack">
                  <div className="sm-row-label">
                    <span className="sm-row-title">{t('鹈鹕助理个性提示词')}</span>
                    <span className="sm-row-desc">{t('追加到鹈鹕助理系统提示词之后，可设定称呼、语气与个人协作偏好')}</span>
                  </div>
                  <textarea
                    className="note-input"
                    rows={7}
                    style={{ resize: 'vertical', lineHeight: 1.6 }}
                    placeholder={t('例如：叫我老板，回复尽量简洁；日常优先整理成表格和行动清单...')}
                    value={pelicanCustom}
                    onChange={(e) => { promptsDirtyRef.current.pelican = true; setPelicanCustom(e.target.value); }}
                    onBlur={() => { void flushPrompts('pelican'); }}
                  />
                </div>
              </div>
            </>
          )}

          {/* ---------- COMMANDER CONFIG ---------- */}
          {section === 'commander' && (
            <>
              <CommanderRouteSection
                harnesses={harnesses}
                nodes={nodes}
                engines={engineList}
                onToast={onToast}
              />

              <div className="sm-group">

                <div className="sm-row">
                  <div className="sm-row-label">
                    <span className="sm-row-title">{t('全局权限档位')}</span>
                    <span className="sm-row-desc">{t('Operators 默认继承该权限档位')}</span>
                  </div>
                  <div className="sm-row-control">
                    <select
                      className="note-input"
                      value={globalPerm}
                      onChange={(e) => handleGlobalPermChange(e.target.value as PermissionLevel, 'commander')}
                    >
                      <option value="workspace-auto">{t('工作区自动（改文件放行，高危命令审批）')}</option>
                      <option value="full-auto">{t('全自动（全程放行不弹窗）')}</option>
                      <option value="read-only">{t('只读（仅允许分析与检索）')}</option>
                    </select>
                  </div>
                </div>

                <div className="sm-row">
                  <div className="sm-row-label">
                    <span className="sm-row-title">{t('自动合并分支')}</span>
                    <span className="sm-row-desc">{t('验收 Operator Diff 通过后自动合入默认分支')}</span>
                  </div>
                  <div className="sm-row-control">
                    <label className="switch">
                      <input
                        type="checkbox"
                        checked={autoMerge}
                        onChange={(e) => handleAutoMergeChange(e.target.checked)}
                      />
                      <span className="slider" />
                    </label>
                  </div>
                </div>

                <div className="sm-row sm-row-stack">
                  <div className="sm-row-label">
                    <span className="sm-row-title">{t('Commander 上下文压缩阈值')}</span>
                    <span className="sm-row-desc">{t('作用于 Commander 与 Goal Runner（Goal 按 75%/92% 比例联动），Operator 维持低上下文策略')}</span>
                  </div>
                  <div className="sm-row-control">
                    <div
                      className="sm-compact-grid"
                      role="radiogroup"
                      aria-label={t('Commander 上下文压缩阈值')}
                    >
                      {commanderCompactOptionMetas().map((opt) => {
                        const active = commanderCompactLevel === opt.level;
                        return (
                          <button
                            key={opt.level}
                            type="button"
                            role="radio"
                            aria-checked={active}
                            className={`sm-compact-option ${active ? 'active' : ''}`}
                            disabled={commanderCompactSaving}
                            onClick={() => void handleCommanderCompactLevelChange(opt.level)}
                          >
                            <span className="sm-compact-option-label">{opt.label}</span>
                            <span className="sm-compact-option-desc">{opt.description}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>
              </div>

              <GlobalInstructionsCard />
            </>
          )}

          {/* ---------- OPERATOR CONFIG ---------- */}
          {section === 'operator' && (
            <>
              <OperatorPoolCard
                pool={operatorPool ?? null}
                engines={engineList}
                onPoolChange={(snapshot) => onOperatorPoolChange?.(snapshot)}
                onToast={onToast}
              />

              <div className="sm-group">
                <div className="sm-row">
                  <div className="sm-row-label">
                    <span className="sm-row-title">{t('Operator 默认继承权限')}</span>
                    <span className="sm-row-desc">{t('与全局权限同步')}</span>
                  </div>
                  <div className="sm-row-control">
                    <select
                      className="note-input"
                      value={globalPerm}
                      onChange={(e) => handleGlobalPermChange(e.target.value as PermissionLevel, 'operator')}
                    >
                      <option value="workspace-auto">{t('工作区自动（改文件放行，高危命令弹窗审批）')}</option>
                      <option value="full-auto">{t('全自动（全程放行不弹窗）')}</option>
                      <option value="read-only">{t('只读（仅允许分析与检索）')}</option>
                    </select>
                  </div>
                </div>
                <div className="sm-row sm-row-stack">
                  <div className="sm-row-label">
                    <span className="sm-row-title">{t('Operator 追加系统提示词')}</span>
                    <span className="sm-row-desc">{t('追加到内置执行提示词之后')}</span>
                  </div>
                  <textarea
                    className="note-input"
                    rows={7}
                    style={{ resize: 'vertical', lineHeight: 1.6 }}
                    placeholder={t('例如：修改完 TypeScript 代码必须跑一次类型检查；结束时只输出不超过 5 行的简洁结论...')}
                    value={operatorCustom}
                    onChange={(e) => { promptsDirtyRef.current.operator = true; setOperatorCustom(e.target.value); }}
                    onBlur={() => { void flushPrompts('operator'); }}
                  />
                </div>
              </div>

              {/* ---------- ANOMALY PATROL & CHEAP-MODEL REFEREE ---------- */}
              <div className="sm-card">
                <div className="patrol-switch-row">
                  <div className="patrol-switch-text">
                    <span className="patrol-switch-title">
                      {t('廉价模型巡检官 (Tier-1 Referee · 常驻开启)')}
                    </span>
                    <span className="patrol-switch-desc">
                      {t('仅在疑似死循环或连续报错时由廉价模型复核，兜底阈值由系统内置（单次约 500 Token）')}
                    </span>
                  </div>
                </div>

                <div className="patrol-two-col">
                  <div className="patrol-field">
                    <label className="field-label">{t('巡检引擎')}</label>
                    <select
                      className="note-input"
                      value={patrolHarnesses.some((h) => h.id === patrol.refereeHarnessId)
                        ? patrol.refereeHarnessId
                        : ''}
                      onChange={(e) =>
                        patchPatrol({ refereeHarnessId: e.target.value, refereeModelId: '' })
                      }
                    >
                      <option value="">{t('请选择巡检引擎')}</option>
                      {patrolHarnesses.map((h) => {
                        const boundNodeId = h.nodeId?.trim() ?? '';
                        const boundNodeName = boundNodeId
                          ? (nodes.find((n) => n.id === boundNodeId)?.name?.trim() || boundNodeId)
                          : '';
                        return (
                          <option key={h.id} value={h.id}>
                            {harnessLabel(h, engineById.get(h.adapterId)?.name ?? h.adapterId, boundNodeName)}
                          </option>
                        );
                      })}
                    </select>
                  </div>
                  <div className="patrol-field">
                    <label className="field-label">{t('巡检模型')}</label>
                    <select
                      className="note-input mono"
                      value={patrolModelOptions.some((o) => o.value === patrol.refereeModelId)
                        ? patrol.refereeModelId
                        : ''}
                      onChange={(e) => patchPatrol({ refereeModelId: e.target.value })}
                    >
                      {!patrol.refereeHarnessId && <option value="">{t('请选择巡检模型')}</option>}
                      {patrolModelOptions.map((o) => (
                        <option key={o.key} value={o.value}>
                          {o.label}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                {!patrolHarnesses.length && (
                  <div className="patrol-empty">
                    {t('请先在「凭据与模型」中启用至少一个模型')}
                  </div>
                )}

                <div className="patrol-actions">
                  <AutoSaveHint status={autoSave} scope="patrol" />
                </div>
              </div>
            </>
          )}

          {/* ---------- ROUTING POLICY ---------- */}
          {section === 'routing-policy' && (
            <RoutingPolicyPanel
              routingPolicy={routingPolicy}
              onRoutingPolicyChange={onRoutingPolicyChange}
              onToast={onToast}
            />
          )}

          {/* ---------- PROJECT MANAGEMENT ---------- */}
          {section === 'projects' && (
            <ProjectsSettingsSection
              projects={projects}
              activeProjectId={activeProjectId}
              onToggleHidden={async (projectId, hidden) => {
                if (onUpdateProjectVisibility) {
                  await onUpdateProjectVisibility(projectId, hidden);
                  return;
                }
                await api.updateProject(projectId, { hidden });
              }}
              onShowAll={async () => {
                if (onShowAllHiddenProjects) {
                  await onShowAllHiddenProjects();
                  return;
                }
                const hiddenList = projects.filter((p) => Boolean(p.hidden));
                for (const p of hiddenList) {
                  await api.updateProject(p.id, { hidden: false });
                }
              }}
              onToast={onToast}
            />
          )}

          {/* ---------- EXECUTION NODES (embedded) ---------- */}
          {section === 'nodes' && (
            <div className="sm-nodes-wrap">
              <NodesView
                embedded
                nodes={nodes}
                engines={engineList}
                harnesses={harnesses}
                projects={projects}
                onUpdateNode={onUpdateNode}
                onAddRemoteNode={onAddRemoteNode}
                onDeleteNode={onDeleteNode}
                onToast={onToast}
                onClose={() => changeSection('credentials')}
              />
            </div>
          )}

          {section === 'channels' && (
            <ChannelsView
              feishu={feishuChannel}
              loading={feishuLoading}
              onSaveFeishu={async (payload) => {
                try {
                  const res = await api.updateFeishuChannel(payload);
                  onFeishuChannelChange(res.feishu);
                  onToast(t('飞书通道配置已保存'));
                } catch (err) {
                  onToast(err instanceof Error ? err.message : String(err));
                }
              }}
              onRefresh={() => refreshFeishuChannel()}
              onRegeneratePairingCode={async () => {
                try {
                  const res = await api.regenerateFeishuPairingCode();
                  onFeishuChannelChange(res.feishu);
                  onToast(t('已生成新配对码'));
                } catch (err) {
                  onToast(err instanceof Error ? err.message : String(err));
                }
              }}
              onUnbindOpenId={async (openId) => {
                try {
                  const res = await api.unbindFeishuOpenId(openId);
                  onFeishuChannelChange(res.feishu);
                  onToast(t('已解除绑定'));
                } catch (err) {
                  onToast(err instanceof Error ? err.message : String(err));
                }
              }}
              onCopyText={onCopyText}
            />
          )}

          {/* ---------- NOTIFICATIONS ---------- */}
          {section === 'notifications' && (
            <div className="sm-group">
              <div className="sm-row">
                <div className="sm-row-label">
                  <span className="sm-row-title">{t('桌面通知')}</span>
                  <span className="sm-row-desc">
                    {t('通知仅在页面处于后台或未聚焦时触发，避免打断当前操作。')}
                  </span>
                </div>
                <div
                  className="sm-row-control"
                  style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}
                >
                  <span
                    className={`badge ${
                      notifPerm === 'granted' ? 'done' : notifPerm === 'denied' ? 'danger' : 'neutral'
                    }`}
                  >
                    {notifPerm === 'granted'
                      ? t('已开启')
                      : notifPerm === 'denied'
                        ? t('已拒绝')
                        : notifPerm === 'unsupported'
                          ? t('当前环境不支持')
                          : t('未开启')}
                  </span>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={notifPerm === 'granted' || notifPerm === 'unsupported'}
                    onClick={async () => {
                      const p = await platform.requestNotificationPermission();
                      setNotifPerm(p);
                      onToast(p === 'granted' ? t('桌面通知已开启') : t('未开启桌面通知'));
                    }}
                  >
                    {t('启用桌面通知')}
                  </button>
                </div>
              </div>
            </div>
          )}
          </div>
            </>
          )}
        </section>
      </div>
    </div>
  );
}
