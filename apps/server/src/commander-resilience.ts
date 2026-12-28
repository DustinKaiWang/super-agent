/**
 * Commander 交接 / 故障转移编排桥接层（Commander Resilience Bridge）。
 *
 * 把两个已合入的核心引擎接到运行时：
 *   - `commander-handover.ts` —— 客观事实骨架、快模型摘要、SQLite 增量缓存、9s 超时降级；
 *   - `commander-failover.ts` —— 错误分级、L1/L2 单轮熔断上限、黏性滞后、副作用追踪。
 *
 * 本模块只做「编排 + 协议适配」，不重复实现任何策略：
 *   ① `createFastModelSummarizer` —— 无工具单轮快模型摘要器，纯 Node 22 `fetch`，
 *      支持 `anthropic` / `openai-chat` / `openai-responses`，透传 `AbortSignal`，
 *      所有报错脱敏（绝不泄露 `apiKey`）；
 *   ② `normalizeCommanderFailoverConfig` —— 配置归一化（默认值 / 夹紧 / 去重保序）；
 *   ③ WS 状态与时间线分割线载荷类型；
 *   ④ `CommanderResilienceManager` —— 按 `sessionId` 维护故障转移控制器、副作用追踪器
 *      与进行中的交接 `AbortController`，负责并发切换防抖与状态广播。
 *
 * 设计约束：除同级的 `commander-handover` / `commander-failover` 之外零额外依赖，
 * 快模型传输与 WS 广播都通过注入回调接入，可完全离线单测。
 */

import {
  buildHandoverPromptPrefix,
  buildObjectiveFactSkeleton,
  generateHandoffBrief,
  type HandoffBrief,
  type HandoverCacheStore,
  type HandoverMessageLike,
  type HandoverSummarize,
  type ObjectiveFactSkeletonInput,
} from './commander-handover.js';
import {
  CommanderFailoverController,
  TurnSideEffectsTracker,
  type FailoverDecision,
  type RecordTurnSideEffectInput,
} from './commander-failover.js';

/* ============================================================
   A. 小工具
   ============================================================ */

function cleanText(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

function clipText(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

function readBool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/* ============================================================
   B. 无工具单轮快模型摘要器
   ============================================================ */

/** 快模型摘要支持的协议（与凭证中心的 `CredentialProtocol` 子集一致）。 */
export type FastModelProtocol = 'anthropic' | 'openai-chat' | 'openai-responses';

/** 摘要输出 token 上限：收敛在 600 左右（足够覆盖 800 字中文摘要）。 */
export const FAST_SUMMARY_DEFAULT_MAX_TOKENS = 600;
const FAST_SUMMARY_MIN_MAX_TOKENS = 64;
const FAST_SUMMARY_MAX_MAX_TOKENS = 4_096;
/** 脱敏后错误文本的最大长度。 */
const FAST_SUMMARY_MAX_ERROR_CHARS = 240;
/** 从非 2xx 响应体里摘取的诊断片段长度。 */
const FAST_SUMMARY_MAX_BODY_EXCERPT = 300;

/** 掩码化密钥（保留少量首尾字符，便于排障时区分是哪把钥匙）。 */
function maskSecret(secret: string): string {
  const s = secret.trim();
  if (!s) return '';
  if (s.length <= 8) return '••••••••';
  const head = s.startsWith('sk-') ? s.slice(0, 3) : s.slice(0, 4);
  return `${head}••••${s.slice(-4)}`;
}

/**
 * 错误文本脱敏：抹掉明文 `apiKey`、常见密钥前缀与 `Bearer` 令牌，单行化并截断。
 *
 * 任何从快模型链路抛出的错误都必须先过这一层，避免密钥经由
 * 日志 / WS 事件 / 时间线泄漏。
 */
export function sanitizeFastModelError(message: string, apiKey: string): string {
  let out = typeof message === 'string' ? message : String(message ?? '');
  const key = (apiKey ?? '').trim();
  if (key.length > 0) out = out.split(key).join(maskSecret(key));
  out = out.replace(/\b(?:sk|rk|pk|ak)-[A-Za-z0-9_-]{8,}\b/g, (match) => maskSecret(match));
  out = out.replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, (_match, scheme: string) => `${scheme} ••••`);
  out = out.replace(/\b(x-api-key|api[-_]?key)\b\s*[:=]\s*\S+/gi, (_match, field: string) => `${field}: ••••`);
  out = out.replace(/\s+/g, ' ').trim();
  return out.length > FAST_SUMMARY_MAX_ERROR_CHARS
    ? `${out.slice(0, FAST_SUMMARY_MAX_ERROR_CHARS - 1)}…`
    : out;
}

export interface FastModelSummarizerDeps {
  /** 协议：`anthropic` → `/v1/messages`；`openai-chat` → `/v1/chat/completions`；`openai-responses` → `/v1/responses`。 */
  protocol: FastModelProtocol;
  /** 端点基地址（可带或不带 `/v1`；带版本段时不再重复追加）。 */
  baseUrl: string;
  /** API Key（**绝不**出现在任何错误文本里）。 */
  apiKey: string;
  /** 模型 ID。 */
  model: string;
  /** 输出 token 上限，默认 600，夹紧到 64–4096。 */
  maxTokens?: number;
  /** 采样温度；缺省不发送该字段（部分新模型拒绝 `temperature`）。 */
  temperature?: number;
  /** 追加请求头（对象或 `Key: Value` 多行文本）。 */
  customHeaders?: Record<string, string> | string;
  /** 注入 fetch 实现（离线单测用）。 */
  fetchImpl?: typeof fetch;
}

/** 端点基地址归一化：去尾斜杠。 */
function normalizeBase(baseUrl: string): string {
  return (baseUrl ?? '').trim().replace(/\/+$/g, '');
}

function hasExplicitUrlPath(base: string): boolean {
  try {
    return new URL(base).pathname.replace(/\/+$/, '') !== '';
  } catch {
    return false;
  }
}

/**
 * 拼接具体端点：
 * - Anthropic 基地址不带 `/v1`，缺省追加一次 `/v1`（已带版本段不重复）。
 * - OpenAI 仅在裸域名/根路径时追加 `/v1`；显式路径（`/v1`、`/api/paas/v4`、
 *   `/v1beta/openai` 等）原样保留，避免画蛇添足。
 */
function buildEndpointUrl(protocol: FastModelProtocol, baseUrl: string): string {
  const base = normalizeBase(baseUrl);
  const prefix =
    protocol === 'anthropic'
      ? /\/v\d+$/i.test(base)
        ? base
        : `${base}/v1`
      : hasExplicitUrlPath(base)
        ? base
        : `${base}/v1`;
  switch (protocol) {
    case 'anthropic':
      return `${prefix}/messages`;
    case 'openai-chat':
      return `${prefix}/chat/completions`;
    case 'openai-responses':
      return `${prefix}/responses`;
    default:
      return `${prefix}/chat/completions`;
  }
}

function parseCustomHeaders(input: Record<string, string> | string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!input) return out;
  if (typeof input === 'string') {
    for (const line of input.split(/\r?\n/)) {
      const index = line.indexOf(':');
      if (index <= 0) continue;
      const key = line.slice(0, index).trim();
      const value = line.slice(index + 1).trim();
      if (key && value) out[key] = value;
    }
    return out;
  }
  if (typeof input === 'object') {
    for (const [rawKey, rawValue] of Object.entries(input)) {
      const key = rawKey.trim();
      const value = typeof rawValue === 'string' ? rawValue.trim() : '';
      if (key && value) out[key] = value;
    }
  }
  return out;
}

