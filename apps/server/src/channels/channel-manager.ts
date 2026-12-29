import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  FeishuAsrProviderSchema,
  FeishuChannelConfigSchema,
  GLOBAL_PROJECT_ID,
  normalizeUsageQuad,
  type ChannelConnectionState,
  type CredentialModelPricing,
  type FeishuChannelConfig,
  type FeishuChannelPublicStatus,
  type FileAttachment,
  type ImageAttachment,
  type OperatorWarning,
  type QueuedMessageItem,
  type ReplyChannel,
  type Session,
  type UsageRange,
  type UsageStats,
  type WsServerMessage,
} from '@super-agent/protocol';
import type { DatabaseSync } from 'node:sqlite';
import { openApiKey, sealApiKey } from '../credentials/credential-store.js';
import type { SuperAgentDb } from '../db.js';
import type {
  Orchestrator,
  OrchestratorDailyBudgetExceededInfo,
  OrchestratorQueuedMessageStartedInfo,
  OrchestratorTurnDelta,
  OrchestratorTurnFinishedInfo,
  ProjectMetadataWithCommander,
} from '../orchestrator.js';
import { estimateUsageCost } from '../usage/usage-ledger.js';
import { FeishuChannelAdapter, extractDecisionOptions } from './feishu-adapter.js';
import {
  buildFeishuQueueButtons,
  buildUsageSummaryCard,
  extractConfirmDirective,
  FEISHU_QUEUE_ACTION_CANCEL,
  FEISHU_QUEUE_ACTION_INTERRUPT,
  FEISHU_QUEUE_CANCELED_MARKDOWN,
  FEISHU_THINKING_STATUS_MARKDOWN,
  FEISHU_USAGE_ACTION_RANGE,
  formatFeishuDuration,
  formatFeishuProgressStatus,
  formatFeishuQueuedStatusMarkdown,
  formatFeishuTokenCount,
  formatFeishuTurnUsageFootnote,
} from './feishu-card.js';
import type {
  ChannelRuntimeState,
  IMCardActionEvent,
  IMCardActionResult,
  IMChannelAdapter,
  IMCardButton,
  IncomingChannelMessage,
  MarkdownCardOptions,
  ReplyStreamHandle,
} from './types.js';

export const FEISHU_CONFIG_KEY = 'channel_feishu_config';
export const PAIRING_CODE_TTL_MS = 15 * 60 * 1000;

const FEISHU_SECRET_FIELDS = ['appSecret', 'asrApiKey'] as const;

function sealFeishuConfigFields(cfg: FeishuChannelConfig): FeishuChannelConfig {
  return {
    ...cfg,
    appSecret: cfg.appSecret ? sealApiKey(cfg.appSecret) : '',
    asrApiKey: cfg.asrApiKey ? sealApiKey(cfg.asrApiKey) : '',
  };
}

function openFeishuConfigFields(cfg: FeishuChannelConfig): FeishuChannelConfig {
  return {
    ...cfg,
    appSecret: cfg.appSecret ? openApiKey(cfg.appSecret) : '',
    asrApiKey: cfg.asrApiKey ? openApiKey(cfg.asrApiKey) : '',
  };
}

/**
 * Idempotent startup migration: seal non-empty plaintext `appSecret` and
 * `asrApiKey` inside `app_settings['channel_feishu_config']` in place without
 * altering other JSON fields. Malformed JSON is skipped safely.
 */
export function encryptStoredFeishuConfig(db: DatabaseSync): number {
  const row = db
    .prepare('SELECT value FROM app_settings WHERE key = ?')
    .get(FEISHU_CONFIG_KEY) as { value: string } | undefined;
  if (!row || !row.value) return 0;
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.value);
  } catch {
    return 0;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return 0;
  }
  const record = parsed as Record<string, unknown>;
  let updated = 0;
  for (const field of FEISHU_SECRET_FIELDS) {
    const current = record[field];
    if (typeof current === 'string' && current !== '' && !current.startsWith('enc:v1:')) {
      const sealed = sealApiKey(current);
      if (sealed !== current) {
        record[field] = sealed;
        updated += 1;
      }
    }
  }
  if (updated > 0) {
    db.prepare('UPDATE app_settings SET value = ? WHERE key = ?').run(
      JSON.stringify(record),
      FEISHU_CONFIG_KEY,
    );
  }
  return updated;
}

/**
 * Read and decrypt `appSecret` / `asrApiKey` from `app_settings['channel_feishu_config']`
 * for registering with the process-wide secret redactor.
 */
export function collectDecryptedFeishuSecrets(db: DatabaseSync): string[] {
  const row = db
    .prepare('SELECT value FROM app_settings WHERE key = ?')
    .get(FEISHU_CONFIG_KEY) as { value: string } | undefined;
  if (!row || !row.value) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.value);
  } catch {
    return [];
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return [];
  }
  const record = parsed as Record<string, unknown>;
  const secrets: string[] = [];
  for (const field of FEISHU_SECRET_FIELDS) {
    const current = record[field];
    if (typeof current === 'string' && current !== '') {
      const opened = openApiKey(current).trim();
      if (opened) secrets.push(opened);
    }
  }
  return secrets;
}

const DEFAULT_CONFIG: FeishuChannelConfig = FeishuChannelConfigSchema.parse({});

const UNAUTHORIZED_TEXT =
  '未授权，请先在 Super Agent 设置 → 消息通道 获取配对码并发送 `/bind 配对码` 完成绑定';

const SEND_FILE_MARKER_RE = /\[\[send-file:([^\]]+)\]\]/g;
const MAX_OUTBOUND_FILE_MARKERS = 5;
export const MAX_OUTBOUND_FILE_BYTES = 30 * 1024 * 1024;
const PERSONAL_HOME_DIRS = [
  'Pictures',
  'Desktop',
  'Downloads',
  'Documents',
  'Videos',
  'Music',
  'OneDrive',
] as const;
const SENSITIVE_FILE_SUFFIXES = ['.pem', '.key', '.p12', '.pfx', '.kdbx'];
const SENSITIVE_FILE_NAME_PREFIXES = ['id_rsa', 'id_ed25519'];
const KNOWN_SENSITIVE_DIR_NAMES = ['.ssh', '.aws', '.gnupg', '.kube', '.azure', '.docker'];

export interface ExtractOutboundFileMarkersOptions {
  repoPath?: string | null;
}

/**
 * Normalize a path emitted by an LLM in a `[[send-file:...]]` marker into a
 * clean local path string: strips surrounding whitespace/quotes, converts
 * `file:///` URLs (with percent-decoding), removes stray leading slashes before
 * Windows drive letters, unifies separators to `/`, and resolves relative
 * paths against the project repo (never just `process.cwd()` when available).
 */
export function normalizeOutboundFilePath(
  rawPath: string,
  options: ExtractOutboundFileMarkersOptions = {},
): string {
  let value = typeof rawPath === 'string' ? rawPath.trim() : '';
  if (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      value = value.slice(1, -1).trim();
    }
  }
  if (/^file:\/\//i.test(value)) {
    try {
      const url = new URL(value);
      let pathname = decodeURIComponent(url.pathname);
      if (url.hostname && url.hostname.toLowerCase() !== 'localhost') {
        pathname = `//${url.hostname}${pathname}`;
      }
      value = pathname;
    } catch {
      // Keep the original value if it is not a valid URL.
    }
  }
  // `/C:/Users/...` or `/D:\...` -> `C:/Users/...` / `D:\...`
  value = value.replace(/^\/([A-Za-z]:[\\/])/, '$1');
  value = value.replace(/\\/g, '/');
  const isUnc = value.startsWith('//');
  const isWindowsAbs = /^[A-Za-z]:\//.test(value);
  const isAbs = isWindowsAbs || value.startsWith('/');
  if (value && !isAbs) {
    const baseRaw = typeof options.repoPath === 'string' ? options.repoPath.trim() : '';
    const base = (baseRaw || process.cwd()).replace(/\\/g, '/');
    value = `${base.replace(/\/+$/, '')}/${value}`;
  }
  if (value) {
    const normalized = path.posix.normalize(value);
    value = isUnc && !normalized.startsWith('//') ? `/${normalized}` : normalized;
  }
  return value;
}

function splitPathSegments(value: string): string[] {
  return value.split(/[\\/]+/).filter(Boolean);
}

function extractRelativeSegments(filePath: string, allowedRoot: string): string[] {
  const fileSegments = splitPathSegments(filePath);
  const rootSegments = splitPathSegments(allowedRoot);
  if (rootSegments.length === 0 || rootSegments.length > fileSegments.length) {
    return fileSegments;
  }
  for (let i = 0; i < rootSegments.length; i += 1) {
    if (rootSegments[i]!.toLowerCase() !== fileSegments[i]!.toLowerCase()) {
      return fileSegments;
    }
  }
  return fileSegments.slice(rootSegments.length);
}

/**
 * Detect hidden dot-segments or credential-like file names that must never leave the machine.
 * When an allowed root is supplied, hidden-segment checks apply only to the path relative to
 * that root so roots themselves containing dot dirs (e.g. `~/.super-agent/uploads`) still work.
 */
export function detectSensitiveSendFile(
  filePath: string,
  allowedRoot?: string | null,
): string | null {
  const segments = splitPathSegments(filePath);
  const base = (segments[segments.length - 1] ?? '').toLowerCase();
  if (base) {
    if (
      SENSITIVE_FILE_SUFFIXES.some((suffix) => base.endsWith(suffix)) ||
      SENSITIVE_FILE_NAME_PREFIXES.some((prefix) => base.startsWith(prefix))
    ) {
      return `敏感凭证文件禁止发送：${base}`;
    }
    if (base === '.env' || base.startsWith('.env.') || base.startsWith('.')) {
      return `敏感文件或目录禁止发送：${base}`;
    }
  }

  if (allowedRoot) {
    const relativeSegments = extractRelativeSegments(filePath, allowedRoot);
    for (const segment of relativeSegments) {
      if (segment === '.' || segment === '..' || /^[A-Za-z]:$/.test(segment)) continue;
      if (segment.startsWith('.')) {
        return `敏感文件或目录禁止发送：${segment}`;
      }
    }
    return null;
  }

  // Outside every allowed root: only flag known sensitive directories/files; everything
  // else is reported as outside_allowed_dirs by the caller.
  for (const segment of segments) {
    if (segment === '.' || segment === '..' || /^[A-Za-z]:$/.test(segment)) continue;
    const lower = segment.toLowerCase();
    if (KNOWN_SENSITIVE_DIR_NAMES.includes(lower)) {
      return `敏感目录禁止发送：${segment}`;
    }
  }
  return null;
}

function normalizeForCompare(value: string, caseInsensitive: boolean): string {
  let normalized = value.replace(/\\/g, '/').replace(/\/+/g, '/');
  if (normalized.length > 1) normalized = normalized.replace(/\/+$/, '');
  if (!normalized && value.startsWith('/')) normalized = '/';
  return caseInsensitive ? normalized.toLowerCase() : normalized;
}

function isPathWithinRootCompat(
  candidate: string,
  root: string,
  caseInsensitive: boolean,
): boolean {
  const normalizedRoot = normalizeForCompare(root, caseInsensitive);
  if (!normalizedRoot) return false;
  const normalizedCandidate = normalizeForCompare(candidate, caseInsensitive);
  if (normalizedCandidate === normalizedRoot) return true;
  if (normalizedRoot === '/') return normalizedCandidate.startsWith('/');
  return normalizedCandidate.startsWith(`${normalizedRoot}/`);
}

export type AllowedSendFileFailureCode =
  | 'outside_allowed_dirs'
  | 'sensitive_file'
  | 'not_found'
  | 'not_file'
  | 'too_large';

export type ResolveAllowedSendFileResult =
  | { ok: true; filePath: string }
  | { ok: false; code: AllowedSendFileFailureCode; reason: string };

export interface ResolveAllowedSendFilePathOptions {
  uploadsDir: string;
  repoPath?: string | null;
  projectId?: string | null;
  homedir?: string;
  platform?: NodeJS.Platform;
  stat?: (filePath: string) => Promise<{ isFile(): boolean; size: number }>;
  realpath?: (filePath: string) => Promise<string>;
}

/**
 * Resolve and validate an outbound file path for Feishu sending.
 *
 * - All sessions may send files under `uploadsDir` and the project `repoPath`.
 * - The global owner session (`projectId === GLOBAL_PROJECT_ID`) may additionally
 *   send from common personal folders under the current user's home directory.
 * - Hidden dot-files/dirs and credential-like names are blocked everywhere.
 * - Symlinks are validated via `realpath` so they cannot escape allowed roots.
 */
