import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { DEFAULT_COMMANDER_COMPACT_LEVEL, engineCompactCapability } from '@super-agent/protocol';
import type {
  CommanderCompactLevel,
  CommanderPoolEntry,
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
import { commanderCompactOptionMetas } from '../lib/commander-compact.ts';
import {
  buildAggregatedOperatorPool,
  filterAvailableOperatorModels,
  resolvePoolCredentialLabels,
} from '../lib/operator-pool.ts';
import {
  parseRoutingPolicySections,
  serializeRoutingPolicySections,
  type RoutingPolicySectionKey,
  type RoutingPolicySections,
} from '../lib/routing-policy-sections.ts';
import { platform } from '../platform.ts';
import { ChannelsView, type FeishuChannelStatusView } from './ChannelsView.tsx';
import { CredentialsView } from './CredentialsView.tsx';
import {
  CommanderEngineCard,
  poolEntryKey,
} from './CommanderEngineCard.tsx';
import { CommanderFailoverSection } from './CommanderFailoverSection.tsx';
import { OperatorPoolAddModal } from './OperatorPoolAddModal.tsx';
import { NodesView } from './NodesView.tsx';
import { GlobalInstructionsCard } from './GlobalInstructionsCard.tsx';
import { QuickEntryShortcutCard } from './QuickEntryShortcutCard.tsx';
import { SkillsView } from './SkillsView.tsx';
import { t, useLang } from '../i18n/index.ts';
import { tokenizeInlineMarkdown, type InlineToken } from '../lib/markdown-links.ts';
import './settings-modal.css';

type SettingsSection =
  | 'credentials'
  | 'commander'
  | 'pelican'
  | 'operator'
  | 'routing-policy'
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
    key: 'cost',
    title: '成本与预算策略',
    desc: '钱花在哪里：模型单价取舍、Token 预算上限、何时该省 vs 何时必须花',
    placeholder:
      '例如：简单检索与小改一律走轻量模型，强模型只用于跨文件重构与发布前校验；单任务 Token 预算上限 200 万，超限即降级重试；并行派发优先选单价低的引擎。',
  },
  {
    key: 'pitfalls',
    title: '踩坑避雷与补充经验',
    desc: '硬禁忌、引擎偶发报错绕过法、以及其他想长期提醒 Commander 的零散经验',
    placeholder:
      '例如：不要在同一节点同时起多个 CLI 引擎；遇到某引擎偶发超时先重试一次再降级；禁止跳过类型检查与单测直接收尾。',
  },
];

/** Front-end guideline for routing-policy length (the hard cap lives in protocol). */
const ROUTING_POLICY_RECOMMENDED_CHARS = 1000;

const EMPTY_ROUTING_POLICY_SECTIONS = parseRoutingPolicySections('');

/** Inline Markdown subset for routing-policy previews: **bold** and `code`.
 *  Backed by the shared inline tokenizer so bold spans may nest code spans
 *  (e.g. `**前缀 \`routing_policy\` 后缀**`) without leaking literal backticks. */
function renderRoutingPolicyInline(text: string, keyPrefix: string, keyBase: number): ReactNode[] {
  // Shared counter so nested bold/code keys stay unique across recursion.
  const counter = { n: keyBase };
  return renderRoutingPolicyTokens(tokenizeInlineMarkdown(text), keyPrefix, counter);
}

function renderRoutingPolicyTokens(
  tokens: InlineToken[],
  keyPrefix: string,
  counter: { n: number },
): ReactNode[] {
  return tokens.map((tok) => {
    if (tok.kind === 'code') {
      return <code key={keyPrefix + '-c' + counter.n++}>{tok.text}</code>;
    }
    if (tok.kind === 'bold') {
      return (
        <strong key={keyPrefix + '-b' + counter.n++}>
          {tok.children
            ? renderRoutingPolicyTokens(tok.children, keyPrefix, counter)
            : tok.text}
        </strong>
      );
    }
    // Links / images are outside the routing-policy subset: keep the label.
    if (tok.kind === 'link' || tok.kind === 'file-link') {
      return <Fragment key={keyPrefix + '-t' + counter.n++}>{tok.text}</Fragment>;
    }
    if (tok.kind === 'image') {
      return <Fragment key={keyPrefix + '-t' + counter.n++}>{tok.alt}</Fragment>;
    }
    return <Fragment key={keyPrefix + '-t' + counter.n++}>{tok.text}</Fragment>;
  });
}

