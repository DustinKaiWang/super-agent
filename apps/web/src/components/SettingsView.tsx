import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { adapterToCredentialProtocols, engineCompactCapability } from '@super-agent/protocol';
import type {
  CredentialPublic,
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
  ROUTING_POLICY_MAX_LENGTH,
  type ModelTier,
  type RoutingPolicy,
  type UpdateSkillPatch,
} from '../api.ts';
import { listCredentials } from '../lib/credentials-api.ts';
import {
  buildAggregatedOperatorPool,
  filterAvailableOperatorModels,
  getEngineAvailableModels,
  getOperatorPoolAddCandidates,
  resolvePoolCredentialLabels,
  type HarnessCredentialSource,
} from '../lib/operator-pool.ts';
import {
  parseRoutingPolicySections,
  serializeRoutingPolicySections,
  type RoutingPolicySectionKey,
  type RoutingPolicySections,
} from '../lib/routing-policy-sections.ts';
import { platform } from '../platform.ts';
import { renderTextWithLinks } from './ChatTimeline.tsx';
import { ChannelsView, type FeishuChannelStatusView } from './ChannelsView.tsx';
import { CredentialsView } from './CredentialsView.tsx';
import { CommanderFailoverSection } from './CommanderFailoverSection.tsx';
import { NodesView } from './NodesView.tsx';
import { PromptTemplatesPanel } from './PromptTemplatesPanel.tsx';
import { SkillsView } from './SkillsView.tsx';
import { t, useLang } from '../i18n/index.ts';
import './settings-modal.css';

type SettingsSection =
  | 'credentials'
  | 'engines'
  | 'commander'
  | 'pelican'
  | 'operator'
  | 'routing-policy'
  | 'prompts'
  | 'nodes'
  | 'skills'
  | 'channels'
  | 'notifications';

/** Auto-save feedback scopes shown in the header hint slot / patrol card. */
type AutoSaveScope = 'commander' | 'pelican' | 'operator' | 'patrol' | 'routing-policy';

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
  /** Optional initial section key; legacy `failover` maps to `commander`. */
  initialTab?: string;
  /** Optional: when provided, the panel renders a close (×) button. */
  onClose?: () => void;
}

/** Harness payload extended with optional live credential sources (Wave A1 control plane). */
type HarnessWithCredentialSource = HarnessConfig & {
  credentialSources?: readonly HarnessCredentialSource[];
};