export async function resolveAllowedSendFilePath(
  rawPath: string,
  options: ResolveAllowedSendFilePathOptions,
): Promise<ResolveAllowedSendFileResult> {
  const platform = options.platform ?? process.platform;
  const caseInsensitive = platform === 'win32';
  const homedir = options.homedir ?? os.homedir();
  const normalized = normalizeOutboundFilePath(rawPath, { repoPath: options.repoPath });
  if (!normalized) {
    return { ok: false, code: 'not_found', reason: '文件路径为空' };
  }

  const roots: string[] = [];
  if (options.uploadsDir) {
    roots.push(normalizeOutboundFilePath(options.uploadsDir));
  }
  if (options.repoPath) {
    roots.push(normalizeOutboundFilePath(options.repoPath));
  }
  if (options.projectId === GLOBAL_PROJECT_ID && homedir) {
    const homeBase = homedir.replace(/[\\/]+$/, '');
    for (const subdir of PERSONAL_HOME_DIRS) {
      roots.push(normalizeOutboundFilePath(`${homeBase}/${subdir}`));
    }
  }

  const matchedRoot =
    roots.find((root) => isPathWithinRootCompat(normalized, root, caseInsensitive)) ?? null;
  const sensitive = detectSensitiveSendFile(normalized, matchedRoot);
  if (sensitive) {
    return { ok: false, code: 'sensitive_file', reason: sensitive };
  }
  if (!matchedRoot) {
    return {
      ok: false,
      code: 'outside_allowed_dirs',
      reason: `路径不在允许发送的目录内：${normalized}`,
    };
  }

  const stat = options.stat ?? ((filePath: string) => fs.promises.stat(filePath));
  let fileStat: { isFile(): boolean; size: number };
  try {
    fileStat = await stat(normalized);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return {
      ok: false,
      code: 'not_found',
      reason: code === 'ENOENT' ? `文件不存在：${normalized}` : `无法访问文件：${normalized}`,
    };
  }
  if (!fileStat.isFile()) {
    return { ok: false, code: 'not_file', reason: `仅支持发送普通文件：${normalized}` };
  }
  if (fileStat.size === 0) {
    return { ok: false, code: 'not_file', reason: `文件为空（0 字节）：${normalized}` };
  }
  if (fileStat.size > MAX_OUTBOUND_FILE_BYTES) {
    return { ok: false, code: 'too_large', reason: '文件超过飞书 30 MB 发送上限' };
  }

  const realpath = options.realpath ?? ((filePath: string) => fs.promises.realpath(filePath));
  let real: string;
  try {
    real = await realpath(normalized);
  } catch {
    return { ok: false, code: 'not_found', reason: `无法解析文件路径：${normalized}` };
  }
  const realRoots = await Promise.all(
    roots.map(async (root) => {
      try {
        return await realpath(root);
      } catch {
        return root;
      }
    }),
  );
  const matchedRealRoot =
    realRoots.find((root) => isPathWithinRootCompat(real, root, caseInsensitive)) ?? null;
  if (!matchedRealRoot) {
    return {
      ok: false,
      code: 'outside_allowed_dirs',
      reason: `文件链接指向允许目录之外：${normalized}`,
    };
  }
  const realSensitive = detectSensitiveSendFile(real, matchedRealRoot);
  if (realSensitive) {
    return { ok: false, code: 'sensitive_file', reason: realSensitive };
  }
  return { ok: true, filePath: real };
}

function outboundFileDisplayName(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

/**
 * Extract `[[send-file:...]]` markers from assistant markdown while ignoring
 * fenced code blocks and inline code spans (so documentation examples in a
 * reply never trigger real file sends). Paths are normalized and de-duplicated
 * (up to 5), and relative paths resolve against `options.repoPath` when given.
 */
export function extractOutboundFileMarkers(
  markdown: string,
  options?: string | ExtractOutboundFileMarkersOptions,
): {
  cleanedMarkdown: string;
  filePaths: string[];
} {
  if (typeof markdown !== 'string' || !markdown) {
    return { cleanedMarkdown: markdown ?? '', filePaths: [] };
  }
  const repoPath = typeof options === 'string' ? options : options?.repoPath ?? null;
  const filePaths: string[] = [];
  const seen = new Set<string>();
  const collect = (rawPath: string): string => {
    const filePath = normalizeOutboundFilePath(rawPath, { repoPath });
    if (filePath && !seen.has(filePath) && filePaths.length < MAX_OUTBOUND_FILE_MARKERS) {
      seen.add(filePath);
      filePaths.push(filePath);
    }
    return '';
  };
  const replaceMarkers = (segment: string): string =>
    segment.replace(SEND_FILE_MARKER_RE, (_match, rawPath: string) => collect(rawPath));
  const processInline = (line: string): string => {
    let result = '';
    let i = 0;
    while (i < line.length) {
      if (line[i] === '`') {
        let runEnd = i;
        while (runEnd < line.length && line[runEnd] === '`') runEnd += 1;
        const run = line.slice(i, runEnd);
        const close = line.indexOf(run, runEnd);
        if (close >= 0) {
          result += line.slice(i, close + run.length);
          i = close + run.length;
          continue;
        }
        result += replaceMarkers(line.slice(i));
        break;
      }
      const next = line.indexOf('`', i);
      const end = next === -1 ? line.length : next;
      result += replaceMarkers(line.slice(i, end));
      i = end;
    }
    return result;
  };

  const lines = markdown.split('\n');
  const processed: string[] = [];
  let fenceChar: string | null = null;
  let fenceLen = 0;
  for (const line of lines) {
    const trimmed = line.replace(/^ {0,3}/, '');
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceChar === null) {
      if (fenceMatch) {
        fenceChar = fenceMatch[1][0] ?? '`';
        fenceLen = fenceMatch[1].length;
        processed.push(line);
        continue;
      }
      processed.push(processInline(line));
    } else {
      processed.push(line);
      if (
        fenceMatch &&
        fenceMatch[1][0] === fenceChar &&
        fenceMatch[1].length >= fenceLen &&
        trimmed.slice(fenceMatch[1].length).trim() === ''
      ) {
        fenceChar = null;
        fenceLen = 0;
      }
    }
  }

  const cleanedMarkdown = processed
    .join('\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { cleanedMarkdown, filePaths };
}

export const extractSendFiles = extractOutboundFileMarkers;

export interface FeishuAdapterFactoryOptions {
  appId: string;
  appSecret: string;
  uploadsDir: string;
  asrProvider?: FeishuChannelConfig['asrProvider'];
  asrBaseUrl?: string;
  asrApiKey?: string;
  asrModel?: string;
}

export interface ChannelManagerOptions {
  db: SuperAgentDb;
  orchestrator: Orchestrator;
  uploadsDir: string;
  broadcast: (msg: WsServerMessage) => void;
  createFeishuAdapter?: (opts: FeishuAdapterFactoryOptions) => IMChannelAdapter;
  streamThrottleMs?: number;
  /** Delay before popping a lightweight streaming card when no delta arrived yet. */
  thinkingCardDelayMs?: number;
  /** Test seam: override the current user's home directory for personal-folder allowlisting. */
  homedir?: string;
}

export interface FeishuConfigPatch {
  enabled?: boolean;
  appId?: string;
  appSecret?: string;
  notifyPatrolWarnings?: boolean;
  asrProvider?: FeishuChannelConfig['asrProvider'];
  asrBaseUrl?: string;
  asrApiKey?: string;
  asrModel?: string;
}

export const FEISHU_NOTIFY_MAX_CONTENT_LENGTH = 4000;

export interface NotifyOwnerInput {
  text?: string;
  markdown?: string;
  title?: string;
}

export interface NotifyOwnerResult {
  ok: boolean;
  status: 200 | 400 | 409 | 502 | 503;
  chatId?: string;
  messageId?: string;
  error?: string;
}

export type GoalCardActionType = 'approve_gate' | 'resume' | 'pause' | 'merge' | 'abort';

export interface GoalAttentionNotification {
  goalId: string;
  projectId: string;
  title: string;
  kind: 'waiting_human' | 'ready_to_merge';
  summary: string;
  actions?: Array<{
    label: string;
    action: GoalCardActionType;
    style?: 'primary' | 'default' | 'danger';
  }>;
}

export type GoalActionHandler = (input: {
  goalId: string;
  projectId: string;
  action: GoalCardActionType;
  operatorOpenId?: string;
}) => Promise<{ ok: boolean; message: string }>;

const GOAL_CARD_ACTION_TYPES: readonly GoalCardActionType[] = [
  'approve_gate',
  'resume',
  'pause',
  'merge',
  'abort',
];

function isGoalCardActionType(value: unknown): value is GoalCardActionType {
  return (
    typeof value === 'string' &&
    (GOAL_CARD_ACTION_TYPES as readonly string[]).includes(value)
  );
}

type GoalCardActionSpec = NonNullable<GoalAttentionNotification['actions']>[number];

const DEFAULT_GOAL_CARD_ACTIONS: Record<
  GoalAttentionNotification['kind'],
  GoalCardActionSpec[]
> = {
  waiting_human: [
    { label: '批准继续', action: 'approve_gate', style: 'primary' },
    { label: '暂停等待查看', action: 'pause' },
    { label: '中止任务', action: 'abort', style: 'danger' },
  ],
  ready_to_merge: [
    { label: '确认合入默认分支', action: 'merge', style: 'primary' },
    { label: '暂缓查看', action: 'pause' },
  ],
};

function buildGoalActionButtons(
  notification: GoalAttentionNotification,
  goalId: string,
  projectId: string,
): IMCardButton[] {
  const toButtons = (specs: GoalCardActionSpec[]): IMCardButton[] => {
    const buttons: IMCardButton[] = [];
    for (const spec of specs) {
      const label = typeof spec?.label === 'string' ? spec.label.trim() : '';
      const action = spec?.action;
      if (!label || !isGoalCardActionType(action)) continue;
      buttons.push({
        key: `goal_${action}`,
        label,
        replyText: label,
        primary: spec.style === 'primary',
        value: {
          kind: 'goal_action',
          goalId,
          projectId,
          action,
        },
      });
    }
    return buttons;
  };
  if (Array.isArray(notification.actions) && notification.actions.length > 0) {
    const custom = toButtons(notification.actions);
    if (custom.length > 0) return custom;
  }
  const defaults =
    DEFAULT_GOAL_CARD_ACTIONS[notification.kind] ??
    DEFAULT_GOAL_CARD_ACTIONS.waiting_human;
  return toButtons(defaults);
}

export interface CommanderFootnoteInput {
  projectName?: string | null;
  branch?: string | null;
  durationMs?: number | null;
}

/** Format the low-key Commander reply footnote, omitting missing fields. */
export function formatCommanderFootnote(input: CommanderFootnoteInput): string {
  const parts = ['Commander'];
  const projectName =
    typeof input.projectName === 'string' ? input.projectName.trim() : '';
  const branch = typeof input.branch === 'string' ? input.branch.trim() : '';
  if (projectName && branch) parts.push(`${projectName} (${branch})`);
  else if (projectName) parts.push(projectName);
  else if (branch) parts.push(branch);
  const duration = formatFeishuDuration(
    typeof input.durationMs === 'number' ? input.durationMs : undefined,
  );
  if (duration) parts.push(duration);
  return parts.join(' · ');
}

const USAGE_COMMAND_HINT =
  '用法：`/usage [today|7d|30d|all]` 或 `/用量 [今天|7天|30天|全部]`';

/** Parse a `/usage` / `/用量` range argument; empty defaults to `today`, invalid -> null. */
export function parseUsageRangeArg(raw?: string | null): UsageRange | null {
  const normalized = (raw ?? '').trim().toLowerCase();
  if (!normalized) return 'today';
  switch (normalized) {
    case 'today':
    case '今天':
    case '今日':
    case 'day':
      return 'today';
    case '7d':
    case '7天':
    case '近7天':
      return '7d';
    case '30d':
    case '30天':
    case '近30天':
      return '30d';
    case 'all':
    case '全部':
    case '总计':
      return 'all';
    default:
      return null;
  }
}

function parseUsageRangeFromButtonValue(
  rangeValue: unknown,
  replyTextValue: unknown,
): UsageRange | null {
  if (typeof rangeValue === 'string' && rangeValue.trim()) {
    return parseUsageRangeArg(rangeValue);
  }
  if (typeof replyTextValue === 'string') {
    const match = /^\/(?:usage|用量)(?:\s+([\s\S]+))?\s*$/i.exec(replyTextValue.trim());
    if (match) return parseUsageRangeArg(match[1] ?? '');
  }
  return null;
}

function nonNegativeInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

interface UsageDeltaSnapshot {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  costUsd: number | null;
  inputIncludesCache?: boolean;
}

function snapshotUsageStats(usage: Partial<UsageStats> | null | undefined): UsageDeltaSnapshot {
  const costUsd =
    typeof usage?.costUsd === 'number' && Number.isFinite(usage.costUsd) && usage.costUsd >= 0
      ? usage.costUsd
      : null;
  return {
    inputTokens: nonNegativeInt(usage?.inputTokens),
    outputTokens: nonNegativeInt(usage?.outputTokens),
    cacheReadTokens: nonNegativeInt(usage?.cacheReadTokens),
    cacheCreationTokens: nonNegativeInt(usage?.cacheCreationTokens),
    costUsd,
    ...(typeof usage?.inputIncludesCache === 'boolean'
      ? { inputIncludesCache: usage.inputIncludesCache }
      : {}),
  };
}

interface TurnUsageResult {
  quad: ReturnType<typeof normalizeUsageQuad>;
  costUsd: number | null;
}

interface TurnProgressExtras {
  progressText?: string;
  step?: string;
  tool?: string;
  steps?: string[];
  toolCallCount?: number;
  durationMs?: number;
}

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function readNonNegativeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function readStepList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const steps = value
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter((item) => item.length > 0);
  return steps.length > 0 ? steps : undefined;
}

/**
 * Read optional progress/step metadata attached to turn delta / finished
 * notifications. Kept tolerant so older orchestrator payloads simply omit it.
 */