/** Block-level preview: "- " bullets plus plain paragraphs. Never drops text. */
function renderRoutingPolicyPreview(text: string, keyPrefix: string): ReactNode {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const blocks: ReactNode[] = [];
  let para: string[] = [];
  let items: string[] = [];
  let seq = 0;

  const flushPara = () => {
    if (!para.length) return;
    const body = para.join(' ');
    blocks.push(<p key={keyPrefix + '-p' + seq++}>{renderRoutingPolicyInline(body, keyPrefix, seq * 100)}</p>);
    para = [];
  };
  const flushList = () => {
    if (!items.length) return;
    const listKey = keyPrefix + '-l' + seq++;
    blocks.push(
      <ul key={listKey}>
        {items.map((item, i) => (
          <li key={listKey + '-' + i}>{renderRoutingPolicyInline(item, keyPrefix, seq * 100 + i)}</li>
        ))}
      </ul>,
    );
    items = [];
  };

  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '');
    const bullet = /^\s*[-*\u2022]\s+(.*)$/.exec(line);
    if (bullet) {
      flushPara();
      items.push(bullet[1]);
      continue;
    }
    if (!line.trim()) {
      flushPara();
      flushList();
      continue;
    }
    flushList();
    para.push(line.trim());
  }
  flushPara();
  flushList();
  return <>{blocks}</>;
}

/** Auto-growing textarea so long section bodies are never clipped at the bottom. */
function RoutingPolicyAutoTextarea(props: {
  sectionKey: string;
  value: string;
  placeholder?: string;
  className: string;
  onChange: (value: string) => void;
  onBlur: () => void;
}) {
  const ref = useRef<HTMLTextAreaElement | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = el.scrollHeight + 'px';
  }, [props.value]);
  return (
    <textarea
      ref={ref}
      data-rp-key={props.sectionKey}
      className={props.className}
      rows={1}
      value={props.value}
      placeholder={props.placeholder}
      onChange={(e) => props.onChange(e.target.value)}
      onBlur={props.onBlur}
    />
  );
}

/** One routing-policy section card: Markdown preview by default, inline edit on demand. */
function RoutingPolicySectionCard(props: {
  sectionKey: string;
  index: string | null;
  title: string;
  desc: string;
  value: string;
  placeholder?: string;
  editing: boolean;
  full: boolean;
  accent?: boolean;
  onStartEdit: () => void;
  onEndEdit: () => void;
  onChange: (value: string) => void;
  onBlur: () => void;
}) {
  const classes = ['rp-card'];
  if (props.full) classes.push('is-full');
  if (props.accent) classes.push('is-accent');
  if (props.editing) classes.push('is-editing');
  return (
    <div className={classes.join(' ')}>
      <div className="rp-card-head">
        {props.index && (
          <span className="rp-card-index" aria-hidden="true">
            {props.index}
          </span>
        )}
        <span className="rp-card-head-text">
          <span className="rp-card-title">{props.title}</span>
          <span className="rp-card-desc">{props.desc}</span>
        </span>
        <button
          type="button"
          className="rp-card-toggle"
          aria-pressed={props.editing}
          onMouseDown={(e) => {
            // Keep focus inside the textarea so blur does not fire before this click.
            if (props.editing) e.preventDefault();
          }}
          onClick={() => (props.editing ? props.onEndEdit() : props.onStartEdit())}
        >
          {props.editing ? t('完成') : t('编辑')}
        </button>
      </div>
      {props.editing ? (
        <RoutingPolicyAutoTextarea
          sectionKey={props.sectionKey}
          className="rp-card-textarea"
          value={props.value}
          placeholder={props.placeholder}
          onChange={props.onChange}
          onBlur={props.onBlur}
        />
      ) : (
        <div
          className="rp-card-preview"
          role="button"
          tabIndex={0}
          onClick={props.onStartEdit}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              props.onStartEdit();
            }
          }}
        >
          {renderRoutingPolicyPreview(props.value, props.sectionKey)}
        </div>
      )}
    </div>
  );
}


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