/** Human-readable protocol label for live credential capsules. */
function protocolLabel(protocol: string): string {
  switch (protocol) {
    case 'anthropic':
      return 'Anthropic';
    case 'openai-responses':
      return 'OpenAI Responses';
    case 'openai-chat':
      return 'OpenAI Chat';
    case 'openai-audio':
      return 'OpenAI Audio';
    default:
      return protocol;
  }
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

/** Parse a number input value and clamp it into [min, max]; blank falls back to `fallback`. */
function clampNum(raw: string, min: number, max: number, fallback: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

const ROUTING_POLICY_SECTION_META: readonly {
  key: RoutingPolicySectionKey;
  title: string;
  desc: string;
  placeholder: string;
}[] = [
  {
    key: 'principles',
    title: '调度原则与思路',
    desc: '给强模型的通用取舍框架：风险定档、一次过 vs 成本权重、并发跨节点/跨引擎摊平',
    placeholder:
      '例如：按风险定档选模型——小改/检索用轻量模型，跨文件重构与发布前校验用强模型；能一次做对就不省那点 Token；独立子任务尽量跨节点、跨引擎并发摊平。',
  },
  {
    key: 'benchmarks',
    title: 'Harness 与模型实测调度',
    desc: '承接基准小测结果：记录实测性价比、工具稳定性与推荐分工，换模型跑测后更新此处',
    placeholder:
      '例如：Claude Code 工具调用稳定但成本高，适合复杂重构；DeepSeek 性价比高，适合批量检索与小改；Codex 适合代码审查与单测补全。',
  },
  {
    key: 'nodes',
    title: '节点分工与环境边界',
    desc: '监控指标看不出的物理/环境边界：如无 GUI 研发/CI vs Windows 打包与本机浏览器截图验收',
    placeholder:
      '例如：Linux 节点无 GUI，只跑研发与 CI 验证；Windows 节点负责打包与安装包冒烟；浏览器截图验收需回到本机节点执行。',
  },
  {
    key: 'pitfalls',
    title: '踩坑避雷与补充经验',
    desc: '硬禁忌、引擎偶发报错绕过法、以及其他想长期提醒 Commander 的零散经验',
    placeholder:
      '例如：不要在同一节点同时起多个 CLI 引擎；遇到某引擎偶发超时先重试一次再降级；禁止跳过类型检查与单测直接收尾。',
  },
];

const EMPTY_ROUTING_POLICY_SECTIONS: RoutingPolicySections = parseRoutingPolicySections('');

function routingPolicySourceText(policy: RoutingPolicy | null): string {
  if (!policy || (!policy.content && !policy.updatedAt)) return t('尚未配置');
  switch (policy.updatedBy) {
    case 'commander':
      return t('由 Commander 更新');
    case 'pelican':
      return t('由鹈鹕更新');
    case 'system':
      return t('系统初始化');
    default:
      return t('手动编辑');
  }
}

function formatRoutingPolicyTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString();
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

const SETTINGS_SECTION_KEYS: readonly SettingsSection[] = [
  'credentials',
  'engines',
  'commander',
  'pelican',
  'operator',
  'routing-policy',
  'prompts',
  'nodes',
  'skills',
  'channels',
  'notifications',
];

/** Resolve an optional initial tab, mapping legacy `failover` onto Commander. */
function normalizeSectionKey(raw?: string): SettingsSection {
  if (raw === 'failover') return 'commander';
  if (raw && (SETTINGS_SECTION_KEYS as readonly string[]).includes(raw)) {
    return raw as SettingsSection;
  }
  return 'credentials';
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
  routingPolicy,
  onRoutingPolicyChange,
  onCopyText,
  onToast,
  onCredentialsChanged,
  initialTab,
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

  const [section, setSection] = useState<SettingsSection>(() => normalizeSectionKey(initialTab));
  const [notifPerm, setNotifPerm] = useState(() => platform.getNotificationPermission());
  const [selectedHarnessId, setSelectedHarnessId] = useState<string | null>(null);
  const [credentialOptions, setCredentialOptions] = useState<CredentialPublic[]>([]);
  const refreshCredentialOptions = useCallback(async () => {
    try {
      setCredentialOptions(await listCredentials());
    } catch {
      // Non-fatal: the preferred-credential dropdown simply lists only Auto.
    }
  }, []);
  useEffect(() => {
    if (section === 'engines' || section === 'operator') void refreshCredentialOptions();
  }, [section, refreshCredentialOptions]);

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
  // Latest prompt values / saved baselines mirrored into refs so the
  // blur / tab-switch / unmount flush always reads current values without
  // stale closures.
  const commanderCustomRef = useRef('');
  const operatorCustomRef = useRef('');
  const pelicanCustomRef = useRef('');
  const savedCommanderCustomRef = useRef('');
  const savedOperatorCustomRef = useRef('');
  const savedPelicanCustomRef = useRef('');
  const [cmdModelId, setCmdModelId] = useState('');
  const [globalPerm, setGlobalPerm] = useState<PermissionLevel>('workspace-auto');
  const [autoMerge, setAutoMerge] = useState(true);
  const [commanderCustom, setCommanderCustom] = useState('');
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

  // Global model / harness routing policy (blur auto-save, WS-synced).
  const [routingPolicyState, setRoutingPolicyState] = useState<RoutingPolicy | null>(
    routingPolicy ?? null,
  );
  const [routingPolicyContent, setRoutingPolicyContent] = useState(routingPolicy?.content ?? '');
  const [routingPolicySections, setRoutingPolicySections] = useState<RoutingPolicySections>(() =>
    routingPolicy?.content ? parseRoutingPolicySections(routingPolicy.content) : EMPTY_ROUTING_POLICY_SECTIONS,
  );
  const [routingPolicyView, setRoutingPolicyView] = useState<'sections' | 'raw'>('sections');
  const [routingPolicySaving, setRoutingPolicySaving] = useState(false);
  const [routingPolicyReverting, setRoutingPolicyReverting] = useState(false);
  const routingPolicyDirtyRef = useRef(false);
  const routingPolicyContentRef = useRef(routingPolicy?.content ?? '');
  const savedRoutingPolicyRef = useRef(routingPolicy?.content ?? '');
  const routingPolicyInFlightRef = useRef(false);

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
  const [cliPathDraft, setCliPathDraft] = useState('');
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

  // Load the routing policy once when the parent did not supply it, and follow
  // external WS-driven updates without clobbering an in-progress edit.
  useEffect(() => {
    if (routingPolicy) return;
    let cancelled = false;
    void api
      .getRoutingPolicy()
      .then((p) => {
        if (cancelled) return;
        setRoutingPolicyState(p);
        savedRoutingPolicyRef.current = p.content;
        if (!routingPolicyDirtyRef.current) {
          routingPolicyContentRef.current = p.content;
          setRoutingPolicyContent(p.content);
          setRoutingPolicySections(parseRoutingPolicySections(p.content));
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!routingPolicy) return;
    setRoutingPolicyState(routingPolicy);
    savedRoutingPolicyRef.current = routingPolicy.content;
    if (!routingPolicyDirtyRef.current) {
      routingPolicyContentRef.current = routingPolicy.content;
      setRoutingPolicyContent(routingPolicy.content);
      setRoutingPolicySections(parseRoutingPolicySections(routingPolicy.content));
    }
  }, [routingPolicy]);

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
    setCliPathDraft(selectedHarness.cliPath);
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
      });
      setCreateOpen(false);
      setSelectedHarnessId(created.id);
      changeSection('engines');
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
      const draft =
        h.mode === 'cli'
          ? { mode: h.mode, cliPath: isSelected ? cliPathDraft : h.cliPath }
          : { mode: h.mode };
      const list = await onFetchRemoteModels(h.id, draft);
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

  // Mirror the latest prompt values / saved baselines into refs (re-render
  // keeps them current for the blur / tab-switch / unmount flush).
  commanderCustomRef.current = commanderCustom;
  operatorCustomRef.current = operatorCustom;
  pelicanCustomRef.current = pelicanCustom;
  savedCommanderCustomRef.current = savedCommanderCustom;
  savedOperatorCustomRef.current = savedOperatorCustom;
  savedPelicanCustomRef.current = savedPelicanCustom;

  /** Silent auto-save of Commander config fields (in-flight guarded). */
  const saveCommanderConfig = useCallback(
    async (
      patch: {
        harnessId?: string;
        modelId?: string;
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
        if (patch.harnessId !== undefined) {
          setCmdHarnessId(cfg.harnessId);
          setSavedCmdHarnessId(cfg.harnessId);
        }
        if (patch.modelId !== undefined) {
          setCmdModelId(cfg.modelId);
          setSavedCmdModelId(cfg.modelId);
        }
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
      const patch: { commanderCustom?: string; operatorCustom?: string; pelicanCustom?: string } = {};
      if (dirty.commander && commanderCustomRef.current !== savedCommanderCustomRef.current) {
        patch.commanderCustom = commanderCustomRef.current;
      }
      if (dirty.operator && operatorCustomRef.current !== savedOperatorCustomRef.current) {
        patch.operatorCustom = operatorCustomRef.current;
      }
      if (dirty.pelican && pelicanCustomRef.current !== savedPelicanCustomRef.current) {
        patch.pelicanCustom = pelicanCustomRef.current;
      }
      if (Object.keys(patch).length === 0) {
        promptsDirtyRef.current = { commander: false, operator: false, pelican: false };
        return;
      }
      if (promptsInFlightRef.current) return;
      promptsInFlightRef.current = true;
      promptsDirtyRef.current = { commander: false, operator: false, pelican: false };
      if (scope) setAutoSave({ scope, kind: 'saving' });
      try {
        const res = await api.updatePrompts(patch);
        setSavedCommanderCustom(res.commanderCustom);
        setSavedOperatorCustom(res.operatorCustom);
        setSavedPelicanCustom(res.pelicanCustom);
        // Never clobber text typed while the request was in flight.
        if (!promptsDirtyRef.current.commander) setCommanderCustom(res.commanderCustom);
        if (!promptsDirtyRef.current.operator) setOperatorCustom(res.operatorCustom);
        if (!promptsDirtyRef.current.pelican) setPelicanCustom(res.pelicanCustom);
        if (scope) setAutoSave({ scope, kind: 'saved' });
      } catch (err) {
        // Re-mark attempted fields dirty so a later blur / tab switch retries.
        promptsDirtyRef.current.commander = promptsDirtyRef.current.commander || patch.commanderCustom !== undefined;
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

  /**
   * Save a dirty routing-policy edit (blur / tab switch / close). Over-limit
   * content is blocked and keeps the dirty flag so a later valid blur retries.
   */
  const flushRoutingPolicy = useCallback(
    async (scope: AutoSaveScope | null) => {
      if (!routingPolicyDirtyRef.current) return;
      const content = routingPolicyContentRef.current;
      if (content.length > ROUTING_POLICY_MAX_LENGTH) return;
      if (content === savedRoutingPolicyRef.current) {
        routingPolicyDirtyRef.current = false;
        return;
      }
      if (routingPolicyInFlightRef.current) return;
      routingPolicyInFlightRef.current = true;
      routingPolicyDirtyRef.current = false;
      setRoutingPolicySaving(true);
      if (scope) setAutoSave({ scope, kind: 'saving' });
      try {
        const updated = await api.updateRoutingPolicy(content);
        savedRoutingPolicyRef.current = updated.content;
        setRoutingPolicyState(updated);
        onRoutingPolicyChange?.(updated);
        // Never clobber text typed while the request was in flight.
        if (!routingPolicyDirtyRef.current) {
          routingPolicyContentRef.current = updated.content;
          setRoutingPolicyContent(updated.content);
          setRoutingPolicySections(parseRoutingPolicySections(updated.content));
        }
        if (scope) setAutoSave({ scope, kind: 'saved' });
      } catch (err) {
        routingPolicyDirtyRef.current = true;
        const msg = err instanceof Error ? err.message : String(err);
        if (scope) setAutoSave({ scope, kind: 'error', message: msg });
        onToast(msg);
      } finally {
        routingPolicyInFlightRef.current = false;
        setRoutingPolicySaving(false);
      }
    },
    [onRoutingPolicyChange, onToast],
  );

  const handleRevertRoutingPolicy = async () => {
    if (routingPolicyReverting || routingPolicySaving) return;
    setRoutingPolicyReverting(true);
    setAutoSave({ scope: 'routing-policy', kind: 'saving' });
    try {
      const res = await api.revertRoutingPolicy();
      savedRoutingPolicyRef.current = res.policy.content;
      routingPolicyDirtyRef.current = false;
      routingPolicyContentRef.current = res.policy.content;
      setRoutingPolicyContent(res.policy.content);
      setRoutingPolicySections(parseRoutingPolicySections(res.policy.content));
      setRoutingPolicyState(res.policy);
      onRoutingPolicyChange?.(res.policy);
      setAutoSave({ scope: 'routing-policy', kind: 'saved' });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setAutoSave({ scope: 'routing-policy', kind: 'error', message: msg });
      onToast(msg);
    } finally {
      setRoutingPolicyReverting(false);
    }
  };

  // Flush dirty prompt / routing-policy edits when leaving the page (close / unmount).
  useEffect(
    () => () => {
      void flushPrompts(null);
      void flushRoutingPolicy(null);
    },
    [flushPrompts, flushRoutingPolicy],
  );

  /** Commander engine dropdown: change → auto-save + switch hint toast. */
  const handleCmdHarnessChange = (nextId: string) => {
    setCmdHarnessId(nextId);
    const target = harnesses.find((h) => h.id === nextId);
    const firstM = target?.models[0]?.id ?? '';
    setCmdModelId(firstM);
    const switching = nextId !== savedCmdHarnessId;
    if (switching || firstM !== savedCmdModelId) {
      void saveCommanderConfig({ harnessId: nextId, modelId: firstM });
    }
    if (switching) {
      onToast(t('已切换 Commander 引擎 · 对话记忆重新开始'));
    }
  };

  /** Commander default-model dropdown: change → auto-save. */
  const handleCmdModelChange = (nextId: string) => {
    setCmdModelId(nextId);
    if (nextId !== savedCmdModelId) void saveCommanderConfig({ modelId: nextId });
  };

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

  const cmdHarnessObj = harnesses.find((h) => h.id === cmdHarnessId) ?? harnesses[0];
  /** Tab switch: flush dirty prompt edits first so nothing is lost. */
  const changeSection = (next: SettingsSection) => {
    void flushPrompts(null);
    void flushRoutingPolicy(null);
    setSection(next);
  };
  // Close (×): flush dirty prompts, then close — everything else auto-saves.
  const handleRequestClose = () => {
    if (!onClose) return;
    void flushPrompts(null);
    void flushRoutingPolicy(null);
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
  const selectedAdapterId = selectedHarness?.adapterId ?? '';
  const preferredCredentialOptions = useMemo(() => {
    const compatible = adapterToCredentialProtocols(selectedAdapterId);
    return credentialOptions.filter(
      (cred) =>
        cred.enabled &&
        cred.endpoints.some(
          (ep) => ep.enabled !== false && compatible.includes(ep.protocol),
        ),
    );
  }, [credentialOptions, selectedAdapterId]);
  const savedPreferredCredentialId = selectedHarness?.preferredCredentialId ?? '';
  const preferredCredentialMissing =
    Boolean(savedPreferredCredentialId) &&
    !preferredCredentialOptions.some((cred) => cred.id === savedPreferredCredentialId);

  // Operator allowlist pool: enabled models backed by an available
  // node × engine (online node, enabled/available engine, live credential for
  // SDK engines). Ghost entries on offline nodes or credential-less engines
  // never surface here.
  const poolEntries = useMemo(
    () => filterAvailableOperatorModels(harnesses, nodes, credentialOptions),
    [harnesses, nodes, credentialOptions],
  );
  const poolCredentialLabels = useMemo(
    () => resolvePoolCredentialLabels(poolEntries, credentialOptions),
    [poolEntries, credentialOptions],
  );
  // Aggregated rows dedupe by model id and carry compact `引擎 · 节点` capsules.
  const poolRows = useMemo(
    () => buildAggregatedOperatorPool(poolEntries, nodes, engineList),
    [poolEntries, nodes, engineList],
  );
  // Only models that can actually be dispatched right now: online node, enabled
  // and available engine, and credential-center support for the model.
  const poolCandidates = useMemo(
    () => getOperatorPoolAddCandidates(harnesses, nodes, credentialOptions),
    [harnesses, nodes, credentialOptions],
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
      case 'prompts':
        return {
          title: t('提示词模板'),
          desc: t('为 Commander、Goal 与 Operator 的 5 个系统提示词槽位配置追加或覆盖内容'),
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
              className={`sm-nav-item ${section === 'engines' ? 'active' : ''}`}
              onClick={() => changeSection('engines')}
            >
              <span className="sm-nav-item-label">{t('引擎配置')}</span>
              <span className="sm-nav-badge">{harnesses.length}</span>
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
              <span className="sm-nav-badge">{poolRows.length}</span>
            </button>
            <button
              type="button"
              className={`sm-nav-item ${section === 'routing-policy' ? 'active' : ''}`}
              onClick={() => changeSection('routing-policy')}
            >
              <span className="sm-nav-item-label">{t('调度策略')}</span>
            </button>
            <button
              type="button"
              className={`sm-nav-item ${section === 'prompts' ? 'active' : ''}`}
              onClick={() => changeSection('prompts')}
            >
              <span className="sm-nav-item-label">{t('提示词模板')}</span>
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
                void refreshCredentialOptions();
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
              <p className="sm-sub">{sectionMeta.desc}</p>
            </div>
            <div className="sm-header-actions">
              {section === 'engines' && !selectedHarness && (
                <button className="btn btn-sm btn-primary" onClick={() => openCreateModal()}>
                  {t('+ 新增配置')}
                </button>
              )}
              {section === 'commander' && <AutoSaveHint status={autoSave} scope="commander" />}
              {section === 'pelican' && <AutoSaveHint status={autoSave} scope="pelican" />}
              {section === 'operator' && <AutoSaveHint status={autoSave} scope="operator" />}
              {section === 'routing-policy' && (
                <AutoSaveHint status={autoSave} scope="routing-policy" />
              )}
              {onClose && (
                <button className="sm-close" onClick={handleRequestClose} title={t('关闭设置 (Esc)')}>
                  ×
                </button>
              )}
            </div>
          </header>

          <div className="sm-body">
            {section === 'engines' && (
              <button
                type="button"
                className="cv-guide-banner"
                title={t(
                  'SDK 引擎的 API Key 与模型已统一在「凭据与模型」集中管理，并自动同步到全部在线节点 → 前往管理',
                )}
                onClick={() => changeSection('credentials')}
              >
                <span className="cv-guide-banner-text">
                  {t(
                    'SDK 引擎的 API Key 与模型已统一在「凭据与模型」集中管理，并自动同步到全部在线节点',
                  )}
                </span>
                <span className="cv-guide-banner-link">{t('前往管理 →')}</span>
              </button>
            )}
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
                          // Models this engine can actually run (credential-validated
                          // for SDK engines) — independent of Operator pool membership.
                          const availableModels = getEngineAvailableModels(h, credentialOptions);
                          const enabledModels = availableModels.filter((m) => m.enabled);
                          const credSources =
                            (h as HarnessWithCredentialSource).credentialSources ?? [];
                          const legacyDirectConfig =
                            h.mode === 'sdk' && Boolean(h.baseUrl || h.hasApiKey);
                          const connSummary =
                            h.mode === 'cli'
                              ? h.cliPath || t('{bin} CLI', { bin: eng?.cliBinaryHint || h.adapterId })
                              : h.baseUrl || eng?.defaultBaseUrl || t('未填 Base URL');
                          // Auto-filled engine template copy repeats on every card; fold it
                          // into a hover title and keep only real user remarks visible.
                          const noteText = h.note.trim();
                          const engineDesc = (eng?.description ?? '').trim();
                          const isTemplateNote = Boolean(
                            noteText && engineDesc && noteText === engineDesc,
                          );
                          const customNote = isTemplateNote ? '' : noteText;

                          return (
                            <div
                              key={h.id}
                              className={`sm-engine-card ${!h.enabled || h.availability === 'unavailable' ? 'is-disabled' : ''}`}
                              title={isTemplateNote ? t(noteText) : undefined}
                              onClick={() => setSelectedHarnessId(h.id)}
                            >
                              <div className="provider-card-top">
                                <div className="provider-card-title-row">
                                  <span className="provider-card-name">{engineLabel}</span>
                                  <span className="badge provider-card-mode">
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

                              <div className="provider-card-meta">
                                {h.mode === 'cli' ? (
                                  <span className="mono">{connSummary}</span>
                                ) : credSources.length > 0 ? (
                                  <div className="engine-cred-sources">
                                    {credSources.map((s) => (
                                      <span
                                        key={s.credentialId}
                                        className="chip engine-cred-capsule"
                                        title={s.baseUrl || undefined}
                                      >
                                        {t('凭据：{name} · {protocol}', {
                                          name: s.credentialName,
                                          protocol: protocolLabel(s.protocol),
                                        })}
                                      </span>
                                    ))}
                                  </div>
                                ) : enabledModels.length === 0 ? (
                                  <span className="engine-cred-hint">{t('未绑定可用凭据')}</span>
                                ) : null}
                                {legacyDirectConfig && (
                                  <span className="engine-legacy-marker">{t('历史直连配置')}</span>
                                )}
                                {h.enabled && h.availability === 'unavailable' && h.unavailableReason && (
                                  <span>· {t(h.unavailableReason)}</span>
                                )}
                              </div>

                              {customNote && (
                                <div className="provider-card-note" title={customNote}>
                                  {t(customNote)}
                                </div>
                              )}

                              <div className="provider-card-foot">
                                <div className="provider-model-chips">
                                  {availableModels.length === 0 ? (
                                    <span className="empty-note" style={{ fontSize: 11.5 }}>
                                      {lang === 'en' ? 'No available models' : '暂无可用模型'}
                                    </span>
                                  ) : enabledModels.length === 0 ? (
                                    <span
                                      className="empty-note"
                                      style={{ fontSize: 11.5 }}
                                      title={availableModels.map((m) => m.name).join(' · ')}
                                    >
                                      {lang === 'en'
                                        ? `${availableModels.length} available (not in pool)`
                                        : `${availableModels.length} 个可用模型（未入派发池）`}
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
                          onBlur={() => {
                            if (cliPathDraft !== selectedHarness.cliPath) {
                              void onUpdateHarness(selectedHarness.id, { cliPath: cliPathDraft });
                            }
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') e.currentTarget.blur();
                          }}
                        />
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
                      <div className="settings-field">
                        <label className="field-label">{t('首选凭据')}</label>
                        <div className="settings-inline-row">
                          <select
                            className="note-input"
                            value={savedPreferredCredentialId}
                            onChange={(e) => {
                              const next = e.target.value;
                              void onUpdateHarness(selectedHarness.id, {
                                preferredCredentialId: next || null,
                              })
                                .then(() => onCredentialsChanged?.())
                                .catch((err) =>
                                  onToast(err instanceof Error ? err.message : String(err)),
                                );
                            }}
                          >
                            <option value="">{t('自动（按凭据中心优先级）')}</option>
                            {preferredCredentialMissing && (
                              <option value={savedPreferredCredentialId} disabled>
                                {t('已失效或不兼容（自动回退）')}
                              </option>
                            )}
                            {preferredCredentialOptions.map((cred) => (
                              <option key={cred.id} value={cred.id}>
                                {cred.name}
                              </option>
                            ))}
                          </select>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => changeSection('credentials')}
                          >
                            {t('管理凭据与请求头 →')}
                          </button>
                        </div>
                        {preferredCredentialMissing && (
                          <div className="cli-status-line" style={{ marginTop: 2 }}>
                            <span className="cli-status-text">
                              {t('当前所选凭据已失效或不兼容，已自动回退到同协议优先级顺序')}
                            </span>
                          </div>
                        )}
                      </div>
                      {(selectedHarness.baseUrl || selectedHarness.hasApiKey) && (
                        <div className="engine-legacy-row">
                          <span className="engine-legacy-marker">{t('历史直连配置')}</span>
                          <button
                            type="button"
                            className="btn btn-sm engine-legacy-clear"
                            onClick={() => {
                              void onUpdateHarness(selectedHarness.id, {
                                baseUrl: '',
                                clearApiKey: true,
                              })
                                .then(() => {
                                  onCredentialsChanged?.();
                                  onToast(t('已清除历史直连配置'));
                                })
                                .catch((err) =>
                                  onToast(err instanceof Error ? err.message : String(err)),
                                );
                            }}
                          >
                            {t('清除历史直连配置')}
                          </button>
                        </div>
                      )}
                    </div>
                  )}

                </div>
              </div>

              {selectedEffectiveMode === 'sdk' ? (
                <div className="settings-panel">
                  <div className="settings-panel-head sync-models-head">
                    <div className="sync-models-head-main">
                      <span className="settings-panel-title">{t('可用模型')}</span>
                      <span className="badge neutral sync-models-count">
                        {getEngineAvailableModels(selectedHarness, credentialOptions).length}
                      </span>
                      <span className="sync-models-sub">
                        {t('由统一凭据中心按协议自动同步')}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="sync-models-link"
                      onClick={() => changeSection('credentials')}
                    >
                      {t('去凭据中心管理 →')}
                    </button>
                  </div>

                  <div className="settings-panel-body" style={{ gap: 8 }}>
                    {getEngineAvailableModels(selectedHarness, credentialOptions).length === 0 ? (
                      <div className="sync-models-empty">
                        <span className="sync-models-empty-text">
                          {t('当前尚无匹配此引擎协议的凭据模型')}
                        </span>
                        <button
                          type="button"
                          className="sync-models-link"
                          onClick={() => changeSection('credentials')}
                        >
                          {t('去凭据中心导入 →')}
                        </button>
                      </div>
                    ) : (
                      <div className="sync-models-list">
                        {getEngineAvailableModels(selectedHarness, credentialOptions).map((m) => (
                          <div key={m.id} className="sync-models-row">
                            <div className="sync-models-main">
                              <span className="sync-models-name" title={m.name}>
                                {m.name}
                              </span>
                              {m.context1m && (
                                <span
                                  className="sync-models-1m"
                                  title={t('支持 1M 上下文')}
                                >
                                  1M
                                </span>
                              )}
                              {m.name !== m.id && (
                                <span className="sync-models-id" title={m.id}>
                                  {m.id}
                                </span>
                              )}
                            </div>
                            {m.note && (
                              <span className="sync-models-source" title={m.note}>
                                {m.note}
                              </span>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              ) : (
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
              )}
            </>
          )}

          {/* ---------- PELICAN ASSISTANT ---------- */}
          {section === 'pelican' && (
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
                          onChange={(e) => handleCmdHarnessChange(e.target.value)}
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
                            {t('切换 Commander 引擎后对话记忆将重新开始。')}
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
                      onChange={(e) => handleCmdModelChange(e.target.value)}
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
                    onBlur={() => { void flushPrompts('commander'); }}
                  />
                </div>
              </div>

              <CommanderFailoverSection
                harnesses={harnesses}
                engines={engineList}
                nodes={nodes}
              />
            </>
          )}

          {/* ---------- OPERATOR CONFIG ---------- */}
          {section === 'operator' && (
            <>
              <div className="sm-group">
                <div className="sm-group-head">
                  <span className="sm-group-title">
                    {t('Operator 可派发模型池（{n}）', { n: poolRows.length })}
                  </span>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <button
                      className="btn btn-sm"
                      onClick={() => {
                        changeSection('engines');
                        setSelectedHarnessId(null);
                      }}
                    >
                      {t('引擎配置管理目录 →')}
                    </button>
                    <button
                      className="btn btn-sm btn-primary"
                      disabled={harnesses.length === 0}
                      onClick={() => {
                        setPoolPickOpen(true);
                        void refreshCredentialOptions();
                      }}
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
                ) : poolRows.length === 0 ? (
                  <div className="sm-pad">
                    <div className="op-pool-empty">
                      <div style={{ fontWeight: 600, fontSize: 13 }}>{t('Operator 池为空')}</div>
                      <span className="empty-note" style={{ fontSize: 12 }}>
                        {t('仅展示在线节点、已启用引擎且有可用凭据的模型；请检查引擎状态或点击右上角「+ 添加 Operator 模型」。')}
                      </span>
                    </div>
                  </div>
                ) : (
                  poolRows.map((row) => {
                    const credentialLabels: string[] = [];
                    for (const entry of row.entries) {
                      const label = poolCredentialLabels.get(`${entry.harness.id}::${entry.model.id}`);
                      if (label && !credentialLabels.includes(label)) credentialLabels.push(label);
                    }
                    return (
                      <div className="op-pool-row" key={row.modelId}>
                        <div className="op-pool-row1">
                          <span
                            className="op-pool-model-main"
                            title={
                              row.subtitle ? `${row.displayName} · ${row.subtitle}` : row.displayName
                            }
                          >
                            <span className="op-pool-model-name">{row.displayName}</span>
                            {row.subtitle && (
                              <span className="mono op-pool-model-id">{row.subtitle}</span>
                            )}
                          </span>
                          <span className="op-pool-sources">
                            {row.sources.map((source) => (
                              <span
                                className="chip op-pool-source"
                                key={source.key}
                                title={source.label}
                              >
                                {source.label}
                              </span>
                            ))}
                          </span>
                          {credentialLabels.map((label) => (
                            <span
                              className="chip op-pool-credential"
                              key={label}
                              title={t('凭据：{name}', { name: label })}
                            >
                              {label}
                            </span>
                          ))}
                          <button
                            type="button"
                            className="icon-btn"
                            title={t('移出 Operator 池（保留在引擎目录）')}
                            onClick={() => {
                              void (async () => {
                                for (const entry of row.entries) {
                                  await onUpdateModel(entry.harness.id, entry.model.id, {
                                    enabled: false,
                                  });
                                }
                              })();
                            }}
                          >
                            ✕
                          </button>
                        </div>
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
                    {t('请先在引擎配置中启用至少一个 SDK 引擎及其模型')}
                  </div>
                )}

                <div className="patrol-actions">
                  <AutoSaveHint status={autoSave} scope="patrol" />
                </div>
              </div>
            </>
          )}

          {/* ---------- ROUTING POLICY ---------- */}
          {section === 'routing-policy' && (() => {
            const policy = routingPolicyState;
            const len = routingPolicyContent.length;
            const overLimit = len > ROUTING_POLICY_MAX_LENGTH;
            const overRecommended = !overLimit && len > 600;
            const dirty = routingPolicyContent !== savedRoutingPolicyRef.current;
            const lastReason = policy?.lastReason.trim() ?? '';
            const updatedAtText = policy?.updatedAt
              ? formatRoutingPolicyTime(policy.updatedAt)
              : '';
            const canRevert =
              policy !== null &&
              policy.previousContent !== policy.content &&
              !routingPolicySaving &&
              !routingPolicyReverting;
            const applySectionEdit = (
              key: keyof RoutingPolicySections,
              value: string,
            ) => {
              const next = { ...routingPolicySections, [key]: value };
              setRoutingPolicySections(next);
              const serialized = serializeRoutingPolicySections(next);
              routingPolicyContentRef.current = serialized;
              routingPolicyDirtyRef.current = true;
              setRoutingPolicyContent(serialized);
            };
            const applyRawEdit = (value: string) => {
              routingPolicyContentRef.current = value;
              routingPolicyDirtyRef.current = true;
              setRoutingPolicyContent(value);
              setRoutingPolicySections(parseRoutingPolicySections(value));
            };
            return (
              <div className="routing-policy-card">
                <div className="routing-policy-toolbar">
                  <div className="routing-policy-toolbar-left">
                    <span className="badge neutral">{routingPolicySourceText(policy)}</span>
                    {updatedAtText && (
                      <span className="routing-policy-time" title={updatedAtText}>
                        {t('更新于 {time}', { time: updatedAtText })}
                      </span>
                    )}
                    {lastReason && (
                      <span className="routing-policy-reason" title={lastReason}>
                        {t('变更原因：{reason}', { reason: lastReason })}
                      </span>
                    )}
                    <span
                      className={`routing-policy-counter ${overLimit ? 'is-over' : overRecommended ? 'is-warn' : ''}`}
                      title={t('建议控制在 600 字以内，上限 {max} 字符', {
                        max: ROUTING_POLICY_MAX_LENGTH,
                      })}
                    >
                      {t('{n} 字 · 建议 ≤600 字', { n: len })}
                    </span>
                  </div>
                  <div className="routing-policy-toolbar-right">
                    <div className="routing-policy-view-toggle" role="group" aria-label={t('视图切换')}>
                      <button
                        type="button"
                        className={`routing-policy-view-btn ${routingPolicyView === 'sections' ? 'active' : ''}`}
                        aria-pressed={routingPolicyView === 'sections'}
                        onClick={() => setRoutingPolicyView('sections')}
                      >
                        {t('分栏视图')}
                      </button>
                      <button
                        type="button"
                        className={`routing-policy-view-btn ${routingPolicyView === 'raw' ? 'active' : ''}`}
                        aria-pressed={routingPolicyView === 'raw'}
                        onClick={() => setRoutingPolicyView('raw')}
                      >
                        {t('Markdown 原文')}
                      </button>
                    </div>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={!canRevert}
                      onClick={() => void handleRevertRoutingPolicy()}
                    >
                      {t('回滚上一版')}
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      disabled={!dirty || overLimit || routingPolicySaving}
                      onClick={() => void flushRoutingPolicy('routing-policy')}
                    >
                      {routingPolicySaving ? t('保存中…') : t('保存策略')}
                    </button>
                  </div>
                </div>
                {overLimit && (
                  <div className="routing-policy-error" role="alert">
                    {t('内容超过 4000 字符上限，请精简后再保存')}
                  </div>
                )}
                {routingPolicyView === 'sections' ? (
                  <div className="routing-policy-sections">
                    {ROUTING_POLICY_SECTION_META.map((meta, index) => (
                      <div key={meta.key} className="rp-section-card">
                        <div className="rp-section-head">
                          <span className="rp-section-index" aria-hidden="true">
                            {String(index + 1).padStart(2, '0')}
                          </span>
                          <span className="rp-section-head-text">
                            <span className="rp-section-title">{t(meta.title)}</span>
                            <span className="rp-section-desc" title={t(meta.desc)}>
                              {t(meta.desc)}
                            </span>
                          </span>
                        </div>
                        <textarea
                          className="rp-section-textarea"
                          rows={4}
                          value={routingPolicySections[meta.key]}
                          placeholder={t(meta.placeholder)}
                          onChange={(e) => applySectionEdit(meta.key, e.target.value)}
                          onBlur={() => {
                            void flushRoutingPolicy('routing-policy');
                          }}
                        />
                      </div>
                    ))}
                    {routingPolicySections.extra.trim().length > 0 && (
                      <div className="rp-section-card">
                        <div className="rp-section-head">
                          <span className="rp-section-index" aria-hidden="true">
                            {String(ROUTING_POLICY_SECTION_META.length + 1).padStart(2, '0')}
                          </span>
                          <span className="rp-section-head-text">
                            <span className="rp-section-title">{t('其他自定义段落')}</span>
                            <span
                              className="rp-section-desc"
                              title={t('不在标准四栏中的前言或自定义 ## 段落，已原样保留，可继续编辑')}
                            >
                              {t('不在标准四栏中的前言或自定义 ## 段落，已原样保留，可继续编辑')}
                            </span>
                          </span>
                        </div>
                        <textarea
                          className="rp-section-textarea"
                          rows={4}
                          value={routingPolicySections.extra}
                          onChange={(e) => applySectionEdit('extra', e.target.value)}
                          onBlur={() => {
                            void flushRoutingPolicy('routing-policy');
                          }}
                        />
                      </div>
                    )}
                  </div>
                ) : (
                  <textarea
                    className="routing-policy-textarea"
                    rows={18}
                    value={routingPolicyContent}
                    placeholder={t('例如：简单检索与改动优先派给轻量模型；跨文件重构使用强模型；...')}
                    onChange={(e) => applyRawEdit(e.target.value)}
                    onBlur={() => {
                      void flushRoutingPolicy('routing-policy');
                    }}
                  />
                )}
              </div>
            );
          })()}

          {/* ---------- PROMPT TEMPLATES ---------- */}
          {section === 'prompts' && <PromptTemplatesPanel onToast={onToast} />}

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
                onClose={() => changeSection('engines')}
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
      {catalogOpen && selectedHarness && selectedEffectiveMode === 'cli' && (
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
                  <div style={{ marginTop: 4, fontSize: 11 }}>
                    {lang === 'en'
                      ? 'Only models on online nodes with usable credential support are listed.'
                      : '仅列出在线节点上、凭据已支持且尚未入池的模型。'}
                  </div>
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
                {t('池内已有 {n} 个模型', { n: poolRows.length })}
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