function readTurnProgressExtras(info: unknown): TurnProgressExtras {
  const raw =
    info && typeof info === 'object' ? (info as Record<string, unknown>) : {};
  const tool =
    readNonEmptyString(raw.tool) ??
    readNonEmptyString(raw.toolName) ??
    readNonEmptyString(raw.toolCall);
  const step = readNonEmptyString(raw.step) ?? readNonEmptyString(raw.action);
  const steps = readStepList(raw.traceSteps) ?? readStepList(raw.steps);
  const directProgress =
    readNonEmptyString(raw.progressText) ??
    readNonEmptyString(raw.progress) ??
    readNonEmptyString(raw.statusText) ??
    readNonEmptyString(raw.status);
  const rawProgress =
    directProgress ?? (tool ? tool : step ? step : steps ? steps[steps.length - 1] : undefined);
  const progressText = rawProgress ? formatFeishuProgressStatus(rawProgress) : undefined;
  const toolCallCount =
    readNonNegativeNumber(raw.toolCalls) ?? readNonNegativeNumber(raw.toolCallCount);
  const durationMs = readNonNegativeNumber(raw.durationMs);
  return { progressText, step, tool, steps, toolCallCount, durationMs };
}

type QueuedReplyStatus = 'queued' | 'interrupting' | 'running' | 'canceled' | 'finished';

/** Tracking handle for a queued message's interactive Feishu status card. */
interface QueuedReply {
  queueItemId: string;
  sessionId: string;
  chatId: string;
  cardMessageId: string;
  inboundMessageId: string;
  titleBase: string;
  transcript?: string;
  startEventSeq: number;
  status: QueuedReplyStatus;
  activationPromise: Promise<void> | null;
}

interface PendingReply {
  chatId: string;
  titleBase: string;
  inboundMessageId: string;
  reactionId: string | null;
  reactionRemoved: boolean;
  transcript?: string;
  stream: ReplyStreamHandle | null;
  streamStarted: boolean;
  streamStartPromise: Promise<void> | null;
  accumulatedText: string;
  thinkingTimer: NodeJS.Timeout | null;
  finalized: boolean;
  startedAtMs: number;
  startEventSeq: number;
  traceSteps: string[];
  toolCallCount: number;
  lastProgressText: string;
  /** When set, all progress/final updates reuse this existing message card in place. */
  existingCardMessageId: string | null;
  /** Queue item id when this pending reply was taken over from a queued message card. */
  queueItemId: string | null;
  /** Serializes in-place updates on the existing card. */
  cardUpdateChain: Promise<void>;
  /** Trailing throttle state for in-place grey progress updates on existing cards. */
  progressUpdateTimer: NodeJS.Timeout | null;
  pendingProgressContent: string | null;
  lastProgressUpdateAtMs: number;
}

export class ChannelManager {
  private readonly db: SuperAgentDb;
  private readonly orchestrator: Orchestrator;
  private readonly uploadsDir: string;
  private readonly broadcast: (msg: WsServerMessage) => void;
  private readonly createFeishuAdapter: (opts: FeishuAdapterFactoryOptions) => IMChannelAdapter;
  private readonly streamThrottleMs: number;
  private readonly thinkingCardDelayMs: number;
  private readonly homedir?: string;

  private cfg: FeishuChannelConfig;
  private adapter: IMChannelAdapter | null = null;
  private adapterCredentialsKey = '';
  private adapterState: ChannelRuntimeState = {
    state: 'disconnected',
    lastError: null,
    connectedAt: null,
  };

  private pairingCode: string | null = null;
  private pairingCodeExpiresAtMs: number | null = null;

  /** Feishu placeholder cards awaiting a reply, FIFO per target session. */
  private readonly pendingReplies = new Map<string, PendingReply[]>();
  /** Queued message cards tracked by queue item id / card message id. */
  private readonly queuedRepliesByItemId = new Map<string, QueuedReply>();
  private readonly queuedRepliesByCardId = new Map<string, QueuedReply>();
  /** Mirrors Operator patrol warnings (from the orchestrator hook) for `/status`. */
  private readonly activeWarnings = new Map<string, OperatorWarning>();
  private readonly processedCardMessages = new Map<string, true>();
  private goalActionHandler: GoalActionHandler | null = null;

  private readonly unsubTurnFinished: () => void;
  private readonly unsubOperatorWarning: () => void;
  private readonly unsubTurnDelta: () => void;
  private readonly unsubQueuedMessageStarted: () => void;
  private readonly unsubDailyBudgetExceeded: () => void;
  /** Last observed cumulative session usage, used to derive per-turn usage footnotes. */
  private readonly sessionUsageBaselines = new Map<string, UsageDeltaSnapshot>();

  constructor(opts: ChannelManagerOptions) {
    this.db = opts.db;
    this.orchestrator = opts.orchestrator;
    this.uploadsDir = opts.uploadsDir;
    this.broadcast = opts.broadcast;
    this.createFeishuAdapter =
      opts.createFeishuAdapter ??
      ((adapterOpts) =>
        new FeishuChannelAdapter({
          appId: adapterOpts.appId,
          appSecret: adapterOpts.appSecret,
          uploadsDir: adapterOpts.uploadsDir,
          asrProvider: adapterOpts.asrProvider,
          asrBaseUrl: adapterOpts.asrBaseUrl,
          asrApiKey: adapterOpts.asrApiKey,
          asrModel: adapterOpts.asrModel,
        }));
    this.cfg = this.loadConfig();
    this.streamThrottleMs = opts.streamThrottleMs ?? 250;
    this.thinkingCardDelayMs = opts.thinkingCardDelayMs ?? 1200;
    this.homedir = opts.homedir;

    this.unsubTurnFinished = this.orchestrator.onTurnFinished((info) => {
      this.handleTurnFinished(info);
    });
    this.unsubOperatorWarning = this.orchestrator.onOperatorWarning((info) => {
      this.handleOperatorWarning(info);
    });
    this.unsubTurnDelta = this.orchestrator.onTurnDelta((info) => {
      this.handleTurnDelta(info);
    });
    this.unsubQueuedMessageStarted =
      typeof this.orchestrator.onQueuedMessageStarted === 'function'
        ? this.orchestrator.onQueuedMessageStarted((info) => {
            return this.handleQueuedMessageStarted(info);
          })
        : () => {};
    this.unsubDailyBudgetExceeded =
      typeof this.orchestrator.onDailyBudgetExceeded === 'function'
        ? this.orchestrator.onDailyBudgetExceeded((info) => {
            void this.handleDailyBudgetExceeded(info).catch((err) => {
              console.warn('[channel-manager] handle daily budget exceeded failed:', err);
            });
          })
        : () => {};
  }

  /* ==================== CONFIG PERSISTENCE ==================== */

  private loadConfig(): FeishuChannelConfig {
    const raw = this.db.getSetting(FEISHU_CONFIG_KEY);
    if (!raw) return { ...DEFAULT_CONFIG, allowedOpenIds: [] };
    try {
      const parsed = JSON.parse(raw) as unknown;
      return openFeishuConfigFields(FeishuChannelConfigSchema.parse(parsed ?? {}));
    } catch {
      return { ...DEFAULT_CONFIG, allowedOpenIds: [] };
    }
  }

  private saveConfig(): void {
    this.db.setSetting(FEISHU_CONFIG_KEY, JSON.stringify(sealFeishuConfigFields(this.cfg)));
  }

  /* ==================== PUBLIC STATUS ==================== */

  getFeishuStatus(): FeishuChannelPublicStatus {
    const enabled = this.cfg.enabled;
    const runtime = enabled && this.adapter ? this.adapter.getRuntimeState() : this.adapterState;
    let state: ChannelConnectionState;
    if (!enabled) {
      state = 'disabled';
    } else if (this.adapter) {
      state = runtime.state === 'disabled' ? 'disconnected' : runtime.state;
    } else {
      state = this.adapterState.state === 'disabled' ? 'disconnected' : this.adapterState.state;
    }
    const validCode = this.getValidPairingCode();
    const expiresAtMs = this.pairingCodeExpiresAtMs;
    return {
      channel: 'feishu',
      enabled,
      appId: this.cfg.appId,
      hasAppSecret: Boolean(this.cfg.appSecret),
      state,
      lastError: enabled ? runtime.lastError : null,
      connectedAt: enabled ? runtime.connectedAt : null,
      allowedOpenIds: [...this.cfg.allowedOpenIds],
      primaryChatId: this.cfg.primaryChatId,
      notifyPatrolWarnings: this.cfg.notifyPatrolWarnings,
      pairingCode: validCode,
      pairingCodeExpiresAt:
        validCode && expiresAtMs ? new Date(expiresAtMs).toISOString() : null,
      asrProvider: this.cfg.asrProvider,
      asrBaseUrl: this.cfg.asrBaseUrl,
      hasAsrApiKey: Boolean(this.cfg.asrApiKey),
      asrModel: this.cfg.asrModel,
    };
  }

  private broadcastStatus(): void {
    try {
      this.broadcast({ type: 'channel.status', feishu: this.getFeishuStatus() });
    } catch (err) {
      console.warn('[channel-manager] broadcast channel.status failed:', err);
    }
  }

  /* ==================== LIFECYCLE ==================== */

  async startEnabled(): Promise<void> {
    this.cfg = this.loadConfig();
    if (this.cfg.enabled) {
      await this.connectIfNeeded();
      this.ensurePairingCodeIfNeeded();
    } else {
      this.adapterState = { state: 'disabled', lastError: null, connectedAt: null };
    }
    this.broadcastStatus();
  }

  async stopAll(): Promise<void> {
    this.unsubTurnFinished();
    this.unsubOperatorWarning();
    this.unsubTurnDelta();
    this.unsubQueuedMessageStarted();
    this.unsubDailyBudgetExceeded();
    this.sessionUsageBaselines.clear();
    await this.clearPendingReplies();
    this.queuedRepliesByItemId.clear();
    this.queuedRepliesByCardId.clear();
    this.processedCardMessages.clear();
    await this.stopAdapter();
    this.adapterState = { state: 'disabled', lastError: null, connectedAt: null };
  }

  async stop(): Promise<void> {
    await this.stopAll();
  }

  async dispose(): Promise<void> {
    await this.stopAll();
  }

  async updateFeishuConfig(patch: FeishuConfigPatch): Promise<FeishuChannelPublicStatus> {
    if (patch.enabled !== undefined) this.cfg.enabled = patch.enabled;
    if (patch.appId !== undefined) this.cfg.appId = patch.appId.trim();
    if (patch.appSecret !== undefined && patch.appSecret !== '') {
      this.cfg.appSecret = patch.appSecret;
    }
    if (patch.notifyPatrolWarnings !== undefined) {
      this.cfg.notifyPatrolWarnings = patch.notifyPatrolWarnings;
    }
    if (patch.asrProvider !== undefined) {
      const parsed = FeishuAsrProviderSchema.safeParse(patch.asrProvider);
      if (parsed.success) this.cfg.asrProvider = parsed.data;
    }
    if (patch.asrBaseUrl !== undefined) {
      this.cfg.asrBaseUrl = patch.asrBaseUrl.trim();
    }
    if (patch.asrApiKey !== undefined && patch.asrApiKey.trim() !== '') {
      this.cfg.asrApiKey = patch.asrApiKey.trim();
    }
    if (patch.asrModel !== undefined) {
      this.cfg.asrModel = patch.asrModel.trim();
    }
    if (!this.cfg.enabled) {
      this.pairingCode = null;
      this.pairingCodeExpiresAtMs = null;
    }
    this.saveConfig();
    await this.connectIfNeeded();
    this.ensurePairingCodeIfNeeded();
    this.broadcastStatus();
    return this.getFeishuStatus();
  }

  regeneratePairingCode(): FeishuChannelPublicStatus {
    this.generatePairingCode();
    this.broadcastStatus();
    return this.getFeishuStatus();
  }

  unbindOpenId(openId: string): FeishuChannelPublicStatus {
    this.cfg.allowedOpenIds = this.cfg.allowedOpenIds.filter((id) => id !== openId);
    if (this.cfg.allowedOpenIds.length === 0 && this.cfg.enabled) {
      this.generatePairingCode();
    }
    this.saveConfig();
    this.broadcastStatus();
    return this.getFeishuStatus();
  }

  /**
   * Push a lightweight card to the bound Feishu owner chat only. Never accepts
   * a caller-supplied chatId; requires a connected adapter and an existing
   * owner binding (`primaryChatId` + whitelisted owner).
   */
  async notifyOwner(input: NotifyOwnerInput): Promise<NotifyOwnerResult> {
    const rawContent = (input.markdown ?? input.text ?? '').trim();
    if (!rawContent) {
      return { ok: false, status: 400, error: '通知内容不能为空' };
    }
    const content = rawContent.slice(0, FEISHU_NOTIFY_MAX_CONTENT_LENGTH);

    const adapter = this.adapter;
    if (!this.cfg.enabled || !adapter || adapter.getRuntimeState().state !== 'connected') {
      return { ok: false, status: 503, error: '飞书通道尚未连接' };
    }

    const ownerChatId = (this.cfg.primaryChatId ?? '').trim();
    if (!ownerChatId || this.cfg.allowedOpenIds.length === 0) {
      return { ok: false, status: 409, error: '尚未绑定飞书主人会话' };
    }

    const title = (input.title ?? '').trim();
    try {
      const sent = await adapter.sendMarkdownCard(ownerChatId, title, content);
      const messageId =
        sent && typeof sent.messageId === 'string' && sent.messageId.trim()
          ? sent.messageId
          : undefined;
      return {
        ok: true,
        status: 200,
        chatId: ownerChatId,
        ...(messageId ? { messageId } : {}),
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, status: 502, error: message || '飞书通知发送失败' };
    }
  }