const SETTINGS_SECTION_KEYS: readonly SettingsSection[] = [
  'credentials',
  'commander',
  'pelican',
  'operator',
  'routing-policy',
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
}: SettingsViewProps) {
  useLang();
  const engineList = engines.length > 0 ? engines : FALLBACK_ENGINES;
  const engineById = useMemo(() => new Map(engineList.map((e) => [e.id, e])), [engineList]);

  const [section, setSection] = useState<SettingsSection>(() => normalizeSectionKey(initialTab));
  const [notifPerm, setNotifPerm] = useState(() => platform.getNotificationPermission());
  const [credentialOptions, setCredentialOptions] = useState<CredentialPublic[]>([]);
  const refreshCredentialOptions = useCallback(async () => {
    try {
      setCredentialOptions(await listCredentials());
    } catch {
      // Non-fatal: the preferred-credential dropdown simply lists only Auto.
    }
  }, []);
  useEffect(() => {
    if (section === 'commander' || section === 'operator') void refreshCredentialOptions();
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


  // Commander defaults + prompts state
  const [cmdHarnessId, setCmdHarnessId] = useState('');
  // Harness id as last persisted by the server; used to warn about an unsaved engine switch.
  const [savedCmdHarnessId, setSavedCmdHarnessId] = useState('');
  const [savedCmdModelId, setSavedCmdModelId] = useState('');
  // Exact `(harnessId, modelId)` entries selectable by projects + Pelican.
  const [commanderPool, setCommanderPool] = useState<CommanderPoolEntry[]>([]);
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
  const [cmdModelId, setCmdModelId] = useState('');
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
  // Pelican-specific Commander engine selection (__global__ project).
  const [pelicanHarnessId, setPelicanHarnessId] = useState('');
  const [pelicanModelId, setPelicanModelId] = useState('');
  const [savedPelicanHarnessId, setSavedPelicanHarnessId] = useState('');
  const [savedPelicanModelId, setSavedPelicanModelId] = useState('');
  const [pelicanEngineLoaded, setPelicanEngineLoaded] = useState(false);
  const [pelicanEngineLoading, setPelicanEngineLoading] = useState(false);
  const [pelicanEngineSaving, setPelicanEngineSaving] = useState(false);
  const [pelicanEngineError, setPelicanEngineError] = useState<string | null>(null);
  const [pelicanEngineSaved, setPelicanEngineSaved] = useState(false);
  const [pelicanEngineReload, setPelicanEngineReload] = useState(0);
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
  /** Which section card (or `extra`) is currently in inline-edit mode. */
  const [routingPolicyEditingKey, setRoutingPolicyEditingKey] = useState<string | null>(null);
  const [routingPolicySaving, setRoutingPolicySaving] = useState(false);
  const [routingPolicyReverting, setRoutingPolicyReverting] = useState(false);
  const routingPolicyDirtyRef = useRef(false);
  const routingPolicyContentRef = useRef(routingPolicy?.content ?? '');
  const savedRoutingPolicyRef = useRef(routingPolicy?.content ?? '');
  const routingPolicyInFlightRef = useRef(false);

  // Focus the freshly opened section editor (e.g. after clicking a "可补充模块" capsule).
  useEffect(() => {
    if (!routingPolicyEditingKey) return;
    const el = document.querySelector<HTMLTextAreaElement>(
      `textarea[data-rp-key="${routingPolicyEditingKey}"]`,
    );
    if (!el) return;
    el.focus();
    const end = el.value.length;
    try {
      el.setSelectionRange(end, end);
    } catch {
      /* non-text inputs */
    }
  }, [routingPolicyEditingKey]);



  // "Add Operator model" pool picker modal state
  const [poolPickOpen, setPoolPickOpen] = useState(false);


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
      setCommanderPool(cfg.pool ?? []);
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
        harnessId?: string;
        modelId?: string;
        permissionLevel?: PermissionLevel;
        autoMerge?: boolean;
        pool?: CommanderPoolEntry[];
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
        if (patch.pool !== undefined) {
          setCommanderPool(cfg.pool ?? []);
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

  /** Persist Commander model-pool / global-default selections and refresh local config. */
  const applyCommanderSelection = useCallback(
    async (patch: {
      pool?: CommanderPoolEntry[];
      harnessId?: string;
      modelId?: string;
    }) => {
      const cfg = await api.updateCommanderConfig(patch);
      setCmdHarnessId(cfg.harnessId);
      setSavedCmdHarnessId(cfg.harnessId);
      setCmdModelId(cfg.modelId);
      setSavedCmdModelId(cfg.modelId);
      setCommanderPool(cfg.pool ?? []);
      setGlobalPerm(cfg.permissionLevel);
      setSavedGlobalPerm(cfg.permissionLevel);
      setAutoMerge(cfg.autoMerge);
      setSavedAutoMerge(cfg.autoMerge);
    },
    [],
  );

  /** Load Pelican's own (__global__) Commander engine selection on demand. */
  useEffect(() => {
    if (section !== 'pelican' || pelicanEngineLoaded) return;
    let cancelled = false;
    setPelicanEngineLoading(true);
    setPelicanEngineError(null);
    void api
      .getGlobalProject()
      .then(({ project }) => {
        if (cancelled) return;
        const harnessId = project.commanderHarnessId || '';
        const modelId = project.commanderModelId || '';
        setPelicanHarnessId(harnessId);
        setPelicanModelId(modelId);
        setSavedPelicanHarnessId(harnessId);
        setSavedPelicanModelId(modelId);
        setPelicanEngineLoaded(true);
      })
      .catch((err) => {
        if (cancelled) return;
        setPelicanEngineError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setPelicanEngineLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [section, pelicanEngineLoaded, pelicanEngineReload]);

  /**
   * Pelican picker options, rendered straight from the exact Commander model
   * pool — no harness-level expansion, so pure CLI engines (`models: []`) are
   * first-class options instead of an empty "暂无可选模型" list.
   */
  const pelicanPoolOptions = useMemo(() => {
    const harnessByIdLocal = new Map(harnesses.map((entry) => [entry.id, entry]));
    const nodeNameById = new Map(
      nodes.map((node) => [node.id, (node.name || '').trim() || node.id]),
    );
    const defaultHarnessId = cmdHarnessId.trim();
    const defaultModelId = cmdModelId.trim();
    const describe = (harnessId: string, modelId: string) => {
      const harness = harnessByIdLocal.get(harnessId);
      const engine = harness ? engineById.get(harness.adapterId) : undefined;
      const engineName = (engine?.name || harness?.adapterId || harnessId).trim();
      const boundNode = (harness?.nodeId || '').trim();
      const nodeLabel = boundNode ? (nodeNameById.get(boundNode) ?? boundNode) : t('不限节点');
      const registered = (Array.isArray(harness?.models) ? harness!.models : []).find(
        (model) => (model?.id || '').trim() === modelId,
      );
      const modelName = (registered?.name || '').trim() || modelId;
      const available =
        !!harness && harness.enabled !== false && harness.availability !== 'unavailable';
      return { modelName, engineName, nodeLabel, available };
    };
    const options = commanderPool.map((entry) => {
      const info = describe(entry.harnessId, entry.modelId);
      const isDefault =
        entry.harnessId === defaultHarnessId && entry.modelId === defaultModelId;
      const label = `${info.modelName} · ${info.engineName} (${info.nodeLabel})`;
      return {
        key: poolEntryKey(entry.harnessId, entry.modelId),
        harnessId: entry.harnessId,
        modelId: entry.modelId,
        label: isDefault ? label + ' · ' + t('默认') : label,
        title: `${info.modelName} · ${entry.modelId} · ${info.engineName} · ${info.nodeLabel}`,
        available: info.available,
      };
    });
    // Keep the currently bound model selectable even when it is not in the pool
    // (or when the pool has not been loaded yet) so the dropdown never lies.
    const boundHarnessId = pelicanHarnessId.trim();
    const boundModelId = pelicanModelId.trim();
    if (boundHarnessId && boundModelId) {
      const boundKey = poolEntryKey(boundHarnessId, boundModelId);
      if (!options.some((option) => option.key === boundKey)) {
        const info = describe(boundHarnessId, boundModelId);
        options.unshift({
          key: boundKey,
          harnessId: boundHarnessId,
          modelId: boundModelId,
          label:
            `${info.modelName} · ${info.engineName} (${info.nodeLabel})` + ' · ' + t('当前'),
          title: `${info.modelName} · ${boundModelId} · ${info.engineName} · ${info.nodeLabel}`,
          available: info.available,
        });
      }
    }
    return options;
  }, [commanderPool, harnesses, nodes, engineById, cmdHarnessId, cmdModelId, pelicanHarnessId, pelicanModelId, t]);

  const pelicanSelectedKey = useMemo(
    () => poolEntryKey(pelicanHarnessId.trim(), pelicanModelId.trim()),
    [pelicanHarnessId, pelicanModelId],
  );

  // No explicit binding yet (fresh install / legacy global project): mirror the
  // first pool entry into both the draft and the saved baseline, so the picker
  // shows a real model without flagging a phantom unsaved change.
  useEffect(() => {
    if (!pelicanEngineLoaded) return;
    if (pelicanHarnessId.trim() && pelicanModelId.trim()) return;
    const first = pelicanPoolOptions[0];
    if (!first) return;
    setPelicanHarnessId(first.harnessId);
    setPelicanModelId(first.modelId);
    setSavedPelicanHarnessId(first.harnessId);
    setSavedPelicanModelId(first.modelId);
  }, [pelicanEngineLoaded, pelicanPoolOptions, pelicanHarnessId, pelicanModelId]);
  const pelicanCanSave =
    pelicanEngineLoaded &&
    pelicanHarnessId.trim().length > 0 &&
    pelicanModelId.trim().length > 0;
  const pelicanEngineDirty =
    pelicanCanSave &&
    (pelicanHarnessId.trim() !== savedPelicanHarnessId.trim() ||
      pelicanModelId.trim() !== savedPelicanModelId.trim());

  const savePelicanEngine = useCallback(async () => {
    const harnessId = pelicanHarnessId.trim();
    const modelId = pelicanModelId.trim();
    if (pelicanEngineSaving || !harnessId || !modelId) return;
    setPelicanEngineSaving(true);
    setPelicanEngineError(null);
    setPelicanEngineSaved(false);
    try {
      const res = await api.setProjectCommanderEngine('__global__', { harnessId, modelId });
      const nextHarness = res.project.commanderHarnessId || harnessId;
      const nextModel = res.project.commanderModelId || modelId;
      setPelicanHarnessId(nextHarness);
      setPelicanModelId(nextModel);
      setSavedPelicanHarnessId(nextHarness);
      setSavedPelicanModelId(nextModel);
      setPelicanEngineSaved(true);
      onToast(t('鹈鹕助理专属引擎已保存'));
    } catch (err) {
      setPelicanEngineError(err instanceof Error ? err.message : String(err));
    } finally {
      setPelicanEngineSaving(false);
    }
  }, [pelicanEngineSaving, pelicanHarnessId, pelicanModelId, onToast]);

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
              <span className="sm-nav-badge">{poolRows.length}</span>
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
              <p className="sm-sub">
                {renderRoutingPolicyInline(sectionMeta.desc, 'sm-sub', 0)}
              </p>
            </div>
            <div className="sm-header-actions">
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

          {/* ---------- PELICAN ASSISTANT ---------- */}
          {section === 'pelican' && (
            <>
              <QuickEntryShortcutCard />
              <section className="cec-root" data-pelican-engine-card="">
                <div className="cec-head">
                  <div className="cec-head-text">
                    <span className="cec-title">{t('鹈鹕助理专属引擎与模型')}</span>
                    <span className="cec-sub">
                      {t('仅影响鹈鹕助理对话，与各项目 Commander 互不干扰。')}
                    </span>
                  </div>
                </div>
                {!pelicanEngineLoaded ? (
                  pelicanEngineLoading ? (
                    <span className="cec-note">{t('加载中…')}</span>
                  ) : pelicanEngineError ? (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                      <span className="cec-error" role="alert" title={pelicanEngineError}>
                        {pelicanEngineError}
                      </span>
                      <button
                        type="button"
                        className="cec-btn"
                        onClick={() => setPelicanEngineReload((n) => n + 1)}
                      >
                        {t('重试')}
                      </button>
                    </div>
                  ) : (
                    <span className="cec-note">{t('加载中…')}</span>
                  )
                ) : pelicanPoolOptions.length === 0 ? (
                  <div className="cec-empty" data-pelican-engine-empty="">
                    {t('Commander 模型池为空，请先在「Commander」页的 Commander 模型池中添加模型。')}
                  </div>
                ) : (
                  <>
                    <div className="cec-pelican-row">
                      <label className="cec-field cec-pelican-field">
                        <span className="cec-field-label">{t('模型')}</span>
                        <select
                          className="cec-select"
                          data-pelican-engine-select=""
                          value={pelicanSelectedKey}
                          disabled={pelicanEngineSaving}
                          onChange={(event) => {
                            const picked = pelicanPoolOptions.find(
                              (option) => option.key === event.target.value,
                            );
                            if (!picked) return;
                            setPelicanHarnessId(picked.harnessId);
                            setPelicanModelId(picked.modelId);
                            setPelicanEngineError(null);
                            setPelicanEngineSaved(false);
                          }}
                        >
                          {pelicanPoolOptions.map((option) => (
                            <option key={option.key} value={option.key} title={option.title}>
                              {option.label}
                            </option>
                          ))}
                        </select>
                      </label>
                      <div className="cec-save-slot">
                        <button
                          type="button"
                          className="cec-btn cec-btn-primary"
                          data-pelican-engine-save=""
                          disabled={!pelicanCanSave || pelicanEngineSaving || !pelicanEngineDirty}
                          title={t('保存鹈鹕助理专属引擎')}
                          onClick={() => void savePelicanEngine()}
                        >
                          {pelicanEngineSaving ? t('保存中…') : t('保存')}
                        </button>
                      </div>
                    </div>
                    {pelicanEngineSaved && !pelicanEngineDirty && (
                      <span className="cec-note" role="status">
                        {t('鹈鹕助理专属引擎已保存')}
                      </span>
                    )}
                    {pelicanEngineError && (
                      <span className="cec-error" role="alert" title={pelicanEngineError}>
                        {pelicanEngineError}
                      </span>
                    )}
                  </>
                )}
              </section>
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
              <CommanderEngineCard
                engines={engineList}
                nodes={nodes}
                credentials={credentialOptions}
                harnesses={harnesses}
                currentHarnessId={cmdHarnessId}
                currentModelId={cmdModelId}
                pool={commanderPool}
                onSaveCommander={applyCommanderSelection}
                onAddCustomModel={onAddCustomModel}
                onOpenCredentialCenter={() => changeSection('credentials')}
                onHarnessesChanged={onCredentialsChanged}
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
                    <span className="sm-row-desc">{t('仅作用于 Commander，Operator 维持低上下文策略')}</span>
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

              <CommanderFailoverSection
                harnesses={harnesses}
                engines={engineList}
                nodes={nodes}
              />
              <GlobalInstructionsCard />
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
                      onClick={() => changeSection('credentials')}
                    >
                      {t('管理凭据与模型 →')}
                    </button>
                    <button
                      className="btn btn-sm btn-primary"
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
                      {t('暂无已启用的 Operator 模型，点击右上角「+ 添加 Operator 模型」即可按 SDK 凭据或节点 CLI 直接添加。')}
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
                    {t('请先在「凭据与模型」中启用至少一个 SDK 引擎及其模型')}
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
            const overRecommended = !overLimit && len > ROUTING_POLICY_RECOMMENDED_CHARS;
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
                      title={t('建议控制在 1000 字以内，上限 {max} 字符', {
                        max: ROUTING_POLICY_MAX_LENGTH,
                      })}
                    >
                      {t('{n} 字 · 建议 ≤1000 字', { n: len })}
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
                  (() => {
                    const editingKey = routingPolicyEditingKey;
                    const cards: {
                      key: string;
                      index: string | null;
                      title: string;
                      desc: string;
                      value: string;
                      placeholder?: string;
                      accent?: boolean;
                      full: boolean;
                    }[] = [];
                    const empties: { key: RoutingPolicySectionKey; index: string; title: string }[] = [];
                    ROUTING_POLICY_SECTION_META.forEach((meta, i) => {
                      const index = String(i + 1).padStart(2, '0');
                      const value = routingPolicySections[meta.key];
                      if (value.trim().length > 0 || editingKey === meta.key) {
                        cards.push({
                          key: meta.key,
                          index,
                          title: t(meta.title),
                          desc: t(meta.desc),
                          value,
                          placeholder: t(meta.placeholder),
                          accent: meta.key === 'cost',
                          full: false,
                        });
                      } else {
                        empties.push({ key: meta.key, index, title: t(meta.title) });
                      }
                    });
                    // Odd trailing standard card spans the full row so no gap is left behind.
                    const standardCount = cards.length;
                    if (standardCount % 2 === 1) cards[standardCount - 1].full = true;
                    const extraValue = routingPolicySections.extra;
                    const hasExtra = extraValue.trim().length > 0 || editingKey === 'extra';
                    if (hasExtra) {
                      cards.push({
                        key: 'extra',
                        index: null,
                        title: t('其他自定义段落'),
                        desc: t('不在标准栏目中的前言或自定义 ## 段落，已原样保留，可继续编辑'),
                        value: extraValue,
                        full: true,
                      });
                    }
                    const endEdit = () => {
                      setRoutingPolicyEditingKey(null);
                      void flushRoutingPolicy('routing-policy');
                    };
                    return (
                      <>
                        {cards.length > 0 && (
                          <div className="routing-policy-sections">
                            {cards.map((card) => (
                              <RoutingPolicySectionCard
                                key={card.key}
                                sectionKey={card.key}
                                index={card.index}
                                title={card.title}
                                desc={card.desc}
                                value={card.value}
                                placeholder={card.placeholder}
                                accent={card.accent}
                                full={card.full}
                                editing={editingKey === card.key}
                                onStartEdit={() => setRoutingPolicyEditingKey(card.key)}
                                onEndEdit={endEdit}
                                onChange={(v) =>
                                  applySectionEdit(card.key as keyof RoutingPolicySections, v)
                                }
                                onBlur={endEdit}
                              />
                            ))}
                          </div>
                        )}
                        {empties.length > 0 && (
                          <div className="rp-capsules">
                            <span className="rp-capsules-label">{t('可补充模块')}</span>
                            {empties.map((slot) => (
                              <button
                                key={slot.key}
                                type="button"
                                className="rp-capsule"
                                title={t('点击展开并编辑该模块')}
                                onClick={() => setRoutingPolicyEditingKey(slot.key)}
                              >
                                <span className="rp-capsule-plus" aria-hidden="true">
                                  +
                                </span>
                                <span className="rp-capsule-index">{slot.index}</span>
                                <span className="rp-capsule-title">{slot.title}</span>
                              </button>
                            ))}
                          </div>
                        )}
                      </>
                    );
                  })()
                ) : (
                  <textarea
                    className="routing-policy-textarea"
                    rows={18}
                    value={routingPolicyContent}
                    placeholder={t(
                      '例如：简单检索与改动优先派给轻量模型；跨文件重构使用强模型；...',
                    )}
                    onChange={(e) => applyRawEdit(e.target.value)}
                    onBlur={() => {
                      void flushRoutingPolicy('routing-policy');
                    }}
                  />
                )}
              </div>
            );
          })()}

          {/* ---------- EXECUTION NODES (embedded) ---------- */}
          {section === 'nodes' && (
            <div className="sm-nodes-wrap">
              <NodesView
                embedded
                nodes={nodes}
                engines={engineList}
                harnesses={harnesses}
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

      <OperatorPoolAddModal
        open={poolPickOpen}
        engines={engineList}
        nodes={nodes}
        credentials={credentialOptions}
        harnesses={harnesses}
        poolCount={poolRows.length}
        onAddCustomModel={onAddCustomModel}
        onUpdateModel={onUpdateModel}
        onOpenCredentialCenter={() => changeSection('credentials')}
        onHarnessesChanged={onCredentialsChanged}
        onToast={onToast}
        onClose={() => setPoolPickOpen(false)}
      />
    </div>
  );
}