function buildRequestHeaders(
  protocol: FastModelProtocol,
  apiKey: string,
  custom: Record<string, string>,
): Record<string, string> {
  const base: Record<string, string> =
    protocol === 'anthropic'
      ? {
          accept: 'application/json',
          'content-type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        }
      : {
          accept: 'application/json',
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`,
        };
  return { ...base, ...custom };
}

/**
 * 构造请求体：**不携带任何 tool 定义**（`tools` / `tool_choice` 永不出现），
 * 保证快模型只能做纯文本摘要，无副作用。
 */
function buildRequestBody(
  protocol: FastModelProtocol,
  model: string,
  prompt: string,
  maxTokens: number,
  temperature: number | undefined,
): Record<string, unknown> {
  const text = (prompt ?? '').trim();
  if (!text) throw new Error('摘要 prompt 为空');
  const temp = typeof temperature === 'number' && Number.isFinite(temperature) ? { temperature } : {};

  if (protocol === 'anthropic') {
    return {
      model,
      max_tokens: maxTokens,
      stream: false,
      ...temp,
      messages: [{ role: 'user', content: text }],
    };
  }
  if (protocol === 'openai-chat') {
    return {
      model,
      max_tokens: maxTokens,
      stream: false,
      ...temp,
      messages: [{ role: 'user', content: text }],
    };
  }
  return {
    model,
    max_output_tokens: maxTokens,
    stream: false,
    ...temp,
    input: text,
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
}

/** 从三种协议的响应体里抽取纯文本（拿不到就返回空串，由上层降级）。 */
function extractFastModelText(protocol: FastModelProtocol, json: unknown): string {
  const root = asRecord(json);
  if (!root) return '';

  if (protocol === 'anthropic') {
    if (Array.isArray(root.content)) {
      const parts: string[] = [];
      for (const block of root.content) {
        const record = asRecord(block);
        if (!record) continue;
        if (record.type !== undefined && record.type !== 'text') continue;
        if (typeof record.text === 'string') parts.push(record.text);
      }
      if (parts.length > 0) return parts.join('');
    }
    return typeof root.completion === 'string' ? root.completion : '';
  }

  if (protocol === 'openai-chat') {
    const choices = Array.isArray(root.choices) ? root.choices : [];
    const first = asRecord(choices[0]);
    const message = asRecord(first?.message);
    const content = message?.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      const parts: string[] = [];
      for (const part of content) {
        const record = asRecord(part);
        if (record && typeof record.text === 'string') parts.push(record.text);
      }
      return parts.join('');
    }
    return typeof first?.text === 'string' ? (first.text as string) : '';
  }

  // openai-responses
  if (typeof root.output_text === 'string') return root.output_text;
  const output = Array.isArray(root.output) ? root.output : [];
  const parts: string[] = [];
  for (const item of output) {
    const record = asRecord(item);
    const content = Array.isArray(record?.content) ? (record?.content as unknown[]) : [];
    for (const block of content) {
      const blockRecord = asRecord(block);
      if (blockRecord && typeof blockRecord.text === 'string') parts.push(blockRecord.text);
    }
  }
  return parts.join('');
}

async function readBodyExcerpt(response: Response): Promise<string> {
  try {
    if (typeof response.text !== 'function') return '';
    const raw = await response.text();
    return cleanText(raw).slice(0, FAST_SUMMARY_MAX_BODY_EXCERPT);
  } catch {
    return '';
  }
}

/**
 * 创建「无工具单轮快模型摘要器」，返回可直接喂给
 * `generateHandoffBrief({ summarize })` 的回调。
 *
 * 约定：
 * - 单轮、无 `tools` / `tool_choice`、`max_tokens` 收敛在 600；
 * - 完整透传调用方传入的 `AbortSignal`（9s 硬超时由 `generateHandoffBrief` 负责）；
 * - 任何失败都抛出**脱敏后**的错误（明文 `apiKey` 绝不出现），由上层降级为确定性节选；
 * - 模型返回空文本时返回空串（上层据此记为 `empty_summary` 降级），不抛错。
 */
export function createFastModelSummarizer(deps: FastModelSummarizerDeps): HandoverSummarize {
  const protocol = deps?.protocol;
  const apiKey = (deps?.apiKey ?? '').trim();
  const model = (deps?.model ?? '').trim();
  const baseUrl = (deps?.baseUrl ?? '').trim();
  const fetchImpl = deps?.fetchImpl ?? globalThis.fetch;
  const maxTokens = clampInt(
    deps?.maxTokens,
    FAST_SUMMARY_DEFAULT_MAX_TOKENS,
    FAST_SUMMARY_MIN_MAX_TOKENS,
    FAST_SUMMARY_MAX_MAX_TOKENS,
  );
  const temperature = deps?.temperature;
  const customHeaders = parseCustomHeaders(deps?.customHeaders);

  return async (prompt: string, signal: AbortSignal): Promise<string> => {
    try {
      if (
        protocol !== 'anthropic' &&
        protocol !== 'openai-chat' &&
        protocol !== 'openai-responses'
      ) {
        throw new Error(`不支持的协议：${String(protocol ?? '')}`);
      }
      if (!baseUrl) throw new Error('未配置 Base URL');
      if (!apiKey) throw new Error('未配置 API Key');
      if (!model) throw new Error('未配置模型 ID');
      if (typeof fetchImpl !== 'function') throw new Error('当前运行时缺少 fetch 实现');
      if (signal?.aborted) throw new Error('摘要请求在发起前已被中止');

      const url = buildEndpointUrl(protocol, baseUrl);
      const body = buildRequestBody(protocol, model, prompt, maxTokens, temperature);
      const headers = buildRequestHeaders(protocol, apiKey, customHeaders);

      const response = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal,
      });

      if (!response?.ok) {
        const excerpt = await readBodyExcerpt(response);
        throw new Error(`HTTP ${response?.status ?? 0}${excerpt ? `: ${excerpt}` : ''}`);
      }

      let json: unknown;
      try {
        json = typeof response.json === 'function' ? await response.json() : null;
      } catch {
        throw new Error('响应不是合法 JSON');
      }
      return extractFastModelText(protocol, json).trim();
    } catch (error) {
      const name = error instanceof Error ? error.name : 'Error';
      const raw = error instanceof Error ? error.message : String(error ?? '');
      const safe = sanitizeFastModelError(raw || '未知错误', apiKey);
      // 注意：不挂 `cause`，避免原始错误（可能含密钥）经由 cause 链再次泄漏。
      throw new Error(`fast-model 摘要失败（${String(protocol ?? 'unknown')}）：${name}: ${safe}`);
    }
  };
}

/* ============================================================
   C. 配置归一化
   ============================================================ */

/** 交接摘要默认硬超时（毫秒）。 */
export const COMMANDER_HANDOVER_DEFAULT_TIMEOUT_MS = 9_000;
/** 交接摘要超时下限（毫秒）。 */
export const COMMANDER_HANDOVER_MIN_TIMEOUT_MS = 2_000;
/** 交接摘要超时上限（毫秒）。 */
export const COMMANDER_HANDOVER_MAX_TIMEOUT_MS = 30_000;

/** L2 转移链上的单个候选。 */
export interface CommanderFailoverChainEntry {
  harnessId: string;
  modelId?: string;
  nodeId?: string;
  credentialId?: string | null;
}

/** 归一化后的 Commander 故障转移 / 自动交接配置。 */
export interface CommanderFailoverConfig {
  /**
   * 是否启用两级故障转移。默认 `false`：备用引擎 / 备选路由的自动切流在运行态
   * 已屏蔽，配置层默认关闭可防止老库里的 `fallbackChain` 静默生效；显式 `true`
   * 仍被保留（DB 字段与 API 向后兼容），但 L2 切引擎另有运行态硬门控。
   */
  enabled: boolean;
  /** 引擎切换时是否自动生成交接材料。默认 `true`。 */
  autoHandoverOnSwitch: boolean;
  /** 交接摘要硬超时（毫秒），默认 9000，夹紧 2000–30000。 */
  handoverTimeoutMs: number;
  /** L2 转移链（已按 harnessId 去重，保留首次出现的顺序）。 */
  chain: CommanderFailoverChainEntry[];
  /** 快模型摘要使用的凭据 ID（未配置为 `null`）。 */
  summarizerCredentialId: string | null;
  /** 快模型摘要使用的模型 ID（未配置为 `null`）。 */
  summarizerModelId: string | null;
}

function normalizeChain(raw: unknown): CommanderFailoverChainEntry[] {
  const list = Array.isArray(raw) ? raw : [];
  const seen = new Set<string>();
  const out: CommanderFailoverChainEntry[] = [];
  for (const item of list) {
    const record = asRecord(item);
    if (!record) continue;
    const harnessId = cleanText(record.harnessId);
    if (!harnessId || seen.has(harnessId)) continue;
    seen.add(harnessId);
    const entry: CommanderFailoverChainEntry = { harnessId };
    const modelId = cleanText(record.modelId);
    if (modelId) entry.modelId = modelId;
    const nodeId = cleanText(record.nodeId);
    if (nodeId) entry.nodeId = nodeId;
    const credentialId = cleanText(record.credentialId);
    if (credentialId) entry.credentialId = credentialId;
    out.push(entry);
  }
  return out;
}

/**
 * 配置归一化：宽进严出，任何脏输入都退化为安全默认值。
 *
 * - `enabled` / `autoHandoverOnSwitch`：仅接受布尔值；`enabled` 缺省 `false`
 *   （运行态已屏蔽自动切流），`autoHandoverOnSwitch` 缺省 `true`；
 * - `handoverTimeoutMs`：非数字回退 9000，夹紧到 2000–30000；
 * - `chain`：丢弃非法条目、按 `harnessId` 去重并保留首次出现的顺序；
 * - `summarizerCredentialId` / `summarizerModelId`：空串归一化为 `null`。
 */
export function normalizeCommanderFailoverConfig(raw: unknown): CommanderFailoverConfig {
  const record = asRecord(raw) ?? {};
  return {
    enabled: readBool(record.enabled, false),
    autoHandoverOnSwitch: readBool(record.autoHandoverOnSwitch, true),
    handoverTimeoutMs: clampInt(
      record.handoverTimeoutMs,
      COMMANDER_HANDOVER_DEFAULT_TIMEOUT_MS,
      COMMANDER_HANDOVER_MIN_TIMEOUT_MS,
      COMMANDER_HANDOVER_MAX_TIMEOUT_MS,
    ),
    chain: normalizeChain(record.fallbackChain !== undefined ? record.fallbackChain : record.chain),
    summarizerCredentialId: cleanText(record.summarizerCredentialId) || null,
    summarizerModelId: cleanText(record.summarizerModelId) || null,
  };
}

/* ============================================================
   D. WS 状态与时间线载荷类型
   ============================================================ */

/** 触发交接的原因：用户手动切换引擎 / 故障转移（L2）。 */
export type CommanderHandoverReason = 'manual_switch' | 'failover';

/** 交接生命周期状态；`idle` 表示该 session 当前没有任何进行中的交接。 */
export type CommanderHandoverState = 'running' | 'completed' | 'failed' | 'idle';

/** 交接状态事件（WS 推送，驱动前端进度条 / 提示）。 */
export interface CommanderHandoverStatusEvent {
  sessionId: string;
  projectId: string;
  state: CommanderHandoverState;
  fromHarnessId: string;
  toHarnessId: string;
  reason: CommanderHandoverReason;
  /** 本次交接开始时间（ISO）。 */
  startedAt: string;
  /** 仅在 `completed` / `failed` 时存在（毫秒）。 */
  durationMs?: number;
  /** 是否走了确定性降级（骨架 + 对话节选）。 */
  usedFallback?: boolean;
  /** 仅在 `failed` 时存在（已脱敏、单行截断）。 */
  error?: string;
}

/** 会话时间线上的交接分割线载荷。 */
export interface CommanderHandoverDividerPayload {
  kind: 'commander_handover';
  fromHarnessName: string;
  toHarnessName: string;
  reason: CommanderHandoverReason;
  usedFallback: boolean;
  /** 注入新引擎首轮上下文的完整 Markdown 指令块。 */
  briefMarkdown: string;
  /** 创建时间（ISO）。 */
  createdAt: string;
}

/** 故障转移 / 黏性状态广播事件。 */
export interface CommanderFailoverStatusEvent {
  sessionId: string;
  projectId: string;
  /** 当前是否处于黏性（已 L2 切到备选引擎且未显式回切）。 */
  stickyActive: boolean;
  primaryHarnessId?: string;
  activeHarnessId?: string;
  /** 主引擎已被标记恢复（仅提示，仍需用户显式回切）。 */
  primaryRecovered: boolean;
  lastFailoverReason?: string;
  updatedAt: string;
}

/* ============================================================
   E. 运行时协调器
   ============================================================ */

/** 同一 session 的上一次交接被新的切换取代。 */
export class CommanderHandoverAbortedError extends Error {
  readonly superseded: boolean;
  constructor(message = '交接已被新的切换取消', superseded = true) {
    super(message);
    this.name = 'CommanderHandoverAbortedError';
    this.superseded = superseded;
  }
}

export interface RegisterSessionInput {
  sessionId: string;
  projectId?: string;
  /** 直接注入故障转移控制器（缺省时由 `createFailoverController` 工厂惰性创建）。 */
  controller?: CommanderFailoverController | null;
}

export interface CommanderResilienceManagerDeps {
  /** 归一化后的配置；缺省使用 `normalizeCommanderFailoverConfig(undefined)`。 */
  config?: CommanderFailoverConfig;
  /** 交接摘要增量缓存（SQLite）；缺省时每次调用都重新生成。 */
  handoverCache?: HandoverCacheStore | null;
  /** handover 状态事件回调（`onEvent`），同时也可通过 `setEventSink` 后置注入。 */
  onEvent?: (event: CommanderHandoverStatusEvent) => void;
  /** 故障转移 / 黏性状态广播回调。 */
  onFailoverStatus?: (event: CommanderFailoverStatusEvent) => void;
  /** 故障转移控制器工厂（按 session 惰性创建一次）。 */
  createFailoverController?: (sessionId: string) => CommanderFailoverController | null;
  /** 毫秒时钟（耗时统计）。 */
  now?: () => number;
  /** ISO 时钟（事件时间戳 / 副作用时间戳）。 */
  isoNow?: () => string;
}

export interface PrepareHandoverParams {
  sessionId: string;
  /** 项目 ID（写入状态事件；缺省沿用该 session 已登记的值）。 */
  projectId?: string;
  reason: CommanderHandoverReason;
  fromHarnessId: string;
  toHarnessId: string;
  /** 展示名，写入时间线分割线；缺省回退为 harnessId。 */
  fromHarnessName?: string;
  toHarnessName?: string;
  /** 客观事实骨架输入（`turnSideEffects` 由本类自动注入，无需传）。 */
  facts: Omit<ObjectiveFactSkeletonInput, 'turnSideEffects'>;
  recentMessages?: readonly HandoverMessageLike[];
  /** 最新消息 ID：未推进时复用 SQLite 增量缓存。 */
  latestMessageId?: string | null;
  summarize?: HandoverSummarize;
  /** 覆盖配置里的 `handoverTimeoutMs`。 */
  timeoutMs?: number;
  maxSummaryChars?: number;
}

export interface PreparedHandover {
  /** 注入新引擎首轮的完整 Markdown（摘要 + 客观事实骨架 + 交接纪律）。 */
  briefMarkdown: string;
  /** 是否走了确定性降级（不含缓存命中的复用）。 */
  usedFallback: boolean;
  durationMs: number;
  dividerPayload: CommanderHandoverDividerPayload;
  /** 原始交接简报（供上层读取 `mode` / `fallbackReason` / `truncated` 等）。 */
  brief: HandoffBrief;
  /** 是否命中 SQLite 增量缓存（未触发快模型调用）。 */
  cached: boolean;
}

export interface HandleTurnErrorInput {
  error: unknown;
  hasEmittedPartialOutput?: boolean;
  /**
   * 运行态硬门控：`false` 时即使控制器判定 L2 `switch_harness` 也不生效 ——
   * 立即清除刚写入的黏性状态、不广播、返回 `null`（错误原样暴露给用户）。
   * 缺省 `true`，纯策略控制器 / 编排层单测行为不变。
   */
  allowHarnessSwitch?: boolean;
}

interface SessionResilienceState {
  sessionId: string;
  projectId: string;
  controller: CommanderFailoverController | null;
  controllerResolved: boolean;
  sideEffects: TurnSideEffectsTracker;
  inFlightHandover: AbortController | null;
  lastFailoverReason: string | null;
  lastHandover: { fromHarnessId: string; toHarnessId: string; reason: CommanderHandoverReason } | null;
}

/**
 * Commander 交接 / 故障转移运行时协调器。
 *
 * 每个 `sessionId` 各自持有：故障转移控制器、单轮副作用追踪器、进行中的交接
 * `AbortController`。核心保证：
 * - **并发切换防抖**：同一 session 再次进入 `prepareHandover` 时，上一次未完成的
 *   交接会被 `abort()`，并以 `CommanderHandoverAbortedError` 被拒绝（状态事件记为
 *   `failed`），调用方不会拿到过期简报；
 * - **副作用防重**：交接材料自动带上该 session 的 `TurnSideEffectsTracker` 区块；
 * - **零崩溃**：快模型不可用 / 超时 / 报错一律降级为确定性节选，`prepareHandover` 仍
 *   返回可用材料（只有「未知异常」与「被取代」才会抛出）。
 */
export class CommanderResilienceManager {
  private config: CommanderFailoverConfig;
  private readonly cache: HandoverCacheStore | null;
  private readonly createController: ((sessionId: string) => CommanderFailoverController | null) | null;
  private readonly clock: () => number;
  private readonly isoClock: () => string;
  private readonly sessions = new Map<string, SessionResilienceState>();
  private eventSink: ((event: CommanderHandoverStatusEvent) => void) | null;
  private failoverSink: ((event: CommanderFailoverStatusEvent) => void) | null;

  constructor(deps: CommanderResilienceManagerDeps = {}) {
    this.config = deps.config ?? normalizeCommanderFailoverConfig(undefined);
    this.cache = deps.handoverCache ?? null;
    this.createController = deps.createFailoverController ?? null;
    this.clock = deps.now ?? (() => Date.now());
    this.isoClock = deps.isoNow ?? (() => new Date().toISOString());
    this.eventSink = deps.onEvent ?? null;
    this.failoverSink = deps.onFailoverStatus ?? null;
  }

  /* ---------- 事件注入 ---------- */

  /** 后置注入 / 替换 handover 状态事件回调（例如 WS 广播在 server 启动后才就绪）。 */
  setEventSink(sink: ((event: CommanderHandoverStatusEvent) => void) | null): void {
    this.eventSink = sink;
  }

  /** 后置注入 / 替换故障转移状态广播回调。 */
  setFailoverSink(sink: ((event: CommanderFailoverStatusEvent) => void) | null): void {
    this.failoverSink = sink;
  }

  /** 热更新归一化后的配置（保留现有 session 的黏性状态与单轮计数）。 */
  updateConfig(config: CommanderFailoverConfig): void {
    this.config = normalizeCommanderFailoverConfig(config);
  }

  /**
   * 按最新配置重建各 session 的故障转移控制器。处于黏性状态的 session
   * 保留原控制器以维持护栏 ②，其余会话下次故障转移即使用新转移链。
   */
  resetControllers(
    createController: (sessionId: string) => CommanderFailoverController | null,
  ): void {
    for (const [sessionId, state] of this.sessions) {
      if (state.controller?.sticky) continue;
      state.controller = createController(sessionId);
      state.controllerResolved = true;
    }
  }

  get configSnapshot(): CommanderFailoverConfig {
    return {
      ...this.config,
      chain: this.config.chain.map((entry) => ({ ...entry })),
    };
  }

  /* ---------- session 生命周期 ---------- */

  /** 登记一个 session（可选直接注入故障转移控制器与项目 ID）。 */
  registerSession(input: RegisterSessionInput): void {
    const sessionId = cleanText(input?.sessionId);
    if (!sessionId) throw new Error('registerSession requires a non-empty sessionId');
    const state = this.ensureSession(sessionId, input.projectId);
    if (input.controller !== undefined) {
      state.controller = input.controller;
      state.controllerResolved = true;
    }
  }

  /** 该 session 是否登记过。 */
  hasSession(sessionId: string): boolean {
    return this.sessions.has(cleanText(sessionId));
  }

  /** 该 session 当前是否有进行中的交接。 */
  hasActiveHandover(sessionId: string): boolean {
    const pending = this.sessions.get(cleanText(sessionId))?.inFlightHandover;
    return Boolean(pending && !pending.signal.aborted);
  }

  /** 取得（必要时惰性创建）该 session 的故障转移控制器。 */
  getController(sessionId: string): CommanderFailoverController | null {
    const state = this.sessions.get(cleanText(sessionId));
    return state ? state.controller : null;
  }

  /**
   * 释放 session：中止进行中的交接、丢弃全部状态，并广播一次 `idle` 状态事件
   * （表示该会话已无任何进行中的交接）。
   */
  releaseSession(sessionId: string): void {
    const id = cleanText(sessionId);
    const state = this.sessions.get(id);
    if (!state) return;
    const pending = state.inFlightHandover;
    if (pending && !pending.signal.aborted) {
      pending.abort(new CommanderHandoverAbortedError('会话已释放，交接被取消'));
    }
    this.sessions.delete(id);
    const last = state.lastHandover;
    this.emitHandover({
      sessionId: id,
      projectId: state.projectId,
      state: 'idle',
      fromHarnessId: last?.fromHarnessId ?? '',
      toHarnessId: last?.toHarnessId ?? '',
      reason: last?.reason ?? 'manual_switch',
      startedAt: this.isoClock(),
    });
  }

  /** 主动取消进行中的交接（返回是否真的取消了）。 */
  abortHandover(sessionId: string): boolean {
    const pending = this.sessions.get(cleanText(sessionId))?.inFlightHandover;
    if (!pending || pending.signal.aborted) return false;
    pending.abort(new CommanderHandoverAbortedError('交接被主动取消'));
    return true;
  }

  /* ---------- 单轮副作用与故障转移 ---------- */

  /** 新一轮用户消息开始：清空单轮副作用并复位单轮熔断计数（保留黏性状态）。 */
  beginTurn(sessionId: string): void {
    const state = this.sessions.get(cleanText(sessionId));
    if (!state) return;
    state.sideEffects.clear();
    state.controller?.resetTurn();
  }

  /**
   * 记录一次已成功执行的带副作用工具调用。
   *
   * 仅 `SIDE_EFFECT_TOOL_NAMES` 内的工具会被记录（与 `TurnSideEffectsTracker`
   * 的护栏一致）；返回是否真的记录。
   */
  recordSideEffect(sessionId: string, effect: RecordTurnSideEffectInput): boolean {
    const id = cleanText(sessionId);
    if (!id) return false;
    return this.ensureSession(id).sideEffects.recordIfSideEffect(effect);
  }

  /** 清空该 session 本轮已记录的全部副作用。 */
  clearTurnSideEffects(sessionId: string): void {
    this.sessions.get(cleanText(sessionId))?.sideEffects.clear();
  }

  /** 当前已记录的副作用快照（供上层排查 / 单测）。 */
  listSideEffects(sessionId: string) {
    return this.sessions.get(cleanText(sessionId))?.sideEffects.list() ?? [];
  }

  /**
   * 处理一次引擎失败：交给 `CommanderFailoverController#decide()` 决策，
   * 并在发生真实切换（L1/L2）后广播 `CommanderFailoverStatusEvent`。
   *
   * 返回 `null` 表示该 session 没有故障转移控制器，或配置里 `enabled === false`
   * （此时不做任何切换，错误应原样暴露给用户）。
   */
  handleTurnError(sessionId: string, input: HandleTurnErrorInput): FailoverDecision | null {
    const id = cleanText(sessionId);
    const state = this.sessions.get(id);
    if (!state) return null;
    if (!this.config.enabled) return null;
    const controller = state.controller;
    if (!controller) return null;

    const decision = controller.decide({
      error: input?.error,
      hasEmittedPartialOutput: input?.hasEmittedPartialOutput,
      sideEffects: state.sideEffects,
    });

    if (decision.action === 'switch_harness' && input?.allowHarnessSwitch === false) {
      // 备用引擎自动接管已被屏蔽：撤销控制器刚写入的黏性状态，保持主引擎绑定。
      controller.clearSticky();
      return null;
    }

    // 未发生切换（abort：用户中止 / 校验错 / 熔断上限）不广播，避免噪声。
    if (decision.action !== 'abort') {
      state.lastFailoverReason = decision.reason;
      this.broadcastFailover(state);
    }
    return decision;
  }

  /** `handleTurnError` 的决策是否应自动触发交接（含配置开关判断）。 */
  shouldAutoHandover(decision: FailoverDecision | null): boolean {
    if (!decision) return false;
    if (!this.config.enabled || !this.config.autoHandoverOnSwitch) return false;
    return decision.requiresHandover || decision.action === 'switch_harness';
  }

  /** 当前黏性 / 故障转移状态（不广播）。 */
  getStickyStatus(sessionId: string): CommanderFailoverStatusEvent {
    const id = cleanText(sessionId);
    const state = this.sessions.get(id);
    if (!state) {
      return {
        sessionId: id,
        projectId: '',
        stickyActive: false,
        primaryRecovered: false,
        updatedAt: this.isoClock(),
      };
    }
    return this.buildFailoverStatus(state);
  }

  /**
   * 标记主引擎已恢复：只置位恢复提示（黏性护栏 ②，绝不自动切回），并广播状态。
   * 返回 `null` 表示当前不在黏性状态（无需提示）。
   */
  markPrimaryRecovered(sessionId: string): CommanderFailoverStatusEvent | null {
    const state = this.sessions.get(cleanText(sessionId));
    const controller = state?.controller;
    if (!state || !controller) return null;
    const sticky = controller.markPrimaryHealthy();
    if (!sticky) return null;
    return this.broadcastFailover(state);
  }

  /** 用户显式确认回切主引擎：清除黏性并广播状态。 */
  clearSticky(sessionId: string): CommanderFailoverStatusEvent | null {
    const state = this.sessions.get(cleanText(sessionId));
    const controller = state?.controller;
    if (!state || !controller) return null;
    controller.clearSticky();
    state.lastFailoverReason = null;
    return this.broadcastFailover(state);
  }

  /* ---------- 交接编排 ---------- */

  /**
   * 生成交接材料。
   *
   * 流程：`buildObjectiveFactSkeleton`（自动注入该 session 的副作用防重区块）
   * → `generateHandoffBrief`（快模型 9s 硬超时 + 确定性降级；配了 SQLite 缓存时
   * 先读新鲜缓存复用，仅 LLM 结果回写缓存）→ 事件 `running` → `completed` / `failed`。
   *
   * 并发防抖：同一 session 的上一次未完成交接会被 `abort()`，并以
   * `CommanderHandoverAbortedError` 拒绝；新的一次照常完成。
   */
  async prepareHandover(params: PrepareHandoverParams): Promise<PreparedHandover> {
    const sessionId = cleanText(params?.sessionId);
    if (!sessionId) throw new Error('prepareHandover requires a non-empty sessionId');

    const state = this.ensureSession(sessionId, params.projectId);
    const reason: CommanderHandoverReason = params.reason === 'failover' ? 'failover' : 'manual_switch';
    const fromHarnessId = cleanText(params.fromHarnessId);
    const toHarnessId = cleanText(params.toHarnessId);
    const fromHarnessName = cleanText(params.fromHarnessName) || fromHarnessId || '（未知引擎）';
    const toHarnessName = cleanText(params.toHarnessName) || toHarnessId || '（未知引擎）';

    // —— 并发切换防抖：中止上一次未完成的交接 ——
    const previous = state.inFlightHandover;
    if (previous && !previous.signal.aborted) {
      previous.abort(new CommanderHandoverAbortedError('被同一 session 的新一次引擎切换取代'));
    }

    const controller = new AbortController();
    state.inFlightHandover = controller;
    state.lastHandover = { fromHarnessId, toHarnessId, reason };

    const startedAtMs = this.clock();
    const startedAt = this.isoClock();
    const durationMs = (): number => Math.max(0, Math.round(this.clock() - startedAtMs));

    this.emitHandover({
      sessionId,
      projectId: state.projectId,
      state: 'running',
      fromHarnessId,
      toHarnessId,
      reason,
      startedAt,
    });

    try {
      // 副作用区块在此刻快照，保证交接材料与「本轮已落地操作」一致。
      const sideEffects = state.sideEffects.toFactSkeletonEffects();
      const facts: ObjectiveFactSkeletonInput = { ...params.facts, turnSideEffects: sideEffects };
      const skeleton = buildObjectiveFactSkeleton(facts);
      const timeoutMs = params.timeoutMs ?? this.config.handoverTimeoutMs;
      const summarize = params.summarize
        ? this.guardSummarize(params.summarize, controller.signal)
        : undefined;

      const generate = (): Promise<HandoffBrief> =>
        generateHandoffBrief({
          facts,
          recentMessages: params.recentMessages,
          summarize,
          timeoutMs,
          maxSummaryChars: params.maxSummaryChars,
        });

      let brief: HandoffBrief;
      let cached = false;
      // 缓存走「读新鲜 → 复用；否则重算 → 仅 LLM 结果回写」：
      // 降级（超时 / 报错 / 空输出）与被取代的中止结果绝不写回，避免写坏缓存。
      const store = this.cache;
      const latestMessageId = params.latestMessageId ?? null;
      const freshEntry =
        store && store.isCacheFresh(sessionId, latestMessageId) ? store.getCache(sessionId) : null;
      if (freshEntry) {
        cached = true;
        brief = {
          mode: 'fallback',
          summary: freshEntry.summary,
          // 命中缓存只回放摘要，客观事实骨架用本次最新的重新补全。
          objectiveFacts: skeleton,
          fallbackReason: 'cache_hit',
          durationMs: 0,
          truncated: false,
          messageCount: 0,
        };
      } else {
        brief = await generate();
        if (store && brief.mode === 'llm' && !controller.signal.aborted) {
          store.saveCache({
            sessionId,
            summary: brief.summary,
            lastMessageId: latestMessageId,
            sourceHarnessId: fromHarnessId || null,
          });
        }
      }

      // 被新一次切换取代：绝不回传过期简报。
      if (controller.signal.aborted) {
        throw new CommanderHandoverAbortedError('交接在生成过程中被新的切换取代');
      }

      const elapsed = durationMs();
      const usedFallback = brief.mode !== 'llm' && brief.fallbackReason !== 'cache_hit';
      const briefMarkdown = buildHandoverPromptPrefix(brief);

      this.emitHandover({
        sessionId,
        projectId: state.projectId,
        state: 'completed',
        fromHarnessId,
        toHarnessId,
        reason,
        startedAt,
        durationMs: elapsed,
        usedFallback,
      });

      const dividerPayload: CommanderHandoverDividerPayload = {
        kind: 'commander_handover',
        fromHarnessName,
        toHarnessName,
        reason,
        usedFallback,
        briefMarkdown,
        createdAt: startedAt,
      };

      return { briefMarkdown, usedFallback, durationMs: elapsed, dividerPayload, brief, cached };
    } catch (error) {
      const message =
        clipText(cleanText(error instanceof Error ? error.message : String(error ?? '')), 200) ||
        'unknown_error';
      // 会话已释放（releaseSession）时不再补发 failed：idle 已经广播过，补发纯属噪声。
      if (this.sessions.get(sessionId) !== state) throw error;
      this.emitHandover({
        sessionId,
        projectId: state.projectId,
        state: 'failed',
        fromHarnessId,
        toHarnessId,
        reason,
        startedAt,
        durationMs: durationMs(),
        error: message,
      });
      throw error;
    } finally {
      if (state.inFlightHandover === controller) state.inFlightHandover = null;
    }
  }

  /* ---------- 内部实现 ---------- */

  private ensureSession(sessionId: string, projectId?: string): SessionResilienceState {
    let state = this.sessions.get(sessionId);
    if (!state) {
      state = {
        sessionId,
        projectId: cleanText(projectId),
        controller: null,
        controllerResolved: false,
        sideEffects: new TurnSideEffectsTracker(() => this.isoClock()),
        inFlightHandover: null,
        lastFailoverReason: null,
        lastHandover: null,
      };
      this.sessions.set(sessionId, state);
    } else if (!state.projectId) {
      const next = cleanText(projectId);
      if (next) state.projectId = next;
    }

    if (!state.controllerResolved) {
      state.controllerResolved = true;
      if (this.createController) {
        try {
          state.controller = this.createController(sessionId);
        } catch {
          state.controller = null;
        }
      }
    }
    return state;
  }

  /**
   * 让外部 `summarize` 也能感知 session 级中止：一旦 signal 触发，立即以
   * `CommanderHandoverAbortedError` 拒绝（`generateHandoffBrief` 会把它降级，
   * 因此 `prepareHandover` 还会在 await 之后复查 `signal.aborted`）。
   */
  private guardSummarize(summarize: HandoverSummarize, signal: AbortSignal): HandoverSummarize {
    return (prompt: string, innerSignal: AbortSignal): Promise<string> => {
      if (signal.aborted) {
        return Promise.reject(new CommanderHandoverAbortedError('交接在摘要开始前被取代'));
      }
      return new Promise<string>((resolve, reject) => {
        let settled = false;
        const onAbort = (): void => {
          if (settled) return;
          settled = true;
          reject(new CommanderHandoverAbortedError('交接在摘要进行中被取代'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        void Promise.resolve()
          .then(() => summarize(prompt, innerSignal))
          .then(
            (value) => {
              signal.removeEventListener('abort', onAbort);
              if (settled) return;
              settled = true;
              resolve(value);
            },
            (error: unknown) => {
              signal.removeEventListener('abort', onAbort);
              if (settled) return;
              settled = true;
              reject(error);
            },
          );
      });
    };
  }

  private buildFailoverStatus(state: SessionResilienceState): CommanderFailoverStatusEvent {
    const controller = state.controller;
    const sticky = controller?.sticky ?? null;
    const event: CommanderFailoverStatusEvent = {
      sessionId: state.sessionId,
      projectId: state.projectId,
      stickyActive: Boolean(sticky),
      primaryRecovered: sticky?.primaryRecovered ?? false,
      updatedAt: this.isoClock(),
    };
    const primary = controller?.primary;
    if (primary) event.primaryHarnessId = primary;
    const active = controller?.activeHarness;
    if (active) event.activeHarnessId = active;
    const reason = sticky?.reason ?? state.lastFailoverReason ?? undefined;
    if (reason) event.lastFailoverReason = reason;
    return event;
  }

  private broadcastFailover(state: SessionResilienceState): CommanderFailoverStatusEvent {
    const event = this.buildFailoverStatus(state);
    try {
      this.failoverSink?.(event);
    } catch {
      // 广播失败（例如 WS 已断开）不得影响故障转移主流程。
    }
    return event;
  }

  private emitHandover(event: CommanderHandoverStatusEvent): void {
    try {
      this.eventSink?.(event);
    } catch {
      // 同上：状态事件失败不得中断交接 / 切换流程。
    }
  }
}