  setGoalActionHandler(handler: GoalActionHandler | null): void {
    this.goalActionHandler = handler;
  }

  /**
   * Push a structured Goal decision card to the project's bound Feishu chat.
   * Reuses the same target resolution as `notifyOwner`; when the channel or
   * owner binding is missing it returns `{ sent: false, reason }` quietly.
   */
  async notifyGoalAttention(
    notification: GoalAttentionNotification,
  ): Promise<{ sent: boolean; reason?: string }> {
    const goalId =
      typeof notification?.goalId === 'string' ? notification.goalId.trim() : '';
    const projectId =
      typeof notification?.projectId === 'string' ? notification.projectId.trim() : '';
    if (!goalId || !projectId) {
      return { sent: false, reason: '长程任务通知缺少目标或项目标识' };
    }

    const adapter = this.adapter;
    if (!this.cfg.enabled || !adapter || adapter.getRuntimeState().state !== 'connected') {
      return { sent: false, reason: '飞书通道尚未连接' };
    }
    const ownerChatId = (this.cfg.primaryChatId ?? '').trim();
    if (!ownerChatId || this.cfg.allowedOpenIds.length === 0) {
      return { sent: false, reason: '尚未绑定飞书主人会话' };
    }

    const kind: GoalAttentionNotification['kind'] =
      notification.kind === 'ready_to_merge' ? 'ready_to_merge' : 'waiting_human';
    const heading =
      kind === 'ready_to_merge'
        ? '长程任务验收通过 · 待合入'
        : '长程任务待确认';
    const goalTitle =
      typeof notification.title === 'string' && notification.title.trim()
        ? notification.title.trim()
        : goalId;
    const summary =
      typeof notification.summary === 'string' ? notification.summary.trim() : '';
    const markdown = [
      `**${heading}**`,
      `**目标**：${goalTitle}`,
      ...(summary ? [summary] : []),
    ].join('\n');
    const buttons = buildGoalActionButtons(notification, goalId, projectId);

    try {
      await adapter.sendMarkdownCard(ownerChatId, heading, markdown, {
        template: kind === 'ready_to_merge' ? 'green' : 'orange',
        ...(buttons.length > 0 ? { buttons } : {}),
      });
      return { sent: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { sent: false, reason: message || '飞书通知发送失败' };
    }
  }

  /**
   * Effective Feishu ASR settings. Legacy behavior is preserved exactly unless
   * ASR is in `openai` mode without an independent `asrApiKey`: then an enabled
   * unified credential exposing an `openai-audio` endpoint supplies the key
   * (and base URL when unset). Any lookup error is swallowed.
   */
  private resolveFeishuAsrConfig(): {
    asrProvider: FeishuChannelConfig['asrProvider'];
    asrBaseUrl: string;
    asrApiKey: string;
    asrModel: string;
  } {
    const cfg = this.cfg;
    let asrBaseUrl = cfg.asrBaseUrl;
    let asrApiKey = cfg.asrApiKey;
    if (cfg.asrProvider === 'openai' && asrApiKey.trim() === '') {
      const fallback = this.findAudioCredential();
      if (fallback) {
        asrApiKey = fallback.apiKey;
        if (!asrBaseUrl.trim()) asrBaseUrl = fallback.baseUrl;
      }
    }
    return {
      asrProvider: cfg.asrProvider,
      asrBaseUrl,
      asrApiKey,
      asrModel: cfg.asrModel,
    };
  }

  private findAudioCredential(): { apiKey: string; baseUrl: string } | null {
    try {
      const credentials = this.db.getCredentialStore().listCredentialsInternal();
      for (const cred of credentials) {
        if (!cred.enabled) continue;
        const apiKey = cred.apiKey.trim();
        if (!apiKey) continue;
        const endpoint = cred.endpoints.find(
          (ep) =>
            ep.protocol === 'openai-audio' &&
            ep.enabled !== false &&
            ep.baseUrl.trim().length > 0,
        );
        if (!endpoint) continue;
        return {
          apiKey,
          baseUrl: endpoint.baseUrl.trim().replace(/\/+$/, ''),
        };
      }
    } catch {
      // Credential lookup must never block legacy Feishu behavior.
    }
    return null;
  }

  private async connectIfNeeded(): Promise<void> {
    const cfg = this.cfg;
    if (!cfg.enabled) {
      await this.stopAdapter();
      this.adapterState = { state: 'disabled', lastError: null, connectedAt: null };
      return;
    }
    if (!cfg.appId.trim() || !cfg.appSecret) {
      await this.stopAdapter();
      this.adapterState = {
        state: 'error',
        lastError: '请填写飞书 App ID 与 App Secret',
        connectedAt: null,
      };
      return;
    }
    const asr = this.resolveFeishuAsrConfig();
    const credentialsKey = [
      cfg.appId,
      cfg.appSecret,
      asr.asrProvider,
      asr.asrBaseUrl,
      asr.asrApiKey,
      asr.asrModel,
    ].join('\u0000');
    if (this.adapter && this.adapterCredentialsKey === credentialsKey) {
      return;
    }
    await this.stopAdapter();

    const adapter = this.createFeishuAdapter({
      appId: cfg.appId,
      appSecret: cfg.appSecret,
      uploadsDir: this.uploadsDir,
      asrProvider: asr.asrProvider,
      asrBaseUrl: asr.asrBaseUrl,
      asrApiKey: asr.asrApiKey,
      asrModel: asr.asrModel,
    });
    this.adapter = adapter;
    this.adapterCredentialsKey = credentialsKey;
    this.adapterState = adapter.getRuntimeState();

    adapter.onMessage((message) => {
      if (this.adapter !== adapter) return;
      return this.handleIncomingMessage(message).catch((err) => {
        console.warn('[channel-manager] handle incoming message failed:', err);
      });
    });
    adapter.onStateChange((state) => {
      if (this.adapter !== adapter) return;
      this.adapterState = state;
      this.broadcastStatus();
    });
    if (adapter.onCardAction) {
      adapter.onCardAction((event) =>
        this.handleCardAction(event).catch((err) => {
          console.warn('[channel-manager] handle card action failed:', err);
          return { toast: { type: 'error' as const, content: '处理按钮回调失败' } };
        }),
      );
    }

    try {
      await adapter.start();
      if (this.adapter === adapter) {
        this.adapterState = adapter.getRuntimeState();
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.adapterState = { state: 'error', lastError: message, connectedAt: null };
    }
  }

  private async stopAdapter(): Promise<void> {
    const adapter = this.adapter;
    this.adapter = null;
    this.adapterCredentialsKey = '';
    if (!adapter) return;
    try {
      await adapter.stop();
    } catch (err) {
      console.warn('[channel-manager] failed to stop Feishu adapter:', err);
    }
  }

  /* ==================== PAIRING CODE ==================== */

  private generatePairingCode(): void {
    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    this.pairingCode = code;
    this.pairingCodeExpiresAtMs = Date.now() + PAIRING_CODE_TTL_MS;
  }

  private getValidPairingCode(): string | null {
    if (!this.pairingCode || !this.pairingCodeExpiresAtMs) return null;
    if (Date.now() >= this.pairingCodeExpiresAtMs) {
      this.pairingCode = null;
      this.pairingCodeExpiresAtMs = null;
      return null;
    }
    return this.pairingCode;
  }

  private ensurePairingCodeIfNeeded(): void {
    if (!this.cfg.enabled) return;
    if (this.cfg.allowedOpenIds.length > 0) return;
    if (this.getValidPairingCode()) return;
    this.generatePairingCode();
  }

  /* ==================== INBOUND ROUTING ==================== */

  private async handleIncomingMessage(msg: IncomingChannelMessage): Promise<void> {
    const text = (msg.text ?? '').trim();

    // `/bind <code>` is allowed for not-yet-whitelisted users.
    const bindMatch = /^\/bind(?:\s+(\S+))?\s*$/.exec(text);
    if (bindMatch) {
      await this.handleBind(msg, bindMatch[1] ?? '');
      return;
    }

    // Hard whitelist gate: everything else never reaches the Orchestrator.
    if (!this.cfg.allowedOpenIds.includes(msg.senderId)) {
      await this.safeSendText(msg.chatId, UNAUTHORIZED_TEXT);
      return;
    }

    // Keep the owner's private chat id fresh for proactive pushes.
    if (msg.chatType === 'p2p' && this.cfg.primaryChatId !== msg.chatId) {
      this.cfg.primaryChatId = msg.chatId;
      this.saveConfig();
      this.broadcastStatus();
    }

    if (/^\/help(?:\s|$)/.test(text)) {
      await this.handleHelp(msg);
      return;
    }
    if (/^\/status(?:\s|$)/.test(text)) {
      await this.handleStatus(msg);
      return;
    }
    const usageMatch = /^\/(usage|用量)(?:\s+([\s\S]+))?\s*$/i.exec(text);
    if (usageMatch) {
      await this.handleUsageCommand(msg, (usageMatch[2] ?? '').trim());
      return;
    }
    const stopMatch = /^\/stop(?:\s+(\S+))?\s*$/.exec(text);
    if (stopMatch) {
      await this.handleStop(msg, stopMatch[1] ?? '');
      return;
    }
    const pMatch = /^\/p(?:\s+([\s\S]+))?$/.exec(text);
    if (pMatch) {
      await this.handleProjectDispatch(msg, (pMatch[1] ?? '').trim());
      return;
    }

    await this.routeToPelican(msg);
  }

  private async handleBind(msg: IncomingChannelMessage, code: string): Promise<void> {
    const validCode = this.getValidPairingCode();
    if (!validCode || !code || code !== validCode) {
      await this.safeSendText(
        msg.chatId,
        '配对码无效或已过期，请在 Super Agent 设置 → 消息通道 重新获取配对码后再发送 `/bind 配对码`。',
      );
      return;
    }
    if (!this.cfg.allowedOpenIds.includes(msg.senderId)) {
      this.cfg.allowedOpenIds.push(msg.senderId);
    }
    if (msg.chatType === 'p2p') {
      this.cfg.primaryChatId = msg.chatId;
    }
    this.pairingCode = null;
    this.pairingCodeExpiresAtMs = null;
    this.saveConfig();
    this.broadcastStatus();
    await this.safeSendCard(
      msg.chatId,
      '飞书通道 · 绑定成功',
      `已绑定用户：\`${msg.senderId}\`\n\n现在可以直接发消息或截图与鹈鹕助理对话；发送 \`/help\` 查看全部快捷指令。`,
      'green',
    );
  }

  private async handleHelp(msg: IncomingChannelMessage): Promise<void> {
    const markdown = [
      '### 鹈鹕助理快捷指令',
      '- 直接发送消息或截图：与鹈鹕助理对话',
      '- `/status`：查看项目与活跃 Operator 状态',
      '- `/stop <op-id>`：停止指定 Operator',
      '- `/p <项目名或ID> <内容>`：向指定项目 Commander 派发消息',
      '- `/usage`：查看 Token 用量与费用（也支持 `/用量 7d`）',
    ].join('\n');
    await this.safeSendCard(msg.chatId, '鹈鹕助理 · 指令说明', markdown, 'blue');
  }

  private async handleUsageCommand(
    msg: IncomingChannelMessage,
    rawRange?: string,
  ): Promise<void> {
    const range = parseUsageRangeArg(rawRange);
    if (!range) {
      await this.safeSendText(msg.chatId, USAGE_COMMAND_HINT);
      return;
    }
    const sent = await this.sendUsageSummaryCard(msg.chatId, range);
    if (!sent) {
      await this.safeSendText(msg.chatId, '用量查询暂不可用，请稍后重试。');
    }
  }

  private async sendUsageSummaryCard(chatId: string, range: UsageRange): Promise<boolean> {
    const adapter = this.adapter;
    if (!adapter) return false;
    let ledger: ReturnType<Orchestrator['getUsageLedger']> | null = null;
    try {
      ledger =
        typeof this.orchestrator.getUsageLedger === 'function'
          ? this.orchestrator.getUsageLedger()
          : null;
    } catch (err) {
      console.warn('[channel-manager] getUsageLedger failed:', err);
      ledger = null;
    }
    if (!ledger) return false;
    try {
      const summary = ledger.getSummary({ range });
      const roleBreakdown = ledger.getBreakdown({ range, groupBy: 'role' });
      const modelBreakdown = ledger.getBreakdown({ range, groupBy: 'model' });
      const card = buildUsageSummaryCard({
        range,
        summary,
        roleItems: roleBreakdown.items,
        modelItems: modelBreakdown.items,
      });
      await adapter.sendMarkdownCard(chatId, '', card.markdown, { buttons: card.buttons });
      return true;
    } catch (err) {
      console.warn('[channel-manager] failed to send usage summary card:', err);
      return false;
    }
  }

  private async handleDailyBudgetExceeded(
    info: OrchestratorDailyBudgetExceededInfo,
  ): Promise<void> {
    if (
      !this.cfg.enabled ||
      !this.adapter ||
      this.adapter.getRuntimeState().state !== 'connected'
    ) {
      console.info('[channel-manager] daily budget alert skipped: Feishu channel not connected');
      return;
    }
    const markdown = [
      '**每日 Token 用量已超过预算**',
      `日期：${info.dayLocal}`,
      `当日已消耗：**${formatFeishuTokenCount(info.todayTokens)}** tokens`,
      `预设日上限：${formatFeishuTokenCount(info.dailyTokenLimit)} tokens`,
      '',
      '回复 `/usage` 查看明细，或在桌面端「用量统计」调整预算。',
    ].join('\n');
    try {
      const result = await this.notifyOwner({
        title: '每日 Token 预算提醒',
        markdown,
      });
      if (!result.ok) {
        console.info(
          `[channel-manager] daily budget alert skipped: status=${result.status}${
            result.error ? ` ${result.error}` : ''
          }`,
        );
      }
    } catch (err) {
      console.warn('[channel-manager] failed to notify daily budget alert:', err);
    }
  }

  private async handleStatus(msg: IncomingChannelMessage): Promise<void> {
    await this.safeSendCard(msg.chatId, '鹈鹕助理 · 系统状态', this.buildStatusMarkdown(), 'blue');
  }

  private async handleStop(msg: IncomingChannelMessage, opId: string): Promise<void> {
    if (!opId) {
      await this.safeSendText(msg.chatId, '用法：`/stop <op-id>`');
      return;
    }
    const session = this.db.getSession(opId);
    if (!session || session.role !== 'operator') {
      await this.safeSendText(msg.chatId, `未找到 Operator：\`${opId}\``);
      return;
    }
    const stopped = this.orchestrator.cancelSession(opId);
    this.activeWarnings.delete(opId);
    await this.safeSendText(
      msg.chatId,
      stopped ? `已停止 Operator \`${opId}\`` : `停止失败，未找到 Operator：\`${opId}\``,
    );
  }

  private async handleProjectDispatch(msg: IncomingChannelMessage, raw: string): Promise<void> {
    const projects = this.orchestrator
      .listProjectsMetadata()
      .filter((p) => p.id !== GLOBAL_PROJECT_ID);
    if (!raw) {
      await this.safeSendText(
        msg.chatId,
        `用法：\`/p <项目名或ID> <内容>\`\n可用项目：${this.formatProjectNames(projects)}`,
      );
      return;
    }
    const matched = this.matchProject(projects, raw);
    if (!matched) {
      await this.safeSendText(
        msg.chatId,
        `未匹配到项目。可用项目：${this.formatProjectNames(projects)}\n用法：\`/p <项目名或ID> <内容>\``,
      );
      return;
    }
    const files = msg.files ?? [];
    const hasImages = Boolean(msg.attachments && msg.attachments.length > 0);
    if (!matched.content && !hasImages && files.length === 0) {
      await this.safeSendText(msg.chatId, '请在项目名后附上要发送的内容，例如 `/p 项目名 修复登录问题`。');
      return;
    }
    const project = this.db.getProject(matched.meta.id);
    if (!project) {
      await this.safeSendText(msg.chatId, `项目不存在：\`${matched.meta.id}\``);
      return;
    }
    const commander = this.db.ensureCommanderSession(project);
    const content =
      matched.content ||
      (hasImages ? '用户发送了图片，请查看附件。' : '用户发送了文件，请查看附件。');
    await this.dispatchToSession(
      msg,
      commander,
      project.name,
      content,
      msg.attachments,
      files,
    );
  }

  private async routeToPelican(msg: IncomingChannelMessage): Promise<void> {
    let globalProject = this.db.getGlobalProject();
    if (!globalProject) {
      await this.safeSendText(msg.chatId, '鹈鹕助理尚未初始化，请先在 Super Agent 中完成初始化。');
      return;
    }
    const commander = this.db.ensureCommanderSession(globalProject);
    const files = msg.files ?? [];
    const hasImages = Boolean(msg.attachments && msg.attachments.length > 0);
    const content =
      (msg.text ?? '').trim() ||
      (hasImages ? '用户发送了图片，请查看附件。' : '') ||
      (files.length > 0 ? '用户发送了文件，请查看附件。' : '');
    if (!content) {
      await this.safeSendText(msg.chatId, '请发送文字内容、图片或文件。');
      return;
    }
    await this.dispatchToSession(msg, commander, '鹈鹕助理', content, msg.attachments, files);
  }

  private matchProject(
    projects: ProjectMetadataWithCommander[],
    raw: string,
  ): { meta: ProjectMetadataWithCommander; content: string } | null {
    const rawLower = raw.toLowerCase();
    let best: { meta: ProjectMetadataWithCommander; content: string; keyLength: number } | null = null;
    for (const meta of projects) {
      const keys = [meta.id, meta.name, ...(meta.aliases ?? [])].filter(
        (k): k is string => typeof k === 'string' && k.trim().length > 0,
      );
      for (const key of keys) {
        const keyLower = key.trim().toLowerCase();
        if (!rawLower.startsWith(keyLower)) continue;
        const boundary = raw.slice(keyLower.length, keyLower.length + 1);
        if (boundary && !/\s/.test(boundary)) continue;
        if (best && keyLower.length <= best.keyLength) continue;
        best = {
          meta,
          content: raw.slice(keyLower.length).trim(),
          keyLength: keyLower.length,
        };
      }
    }
    return best ? { meta: best.meta, content: best.content } : null;
  }

  private formatProjectNames(projects: ProjectMetadataWithCommander[]): string {
    if (projects.length === 0) return '（暂无项目）';
    return projects.map((p) => `${p.name}（${p.id}）`).join('、');
  }

  private buildStatusMarkdown(): string {
    const metadata = this.orchestrator.listProjectsMetadata();
    const lines: string[] = ['### 系统状态'];
    const sections: Array<{ id: string; name: string; meta: ProjectMetadataWithCommander | null }> = [];
    const globalProject = this.db.getProject(GLOBAL_PROJECT_ID);
    if (globalProject) {
      sections.push({
        id: GLOBAL_PROJECT_ID,
        name: globalProject.name || '鹈鹕助理',
        meta: null,
      });
    }
    for (const meta of metadata) {
      sections.push({ id: meta.id, name: meta.name, meta });
    }
    if (sections.length === 0) {
      lines.push('', '暂无项目');
      return lines.join('\n');
    }
    for (const section of sections) {
      const activeOperators = this.db
        .listProjectSessions(section.id)
        .filter(
          (s) =>
            s.role === 'operator' &&
            (s.status === 'running' || s.status === 'queued' || s.status === 'waiting_approval'),
        );
      lines.push('', `**${section.name}**`);
      if (section.meta) {
        lines.push(`- Commander：${section.meta.commanderStatus}`);
      }
      if (activeOperators.length === 0) {
        lines.push('- 活跃 Operator：0');
      } else {
        lines.push(`- 活跃 Operator：${activeOperators.length}`);
        for (const op of activeOperators) {
          const warning = this.activeWarnings.get(op.id);
          lines.push(
            `  - \`${op.id}\` [${op.status}] ${op.title}${
              warning ? ` — 巡视预警：${warning.detail}` : ''
            }`,
          );
        }
      }
    }
    return lines.join('\n');
  }

  /* ==================== DISPATCH & REPLIES ==================== */

  private createPendingReply(input: {
    chatId: string;
    titleBase: string;
    inboundMessageId: string;
    reactionId: string | null;
    transcript?: string;
    startEventSeq: number;
    existingCardMessageId: string | null;
    queueItemId: string | null;
  }): PendingReply {
    return {
      chatId: input.chatId,
      titleBase: input.titleBase,
      inboundMessageId: input.inboundMessageId,
      reactionId: input.reactionId,
      reactionRemoved: false,
      ...(input.transcript ? { transcript: input.transcript } : {}),
      stream: null,
      streamStarted: false,
      streamStartPromise: null,
      accumulatedText: '',
      thinkingTimer: null,
      finalized: false,
      startedAtMs: Date.now(),
      startEventSeq: input.startEventSeq,
      traceSteps: [],
      toolCallCount: 0,
      lastProgressText: '',
      existingCardMessageId: input.existingCardMessageId,
      queueItemId: input.queueItemId,
      cardUpdateChain: Promise.resolve(),
      progressUpdateTimer: null,
      pendingProgressContent: null,
      lastProgressUpdateAtMs: 0,
    };
  }

  private async dispatchToSession(
    msg: IncomingChannelMessage,
    target: Session,
    titleBase: string,
    text: string,
    attachments?: ImageAttachment[],
    files?: FileAttachment[],
  ): Promise<void> {
    this.seedSessionUsageBaseline(target.id, target.usage);
    const adapter = this.adapter;
    let result: Awaited<ReturnType<Orchestrator['sendUserMessage']>>;
    try {
      // Determine queued vs immediate first: never attach Typing / placeholder
      // before we know whether this message actually starts executing now.
      result = await this.orchestrator.sendUserMessage(target.id, text, attachments, {
        mode: 'queue',
        source: 'user',
        // Source-routed: this exact turn may only reply to the Feishu chat the
        // message came from — never to a "last known" chat of the session.
        replyChannel: { channel: 'feishu', chatId: msg.chatId, messageId: msg.messageId },
        ...(files && files.length > 0 ? { files } : {}),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (adapter) {
        try {
          await adapter.sendMarkdownCard(
            msg.chatId,
            `${titleBase} · 执行出错`,
            `发送失败：${message}`,
            { template: 'red', statusTag: '错误' },
          );
        } catch {
          await this.safeSendText(msg.chatId, `发送失败：${message}`);
        }
      } else {
        await this.safeSendText(msg.chatId, `发送失败：${message}`);
      }
      return;
    }

    if (result && result.queued === true) {
      // Queued: no Typing reaction and no "正在处理中…" placeholder; send the
      // interactive queued-status card instead and track its handle.
      if (msg.typingReactionId && adapter?.removeReaction) {
        try {
          await adapter.removeReaction(msg.messageId, msg.typingReactionId);
        } catch (err) {
          console.warn('[channel-manager] failed to clear queued audio reaction:', err);
        }
      }
      if (adapter) {
        await this.sendQueuedStatusCard(adapter, msg, target, titleBase, result);
      }
      return;
    }

    if (!adapter) return;
    let reactionId: string | null = msg.typingReactionId ?? null;
    if (!reactionId && adapter.addReaction) {
      try {
        reactionId = await adapter.addReaction(msg.messageId, 'Typing');
      } catch {
        reactionId = null;
      }
    }
    const pending = this.createPendingReply({
      chatId: msg.chatId,
      titleBase,
      inboundMessageId: msg.messageId,
      reactionId,
      transcript: msg.voiceTranscript,
      startEventSeq: this.readLatestEventSeq(target.id),
      existingCardMessageId: null,
      queueItemId: null,
    });
    const list = this.pendingReplies.get(target.id) ?? [];
    list.push(pending);
    this.pendingReplies.set(target.id, list);
    this.scheduleThinkingCard(pending);
  }

  private async sendQueuedStatusCard(
    adapter: IMChannelAdapter,
    msg: IncomingChannelMessage,
    target: Session,
    titleBase: string,
    result: {
      item?: QueuedMessageItem;
      queue?: QueuedMessageItem[];
      queueItemId?: string;
      position?: number;
    },
  ): Promise<void> {
    const queueItemId =
      (typeof result.queueItemId === 'string' && result.queueItemId) ||
      (result.item && typeof result.item.id === 'string' ? result.item.id : '');
    if (!queueItemId) return;

    let position =
      typeof result.position === 'number' &&
      Number.isFinite(result.position) &&
      result.position > 0
        ? Math.floor(result.position)
        : undefined;
    if (position === undefined && Array.isArray(result.queue)) {
      const idx = result.queue.findIndex((q) => q.id === queueItemId);
      if (idx >= 0) position = idx + 1;
    }

    const markdown = formatFeishuQueuedStatusMarkdown(position);
    const buttons = buildFeishuQueueButtons({ sessionId: target.id, queueItemId });
    let cardMessageId = '';
    try {
      const sent = await adapter.sendMarkdownCard(msg.chatId, '', markdown, {
        buttons,
        replyToMessageId: msg.messageId,
      });
      cardMessageId = sent?.messageId ?? '';
    } catch (err) {
      console.warn('[channel-manager] failed to send queued status card:', err);
      return;
    }
    if (!cardMessageId) return;

    const record: QueuedReply = {
      queueItemId,
      sessionId: target.id,
      chatId: msg.chatId,
      cardMessageId,
      inboundMessageId: msg.messageId,
      titleBase,
      ...(msg.voiceTranscript ? { transcript: msg.voiceTranscript } : {}),
      startEventSeq: this.readLatestEventSeq(target.id),
      status: 'queued',
      activationPromise: null,
    };
    this.queuedRepliesByItemId.set(queueItemId, record);
    this.queuedRepliesByCardId.set(cardMessageId, record);
  }

  private cleanupQueuedRecord(record: QueuedReply, status: QueuedReplyStatus = 'finished'): void {
    record.status = status;
    if (this.queuedRepliesByItemId.get(record.queueItemId) === record) {
      this.queuedRepliesByItemId.delete(record.queueItemId);
    }
    if (this.queuedRepliesByCardId.get(record.cardMessageId) === record) {
      this.queuedRepliesByCardId.delete(record.cardMessageId);
    }
  }

  private findPendingByQueueItem(sessionId: string, queueItemId: string): PendingReply | null {
    const list = this.pendingReplies.get(sessionId);
    if (!list) return null;
    return list.find((p) => p.queueItemId === queueItemId) ?? null;
  }

  private findQueuedRecordForTurn(
    sessionId: string,
    replyChannel?: ReplyChannel,
  ): QueuedReply | null {
    if (replyChannel?.channel !== 'feishu' || !replyChannel.chatId) return null;
    for (const record of this.queuedRepliesByItemId.values()) {
      if (record.sessionId !== sessionId || record.chatId !== replyChannel.chatId) continue;
      if (record.status === 'queued' || record.status === 'interrupting') return record;
    }
    return null;
  }

  /**
   * Start taking over a queued message card for execution: synchronously
   * register the pending reply and enqueue the initial in-place card update,
   * then asynchronously add the Typing reaction / finish the card update.
   */
  private startQueuedTakeover(
    record: QueuedReply,
    reason: 'dequeue' | 'interrupt',
  ): PendingReply | null {
    if (record.status === 'canceled' || record.status === 'finished') return null;
    if (record.activationPromise) {
      return this.findPendingByQueueItem(record.sessionId, record.queueItemId);
    }
    if (record.status !== 'queued' && record.status !== 'interrupting') return null;

    record.status = 'running';
    const pending = this.createPendingReply({
      chatId: record.chatId,
      titleBase: record.titleBase,
      inboundMessageId: record.inboundMessageId,
      reactionId: null,
      transcript: record.transcript,
      startEventSeq: this.readLatestEventSeq(record.sessionId),
      existingCardMessageId: record.cardMessageId,
      queueItemId: record.queueItemId,
    });
    const list = this.pendingReplies.get(record.sessionId) ?? [];
    list.push(pending);
    this.pendingReplies.set(record.sessionId, list);

    const initialMarkdown =
      reason === 'interrupt'
        ? formatFeishuProgressStatus('正在插队处理中')
        : FEISHU_THINKING_STATUS_MARKDOWN;
    // Enqueue the initial card update synchronously so later deltas/finals chain after it.
    const initialUpdate = this.enqueueExistingCardUpdate(pending, '', initialMarkdown, {
      buttons: [],
    });
    record.activationPromise = (async () => {
      await initialUpdate;
      const adapter = this.adapter;
      if (!adapter || !adapter.addReaction) return;
      try {
        const reactionId = await adapter.addReaction(pending.inboundMessageId, 'Typing');
        if (reactionId) pending.reactionId = reactionId;
      } catch {
        // Best-effort Typing reaction.
      }
    })();
    record.activationPromise.catch(() => {});
    return pending;
  }

  private handleQueuedMessageStarted(
    info: OrchestratorQueuedMessageStartedInfo,
  ): Promise<void> | void {
    const itemId =
      (typeof info.queueItemId === 'string' && info.queueItemId) ||
      (info.item && typeof info.item.id === 'string' ? info.item.id : '');
    if (!itemId) return;
    const record = this.queuedRepliesByItemId.get(itemId);
    if (!record) return;
    const reason = info.reason === 'interrupt' ? 'interrupt' : 'dequeue';
    const pending = this.startQueuedTakeover(record, reason);
    if (!pending) return;
    return record.activationPromise ?? undefined;
  }

  private enqueueExistingCardUpdate(
    pending: PendingReply,
    title: string,
    markdown: string,
    opts: MarkdownCardOptions = {},
  ): Promise<void> {
    const messageId = pending.existingCardMessageId;
    if (!messageId) return Promise.resolve();
    const chatId = opts.chatId ?? pending.chatId;
    const task = pending.cardUpdateChain.then(async () => {
      const adapter = this.adapter;
      if (!adapter) return;
      try {
        await adapter.updateMarkdownCard(messageId, title, markdown, {
          ...opts,
          chatId,
          buttons: opts.buttons ?? [],
        });
      } catch (err) {
        console.warn('[channel-manager] failed to update queued reply card:', err);
      }
    });
    pending.cardUpdateChain = task.catch(() => {});
    return task;
  }

  private async updateQueuedStatusCard(
    record: QueuedReply,
    markdown: string,
    opts: MarkdownCardOptions = {},
  ): Promise<void> {
    const adapter = this.adapter;
    if (!adapter) return;
    try {
      await adapter.updateMarkdownCard(record.cardMessageId, '', markdown, {
        ...opts,
        chatId: record.chatId,
        buttons: opts.buttons ?? [],
      });
    } catch (err) {
      console.warn('[channel-manager] failed to update queued status card:', err);
    }
  }

  private removePendingFromQueue(sessionId: string, pending: PendingReply): void {
    const list = this.pendingReplies.get(sessionId);
    if (!list) return;
    const idx = list.indexOf(pending);
    if (idx >= 0) list.splice(idx, 1);
    if (list.length === 0) this.pendingReplies.delete(sessionId);
  }

  private clearPendingTimer(pending: PendingReply): void {
    if (!pending.thinkingTimer) return;
    clearTimeout(pending.thinkingTimer);
    pending.thinkingTimer = null;
  }

  private clearPendingProgressTimer(pending: PendingReply): void {
    if (pending.progressUpdateTimer) {
      clearTimeout(pending.progressUpdateTimer);
      pending.progressUpdateTimer = null;
    }
    pending.pendingProgressContent = null;
  }

  private async removePendingReaction(
    adapter: IMChannelAdapter,
    pending: PendingReply,
  ): Promise<void> {
    if (!pending.reactionId || pending.reactionRemoved) return;
    pending.reactionRemoved = true;
    if (!adapter.removeReaction) return;
    try {
      await adapter.removeReaction(pending.inboundMessageId, pending.reactionId);
    } catch (err) {
      console.warn('[channel-manager] failed to remove typing reaction:', err);
    }
  }

  private async clearPendingReplies(): Promise<void> {
    const adapter = this.adapter;
    const removals: Array<Promise<void>> = [];
    for (const queue of this.pendingReplies.values()) {
      for (const pending of queue) {
        this.clearPendingTimer(pending);
        this.clearPendingProgressTimer(pending);
        pending.finalized = true;
        if (adapter && pending.reactionId && !pending.reactionRemoved) {
          pending.reactionRemoved = true;
          if (adapter.removeReaction) {
            removals.push(
              Promise.resolve(
                adapter.removeReaction(pending.inboundMessageId, pending.reactionId),
              ).catch(() => {}),
            );
          }
        }
      }
    }
    this.pendingReplies.clear();
    if (removals.length > 0) await Promise.all(removals);
  }

  /**
   * Resolve the pending reply bound to the executing turn's originating
   * Feishu chat. Returns null for local turns (never touch Feishu) and for
   * Feishu turns whose pending entry is missing or belongs to another chat.
   */
  private findPendingReply(
    sessionId: string,
    replyChannel?: ReplyChannel,
  ): PendingReply | null {
    if (replyChannel?.channel !== 'feishu' || !replyChannel.chatId) return null;
    const queue = this.pendingReplies.get(sessionId);
    if (!queue) return null;
    return queue.find((p) => p.chatId === replyChannel.chatId) ?? null;
  }

  private scheduleThinkingCard(pending: PendingReply): void {
    if (!this.adapter?.createReplyStream) return;
    const timer = setTimeout(() => {
      pending.thinkingTimer = null;
      if (pending.finalized || pending.streamStarted) return;
      const initial = pending.accumulatedText || FEISHU_THINKING_STATUS_MARKDOWN;
      void this.ensureReplyStreamStarted(pending, initial).then(() => {
        if (!pending.finalized && pending.stream && pending.accumulatedText) {
          pending.stream.pushDelta(pending.accumulatedText);
        }
      });
    }, Math.max(0, this.thinkingCardDelayMs));
    timer.unref?.();
    pending.thinkingTimer = timer;
  }

  private ensureReplyStreamStarted(
    pending: PendingReply,
    initialText: string,
  ): Promise<void> {
    if (pending.streamStartPromise) return pending.streamStartPromise;
    const adapter = this.adapter;
    if (!adapter?.createReplyStream) {
      pending.streamStartPromise = Promise.resolve();
      return pending.streamStartPromise;
    }
    let stream: ReplyStreamHandle;
    try {
      stream = adapter.createReplyStream({
        chatId: pending.chatId,
        title: `${pending.titleBase} · 生成中`,
        transcript: pending.transcript,
        throttleMs: this.streamThrottleMs,
      });
    } catch (err) {
      console.warn('[channel-manager] failed to create reply stream:', err);
      pending.streamStartPromise = Promise.resolve();
      return pending.streamStartPromise;
    }
    pending.stream = stream;
    pending.streamStarted = true;
    pending.streamStartPromise = Promise.resolve()
      .then(() => stream.start(initialText))
      .then(() => undefined)
      .catch((err) => {
        console.warn('[channel-manager] failed to start reply stream:', err);
        pending.stream = null;
      });
    return pending.streamStartPromise;
  }

  private readLatestEventSeq(sessionId: string): number {
    try {
      const events = this.db.listSessionEvents(sessionId);
      return events.length > 0 ? events[events.length - 1]?.seq ?? 0 : 0;
    } catch {
      return 0;
    }
  }

  private recordPendingProgress(pending: PendingReply, extras: TurnProgressExtras): void {
    if (extras.steps && extras.steps.length > 0) {
      pending.traceSteps = [...extras.steps];
    }
    const newStep = extras.tool ? `调用工具：${extras.tool}` : extras.step;
    if (newStep && pending.traceSteps[pending.traceSteps.length - 1] !== newStep) {
      pending.traceSteps.push(newStep);
    }
    if (extras.tool) pending.toolCallCount += 1;
    if (extras.toolCallCount !== undefined) {
      pending.toolCallCount = Math.max(pending.toolCallCount, Math.floor(extras.toolCallCount));
    }
    if (extras.progressText) pending.lastProgressText = extras.progressText;
  }

  private scheduleExistingCardProgressUpdate(pending: PendingReply, content: string): void {
    const send = (): void => {
      pending.progressUpdateTimer = null;
      const next = pending.pendingProgressContent;
      pending.pendingProgressContent = null;
      if (!next || pending.finalized) return;
      pending.lastProgressUpdateAtMs = Date.now();
      void this.enqueueExistingCardUpdate(pending, '', next, { buttons: [] });
    };
    if (this.streamThrottleMs <= 0) {
      this.clearPendingProgressTimer(pending);
      pending.lastProgressUpdateAtMs = Date.now();
      void this.enqueueExistingCardUpdate(pending, '', content, { buttons: [] });
      return;
    }
    const elapsed = Date.now() - pending.lastProgressUpdateAtMs;
    if (elapsed >= this.streamThrottleMs) {
      if (pending.progressUpdateTimer) {
        clearTimeout(pending.progressUpdateTimer);
        pending.progressUpdateTimer = null;
      }
      pending.pendingProgressContent = null;
      pending.lastProgressUpdateAtMs = Date.now();
      void this.enqueueExistingCardUpdate(pending, '', content, { buttons: [] });
      return;
    }
    pending.pendingProgressContent = content;
    if (pending.progressUpdateTimer) return;
    pending.progressUpdateTimer = setTimeout(
      () => send(),
      Math.max(0, this.streamThrottleMs - elapsed),
    );
    pending.progressUpdateTimer.unref?.();
  }

  private handleTurnDelta(info: OrchestratorTurnDelta): void {
    let pending = this.findPendingReply(info.sessionId, info.replyChannel);
    if (!pending) {
      const queuedRecord = this.findQueuedRecordForTurn(info.sessionId, info.replyChannel);
      if (queuedRecord) pending = this.startQueuedTakeover(queuedRecord, 'dequeue');
    }
    if (!pending) return;
    const text = info.text ?? '';
    const hasText = text.trim().length > 0;
    if (text) pending.accumulatedText = text;
    if (pending.finalized) return;
    this.clearPendingTimer(pending);
    const extras = readTurnProgressExtras(info);
    this.recordPendingProgress(pending, extras);
    if (hasText) pending.lastProgressText = '';
    const progressText = hasText ? '' : extras.progressText ?? '';
    if (pending.existingCardMessageId) {
      const accumulated = pending.accumulatedText.trim();
      const progress = pending.lastProgressText.trim();
      if (accumulated) {
        this.clearPendingProgressTimer(pending);
        void this.enqueueExistingCardUpdate(pending, '', accumulated, { buttons: [] });
        return;
      }
      if (!progress) return;
      this.scheduleExistingCardProgressUpdate(pending, progress);
      return;
    }
    if (!this.adapter?.createReplyStream) return;
    if (!hasText && !progressText) return;
    const initial = hasText
      ? text
      : progressText || pending.accumulatedText || FEISHU_THINKING_STATUS_MARKDOWN;
    void this.ensureReplyStreamStarted(pending, initial).then(() => {
      if (pending.finalized || !pending.stream) return;
      if (hasText) {
        pending.stream.pushDelta(text);
        if (pending.stream.pushProgress) pending.stream.pushProgress('');
      } else if (progressText && pending.stream.pushProgress) {
        pending.stream.pushProgress(progressText);
      }
    });
  }

  private handleTurnFinished(info: OrchestratorTurnFinishedInfo): void {
    void this.processTurnFinished(info).catch((err) => {
      console.warn('[channel-manager] process turn finished failed:', err);
    });
  }

  private buildDecisionButtons(markdown: string, session: Session): IMCardButton[] {
    return extractDecisionOptions(markdown).map((option) => ({
      key: option.key,
      label: option.label,
      replyText: option.replyText,
      primary: option.primary,
      value: {
        kind: 'decision',
        choice: option.key,
        key: option.key,
        replyText: option.replyText,
        sessionId: session.id,
        projectId: session.projectId,
      },
    }));
  }

  private mapConfirmButtons(buttons: IMCardButton[], session: Session): IMCardButton[] {
    return buttons.map((button) => ({
      key: button.key,
      label: button.label,
      replyText: button.replyText,
      primary: button.primary,
      value: {
        kind: 'confirm',
        key: button.key,
        choice: button.replyText,
        replyText: button.replyText,
        sessionId: session.id,
        projectId: session.projectId,
      },
    }));
  }

  private collectTurnTrace(
    session: Session,
    pending: PendingReply | null,
    extras: TurnProgressExtras,
  ): {
    traceSteps: string[];
    toolCallCount: number | undefined;
    durationMs: number | undefined;
  } {
    let traceSteps: string[] = [];
    if (extras.steps && extras.steps.length > 0) traceSteps = [...extras.steps];
    else if (pending && pending.traceSteps.length > 0) traceSteps = [...pending.traceSteps];
    else if (extras.tool) traceSteps = [`调用工具：${extras.tool}`];
    else if (extras.step) traceSteps = [extras.step];

    let toolCallCount = extras.toolCallCount;
    if (toolCallCount === undefined && pending && pending.toolCallCount > 0) {
      toolCallCount = pending.toolCallCount;
    }

    // Fallback: derive tool steps from session events persisted in this turn.
    let eventToolCalls = 0;
    if (pending && (traceSteps.length === 0 || toolCallCount === undefined)) {
      try {
        const events = this.db.listSessionEvents(session.id, pending.startEventSeq);
        const toolSteps: string[] = [];
        for (const event of events) {
          if (event.type !== 'tool_call') continue;
          const tool =
            event.payload && typeof event.payload === 'object'
              ? readNonEmptyString((event.payload as Record<string, unknown>).tool)
              : undefined;
          toolSteps.push(tool ? `调用工具：${tool}` : '调用工具');
        }
        eventToolCalls = toolSteps.length;
        if (traceSteps.length === 0 && toolSteps.length > 0) traceSteps = toolSteps;
      } catch {
        // Trace derivation must never block reply delivery.
      }
    }
    if (toolCallCount === undefined && eventToolCalls > 0) toolCallCount = eventToolCalls;

    let durationMs = extras.durationMs;
    if (durationMs === undefined && pending) {
      durationMs = Math.max(0, Date.now() - pending.startedAtMs);
    }
    return { traceSteps, toolCallCount, durationMs };
  }

  private buildReplyFootnote(session: Session, durationMs: number | undefined): string | undefined {
    if (session.role !== 'commander' || session.projectId === GLOBAL_PROJECT_ID) return undefined;
    let projectName: string | undefined;
    try {
      projectName = this.db.getProject(session.projectId)?.name;
    } catch {
      projectName = undefined;
    }
    return formatCommanderFootnote({
      projectName,
      branch: session.branch,
      durationMs,
    });
  }

  private seedSessionUsageBaseline(
    sessionId: string,
    usage: Session['usage'] | undefined,
  ): void {
    if (!sessionId || this.sessionUsageBaselines.has(sessionId)) return;
    this.setSessionUsageBaseline(sessionId, snapshotUsageStats(usage));
  }

  private setSessionUsageBaseline(sessionId: string, snapshot: UsageDeltaSnapshot): void {
    if (!sessionId) return;
    this.sessionUsageBaselines.delete(sessionId);
    this.sessionUsageBaselines.set(sessionId, snapshot);
    if (this.sessionUsageBaselines.size > 500) {
      const oldest = this.sessionUsageBaselines.keys().next().value;
      if (oldest !== undefined) this.sessionUsageBaselines.delete(oldest);
    }
  }

  private readSessionAdapterId(session: Session): string | undefined {
    try {
      return this.db.getHarnessAdapterId(session.harnessId) || undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Derive this turn's token usage (delta of cumulative session usage) and
   * refresh the baseline. Always called on turn finish so local turns stay in
   * sync. A direct `usage` payload on the finished notification wins if present.
   */
  private consumeTurnUsage(
    session: Session,
    info: OrchestratorTurnFinishedInfo,
  ): TurnUsageResult | null {
    const current = snapshotUsageStats(info.session?.usage ?? session.usage);
    const baseline = this.sessionUsageBaselines.get(session.id);
    this.setSessionUsageBaseline(session.id, current);
    const adapterId = this.readSessionAdapterId(session);

    const directRaw = (info as unknown as { usage?: unknown }).usage;
    if (directRaw && typeof directRaw === 'object') {
      const raw = directRaw as Record<string, unknown>;
      const quad = normalizeUsageQuad(
        {
          inputTokens: nonNegativeInt(raw.inputTokens),
          outputTokens: nonNegativeInt(raw.outputTokens),
          cacheReadTokens: nonNegativeInt(raw.cacheReadTokens),
          cacheCreationTokens: nonNegativeInt(raw.cacheCreationTokens),
          ...(typeof raw.inputIncludesCache === 'boolean'
            ? { inputIncludesCache: raw.inputIncludesCache }
            : {}),
        },
        adapterId,
      );
      if (quad.totalTokens <= 0) return null;
      const reported =
        typeof raw.costUsd === 'number' && Number.isFinite(raw.costUsd) && raw.costUsd >= 0
          ? raw.costUsd
          : null;
      return { quad, costUsd: reported };
    }

    const base = baseline ?? snapshotUsageStats(null);
    const includesCache = current.inputIncludesCache ?? base.inputIncludesCache;
    const quad = normalizeUsageQuad(
      {
        inputTokens: Math.max(0, current.inputTokens - base.inputTokens),
        outputTokens: Math.max(0, current.outputTokens - base.outputTokens),
        cacheReadTokens: Math.max(0, current.cacheReadTokens - base.cacheReadTokens),
        cacheCreationTokens: Math.max(0, current.cacheCreationTokens - base.cacheCreationTokens),
        ...(typeof includesCache === 'boolean' ? { inputIncludesCache: includesCache } : {}),
      },
      adapterId,
    );
    if (quad.totalTokens <= 0) return null;
    const costUsd =
      current.costUsd !== null
        ? Math.max(0, current.costUsd - (baseline?.costUsd ?? 0))
        : null;
    return { quad, costUsd };
  }

  private estimateTurnUsageCost(
    session: Session,
    quad: ReturnType<typeof normalizeUsageQuad>,
  ): { USD: number; CNY: number } {
    const result = { USD: 0, CNY: 0 };
    try {
      let credentialId = '';
      try {
        credentialId = this.db.getHarnessPreferredCredentialId(session.harnessId) ?? '';
      } catch {
        credentialId = '';
      }
      const matches: Array<{ credId: string; pricing: CredentialModelPricing }> = [];
      for (const cred of this.db.getCredentialStore().listCredentials()) {
        for (const model of cred.models ?? []) {
          if (model.id !== session.modelId) continue;
          const pricing = model.pricing;
          if (!pricing) continue;
          if (pricing.inputPerMillion === undefined && pricing.outputPerMillion === undefined) {
            continue;
          }
          if (credentialId && cred.id !== credentialId) continue;
          matches.push({ credId: cred.id, pricing });
        }
      }
      const pricing = credentialId
        ? matches[0]?.pricing ?? null
        : matches.length === 1
          ? matches[0]!.pricing
          : null;
      if (!pricing) return result;
      const estimated = estimateUsageCost(
        {
          uncachedInputTokens: quad.uncachedInputTokens,
          cacheReadTokens: quad.cacheReadTokens,
          cacheCreationTokens: quad.cacheCreationTokens,
          outputTokens: quad.outputTokens,
        },
        pricing,
      );
      if (estimated) {
        if (estimated.currency === 'CNY') result.CNY = estimated.amount;
        else result.USD = estimated.amount;
      }
    } catch {
      // Pricing lookup must never block reply delivery.
    }
    return result;
  }

  private buildTurnUsageFootnote(
    session: Session,
    usage: TurnUsageResult | null,
  ): string | undefined {
    if (!usage || usage.quad.totalTokens <= 0) return undefined;
    let enabled = false;
    try {
      enabled = this.db.getUsageAlertSettings().feishuCompletionFooter === true;
    } catch {
      enabled = false;
    }
    if (!enabled) return undefined;
    const estimated = this.estimateTurnUsageCost(session, usage.quad);
    const footnote = formatFeishuTurnUsageFootnote({
      totalTokens: usage.quad.totalTokens,
      cacheHitRate: usage.quad.totalInputTokens > 0 ? usage.quad.cacheHitRate : undefined,
      estimatedCostUsd: estimated.USD,
      estimatedCostCny: estimated.CNY,
    });
    return footnote || undefined;
  }

  private async processTurnFinished(info: OrchestratorTurnFinishedInfo): Promise<void> {
    const { session, isError } = info;
    const turnUsage = this.consumeTurnUsage(session, info);
    this.activeWarnings.delete(session.id);
    const adapter = this.adapter;
    if (!adapter) return;

    // Source-routed outbound: only a turn whose inbound message arrived via
    // Feishu produces Feishu output, and only to that turn's own chat. Local
    // (desktop/web) turns and async wakes without a Feishu origin never push.
    const replyChatId =
      info.replyChannel?.channel === 'feishu' && info.replyChannel.chatId
        ? info.replyChannel.chatId
        : null;
    if (!replyChatId) return;

    // Match the pending entry by the turn's own chat, not a blind FIFO shift,
    // so interleaved local/Feishu turns can never consume each other's state.
    const queue = this.pendingReplies.get(session.id);
    const pendingIdx = queue ? queue.findIndex((p) => p.chatId === replyChatId) : -1;
    let pending = pendingIdx >= 0 ? queue!.splice(pendingIdx, 1)[0]! : null;
    if (queue && queue.length === 0) this.pendingReplies.delete(session.id);
    if (!pending) {
      // Fallback when the dequeue notification was not observed: take over a
      // matching queued card so its final reply still updates the same card.
      const queuedRecord = this.findQueuedRecordForTurn(session.id, info.replyChannel);
      if (queuedRecord) {
        pending = this.startQueuedTakeover(queuedRecord, 'dequeue');
        if (pending) this.removePendingFromQueue(session.id, pending);
      }
    }
    if (pending) {
      this.clearPendingTimer(pending);
      this.clearPendingProgressTimer(pending);
      pending.finalized = true;
    }

    try {
      if (pending?.queueItemId) {
        const record = this.queuedRepliesByItemId.get(pending.queueItemId);
        if (record?.activationPromise) {
          await record.activationPromise.catch(() => {});
        }
      }
      const baseMarkdown =
        info.text?.trim() || (isError ? '处理失败（无详细错误信息）' : '（无回复内容）');
      const confirmResult = extractConfirmDirective(baseMarkdown);
      const withoutConfirm = confirmResult.matched ? confirmResult.text : baseMarkdown;
      const confirmButtons = confirmResult.matched
        ? this.mapConfirmButtons(confirmResult.buttons, session)
        : [];
      let sessionRepoPath: string | null = null;
      try {
        sessionRepoPath = this.db.getProject(session.projectId)?.repoPath ?? null;
      } catch {
        sessionRepoPath = null;
      }
      const { cleanedMarkdown, filePaths } = extractOutboundFileMarkers(withoutConfirm, {
        repoPath: sessionRepoPath,
      });
      const markdown =
        cleanedMarkdown || (filePaths.length > 0 ? '（已发送文件）' : withoutConfirm || baseMarkdown);
      const buttons = [...confirmButtons, ...this.buildDecisionButtons(markdown, session)];
      const template = isError ? 'red' : undefined;
      const extras = readTurnProgressExtras(info);
      const trace = this.collectTurnTrace(session, pending, extras);
      const baseFootnote = this.buildReplyFootnote(session, trace.durationMs);
      const usageFootnote = this.buildTurnUsageFootnote(session, turnUsage);
      const footnote =
        [baseFootnote, usageFootnote].filter((part): part is string => Boolean(part)).join(' · ') ||
        undefined;
      const traceOptions = {
        traceSteps: trace.traceSteps.length > 0 ? trace.traceSteps : undefined,
        toolCallCount: trace.toolCallCount,
        durationMs: trace.durationMs,
        footnote,
      };

      let targetChatId: string | null = null;
      if (pending) {
        targetChatId = pending.chatId;
        // Regular completed replies are de-ticketed: no generated title /
        // 「已完成」 tag. Errors keep their compact red header + status tag.
        const title = isError ? `${pending.titleBase} · 执行出错` : '';
        const statusTag = isError ? '错误' : undefined;
        if (pending.existingCardMessageId) {
          // Queued-card takeover: refresh the original card in place (never
          // send a duplicate reply card).
          await this.enqueueExistingCardUpdate(pending, title, markdown, {
            template,
            statusTag,
            transcript: pending.transcript,
            buttons,
            ...traceOptions,
          });
        } else {
          if (pending.stream && pending.streamStartPromise) {
            await pending.streamStartPromise;
          }
          let streamFinished = false;
          if (pending.stream) {
            try {
              await pending.stream.finish(markdown, {
                title,
                template,
                statusTag,
                transcript: pending.transcript,
                buttons,
                ...traceOptions,
              });
              streamFinished = true;
            } catch (err) {
              console.warn('[channel-manager] failed to finish reply stream:', err);
              pending.stream = null;
            }
          }
          if (!streamFinished) {
            try {
              await adapter.sendMarkdownCard(pending.chatId, title, markdown, {
                template,
                statusTag,
                transcript: pending.transcript,
                buttons,
                ...traceOptions,
              });
            } catch (err) {
              console.warn('[channel-manager] failed to send reply card:', err);
            }
          }
        }
      } else {
        // Feishu-origin turn without a pending entry (e.g. an async callback
        // wake whose original ask came from Feishu): send a fresh card to the
        // originating chat instead of the old unconditional primaryChatId mirror.
        targetChatId = replyChatId;
        const title =
          session.role === 'commander' && session.projectId === GLOBAL_PROJECT_ID
            ? '鹈鹕助理 · 项目进展汇报'
            : '';
        try {
          await adapter.sendMarkdownCard(replyChatId, title, markdown, {
            template,
            buttons,
            ...traceOptions,
          });
        } catch (err) {
          console.warn('[channel-manager] failed to push Feishu reply card:', err);
        }
      }

      const sendFile = adapter.sendFile ? adapter.sendFile.bind(adapter) : undefined;
      if (!targetChatId || filePaths.length === 0 || !sendFile) return;

      for (const filePath of filePaths) {
        const resolved = await this.resolveAllowedSendFilePath(filePath, session);
        if (!resolved.ok) {
          const displayName = outboundFileDisplayName(filePath);
          console.warn(
            `[channel-manager] outbound file rejected (${resolved.code}): ${filePath} - ${resolved.reason}`,
          );
          await this.safeSendText(
            targetChatId,
            `⚠️ 文件发送失败（${displayName}）：${resolved.reason}`,
          );
          continue;
        }
        try {
          await sendFile(targetChatId, resolved.filePath);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          console.warn('[channel-manager] failed to send outbound file:', resolved.filePath, err);
          await this.safeSendText(
            targetChatId,
            `⚠️ 文件发送失败（${outboundFileDisplayName(resolved.filePath)}）：${message}`,
          );
        }
      }
    } finally {
      if (pending) {
        await this.removePendingReaction(adapter, pending);
        if (pending.queueItemId) {
          const record = this.queuedRepliesByItemId.get(pending.queueItemId);
          if (record) this.cleanupQueuedRecord(record);
        }
      }
    }
  }

  private async resolveAllowedSendFilePath(
    filePath: string,
    session: Session,
  ): Promise<ResolveAllowedSendFileResult> {
    let repoPath: string | null = null;
    try {
      repoPath = this.db.getProject(session.projectId)?.repoPath ?? null;
    } catch {
      repoPath = null;
    }
    return resolveAllowedSendFilePath(filePath, {
      uploadsDir: this.uploadsDir,
      repoPath,
      projectId: session.projectId,
      ...(this.homedir ? { homedir: this.homedir } : {}),
    });
  }

  private handleOperatorWarning(info: { session: Session; warning: OperatorWarning }): void {
    const { session, warning } = info;
    this.activeWarnings.set(warning.sessionId, warning);

    const adapter = this.adapter;
    const primaryChatId = this.cfg.primaryChatId;
    if (!this.cfg.notifyPatrolWarnings || !primaryChatId || !adapter) return;
    if (adapter.getRuntimeState().state !== 'connected') return;

    const template = warning.action === 'ABORT_AND_REPORT' ? 'red' : 'orange';
    const markdown = [
      `**Operator**：${session.title}`,
      `**ID**：\`${session.id}\``,
      `**原因**：${warning.detail}`,
      `**处置**：${warning.action}`,
      '',
      `回复 \`/stop ${session.id}\` 可立即停止`,
    ].join('\n');
    void adapter
      .sendMarkdownCard(primaryChatId, `巡视预警 · ${session.title}`, markdown, { template })
      .catch((err) => {
        console.warn('[channel-manager] failed to send patrol warning card:', err);
      });
  }

  private async handleCardAction(
    event: IMCardActionEvent,
  ): Promise<IMCardActionResult | void> {
    if (!this.cfg.allowedOpenIds.includes(event.openId)) {
      return { toast: { type: 'warning', content: '未授权用户，请先配对绑定' } };
    }
    const value = event.value;
    if (value.kind === 'goal_action') {
      return this.handleGoalCardAction(event);
    }
    const actionName = typeof value.action === 'string' ? value.action.trim() : '';
    if (
      actionName === FEISHU_QUEUE_ACTION_CANCEL ||
      actionName === FEISHU_QUEUE_ACTION_INTERRUPT
    ) {
      return this.handleQueueCardAction(event, actionName);
    }
    if (actionName === FEISHU_USAGE_ACTION_RANGE) {
      const range = parseUsageRangeFromButtonValue(value.range, value.replyText);
      const chatId =
        event.chatId.trim() || (this.cfg.primaryChatId ?? '').trim();
      if (!range || !chatId) {
        return { toast: { type: 'warning', content: '用量查询参数无效' } };
      }
      const ok = await this.sendUsageSummaryCard(chatId, range);
      if (!ok) {
        return { toast: { type: 'error', content: '用量查询失败，请稍后再试' } };
      }
      return {
        toast: {
          type: 'success',
          content: `已刷新${range === 'today' ? '今日' : range === '7d' ? '近 7 天' : range === '30d' ? '近 30 天' : '全部'}用量`,
        },
      };
    }
    if (this.processedCardMessages.has(event.messageId)) {
      return { toast: { type: 'info', content: '该决策已提交，无需重复点击' } };
    }
    const kind = value.kind;
    const rawChoice =
      typeof value.choice === 'string' && value.choice.trim()
        ? value.choice.trim()
        : typeof value.key === 'string' && value.key.trim()
          ? value.key.trim()
          : '';
    const rawReplyText =
      typeof value.replyText === 'string' && value.replyText.trim() ? value.replyText.trim() : '';
    const sessionId = value.sessionId;
    const projectId = value.projectId;
    if ((kind !== 'decision' && kind !== 'confirm') || !rawChoice) {
      return { toast: { type: 'warning', content: '无效的决策按钮' } };
    }
    const replyText = rawReplyText || rawChoice;
    if (!replyText) {
      return { toast: { type: 'warning', content: '决策内容缺失' } };
    }

    const target = this.resolveDecisionTarget(sessionId, projectId);
    if (!target) {
      return { toast: { type: 'error', content: '未找到目标会话，无法执行选择' } };
    }
    this.markCardProcessed(event.messageId);
    const message: IncomingChannelMessage = {
      channel: 'feishu',
      messageId: event.messageId,
      chatId: event.chatId,
      chatType: 'p2p',
      senderId: event.openId,
      text: replyText,
      receivedAt: new Date().toISOString(),
    };
    const title =
      typeof projectId === 'string' && projectId
        ? (this.db.getProject(projectId)?.name || '鹈鹕助理')
        : '鹈鹕助理';
    await this.dispatchToSession(message, target, title, replyText);
    return {
      toast: {
        type: 'success',
        content:
          kind === 'confirm'
            ? `已提交 ${rawChoice}，正在执行…`
            : `已选择 ${rawChoice}，正在执行…`,
      },
    };
  }

  private async handleGoalCardAction(
    event: IMCardActionEvent,
  ): Promise<IMCardActionResult> {
    const value = event.value;
    const goalId = typeof value.goalId === 'string' ? value.goalId.trim() : '';
    const projectId = typeof value.projectId === 'string' ? value.projectId.trim() : '';
    const rawAction = typeof value.action === 'string' ? value.action.trim() : '';
    if (!isGoalCardActionType(rawAction)) {
      return { toast: { type: 'warning', content: '无效的长程任务操作参数' } };
    }
    if (!goalId || !projectId) {
      return { toast: { type: 'warning', content: '无效的长程任务操作参数' } };
    }
    const handler = this.goalActionHandler;
    if (!handler) {
      return { toast: { type: 'warning', content: '长程任务操作暂未接入，请稍后再试' } };
    }
    try {
      const result = await handler({
        goalId,
        projectId,
        action: rawAction,
        operatorOpenId: event.openId,
      });
      const message = typeof result?.message === 'string' ? result.message.trim() : '';
      if (result?.ok) {
        return { toast: { type: 'success', content: message || '长程任务操作已执行' } };
      }
      return { toast: { type: 'error', content: message || '长程任务操作失败' } };
    } catch (err) {
      console.warn('[channel-manager] goal card action failed:', err);
      const message = err instanceof Error ? err.message.trim() : '';
      return { toast: { type: 'error', content: message || '长程任务操作失败，请稍后再试' } };
    }
  }

  private async handleQueueCardAction(
    event: IMCardActionEvent,
    action: string,
  ): Promise<IMCardActionResult> {
    const value = event.value;
    const queueItemId =
      typeof value.queueItemId === 'string' ? value.queueItemId.trim() : '';
    const sessionId = typeof value.sessionId === 'string' ? value.sessionId.trim() : '';
    if (!queueItemId && !event.messageId) {
      return { toast: { type: 'warning', content: '排队信息缺失，无法操作' } };
    }
    const record =
      (queueItemId ? this.queuedRepliesByItemId.get(queueItemId) : undefined) ??
      (event.messageId ? this.queuedRepliesByCardId.get(event.messageId) : undefined);
    if (!record) {
      if (!queueItemId) {
        return { toast: { type: 'warning', content: '排队信息缺失，无法操作' } };
      }
      return { toast: { type: 'info', content: '该消息已开始处理或已取消' } };
    }
    if (sessionId && record.sessionId !== sessionId) {
      return { toast: { type: 'warning', content: '会话不匹配，无法操作该排队消息' } };
    }
    if (action === FEISHU_QUEUE_ACTION_CANCEL) {
      return this.cancelQueuedCardItem(record);
    }
    return this.interruptQueuedCardItem(record);
  }

  private async cancelQueuedCardItem(record: QueuedReply): Promise<IMCardActionResult> {
    if (record.status !== 'queued') {
      return { toast: { type: 'info', content: '该消息已开始处理或已取消' } };
    }
    const { sessionId, queueItemId } = record;
    if (typeof this.orchestrator.getSessionQueue === 'function') {
      const current = this.orchestrator.getSessionQueue(sessionId);
      if (!Array.isArray(current) || !current.some((q) => q.id === queueItemId)) {
        return { toast: { type: 'info', content: '该消息已开始处理或已取消' } };
      }
    }
    if (typeof this.orchestrator.removeQueuedMessage !== 'function') {
      return { toast: { type: 'error', content: '当前会话队列不可用' } };
    }
    let removed = true;
    try {
      const remaining = this.orchestrator.removeQueuedMessage(sessionId, queueItemId);
      if (Array.isArray(remaining)) {
        removed = !remaining.some((q) => q.id === queueItemId);
      }
    } catch (err) {
      console.warn('[channel-manager] failed to cancel queued message:', err);
      return { toast: { type: 'error', content: '取消排队失败，请稍后再试' } };
    }
    if (!removed) {
      return { toast: { type: 'info', content: '该消息已开始处理或已取消' } };
    }
    record.status = 'canceled';
    await this.updateQueuedStatusCard(record, FEISHU_QUEUE_CANCELED_MARKDOWN, {
      buttons: [],
    });
    this.cleanupQueuedRecord(record, 'canceled');
    return { toast: { type: 'success', content: '已取消排队' } };
  }

  private async interruptQueuedCardItem(record: QueuedReply): Promise<IMCardActionResult> {
    if (record.status !== 'queued') {
      return { toast: { type: 'info', content: '该消息已开始处理，无需重复点击' } };
    }
    if (typeof this.orchestrator.steerQueuedMessage !== 'function') {
      return { toast: { type: 'error', content: '当前会话队列不可用' } };
    }
    record.status = 'interrupting';
    let result: { ok: boolean } | undefined;
    try {
      result = await this.orchestrator.steerQueuedMessage(
        record.sessionId,
        record.queueItemId,
      );
    } catch (err) {
      console.warn('[channel-manager] failed to steer queued message:', err);
      if (record.status === 'interrupting') record.status = 'queued';
      return { toast: { type: 'error', content: '插队执行失败，请稍后再试' } };
    }
    if (!result || result.ok !== true) {
      if (record.status === 'interrupting') record.status = 'queued';
      return { toast: { type: 'info', content: '该消息已开始处理或已取消' } };
    }
    if (record.status === 'interrupting') {
      // Orchestrator/fake did not emit a queue-started event; activate directly.
      this.startQueuedTakeover(record, 'interrupt');
    }
    if (record.activationPromise) {
      await record.activationPromise.catch(() => {});
    }
    return { toast: { type: 'success', content: '已插队执行' } };
  }

  private resolveDecisionTarget(sessionId: unknown, projectId: unknown): Session | null {
    if (typeof sessionId === 'string' && sessionId) {
      const session = this.db.getSession(sessionId);
      if (session) return session;
    }
    const project =
      typeof projectId === 'string' && projectId
        ? this.db.getProject(projectId)
        : this.db.getGlobalProject();
    if (!project) return null;
    return this.db.ensureCommanderSession(project);
  }

  private markCardProcessed(messageId: string): void {
    this.processedCardMessages.delete(messageId);
    this.processedCardMessages.set(messageId, true);
    if (this.processedCardMessages.size > 200) {
      const oldest = this.processedCardMessages.keys().next().value;
      if (oldest !== undefined) this.processedCardMessages.delete(oldest);
    }
  }

  private async safeSendText(chatId: string, text: string): Promise<void> {
    const adapter = this.adapter;
    if (!adapter) return;
    try {
      await adapter.sendText(chatId, text);
    } catch (err) {
      console.error('[channel-manager] failed to send text:', err);
    }
  }

  private async safeSendCard(
    chatId: string,
    title: string,
    markdown: string,
    template: string,
  ): Promise<void> {
    const adapter = this.adapter;
    if (!adapter) return;
    try {
      await adapter.sendMarkdownCard(chatId, title, markdown, { template });
    } catch (err) {
      console.warn('[channel-manager] failed to send card:', err);
    }
  }
}
