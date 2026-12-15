import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { engineCompactCapability } from '@super-agent/protocol';
import type {
  HarnessConfig,
  HarnessEngine,
  HarnessMode,
  NodeInfo,
  PatrolSettings,
  PermissionLevel,
  Project,
  RemoteModelOption,
  SkillRecord,
} from '@super-agent/protocol';
import {
  api,
  type ModelTier,
  type UpdateSkillPatch,
} from '../api.ts';
import { platform } from '../platform.ts';
import { renderTextWithLinks } from './ChatTimeline.tsx';
import { ChannelsView, type FeishuChannelStatusView } from './ChannelsView.tsx';
import { NodesView } from './NodesView.tsx';
import { SkillsView } from './SkillsView.tsx';
import { t, useLang } from '../i18n/index.ts';
import './settings-modal.css';

type SettingsSection =
  | 'engines'
  | 'commander'
  | 'operator'
  | 'nodes'
  | 'skills'
  | 'channels'
  | 'notifications';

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
      note?: string;
      enabled?: boolean;
    },
  ) => Promise<void> | void;
  onAddRemoteNode: (body: {
    endpoint: string;
    token?: string;
    name?: string;
    note?: string;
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
      customHeaders?: string;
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
  onCopyText?: (text: string, toastLabel?: string) => void;
  onToast: (msg: string) => void;
  /** Optional: when provided, the panel renders a close (×) button. */
  onClose?: () => void;
}

/** Patrol defaults mirrored from the protocol schema (used before/without a load). */
const DEFAULT_PATROL: PatrolSettings = {
  refereeEnabled: false,
  refereeHarnessId: '',
  refereeModelId: '',
  doomLoopWindow: 12,
  doomLoopThreshold: 4,
  maxToolCallsPerTurn: 60,
  maxTurnDurationMs: 1_200_000,
};

/** Parse a number input value and clamp it into [min, max]; blank falls back to `fallback`. */
function clampNum(raw: string, min: number, max: number, fallback: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

const FALLBACK_ENGINES: HarnessEngine[] = [
  {
    id: 'claude-code',
    name: 'Claude Code',
    description: 'Anthropic 官方工程引擎，支持独立隔离 SDK 端点或 claude CLI',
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
    description: 'OpenAI Codex 引擎，支持 codex CLI 或独立隔离 SDK',
    defaultMode: 'cli',
    defaultBaseUrl: 'https://api.openai.com/v1',
    supports1m: false,
    cliBinaryHint: 'codex',
    ...engineCompactCapability('codex', 'cli'),
  },
  {
    id: 'deepseek',
    name: 'DeepSeek Harness',
    description: 'DeepSeek Harness 引擎，支持独立 DeepSeek / OpenAI 兼容 API（SDK 模式，开箱即用）',
    defaultMode: 'sdk',
    supportedModes: ['sdk'],
    defaultBaseUrl: 'https://api.deepseek.com',
    supports1m: false,
    cliBinaryHint: '',
    ...engineCompactCapability('deepseek', 'sdk'),
  },
];

/** Effective mode list for an engine; engines without a declaration support both. */
function engineModes(eng?: HarnessEngine | null): HarnessMode[] {
  return eng?.supportedModes && eng.supportedModes.length > 0 ? eng.supportedModes : ['sdk', 'cli'];
}

/** Default auto-generated config name for an engine in the given mode. */
function modeDefaultName(engineName: string, mode: HarnessMode): string {
  return `${engineName} · ${mode === 'cli' ? 'CLI' : 'SDK'}`;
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

/** Effective single-line label for selects/labels: user remark, else `Engine · SDK/CLI`. */
function harnessLabel(harness: HarnessConfig, engineName: string): string {
  return (
    harnessRemark(harness.name, engineName, harness.adapterId) ||
    modeDefaultName(engineName, harness.mode)
  );
}

/**
 * Strip a trailing auto-generated mode suffix (` · SDK`, ` · CLI`, legacy
 * ` · 本机 CLI` / ` · Local CLI`). Custom names without these suffixes pass
 * through unchanged (base stays empty or differs from the input).
 */
function stripModeSuffix(name: string): string {
  return name.replace(/\s*·\s*(?:本机 CLI|Local CLI|SDK|CLI)$/u, '').trimEnd();
}

function AvailabilityBadge({ harness }: { harness: HarnessConfig }) {
  useLang();
  if (harness.availability === 'unavailable') {
    return (
      <span className="badge danger" title={harness.unavailableReason ? t(harness.unavailableReason) : undefined}>
        {t('不可用')}
      </span>
    );
  }
  return null;
}

function SearchableModelInput({
  value,
  options,
  loading,
  placeholder,
  onOpen,
  onChange,
  onCommit,
}: {
  value: string;
  options: RemoteModelOption[];
  loading?: boolean;
  placeholder?: string;
  onOpen?: () => void;
  onChange?: (val: string) => void;
  onCommit: (val: string) => void;
}) {
  const [text, setText] = useState(value);
  useLang();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setText(value);
  }, [value]);

  useEffect(() => {
    if (!open) return;
    const onDocClick = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const openPopover = () => {
    if (!open) {
      setOpen(true);
      setSearch('');
      onOpen?.();
    } else {
      setOpen(false);
    }
  };

  const grouped = useMemo(() => {
    const q = search.trim().toLowerCase();
    const filtered = q
      ? options.filter(
          (o) =>
            o.id.toLowerCase().includes(q) ||
            o.name.toLowerCase().includes(q) ||
            o.owner.toLowerCase().includes(q),
        )
      : options;
    const map = new Map<string, RemoteModelOption[]>();
    for (const item of filtered) {
      const key = item.owner || 'models';
      const arr = map.get(key) ?? [];
      arr.push(item);
      map.set(key, arr);
    }
    return Array.from(map.entries());
  }, [options, search]);

  return (
    <div className="model-picker-wrap" ref={wrapRef}>
      <div className="model-picker-input-row">
        <input
          className="note-input mono"
          placeholder={placeholder || t('输入或选择实际模型 ID')}
          value={text}
          onFocus={() => {
            if (!open && options.length === 0) onOpen?.();
          }}
          onChange={(e) => {
            setText(e.target.value);
            onChange?.(e.target.value);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && text.trim()) {
              onCommit(text.trim());
              setOpen(false);
            }
          }}
          onBlur={() => {
            if (text.trim() && text.trim() !== value) {
              onCommit(text.trim());
            }
          }}
        />
        <button
          type="button"
          className="model-picker-arrow"
          title={t('展开可选模型列表')}
          onClick={openPopover}
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="m6 9 6 6 6-6" />
          </svg>
        </button>
      </div>

      {open && (
        <div className="model-picker-popover">
          <div className="model-picker-search">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" style={{ color: 'var(--text-muted)', flexShrink: 0 }}>
              <circle cx="11" cy="11" r="8" />
              <path d="m21 21-4.3-4.3" />
            </svg>
            <input autoFocus placeholder={t('搜索模型 ID 或名称...')} value={search} onChange={(e) => setSearch(e.target.value)} />
          </div>
          <div className="model-picker-list">
            {loading ? (
              <div className="empty-note" style={{ padding: '12px', fontSize: 12 }}>
                {t('正在获取可用模型列表...')}
              </div>
            ) : grouped.length === 0 ? (
              <div className="empty-note" style={{ padding: '12px', fontSize: 12 }}>
                {options.length === 0 ? t('未拉取到模型，可直接手动输入 ID 回车') : t('无匹配模型')}
              </div>
            ) : (
              grouped.map(([owner, list]) => (
                <div key={owner} style={{ marginBottom: 4 }}>
                  <div className="model-picker-group">{owner}</div>
                  {list.map((opt) => (
                    <button
                      type="button"
                      key={opt.id}
                      className={`model-picker-option ${opt.id === text ? 'selected' : ''}`}
                      onClick={() => {
                        setText(opt.id);
                        onChange?.(opt.id);
                        onCommit(opt.id);
                        setOpen(false);
                      }}
                    >
                      <span className="mono model-picker-opt-id">{opt.id}</span>
                      {opt.name && opt.name !== opt.id && (
                        <span className="model-picker-opt-name">{opt.name}</span>
                      )}
                      {opt.id === text && <span className="model-picker-check">✓</span>}
                    </button>
                  ))}
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </div>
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
  onUpdateSkill,
  onRefreshSkills,
  feishuChannel,
  onFeishuChannelChange,
  onCopyText,
  onToast,
  onClose,
}: SettingsViewProps) {
  const lang = useLang();
  const engineList = engines.length > 0 ? engines : FALLBACK_ENGINES;
  const engineById = useMemo(() => new Map(engineList.map((e) => [e.id, e])), [engineList]);
  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);

  // Preferred default binding: an online local node, else the first online node.
  // New engine configs must bind to a concrete Node.
  const defaultNodeId = useMemo(() => {
    const online = nodes.filter((n) => n.status === 'online' && n.enabled !== false);
    const preferred = online.find((n) => n.kind === 'local') ?? online[0];
    return preferred?.id ?? '';
  }, [nodes]);

  const formatNodeBadge = (nid?: string) => {
    if (!nid) return '';
    const n = nodeById.get(nid);
    if (!n) return nid;
    const state = !n.enabled ? t(' · 已停用') : n.status === 'offline' ? t(' · 离线') : '';
    return `${n.name} (${n.kind === 'remote' ? t('远程') : t('本机')}${state})`;
  };

  // Group configured harnesses by their bound node. Order: local node first,
  // then online remote nodes, then offline/disabled remote nodes (both by name),
  // and finally a fallback bucket for unbound / removed-node configs.
  const engineGroups = useMemo(() => {
    type EngineGroup = {
      key: string;
      title: string;
      scope: 'local' | 'remote' | null;
      online: boolean;
      missing: boolean;
      harnesses: HarnessConfig[];
    };
    const buckets = new Map<string, HarnessConfig[]>();
    for (const h of harnesses) {
      const key = h.nodeId || '__unbound__';
      const arr = buckets.get(key);
      if (arr) arr.push(h);
      else buckets.set(key, [h]);
    }
    const local: EngineGroup[] = [];
    const onlineRemote: EngineGroup[] = [];
    const offlineRemote: EngineGroup[] = [];
    const unbound: EngineGroup[] = [];
    const orphans: EngineGroup[] = [];
    for (const [key, items] of buckets) {
      if (key === '__unbound__') {
        unbound.push({
          key,
          title: t('未绑定节点'),
          scope: null,
          online: false,
          missing: false,
          harnesses: items,
        });
        continue;
      }
      const node = nodeById.get(key);
      if (!node) {
        orphans.push({
          key,
          title: t('其他节点'),
          scope: null,
          online: false,
          missing: true,
          harnesses: items,
        });
        continue;
      }
      const isLocal = node.kind === 'local';
      const online = node.status === 'online' && node.enabled !== false;
      const group: EngineGroup = {
        key,
        title: node.name,
        scope: isLocal ? 'local' : 'remote',
        online,
        missing: false,
        harnesses: items,
      };
      if (isLocal) local.push(group);
      else if (online) onlineRemote.push(group);
      else offlineRemote.push(group);
    }
    const byName = (a: EngineGroup, b: EngineGroup) => a.title.localeCompare(b.title);
    local.sort(byName);
    onlineRemote.sort(byName);
    offlineRemote.sort(byName);
    orphans.sort(byName);
    return [...local, ...onlineRemote, ...offlineRemote, ...unbound, ...orphans];
  }, [harnesses, nodeById, lang]);

  const [section, setSection] = useState<SettingsSection>('engines');
  const [notifPerm, setNotifPerm] = useState(() => platform.getNotificationPermission());
  const [selectedHarnessId, setSelectedHarnessId] = useState<string | null>(null);

  // Landing on the Skills section always re-syncs the list, so a folder the user
  // just dropped into the platform directory shows up without manual refresh.
  useEffect(() => {
    if (section === 'skills') onRefreshSkills();
  }, [section, onRefreshSkills]);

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

  // Add-config modal state
  const [createOpen, setCreateOpen] = useState(false);
  const [createEngineId, setCreateEngineId] = useState<string>(engineList[0]?.id ?? 'claude-code');
  const [createMode, setCreateMode] = useState<HarnessMode>(engineList[0]?.defaultMode ?? 'sdk');
  const [createNodeId, setCreateNodeId] = useState<string>('');
  const [createName, setCreateName] = useState('');
  const [creating, setCreating] = useState(false);

  // Commander defaults + prompts state
  const [cmdHarnessId, setCmdHarnessId] = useState('');
  // Harness id as last persisted by the server; used to warn about an unsaved engine switch.
  const [savedCmdHarnessId, setSavedCmdHarnessId] = useState('');
  const [savedCmdModelId, setSavedCmdModelId] = useState('');
  const [savedGlobalPerm, setSavedGlobalPerm] = useState<PermissionLevel>('workspace-auto');
  const [savedAutoMerge, setSavedAutoMerge] = useState(true);
  const [savedCommanderCustom, setSavedCommanderCustom] = useState('');
  const [savedOperatorCustom, setSavedOperatorCustom] = useState('');
  const [savedPelicanCustom, setSavedPelicanCustom] = useState('');
  const promptsDirtyRef = useRef({ commander: false, operator: false, pelican: false });
  const [cmdModelId, setCmdModelId] = useState('');
  const [globalPerm, setGlobalPerm] = useState<PermissionLevel>('workspace-auto');
  const [autoMerge, setAutoMerge] = useState(true);
  const [commanderCustom, setCommanderCustom] = useState('');
  const [operatorCustom, setOperatorCustom] = useState('');
  const [pelicanCustom, setPelicanCustom] = useState('');
  const [savingCmd, setSavingCmd] = useState(false);
  const [savingOp, setSavingOp] = useState(false);

  // Operator patrol (Tier-0 rules + Tier-1 cheap-model referee). Loaded on
  // mount; an unreachable endpoint silently keeps the defaults so the settings
  // page never errors just because the patrol backend is not up yet.
  const [patrol, setPatrol] = useState<PatrolSettings>(DEFAULT_PATROL);
  const [savingPatrol, setSavingPatrol] = useState(false);

  // Harness editor state
  const [fetching, setFetching] = useState<Record<string, boolean>>({});
  const [remoteModelsByHarness, setRemoteModelsByHarness] = useState<Record<string, RemoteModelOption[]>>({});
  const [addingModel, setAddingModel] = useState(false);
  const [newName, setNewName] = useState('');
  const [newReqModel, setNewReqModel] = useState('');
  const [newContext1m, setNewContext1m] = useState(false);
  const [newNote, setNewNote] = useState('');

  const [nameDraft, setNameDraft] = useState('');
  // Baseline remark captured when a card opens; on blur we only persist a real
  // edit, so opening a legacy card whose name was blanked for display never
  // silently rewrites it.
  const nameBaselineRef = useRef('');
  const [noteDraft, setNoteDraft] = useState('');
  const [cliPathDraft, setCliPathDraft] = useState('');
  const [baseUrlDraft, setBaseUrlDraft] = useState('');
  const [apiKeyDraft, setApiKeyDraft] = useState('');
  const [headersDraft, setHeadersDraft] = useState('');
  const [showHeaders, setShowHeaders] = useState(false);
  const [cliCheckState, setCliCheckState] = useState<
    Record<string, { checking?: boolean; ok?: boolean; message?: string }>
  >({});

  // Batch Model Catalog Picker Modal state
  const [catalogOpen, setCatalogOpen] = useState(false);
  const [catalogSearch, setCatalogSearch] = useState('');

  // "Add Operator model" pool picker modal state
  const [poolPickOpen, setPoolPickOpen] = useState(false);

  // Live Model Connectivity Test state (keyed by `${harnessId}::${modelId}`)
  const [testResults, setTestResults] = useState<
    Record<
      string,
      { testing?: boolean; ok?: boolean; model?: string; reply?: string; error?: string; durationMs?: number }
    >
  >({});

  useEffect(() => {
    void api.getCommanderConfig().then((cfg) => {
      setCmdHarnessId(cfg.harnessId);
      setSavedCmdHarnessId(cfg.harnessId);
      setCmdModelId(cfg.modelId);
      setSavedCmdModelId(cfg.modelId);
      setGlobalPerm(cfg.permissionLevel);
      setSavedGlobalPerm(cfg.permissionLevel);
      setAutoMerge(cfg.autoMerge);
      setSavedAutoMerge(cfg.autoMerge);
    });
    void api.getPrompts().then((p) => {
      // Never clobber text the user typed while this initial request was in flight.
      if (!promptsDirtyRef.current.commander) setCommanderCustom(p.commanderCustom);
      if (!promptsDirtyRef.current.operator) setOperatorCustom(p.operatorCustom);
      if (!promptsDirtyRef.current.pelican) setPelicanCustom(p.pelicanCustom);
      setSavedCommanderCustom(p.commanderCustom);
      setSavedOperatorCustom(p.operatorCustom);
      setSavedPelicanCustom(p.pelicanCustom);
    });
    void api
      .getPatrolSettings()
      .then((res) => {
        if (res.patrol) setPatrol({ ...DEFAULT_PATROL, ...res.patrol });
      })
      .catch(() => {
        /* patrol backend not up yet — keep defaults */
      });
  }, []);

  const selectedHarness = useMemo(
    () => (selectedHarnessId ? harnesses.find((h) => h.id === selectedHarnessId) ?? null : null),
    [harnesses, selectedHarnessId],
  );

  // Keep the Commander engine selection pinned to a real card. A fresh install
  // could return the literal `'claude-code'`, which no card matches; auto-correct
  // to the first real card so we never write the phantom id back to the backend.
  useEffect(() => {
    if (harnesses.length === 0) return;
    if (harnesses.some((h) => h.id === cmdHarnessId)) return;
    const fallback =
      (savedCmdHarnessId && harnesses.find((h) => h.id === savedCmdHarnessId)) || harnesses[0];
    if (!fallback) return;
    setCmdHarnessId(fallback.id);
    setSavedCmdHarnessId((prev) => (prev && harnesses.some((h) => h.id === prev) ? prev : fallback.id));
    if (!fallback.models.some((m) => m.id === cmdModelId)) {
      setCmdModelId(fallback.models.find((m) => m.enabled)?.id ?? fallback.models[0]?.id ?? '');
    }
  }, [harnesses, cmdHarnessId, savedCmdHarnessId, cmdModelId]);

  useEffect(() => {
    if (!selectedHarness) return;
    const engineName = engineById.get(selectedHarness.adapterId)?.name ?? selectedHarness.adapterId;
    const remark = harnessRemark(selectedHarness.name, engineName, selectedHarness.adapterId);
    setNameDraft(remark);
    nameBaselineRef.current = remark;
    setNoteDraft(selectedHarness.note);
    setCliPathDraft(selectedHarness.cliPath);
    setBaseUrlDraft(selectedHarness.baseUrl);
    setApiKeyDraft('');
    setHeadersDraft(selectedHarness.customHeaders);
    setShowHeaders(Boolean(selectedHarness.customHeaders.trim()));
    setAddingModel(false);
  }, [selectedHarness?.id]);

  const openCreateModal = (preselectEngineId?: string) => {
    const targetEng = engineById.get(preselectEngineId || engineList[0]?.id || 'claude-code') ?? engineList[0];
    setCreateEngineId(targetEng.id);
    setCreateMode(targetEng.defaultMode);
    setCreateNodeId(defaultNodeId);
    setCreateName('');
    setCreateOpen(true);
  };

  const handleSelectCreateEngine = (eng: HarnessEngine) => {
    setCreateEngineId(eng.id);
    const modes = engineModes(eng);
    const mode = modes.includes(eng.defaultMode) ? eng.defaultMode : modes[0];
    setCreateMode(mode);
  };

  const handleSelectCreateMode = (mode: HarnessMode) => {
    setCreateMode(mode);
  };

  const handleCreateSubmit = async () => {
    const eng = engineById.get(createEngineId);
    if (!createNodeId) {
      onToast(t('请选择绑定的运行节点（必选）'));
      return;
    }
    // Empty remark is allowed — cards fall back to `Engine · SDK/CLI` for display.
    const finalName = createName.trim();
    setCreating(true);
    try {
      const created = await onCreateHarness({
        adapterId: createEngineId,
        nodeId: createNodeId,
        name: finalName,
        mode: createMode,
        baseUrl: createMode === 'sdk' ? eng?.defaultBaseUrl || '' : '',
        note: eng?.description || '',
      });
      setCreateOpen(false);
      setSelectedHarnessId(created.id);
      setSection('engines');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setCreating(false);
    }
  };

  const handleDeleteCard = async (h: HarnessConfig) => {
    const label = harnessLabel(h, engineById.get(h.adapterId)?.name ?? h.adapterId);
    if (!window.confirm(t('确定删除配置「{name}」及其模型列表吗？', { name: label }))) return;
    await onDeleteHarness(h.id);
    if (selectedHarnessId === h.id) {
      setSelectedHarnessId(null);
    }
  };

  const handleFetchModels = async (h: HarnessConfig, openCatalogAfter = false) => {
    if (fetching[h.id]) return;
    setFetching((prev) => ({ ...prev, [h.id]: true }));
    if (openCatalogAfter) {
      setCatalogSearch('');
      setCatalogOpen(true);
    }
    try {
      const isSelected = selectedHarness?.id === h.id;
      const list = await onFetchRemoteModels(h.id, {
        mode: h.mode,
        cliPath: isSelected ? cliPathDraft : h.cliPath,
        baseUrl: isSelected ? baseUrlDraft : h.baseUrl,
        apiKey: isSelected ? apiKeyDraft.trim() || undefined : undefined,
        customHeaders: isSelected ? headersDraft : h.customHeaders,
      });
      setRemoteModelsByHarness((prev) => ({ ...prev, [h.id]: list }));
    } finally {
      setFetching((prev) => ({ ...prev, [h.id]: false }));
    }
  };

  const handleTestModel = async (
    harnessId: string,
    modelId: string,
    override?: { requestModel?: string; context1m?: boolean },
  ) => {
    const key = `${harnessId}::${modelId}`;
    setTestResults((prev) => ({ ...prev, [key]: { testing: true } }));
    try {
      const res = await api.testModel(harnessId, modelId, override);
      setTestResults((prev) => ({
        ...prev,
        [key]: {
          testing: false,
          ok: res.ok,
          model: res.model,
          reply: res.reply,
          error: res.error,
          durationMs: res.durationMs,
        },
      }));
      if (res.ok) {
        onToast(t('测试通过 ({sec}s)', { sec: (res.durationMs / 1000).toFixed(1) }));
      } else {
        onToast(t('模型测试失败'));
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setTestResults((prev) => ({
        ...prev,
        [key]: { testing: false, ok: false, error: msg },
      }));
      onToast(msg);
    }
  };

  const handleToggleCatalogModel = async (h: HarnessConfig, opt: RemoteModelOption) => {
    const existing = h.models.find(
      (m) => m.id === opt.id || (m.requestModel || m.id) === opt.id,
    );
    if (existing) {
      await onDeleteModel(h.id, existing.id);
    } else {
      const idSlug =
        opt.id
          .toLowerCase()
          .replace(/[^a-z0-9._-]+/g, '-')
          .replace(/^-+|-+$/g, '') || opt.id;
      await onAddCustomModel(h.id, {
        id: idSlug,
        name: opt.name || opt.id,
        requestModel: opt.id,
        context1m: false,
        note: '',
      });
      // Catalog entries land in the engine directory only — never auto-join the
      // Operator allowlist pool (backend add defaults to enabled, so disable it).
      await onUpdateModel(h.id, idSlug, { enabled: false });
    }
  };

  const handleCheckCli = async (h: HarnessConfig) => {
    setCliCheckState((prev) => ({ ...prev, [h.id]: { checking: true } }));
    try {
      const res = await api.checkHarnessCli(h.id, cliPathDraft);
      setCliCheckState((prev) => ({
        ...prev,
        [h.id]: { checking: false, ok: res.ok, message: res.message || (res.ok ? t('CLI 可用') : t('CLI 不可用')) },
      }));
      if (res.models.length > 0) {
        setRemoteModelsByHarness((prev) => ({ ...prev, [h.id]: res.models }));
      }
      onToast(res.message || (res.ok ? t('CLI 可用') : t('CLI 不可用')));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setCliCheckState((prev) => ({ ...prev, [h.id]: { checking: false, ok: false, message: msg } }));
      onToast(msg);
    }
  };

  /**
   * Switch SDK/CLI mode from the editor. When the persisted name still carries
   * an auto-generated mode suffix (` · SDK` / ` · CLI` / legacy ` · 本机 CLI`),
   * sync it to the new mode so the title never reads `Codex · 本机 CLI` while
   * running SDK. Custom names are left untouched.
   */
  const handleSwitchMode = (mode: HarnessMode) => {
    const h = selectedHarness;
    if (!h) return;
    const base = stripModeSuffix(h.name);
    if (base && base !== h.name) {
      const nextName = modeDefaultName(base, mode);
      setNameDraft(nextName);
      void onUpdateHarness(h.id, { mode, name: nextName });
    } else {
      void onUpdateHarness(h.id, { mode });
    }
  };

  const handleSaveCommander = async () => {
    setSavingCmd(true);
    try {
      const [updatedCfg, updatedPrompts] = await Promise.all([
        api.updateCommanderConfig({
          // Never submit a phantom id that no longer matches a card.
          harnessId: cmdHarnessObj?.id ?? cmdHarnessId,
          modelId: cmdModelId,
          permissionLevel: globalPerm,
          autoMerge,
        }),
        api.updatePrompts({ commanderCustom, pelicanCustom }),
      ]);
      setCmdHarnessId(updatedCfg.harnessId);
      setSavedCmdHarnessId(updatedCfg.harnessId);
      setCmdModelId(updatedCfg.modelId);
      setSavedCmdModelId(updatedCfg.modelId);
      setGlobalPerm(updatedCfg.permissionLevel);
      setSavedGlobalPerm(updatedCfg.permissionLevel);
      setAutoMerge(updatedCfg.autoMerge);
      setSavedAutoMerge(updatedCfg.autoMerge);
      setCommanderCustom(updatedPrompts.commanderCustom);
      setSavedCommanderCustom(updatedPrompts.commanderCustom);
      setPelicanCustom(updatedPrompts.pelicanCustom);
      setSavedPelicanCustom(updatedPrompts.pelicanCustom);
      promptsDirtyRef.current.commander = false;
      promptsDirtyRef.current.pelican = false;
      onToast(t('Commander 配置已保存'));
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingCmd(false);
    }
  };

  const handleSaveOperator = async () => {
    setSavingOp(true);
    try {
      const [updatedCfg, updatedPrompts] = await Promise.all([
        api.updateCommanderConfig({ permissionLevel: globalPerm }),
        api.updatePrompts({ operatorCustom }),
      ]);
      setGlobalPerm(updatedCfg.permissionLevel);
      setSavedGlobalPerm(updatedCfg.permissionLevel);
      setOperatorCustom(updatedPrompts.operatorCustom);
      setSavedOperatorCustom(updatedPrompts.operatorCustom);
      promptsDirtyRef.current.operator = false;
      onToast(t('Operator 配置已保存'));
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingOp(false);
    }
  };

  const patchPatrol = (patch: Partial<PatrolSettings>) => setPatrol((prev) => ({ ...prev, ...patch }));

  const handleSavePatrol = async () => {
    setSavingPatrol(true);
    try {
      const res = await api.savePatrolSettings(patrol);
      if (res.patrol) setPatrol({ ...DEFAULT_PATROL, ...res.patrol });
      onToast(t('巡视配置已保存'));
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingPatrol(false);
    }
  };

  const cmdHarnessObj = harnesses.find((h) => h.id === cmdHarnessId) ?? harnesses[0];
  const commanderDirty =
    cmdHarnessId !== savedCmdHarnessId ||
    cmdModelId !== savedCmdModelId ||
    globalPerm !== savedGlobalPerm ||
    autoMerge !== savedAutoMerge ||
    commanderCustom !== savedCommanderCustom ||
    pelicanCustom !== savedPelicanCustom;
  const operatorDirty = globalPerm !== savedGlobalPerm || operatorCustom !== savedOperatorCustom;
  const hasUnsavedChanges = commanderDirty || operatorDirty;
  const handleRequestClose = () => {
    if (!onClose) return;
    if (hasUnsavedChanges && !window.confirm(t('有未保存的更改，确定关闭设置吗？'))) return;
    onClose();
  };
  // True once the user picks a different Commander engine but hasn't saved yet.
  const cmdEngineDirty = Boolean(savedCmdHarnessId) && cmdHarnessId !== savedCmdHarnessId;
  const selectedEngine = selectedHarness ? engineById.get(selectedHarness.adapterId) : undefined;
  const selectedModeChoices = engineModes(selectedEngine);
  // SDK-only engines (e.g. deepseek) always render the SDK fields, even if a
  // stale row/override still carries `mode = 'cli'`.
  const selectedEffectiveMode: HarnessMode = selectedModeChoices.includes(selectedHarness?.mode ?? 'sdk')
    ? (selectedHarness?.mode ?? 'sdk')
    : selectedModeChoices[0];
  const supports1m = Boolean(selectedEngine?.supports1m || selectedHarness?.adapterId === 'claude-code');
  const remoteOptions = selectedHarness ? remoteModelsByHarness[selectedHarness.id] ?? [] : [];

  // Operator allowlist pool: entries joined via `enabled: true`, plus the
  // remaining engine-catalog models that can still be added.
  const poolEntries = useMemo(
    () =>
      harnesses.flatMap((h) =>
        h.models.filter((m) => m.enabled).map((m) => ({ harness: h, model: m })),
      ),
    [harnesses],
  );
  const poolCandidates = useMemo(
    () =>
      harnesses.flatMap((h) =>
        h.models.filter((m) => !m.enabled).map((m) => ({ harness: h, model: m })),
      ),
    [harnesses],
  );
  const poolPickGroups = useMemo(() => {
    const map = new Map<
      string,
      { harness: HarnessConfig; engineName: string; items: typeof poolCandidates }
    >();
    for (const entry of poolCandidates) {
      let group = map.get(entry.harness.id);
      if (!group) {
        group = {
          harness: entry.harness,
          engineName: engineById.get(entry.harness.adapterId)?.name ?? entry.harness.adapterId,
          items: [],
        };
        map.set(entry.harness.id, group);
      }
      group.items.push(entry);
    }
    return Array.from(map.values());
  }, [poolCandidates, engineById]);

  // Patrol referee candidates: enabled harnesses with SDK + baseUrl capability
  // (a cheap-model call needs a reachable OpenAI-compatible endpoint).
  const patrolHarnesses = useMemo(
    () => harnesses.filter((h) => h.enabled && h.mode === 'sdk' && Boolean(h.baseUrl.trim())),
    [harnesses],
  );
  // Referee models follow the selected engine; empty engine = the full pool.
  const patrolModelOptions = useMemo(() => {
    const pool = patrol.refereeHarnessId
      ? patrolHarnesses.filter((h) => h.id === patrol.refereeHarnessId)
      : patrolHarnesses;
    return pool.flatMap((h) =>
      h.models
        .filter((m) => m.enabled)
        .map((m) => ({ key: `${h.id}::${m.id}`, value: m.id, label: m.name })),
    );
  }, [patrolHarnesses, patrol.refereeHarnessId]);

  const sectionMeta: { title: string; desc: string } = (() => {
    switch (section) {
      case 'engines':
        return selectedHarness
          ? {
              title: t('引擎配置'),
              desc: t('{name} · 配置连接方式、运行节点与模型目录', {
                name: harnessLabel(
                  selectedHarness,
                  selectedEngine?.name ?? selectedHarness.adapterId,
                ),
              }),
            }
          : {
              title: t('引擎配置'),
              desc: t('管理底层引擎接入与模型目录（按需新增，同一引擎可并存多个 SDK 或 CLI 通道）'),
            };
      case 'commander':
        return {
          title: t('Commander 配置'),
          desc: t('设置主调度器使用的引擎、默认模型、分支合并策略与专属追加提示词'),
        };
      case 'operator':
        return {
          title: t('Operator 配置'),
          desc: t('管理可派发给 Operator 的模型池、派单路由备注、默认执行权限与追加提示词'),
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
              className={`sm-nav-item ${section === 'engines' ? 'active' : ''}`}
              onClick={() => setSection('engines')}
            >
              <span className="sm-nav-item-label">{t('引擎配置')}</span>
              <span className="sm-nav-badge">{harnesses.length}</span>
            </button>
            <button
              type="button"
              className={`sm-nav-item ${section === 'commander' ? 'active' : ''}`}
              onClick={() => setSection('commander')}
            >
              <span className="sm-nav-item-label">{t('Commander 配置')}</span>
            </button>
            <button
              type="button"
              className={`sm-nav-item ${section === 'operator' ? 'active' : ''}`}
              onClick={() => setSection('operator')}
            >
              <span className="sm-nav-item-label">{t('Operator 配置')}</span>
              <span className="sm-nav-badge">{poolEntries.length}</span>
            </button>
          </div>
          <div className="sm-nav-group">
            <div className="sm-nav-group-title">{t('系统')}</div>
            <button
              type="button"
              className={`sm-nav-item ${section === 'skills' ? 'active' : ''}`}
              onClick={() => setSection('skills')}
            >
              <span className="sm-nav-item-label">{t('技能中心')}</span>
              <span className="sm-nav-badge">{skills.filter((s) => s.enabled).length}</span>
            </button>
            <button
              type="button"
              className={`sm-nav-item ${section === 'channels' ? 'active' : ''}`}
              onClick={() => setSection('channels')}
            >
              <span className="sm-nav-item-label">{t('消息通道')}</span>
              {feishuChannel?.state === 'connected' && <span className="sm-nav-badge">●</span>}
            </button>
            <button
              type="button"
              className={`sm-nav-item ${section === 'nodes' ? 'active' : ''}`}
              onClick={() => setSection('nodes')}
            >
              <span className="sm-nav-item-label">{t('执行节点')}</span>
              <span className="sm-nav-badge">{nodes.length}</span>
            </button>
            <button
              type="button"
              className={`sm-nav-item ${section === 'notifications' ? 'active' : ''}`}
              onClick={() => setSection('notifications')}
            >
              <span className="sm-nav-item-label">{t('通知设置')}</span>
            </button>
          </div>
        </aside>

        <section className="sm-main">
          {section === 'skills' ? (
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
              <p className="sm-sub">{sectionMeta.desc}</p>
            </div>
            <div className="sm-header-actions">
              {section === 'engines' && !selectedHarness && (
                <button className="btn btn-sm btn-primary" onClick={() => openCreateModal()}>
                  {t('+ 新增配置')}
                </button>
              )}
              {section === 'commander' && (
                <>
                  {commanderDirty && (
                    <span className="empty-note" role="status">
                      {t('有未保存的更改')}
                    </span>
                  )}
                  <button
                    className="btn btn-sm btn-primary"
                    disabled={savingCmd || harnesses.length === 0}
                    onClick={() => void handleSaveCommander()}
                  >
                    {savingCmd ? t('保存中...') : t('保存配置')}
                  </button>
                </>
              )}
              {section === 'operator' && (
                <>
                  {operatorDirty && (
                    <span className="empty-note" role="status">
                      {t('有未保存的更改')}
                    </span>
                  )}
                  <button
                    className="btn btn-sm btn-primary"
                    disabled={savingOp}
                    onClick={() => void handleSaveOperator()}
                  >
                    {savingOp ? t('保存中...') : t('保存配置')}
                  </button>
                </>
              )}
              {onClose && (
                <button className="sm-close" onClick={handleRequestClose} title={t('关闭设置 (Esc)')}>
                  ×
                </button>
              )}
            </div>
          </header>

          <div className="sm-body">
            {/* ---------- ENGINES OVERVIEW ---------- */}
            {section === 'engines' && !selectedHarness && (
              <>
              {harnesses.length === 0 ? (
                <div className="settings-empty-card">
                  <div style={{ fontWeight: 600, fontSize: 14 }}>{t('还没有引擎配置')}</div>
                  <p className="empty-note" style={{ fontSize: 12.5 }}>
                    {t('选择一个引擎创建第一张配置卡片：')}
                  </p>
                  <div className="settings-quick-engines">
                    {engineList.map((eng) => (
                      <button key={eng.id} className="btn" onClick={() => openCreateModal(eng.id)}>
                        + {eng.name}
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                <div className="sm-engine-groups">
                  {engineGroups.map((group) => (
                    <section key={group.key} className="sm-engine-group">
                      <div className="sm-engine-group-head">
                        <span
                          className={`sm-engine-group-dot ${group.online ? 'is-online' : 'is-offline'}`}
                        />
                        <span className="sm-engine-group-name" title={group.title}>
                          {group.title}
                        </span>
                        {group.scope && (
                          <span className="sm-engine-group-scope">
                            {group.scope === 'local' ? t('本机') : t('远程')}
                          </span>
                        )}
                        <span className="sm-engine-group-count">· {group.harnesses.length}</span>
                      </div>

                      <div className="sm-engine-group-grid">
                        {group.harnesses.map((h) => {
                          const eng = engineById.get(h.adapterId);
                          const engineLabel = eng?.name ?? h.adapterId;
                          const remark = harnessRemark(h.name, engineLabel, h.adapterId);
                          const enabledModels = h.models.filter((m) => m.enabled);
                          const connSummary =
                            h.mode === 'cli'
                              ? h.cliPath || t('{bin} CLI', { bin: eng?.cliBinaryHint || h.adapterId })
                              : h.baseUrl || eng?.defaultBaseUrl || t('未填 Base URL');

                          return (
                            <div
                              key={h.id}
                              className={`sm-engine-card ${!h.enabled || h.availability === 'unavailable' ? 'is-disabled' : ''}`}
                              onClick={() => setSelectedHarnessId(h.id)}
                            >
                              <div className="provider-card-top">
                                <div className="provider-card-title-row">
                                  <span className="provider-card-name">{engineLabel}</span>
                                  <span
                                    className={`badge provider-card-mode ${h.mode === 'cli' ? 'done' : 'neutral'}`}
                                  >
                                    {h.mode === 'cli' ? 'CLI' : 'SDK'}
                                  </span>
                                  {remark && (
                                    <span className="provider-card-remark" title={remark}>
                                      · {remark}
                                    </span>
                                  )}
                                  {group.missing && h.nodeId && (
                                    <span className="sm-engine-missing-node" title={h.nodeId}>
                                      {h.nodeId}
                                    </span>
                                  )}
                                  {h.enabled && <AvailabilityBadge harness={h} />}
                                </div>
                                <label
                                  className="switch"
                                  onClick={(e) => e.stopPropagation()}
                                  title={h.enabled ? t('已启用') : t('已停用')}
                                >
                                  <input
                                    type="checkbox"
                                    checked={h.enabled}
                                    onChange={(e) =>
                                      void onUpdateHarness(h.id, { enabled: e.target.checked })
                                    }
                                  />
                                  <span className="slider" />
                                </label>
                              </div>

                              <div className="provider-card-meta mono">
                                <span>{connSummary}</span>
                                {h.mode === 'sdk' && (
                                  <span>
                                    · {h.hasApiKey ? `Key ${h.apiKeyMasked}` : t('未填 Key')}
                                  </span>
                                )}
                                {h.enabled && h.availability === 'unavailable' && h.unavailableReason && (
                                  <span>· {t(h.unavailableReason)}</span>
                                )}
                              </div>

                              {h.note && <div className="provider-card-note">{t(h.note)}</div>}

                              <div className="provider-card-foot">
                                <div className="provider-model-chips">
                                  {enabledModels.length === 0 ? (
                                    <span className="empty-note" style={{ fontSize: 11.5 }}>
                                      {t('暂无启用模型')}
                                    </span>
                                  ) : (
                                    <>
                                      {enabledModels.slice(0, 3).map((m) => (
                                        <span key={m.id} className="chip mono">
                                          {m.name}
                                        </span>
                                      ))}
                                      {enabledModels.length > 3 && (
                                        <span className="chip mono">+{enabledModels.length - 3}</span>
                                      )}
                                    </>
                                  )}
                                </div>

                                <div
                                  className="provider-card-actions"
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  <button
                                    className="btn btn-sm"
                                    onClick={() => setSelectedHarnessId(h.id)}
                                  >
                                    {t('配置')}
                                  </button>
                                  <button
                                    className="btn btn-sm btn-ghost-danger"
                                    onClick={() => void handleDeleteCard(h)}
                                  >
                                    {t('删除')}
                                  </button>
                                </div>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </section>
                  ))}
                </div>
              )}
            </>
          )}

          {/* ---------- DEDICATED ENGINE CARD EDITOR ---------- */}
          {section === 'engines' && selectedHarness && (
            <>
              <div className="settings-editor-bar">
                <div className="settings-editor-left">
                  <button className="btn btn-sm" onClick={() => setSelectedHarnessId(null)}>
                    {t('← 返回列表')}
                  </button>
                  <input
                    className="settings-title-input"
                    placeholder={t('备注名（可选）')}
                    value={nameDraft}
                    onChange={(e) => setNameDraft(e.target.value)}
                    onBlur={() => {
                      const next = nameDraft.trim();
                      if (next !== nameBaselineRef.current) {
                        nameBaselineRef.current = next;
                        void onUpdateHarness(selectedHarness.id, { name: next });
                      }
                    }}
                  />
                  <span className="chip mono">{selectedEngine?.name ?? selectedHarness.adapterId}</span>
                </div>

                <div className="settings-editor-right">
                  <label className="switch" title={selectedHarness.enabled ? t('已启用') : t('已停用')}>
                    <input
                      type="checkbox"
                      checked={selectedHarness.enabled}
                      onChange={(e) =>
                        void onUpdateHarness(selectedHarness.id, { enabled: e.target.checked })
                      }
                    />
                    <span className="slider" />
                  </label>
                  <button
                    className="btn btn-sm btn-ghost-danger"
                    onClick={() => void handleDeleteCard(selectedHarness)}
                  >
                    {t('删除配置')}
                  </button>
                </div>
              </div>

              <div className="settings-panel">
                <div className="settings-panel-head">
                  <span className="settings-panel-title">{t('连接与运行方式')}</span>
                  {selectedModeChoices.length > 1 && (
                    <div className="sm-seg">
                      <button
                        type="button"
                        className={`sm-seg-btn ${selectedHarness.mode === 'sdk' ? 'active' : ''}`}
                        onClick={() => handleSwitchMode('sdk')}
                      >
                        SDK
                      </button>
                      <button
                        type="button"
                        className={`sm-seg-btn ${selectedHarness.mode === 'cli' ? 'active' : ''}`}
                        onClick={() => handleSwitchMode('cli')}
                      >
                        CLI
                      </button>
                    </div>
                  )}
                </div>

                <div className="settings-panel-body">
                  <div className="settings-field">
                    <label className="field-label">
                      {t('运行节点（绑定远程节点后，CLI 探测、测试模型与 Operator 派单将直接在该节点执行）')}
                    </label>
                    <select
                      className="note-input"
                      value={selectedHarness.nodeId || ''}
                      onChange={(e) =>
                        void onUpdateHarness(selectedHarness.id, { nodeId: e.target.value })
                      }
                    >
                      <option value="">{t('未绑定节点（旧配置，建议补充绑定）')}</option>
                      {nodes.map((n) => (
                        <option key={n.id} value={n.id}>
                          {n.name} · {n.kind === 'remote' ? t('远程 ({endpoint})', { endpoint: n.endpoint || '' }) : t('主控本机')}
                          {n.status === 'offline' ? t(' [离线]') : ''}
                        </option>
                      ))}
                    </select>
                    {!selectedHarness.nodeId && (
                      <div className="cli-status-line" style={{ marginTop: 2 }}>
                        <span className="dot waiting_approval" />
                        <span className="cli-status-text">
                          {t('该配置尚未绑定具体节点（旧全局配置）。建议选择一个节点，确保 CLI 探测、测试模型与派单都有明确执行目标。')}
                        </span>
                      </div>
                    )}
                  </div>

                  {selectedEffectiveMode === 'cli' ? (
                    <div className="settings-field-group">
                      <label className="field-label">
                        {t('CLI 路径（留空自动探测 `{bin}`，复用本机登录态）', { bin: selectedEngine?.cliBinaryHint || selectedHarness.adapterId })}
                      </label>
                      <div className="settings-inline-row">
                        <input
                          className="note-input mono"
                          placeholder={t('留空自动探测 {bin}，或填写绝对路径', { bin: selectedEngine?.cliBinaryHint || selectedHarness.adapterId })}
                          value={cliPathDraft}
                          onChange={(e) => setCliPathDraft(e.target.value)}
                        />
                        <button
                          className="btn btn-sm"
                          onClick={() => void onUpdateHarness(selectedHarness.id, { cliPath: cliPathDraft })}
                        >
                          {t('保存路径')}
                        </button>
                        <button
                          className="btn btn-sm btn-primary"
                          disabled={Boolean(cliCheckState[selectedHarness.id]?.checking)}
                          onClick={() => void handleCheckCli(selectedHarness)}
                        >
                          {cliCheckState[selectedHarness.id]?.checking ? t('检测中...') : t('检测 CLI')}
                        </button>
                      </div>
                      {cliCheckState[selectedHarness.id]?.message && (
                        <div className="cli-status-line">
                          <span className={`dot ${cliCheckState[selectedHarness.id]?.ok ? 'done' : 'failed'}`} />
                          <span className="cli-status-text">
                            {renderTextWithLinks(cliCheckState[selectedHarness.id]?.message ?? '')}
                          </span>
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="settings-field-group">
                      <div className="settings-two-col">
                        <div className="settings-field">
                          <label className="field-label">Base URL</label>
                          <input
                            className="note-input mono"
                            placeholder={selectedEngine?.defaultBaseUrl || 'https://api.example.com'}
                            value={baseUrlDraft}
                            onChange={(e) => setBaseUrlDraft(e.target.value)}
                          />
                        </div>
                        <div className="settings-field">
                          <label className="field-label">API Key</label>
                          <input
                            type="password"
                            className="note-input mono"
                            placeholder={
                              selectedHarness.hasApiKey
                                ? t('已保存 ({masked})，留空不变', { masked: selectedHarness.apiKeyMasked })
                                : t('输入独立 API Key')
                            }
                            value={apiKeyDraft}
                            onChange={(e) => setApiKeyDraft(e.target.value)}
                          />
                        </div>
                      </div>

                      {showHeaders && (
                        <div className="settings-field">
                          <label className="field-label">
                            {t('自定义请求头（每行 `Header: Value`，支持 `{{session_id}}`）')}
                          </label>
                          <textarea
                            className="note-input mono"
                            rows={2}
                            placeholder={'x-opencode-session: {{session_id}}'}
                            value={headersDraft}
                            onChange={(e) => setHeadersDraft(e.target.value)}
                            style={{ resize: 'vertical' }}
                          />
                        </div>
                      )}

                      <div className="settings-action-row">
                        <button
                          className="btn btn-sm btn-primary"
                          onClick={async () => {
                            await onUpdateHarness(selectedHarness.id, {
                              baseUrl: baseUrlDraft,
                              ...(apiKeyDraft.trim() ? { apiKey: apiKeyDraft.trim() } : {}),
                              customHeaders: headersDraft,
                            });
                            setApiKeyDraft('');
                          }}
                        >
                          {t('保存连接')}
                        </button>
                        <button className="btn btn-sm" onClick={() => setShowHeaders((v) => !v)}>
                          {showHeaders ? t('收起请求头') : t('自定义请求头')}
                        </button>
                        {selectedHarness.hasApiKey && (
                          <button
                            className="btn btn-sm btn-ghost-danger"
                            onClick={() => void onUpdateHarness(selectedHarness.id, { apiKey: '' })}
                          >
                            {t('清空 Key')}
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  <div className="settings-divider" />

                  <div className="settings-field">
                    <label className="field-label">{t('引擎备注（能力与成本说明）')}</label>
                    <input
                      className="note-input"
                      placeholder={t('例如：本机 Pro 订阅额度 / OpenCode Go 便宜中转通道')}
                      value={noteDraft}
                      onChange={(e) => setNoteDraft(e.target.value)}
                      onBlur={() => {
                        if (noteDraft !== selectedHarness.note) {
                          void onUpdateHarness(selectedHarness.id, { note: noteDraft });
                        }
                      }}
                    />
                  </div>
                </div>
              </div>

              <div className="settings-panel">
                <div className="settings-panel-head">
                  <span className="settings-panel-title">{t('模型目录 ({n})', { n: selectedHarness.models.length })}</span>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <button
                      className="btn btn-sm btn-primary"
                      disabled={Boolean(fetching[selectedHarness.id])}
                      onClick={() => void handleFetchModels(selectedHarness, true)}
                    >
                      {fetching[selectedHarness.id] ? t('获取中...') : t('从列表批量选择')}
                    </button>
                    <button
                      className="btn btn-sm"
                      onClick={() => {
                        setAddingModel((v) => !v);
                        setNewName('');
                        setNewReqModel('');
                        setNewContext1m(false);
                        setNewNote('');
                      }}
                    >
                      {t('+ 手动添加')}
                    </button>
                  </div>
                </div>

                <div className="settings-panel-body" style={{ gap: 10 }}>
                  {addingModel && (
                    <div className="model-add-card">
                      <div className="settings-two-col">
                        <div className="settings-field">
                          <label className="field-label">{t('显示名称')}</label>
                          <input
                            className="note-input"
                            placeholder={t('如 Sonnet 4.6 / DeepSeek Flash')}
                            value={newName}
                            onChange={(e) => setNewName(e.target.value)}
                          />
                        </div>
                        <div className="settings-field">
                          <label className="field-label">{t('实际请求模型 ID')}</label>
                          <SearchableModelInput
                            value={newReqModel}
                            options={remoteOptions}
                            loading={Boolean(fetching[selectedHarness.id])}
                            placeholder={t('输入或下拉选择')}
                            onOpen={() => {
                              if (remoteOptions.length === 0) void handleFetchModels(selectedHarness, false);
                            }}
                            onChange={(val) => {
                              setNewReqModel(val);
                              if (!newName.trim()) setNewName(val);
                            }}
                            onCommit={(val) => {
                              setNewReqModel(val);
                              if (!newName.trim()) setNewName(val);
                            }}
                          />
                        </div>
                      </div>

                      <div className="settings-inline-row">
                        <input
                          className="note-input"
                          placeholder={t('模型说明（给 Commander 选型：擅长什么、成本高低）')}
                          value={newNote}
                          onChange={(e) => setNewNote(e.target.value)}
                        />
                        {supports1m && (
                          <label className="check-1m">
                            <input
                              type="checkbox"
                              checked={newContext1m}
                              onChange={(e) => setNewContext1m(e.target.checked)}
                            />
                            <span>1M</span>
                          </label>
                        )}
                        <button
                          className="btn btn-sm btn-primary"
                          onClick={async () => {
                            const reqM = newReqModel.trim();
                            const disp = newName.trim() || reqM;
                            if (!reqM) {
                              onToast(t('请选择或填写实际请求模型 ID'));
                              return;
                            }
                            const idSlug =
                              disp
                                .toLowerCase()
                                .replace(/[^a-z0-9._-]+/g, '-')
                                .replace(/^-+|-+$/g, '') || reqM;
                            await onAddCustomModel(selectedHarness.id, {
                              id: idSlug,
                              name: disp,
                              requestModel: reqM,
                              context1m: supports1m ? newContext1m : false,
                              note: newNote.trim(),
                            });
                            // Engine-catalog only: new models stay out of the Operator pool.
                            await onUpdateModel(selectedHarness.id, idSlug, { enabled: false });
                            setAddingModel(false);
                          }}
                        >
                          {t('添加')}
                        </button>
                        <button className="btn btn-sm" onClick={() => setAddingModel(false)}>
                          {t('取消')}
                        </button>
                      </div>
                    </div>
                  )}

                  {selectedHarness.models.length === 0 ? (
                    <div className="empty-note" style={{ padding: '14px 4px', fontSize: 12.5 }}>
                      {t('尚未添加模型。点击右上角「从列表批量选择」一键勾选模型，或点「+ 手动添加」。')}
                    </div>
                  ) : (
                    <div className="model-card-list">
                      {selectedHarness.models.map((m) => {
                        const rowKey = `${selectedHarness.id}::${m.id}`;
                        const testState = testResults[rowKey];

                        return (
                          <div key={m.id} className="model-item-card">
                            <div className="model-item-row1">
                              <div className="model-item-name">
                                <span className="micro-label">{t('显示名称')}</span>
                                <input
                                  className="note-input"
                                  defaultValue={m.name}
                                  placeholder={t('显示名称')}
                                  onBlur={(e) => {
                                    const val = e.target.value.trim();
                                    if (val && val !== m.name) {
                                      void onUpdateModel(selectedHarness.id, m.id, { name: val });
                                    }
                                  }}
                                />
                              </div>

                              <div className="model-item-req">
                                <span className="micro-label">{t('实际请求模型')}</span>
                                <SearchableModelInput
                                  value={m.requestModel || m.id}
                                  options={remoteOptions}
                                  loading={Boolean(fetching[selectedHarness.id])}
                                  onOpen={() => {
                                    if (remoteOptions.length === 0) void handleFetchModels(selectedHarness, false);
                                  }}
                                  onCommit={(val) => {
                                    if (val !== (m.requestModel || m.id)) {
                                      void onUpdateModel(selectedHarness.id, m.id, { requestModel: val });
                                    }
                                  }}
                                />
                              </div>

                              <div className="model-item-actions">
                                {supports1m && (
                                  <label className="check-1m" title={t('附加 [1m] 上下文标记')}>
                                    <input
                                      type="checkbox"
                                      checked={m.context1m}
                                      onChange={(e) =>
                                        void onUpdateModel(selectedHarness.id, m.id, {
                                          context1m: e.target.checked,
                                        })
                                      }
                                    />
                                    <span className="mono">1M</span>
                                  </label>
                                )}

                                <button
                                  type="button"
                                  className="btn btn-sm"
                                  disabled={Boolean(testState?.testing)}
                                  title={t('发送「你好 你是谁 请你以最短的方式回复」测试连通性')}
                                  onClick={() => void handleTestModel(selectedHarness.id, m.id)}
                                >
                                  {testState?.testing ? t('测试中...') : t('测试')}
                                </button>

                                <button
                                  type="button"
                                  className="icon-btn"
                                  title={t('删除模型')}
                                  onClick={() => void onDeleteModel(selectedHarness.id, m.id)}
                                >
                                  ✕
                                </button>
                              </div>
                            </div>

                            {testState && !testState.testing && (
                              <div className={`model-test-result ${testState.ok ? 'ok' : 'err'}`}>
                                <span className={`dot ${testState.ok ? 'done' : 'failed'}`} />
                                <span className="mono model-test-meta">
                                  {testState.ok ? t('正常') : t('异常')}
                                  {testState.durationMs ? ` · ${(testState.durationMs / 1000).toFixed(1)}s` : ''}
                                </span>
                                <span className="model-test-text">
                                  {renderTextWithLinks((testState.ok ? testState.reply : testState.error) ?? '')}
                                </span>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>

              <div className="sm-card">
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
                    />
                  </div>
                </div>
              </div>
            </>
          )}

          {/* ---------- COMMANDER CONFIG ---------- */}
          {section === 'commander' && (
            <>
              <div className="sm-group">
                <div className="sm-row sm-row-stack">
                  <div className="sm-row-label">
                    <span className="sm-row-title">{t('使用的引擎配置')}</span>
                    <span className="sm-row-desc">
                      {t('不同引擎底层会话不互通，切换 Commander 引擎后对话记忆将重新开始，并在聊天区插入分隔线提示。')}
                    </span>
                  </div>
                  <div className="sm-row-control">
                    {harnesses.length === 0 ? (
                      <div className="empty-note" style={{ fontSize: 13 }}>
                        {t('请先在「引擎配置」中新增至少一张配置卡片。')}
                      </div>
                    ) : (
                      <>
                        <select
                          className="note-input"
                          value={cmdHarnessObj?.id ?? ''}
                          onChange={(e) => {
                            const nextH = e.target.value;
                            setCmdHarnessId(nextH);
                            const target = harnesses.find((h) => h.id === nextH);
                            const firstM = target?.models[0]?.id ?? '';
                            setCmdModelId(firstM);
                          }}
                        >
                          {harnesses.map((h) => (
                            <option key={h.id} value={h.id} disabled={h.availability === 'unavailable'}>
                              {harnessLabel(h, engineById.get(h.adapterId)?.name ?? h.adapterId)}
                              {h.nodeId ? ` · ${formatNodeBadge(h.nodeId)}` : ''}
                              {h.availability === 'unavailable'
                                ? t(' · 不可用（{reason}）', { reason: h.unavailableReason ? t(h.unavailableReason) : t('无可用在线节点') })
                                : ''}
                            </option>
                          ))}
                        </select>
                        {cmdHarnessObj && cmdHarnessObj.availability === 'unavailable' && (
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                            <AvailabilityBadge harness={cmdHarnessObj} />
                            <span className="empty-note" style={{ fontSize: 11.5 }}>
                              {cmdHarnessObj.unavailableReason ? t(cmdHarnessObj.unavailableReason) : t('该引擎当前无可用节点')}
                            </span>
                          </div>
                        )}
                        {cmdEngineDirty && (
                          <div className="engine-switch-notice" role="status">
                            {t('即将切换 Commander 引擎，保存后对话记忆将重置并重新开始。')}
                          </div>
                        )}
                      </>
                    )}
                  </div>
                </div>

                <div className="sm-row">
                  <div className="sm-row-label">
                    <span className="sm-row-title">{t('默认模型')}</span>
                    <span className="sm-row-desc">{t('新会话默认模型；保存时将同步切换当前空闲的 Commander 会话')}</span>
                  </div>
                  <div className="sm-row-control">
                    <select
                      className="note-input mono"
                      value={cmdModelId}
                      disabled={cmdHarnessObj?.availability === 'unavailable'}
                      title={cmdHarnessObj?.unavailableReason ? t(cmdHarnessObj.unavailableReason) : undefined}
                      onChange={(e) => setCmdModelId(e.target.value)}
                    >
                      {(cmdHarnessObj?.models ?? []).length === 0 ? (
                        <option value={cmdModelId || ''}>
                          {cmdModelId || t('请先在该引擎卡片中添加模型')}
                        </option>
                      ) : (
                        // Commander picks from the full engine catalog — `enabled`
                        // only gates the Operator pool and never filters here.
                        (cmdHarnessObj?.models ?? []).map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.name}
                          </option>
                        ))
                      )}
                    </select>
                  </div>
                </div>

                <div className="sm-row">
                  <div className="sm-row-label">
                    <span className="sm-row-title">{t('全局权限档位')}</span>
                    <span className="sm-row-desc">{t('Operators 默认继承该权限档位')}</span>
                  </div>
                  <div className="sm-row-control">
                    <select
                      className="note-input"
                      value={globalPerm}
                      onChange={(e) => setGlobalPerm(e.target.value as PermissionLevel)}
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
                        onChange={(e) => setAutoMerge(e.target.checked)}
                      />
                      <span className="slider" />
                    </label>
                  </div>
                </div>
              </div>

              <div className="sm-group">
                <div className="sm-row sm-row-stack">
                  <div className="sm-row-label">
                    <span className="sm-row-title">{t('Commander 追加系统提示词')}</span>
                    <span className="sm-row-desc">{t('追加到内置编排提示词之后')}</span>
                  </div>
                  <textarea
                    className="note-input"
                    rows={7}
                    style={{ resize: 'vertical', lineHeight: 1.6 }}
                    placeholder={t('例如：优先把检索和简单编码派给低成本模型；涉及数据库变更前必须向我确认...')}
                    value={commanderCustom}
                    onChange={(e) => { promptsDirtyRef.current.commander = true; setCommanderCustom(e.target.value); }}
                  />
                </div>
              </div>
            </>
          )}

          {/* ---------- OPERATOR CONFIG ---------- */}
          {section === 'operator' && (
            <>
              <div className="sm-group">
                <div className="sm-group-head">
                  <span className="sm-group-title">
                    {t('Operator 可派发模型池（{n}）', { n: poolEntries.length })}
                  </span>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <button
                      className="btn btn-sm"
                      onClick={() => {
                        setSection('engines');
                        setSelectedHarnessId(null);
                      }}
                    >
                      {t('引擎配置管理目录 →')}
                    </button>
                    <button
                      className="btn btn-sm btn-primary"
                      disabled={harnesses.length === 0}
                      onClick={() => setPoolPickOpen(true)}
                    >
                      {t('+ 添加 Operator 模型')}
                    </button>
                  </div>
                </div>
                {harnesses.length === 0 ? (
                  <div className="sm-pad">
                    <div className="empty-note" style={{ fontSize: 13 }}>
                      {t('还没有配置引擎，请先前往「引擎配置」新增。')}
                    </div>
                  </div>
                ) : poolEntries.length === 0 ? (
                  <div className="sm-pad">
                    <div className="op-pool-empty">
                      <div style={{ fontWeight: 600, fontSize: 13 }}>{t('Operator 池为空')}</div>
                      <span className="empty-note" style={{ fontSize: 12 }}>
                        {t('点击右上角「+ 添加 Operator 模型」，从引擎目录挑选可派发给 Operator 的模型。')}
                      </span>
                    </div>
                  </div>
                ) : (
                  poolEntries.map(({ harness, model }) => {
                    const eng = engineById.get(harness.adapterId);
                    const node = harness.nodeId ? nodeById.get(harness.nodeId) : undefined;
                    // `tier` is a newer backend field not yet in the protocol ModelConfig.
                    const tier = (model as typeof model & { tier?: ModelTier }).tier ?? '';
                    const harnessUnhealthy =
                      !harness.enabled || harness.availability === 'unavailable';
                    const nodeBad =
                      harnessUnhealthy ||
                      !node ||
                      !node.enabled ||
                      node.status === 'offline';
                    return (
                      <div className="op-pool-row" key={`${harness.id}::${model.id}`}>
                        <div className="op-pool-row1">
                          <span
                            className="op-pool-model-main"
                            title={`${model.name} · ${model.requestModel || model.id}`}
                          >
                            <span className="op-pool-model-name">{model.name}</span>
                            <span className="mono op-pool-model-id">{model.requestModel || model.id}</span>
                          </span>
                          <span className="chip mono" title={harness.name}>
                            {eng?.name ?? harness.adapterId}
                          </span>
                          {node ? (
                            <span
                              className={`badge ${nodeBad ? 'danger' : 'running'}`}
                              title={harnessUnhealthy ? (harness.unavailableReason ? t(harness.unavailableReason) : undefined) : node.name}
                            >
                              {formatNodeBadge(harness.nodeId)}
                            </span>
                          ) : (
                            <span className="badge neutral">{t('未绑定节点')}</span>
                          )}
                          {harnessUnhealthy && (
                            <span className="badge danger" title={harness.unavailableReason ? t(harness.unavailableReason) : undefined}>
                              {!harness.enabled ? t('引擎已停用') : t('引擎不可用')}
                            </span>
                          )}
                          <select
                            className="select-chip model-tier-select"
                            title={t('模型档位（供 Commander 按任务难度选型）')}
                            value={tier}
                            onChange={(e) => {
                              const nextTier = (e.target.value || undefined) as ModelTier | undefined;
                              void onUpdateModel(harness.id, model.id, { tier: nextTier });
                            }}
                          >
                            <option value="">{t('自动')}</option>
                            <option value="fast">{t('轻量')}</option>
                            <option value="balanced">{t('常规')}</option>
                            <option value="strong">{t('强模型')}</option>
                          </select>
                          <button
                            type="button"
                            className="icon-btn"
                            title={t('移出 Operator 池（保留在引擎目录）')}
                            onClick={() => void onUpdateModel(harness.id, model.id, { enabled: false })}
                          >
                            ✕
                          </button>
                        </div>
                        <input
                          className="note-input op-pool-note"
                          defaultValue={model.note}
                          placeholder={t('派单路由备注（例如：便宜快速，优先用于调研与简单编码）')}
                          onBlur={(e) => {
                            if (e.target.value !== model.note) {
                              void onUpdateModel(harness.id, model.id, { note: e.target.value });
                            }
                          }}
                        />
                      </div>
                    );
                  })
                )}
              </div>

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
                      onChange={(e) => setGlobalPerm(e.target.value as PermissionLevel)}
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
                  />
                </div>
              </div>

              {/* ---------- ANOMALY PATROL & CHEAP-MODEL REFEREE ---------- */}
              <div className="sm-card">
                <div className="patrol-switch-row">
                  <label
                    className="switch"
                    title={patrol.refereeEnabled ? t('已启用') : t('未开启')}
                  >
                    <input
                      type="checkbox"
                      checked={patrol.refereeEnabled}
                      onChange={(e) => patchPatrol({ refereeEnabled: e.target.checked })}
                    />
                    <span className="slider" />
                  </label>
                  <div className="patrol-switch-text">
                    <span className="patrol-switch-title">
                      {t('启用廉价模型巡检官（Tier-1 Referee）')}
                    </span>
                    <span className="patrol-switch-desc">
                      {t('仅在命中死循环/连续失败/长耗时时唤醒，单次约 500 Token，自动区分正常长跑与真卡死')}
                    </span>
                  </div>
                </div>

                {patrol.refereeEnabled && (
                  <>
                    <div className="patrol-two-col">
                      <div className="patrol-field">
                        <label className="field-label">{t('巡检引擎')}</label>
                        <select
                          className="note-input"
                          value={patrol.refereeHarnessId}
                          onChange={(e) =>
                            patchPatrol({ refereeHarnessId: e.target.value, refereeModelId: '' })
                          }
                        >
                          <option value="">{t('自动选择可用快模型')}</option>
                          {patrolHarnesses.map((h) => (
                            <option key={h.id} value={h.id}>
                              {harnessLabel(h, engineById.get(h.adapterId)?.name ?? h.adapterId)}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div className="patrol-field">
                        <label className="field-label">{t('巡检模型')}</label>
                        <select
                          className="note-input mono"
                          value={patrol.refereeModelId}
                          onChange={(e) => patchPatrol({ refereeModelId: e.target.value })}
                        >
                          <option value="">{t('自动')}</option>
                          {patrolModelOptions.map((o) => (
                            <option key={o.key} value={o.value}>
                              {o.label}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>

                    <div className="patrol-num-grid">
                      <label className="patrol-num">
                        <span className="patrol-num-label">{t('滑动窗口步数')}</span>
                        <input
                          type="number"
                          className="note-input"
                          min={4}
                          max={30}
                          value={patrol.doomLoopWindow}
                          onChange={(e) =>
                            patchPatrol({ doomLoopWindow: clampNum(e.target.value, 4, 30, 12) })
                          }
                        />
                      </label>
                      <label className="patrol-num">
                        <span className="patrol-num-label">{t('重复指纹阈值')}</span>
                        <input
                          type="number"
                          className="note-input"
                          min={2}
                          max={15}
                          value={patrol.doomLoopThreshold}
                          onChange={(e) =>
                            patchPatrol({ doomLoopThreshold: clampNum(e.target.value, 2, 15, 4) })
                          }
                        />
                      </label>
                      <label className="patrol-num">
                        <span className="patrol-num-label">{t('单轮工具步数上限')}</span>
                        <input
                          type="number"
                          className="note-input"
                          min={0}
                          max={500}
                          value={patrol.maxToolCallsPerTurn}
                          onChange={(e) =>
                            patchPatrol({ maxToolCallsPerTurn: clampNum(e.target.value, 0, 500, 60) })
                          }
                        />
                        <span className="patrol-num-hint">{t('0 = 不限')}</span>
                      </label>
                      <label className="patrol-num">
                        <span className="patrol-num-label">{t('单轮时长上限（分钟）')}</span>
                        <input
                          type="number"
                          className="note-input"
                          min={0}
                          value={Math.round(patrol.maxTurnDurationMs / 60_000)}
                          onChange={(e) =>
                            patchPatrol({
                              maxTurnDurationMs: clampNum(e.target.value, 0, 10_080, 20) * 60_000,
                            })
                          }
                        />
                        <span className="patrol-num-hint">{t('0 = 不限')}</span>
                      </label>
                    </div>
                  </>
                )}

                <div className="patrol-actions">
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={savingPatrol}
                    onClick={() => void handleSavePatrol()}
                  >
                    {savingPatrol ? t('保存中...') : t('保存巡视配置')}
                  </button>
                </div>
              </div>
            </>
          )}

          {/* ---------- EXECUTION NODES (embedded) ---------- */}
          {section === 'nodes' && (
            <div className="sm-nodes-wrap">
              <NodesView
                embedded
                nodes={nodes}
                harnesses={harnesses}
                onUpdateNode={onUpdateNode}
                onAddRemoteNode={onAddRemoteNode}
                onDeleteNode={onDeleteNode}
                onToast={onToast}
                onClose={() => setSection('engines')}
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

      {/* ==================== MODAL: BATCH MODEL CATALOG PICKER ==================== */}
      {catalogOpen && selectedHarness && (
        <div className="backdrop" onClick={() => setCatalogOpen(false)}>
          <div className="modal" style={{ maxWidth: 600 }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <span>
                {t('选择模型 · {name}', {
                  name: harnessLabel(
                    selectedHarness,
                    selectedEngine?.name ?? selectedHarness.adapterId,
                  ),
                })}
              </span>
              <button className="icon-btn" onClick={() => setCatalogOpen(false)}>
                ✕
              </button>
            </div>
            <div className="modal-body" style={{ gap: 12 }}>
              <div className="settings-inline-row">
                <input
                  autoFocus
                  className="note-input"
                  placeholder={t('搜索模型 ID、名称或提供商...')}
                  value={catalogSearch}
                  onChange={(e) => setCatalogSearch(e.target.value)}
                />
                <button
                  className="btn btn-sm"
                  disabled={Boolean(fetching[selectedHarness.id])}
                  onClick={() => void handleFetchModels(selectedHarness, false)}
                >
                  {fetching[selectedHarness.id] ? t('刷新中...') : t('刷新列表')}
                </button>
              </div>

              <div className="catalog-list">
                {fetching[selectedHarness.id] ? (
                  <div className="empty-note" style={{ padding: '28px 12px', textAlign: 'center', fontSize: 12.5 }}>
                    {t('正在拉取可用模型列表...')}
                  </div>
                ) : (
                  (() => {
                    const q = catalogSearch.trim().toLowerCase();
                    const list = q
                      ? remoteOptions.filter(
                          (o) =>
                            o.id.toLowerCase().includes(q) ||
                            o.name.toLowerCase().includes(q) ||
                            o.owner.toLowerCase().includes(q),
                        )
                      : remoteOptions;
                    if (list.length === 0) {
                      return (
                        <div className="empty-note" style={{ padding: '28px 12px', textAlign: 'center', fontSize: 12.5 }}>
                          {remoteOptions.length === 0 ? t('未获取到可用模型，请检查连接或 CLI 状态。') : t('无匹配模型')}
                        </div>
                      );
                    }
                    const grouped = new Map<string, RemoteModelOption[]>();
                    for (const opt of list) {
                      const k = opt.owner || 'models';
                      const arr = grouped.get(k) ?? [];
                      arr.push(opt);
                      grouped.set(k, arr);
                    }
                    return Array.from(grouped.entries()).map(([owner, items]) => (
                      <div key={owner} className="catalog-group">
                        <div className="catalog-group-title mono">{owner}</div>
                        {items.map((opt) => {
                          const added = selectedHarness.models.some(
                            (m) => m.id === opt.id || (m.requestModel || m.id) === opt.id,
                          );
                          return (
                            <div
                              key={opt.id}
                              className={`catalog-item ${added ? 'added' : ''}`}
                              onClick={() => void handleToggleCatalogModel(selectedHarness, opt)}
                            >
                              <div className="catalog-item-info">
                                <span className="catalog-item-name">{opt.name || opt.id}</span>
                                <span className="mono empty-note" style={{ fontSize: 11 }}>
                                  {opt.id}
                                </span>
                              </div>
                              <button
                                type="button"
                                className={`btn btn-sm ${added ? 'btn-primary' : ''}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void handleToggleCatalogModel(selectedHarness, opt);
                                }}
                              >
                                {added ? t('✓ 已添加') : t('+ 添加')}
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    ));
                  })()
                )}
              </div>
            </div>
            <div className="modal-foot">
              <span className="empty-note" style={{ marginRight: 'auto', fontSize: 12 }}>
                {t('已选 {n} 个模型', { n: selectedHarness.models.length })}
              </span>
              <button className="btn btn-primary" onClick={() => setCatalogOpen(false)}>
                {t('完成')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ==================== MODAL: ADD OPERATOR POOL MODEL ==================== */}
      {poolPickOpen && (
        <div className="backdrop" onClick={() => setPoolPickOpen(false)}>
          <div className="modal" style={{ maxWidth: 600 }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <span>{t('添加 Operator 模型')}</span>
              <button className="icon-btn" onClick={() => setPoolPickOpen(false)}>
                ✕
              </button>
            </div>
            <div className="modal-body" style={{ gap: 12 }}>
              {poolCandidates.length === 0 ? (
                <div className="empty-note" style={{ padding: '20px 12px', textAlign: 'center', fontSize: 12.5 }}>
                  {t('引擎目录中的模型均已加入池子。请先前往「引擎配置」添加新模型。')}
                </div>
              ) : (
                poolPickGroups.map((group) => {
                  const node = group.harness.nodeId ? nodeById.get(group.harness.nodeId) : undefined;
                  const harnessUnhealthy =
                    !group.harness.enabled || group.harness.availability === 'unavailable';
                  return (
                    <div key={group.harness.id} className="catalog-group">
                      <div className="catalog-group-title mono">
                        {group.harness.name} · {group.engineName}
                        {node ? ` · ${node.name}` : ` · ${t('未绑定节点')}`}
                        {node && node.status === 'offline' ? t(' · 离线') : ''}
                        {harnessUnhealthy ? ` · ${!group.harness.enabled ? t('引擎已停用') : t('引擎不可用')}` : ''}
                      </div>
                      {group.items.map(({ model }) => (
                        <div key={model.id} className="catalog-item">
                          <div className="catalog-item-info">
                            <span className="catalog-item-name">{model.name}</span>
                            <span className="mono empty-note" style={{ fontSize: 11 }}>
                              {model.requestModel || model.id}
                            </span>
                          </div>
                          <button
                            type="button"
                            className="btn btn-sm btn-primary"
                            onClick={() => void onUpdateModel(group.harness.id, model.id, { enabled: true })}
                          >
                            {t('+ 加入')}
                          </button>
                        </div>
                      ))}
                    </div>
                  );
                })
              )}
            </div>
            <div className="modal-foot">
              <span className="empty-note" style={{ marginRight: 'auto', fontSize: 12 }}>
                {t('池内已有 {n} 个模型', { n: poolEntries.length })}
              </span>
              <button className="btn btn-primary" onClick={() => setPoolPickOpen(false)}>
                {t('完成')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ==================== MODAL: ADD NEW ENGINE CONFIG ==================== */}
      {createOpen && (
        <div className="backdrop" onClick={() => setCreateOpen(false)}>
          <div className="modal" style={{ maxWidth: 560 }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <span>{t('新增引擎配置')}</span>
              <button className="icon-btn" onClick={() => setCreateOpen(false)}>
                ✕
              </button>
            </div>
            <div className="modal-body" style={{ gap: 16 }}>
              <div className="settings-field">
                <label className="field-label">{t('选择引擎类型')}</label>
                <div className="engine-grid">
                  {engineList.map((eng) => (
                    <button
                      type="button"
                      key={eng.id}
                      className={`engine-option ${createEngineId === eng.id ? 'selected' : ''}`}
                      onClick={() => handleSelectCreateEngine(eng)}
                    >
                      <div className="engine-option-head">
                        <span className="engine-option-name">{eng.name}</span>
                        <span className="chip mono">{eng.id}</span>
                      </div>
                      <span className="engine-option-desc">{t(eng.description)}</span>
                    </button>
                  ))}
                </div>
              </div>

              <div className="settings-two-col">
                <div className="settings-field">
                  <label className="field-label">{t('备注名（可选）')}</label>
                  <input
                    className="note-input"
                    placeholder={t('留空则仅显示引擎与模式，如：备用中转')}
                    value={createName}
                    onChange={(e) => setCreateName(e.target.value)}
                  />
                </div>
                <div className="settings-field">
                  <label className="field-label">{t('接入方式')}</label>
                  {engineModes(engineById.get(createEngineId)).length > 1 ? (
                    <div className="sm-seg">
                      <button
                        type="button"
                        className={`sm-seg-btn ${createMode === 'sdk' ? 'active' : ''}`}
                        onClick={() => handleSelectCreateMode('sdk')}
                      >
                        SDK
                      </button>
                      <button
                        type="button"
                        className={`sm-seg-btn ${createMode === 'cli' ? 'active' : ''}`}
                        onClick={() => handleSelectCreateMode('cli')}
                      >
                        CLI
                      </button>
                    </div>
                  ) : (
                    <div className="chip">{createMode === 'cli' ? 'CLI' : 'SDK'}</div>
                  )}
                </div>
              </div>

              <div className="settings-field">
                <label className="field-label">{t('运行节点（必选 · 每条引擎配置需绑定具体 Node）')}</label>
                <select
                  className="note-input"
                  value={createNodeId}
                  onChange={(e) => setCreateNodeId(e.target.value)}
                >
                  <option value="" disabled>
                    {t('请选择运行节点（必选）')}
                  </option>
                  {nodes.map((n) => (
                    <option key={n.id} value={n.id}>
                      {n.name} · {n.kind === 'remote' ? t('远程 ({endpoint})', { endpoint: n.endpoint || '' }) : t('主控本机')}
                      {n.status === 'offline' ? t(' [离线]') : ''}
                    </option>
                  ))}
                </select>
                {nodes.length === 0 && (
                  <div className="cli-status-line" style={{ marginTop: 2 }}>
                    <span className="dot failed" />
                    <span className="cli-status-text">
                      {t('当前没有可用节点，请先在左侧「资源 · Nodes」中添加本机或远程节点后再创建引擎配置。')}
                    </span>
                  </div>
                )}
              </div>
            </div>
            <div className="modal-foot">
              <button className="btn" onClick={() => setCreateOpen(false)}>
                {t('取消')}
              </button>
              <button
                className="btn btn-primary"
                disabled={creating || nodes.length === 0}
                onClick={() => void handleCreateSubmit()}
              >
                {creating ? t('创建中...') : t('创建并配置')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
