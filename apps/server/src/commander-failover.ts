/**
 * Commander 故障转移策略控制器（默认两档：当前模型 → L2 跨 Harness 兜底）。
 *
 * 默认禁用 L1 同引擎凭据互转（`DEFAULT_MAX_L1_ATTEMPTS = 0`）：主用失败即直接
 * 进入 L2 跨 Harness 兜底，避免在同一条坏链路上浪费一次重试。L1 能力仍按需
 * 保留 —— 显式传 `maxL1Attempts >= 1` 即可恢复「同引擎顺延备选凭据」，`switch_credential`
 * 协议类型与决策分支全部保持向后兼容。
 *
 * 三道工程护栏：
 *   ① 单轮熔断上限 —— 单条用户消息最多 `maxL1Attempts` 次 L1 + `maxL2Attempts` 次 L2，
 *      超限返回 `action: 'abort'` 交由用户决定，绝不死循环；
 *   ② 黏性滞后 —— L2 切到备选 Harness 后绝不自动切回主引擎，只有 `markPrimaryHealthy()`
 *      置位恢复提示、由前端按钮显式调用 `clearSticky()` 才回切；
 *   ③ 半截输出保护 —— 旧引擎已经吐出半截文字时返回 `markPreviousAsInterrupted: true`，
 *      由上层把旧气泡标为「已中断」而不是静默覆写。
 *
 * 与 `commander-handover.ts` 零耦合（不 import 任何同级模块），只依赖 Node 内建能力，
 * 便于单独单测。`TurnSideEffectsTracker#toFactSkeletonEffects()` 返回的对象与
 * `commander-handover` 的 `HandoverSideEffect` 结构兼容，可由上层直接喂给
 * `buildObjectiveFactSkeleton`。
 */

/* ============================================================
   A. 默认护栏参数
   ============================================================ */

/**
 * 单条用户消息默认最多 0 次 L1（同 Harness 凭据互转）——默认禁用：
 * 主用失败直接走 L2 跨 Harness 兜底。显式配置 `maxL1Attempts >= 1` 可恢复。
 */
export const DEFAULT_MAX_L1_ATTEMPTS = 0;
/** 单条用户消息默认最多 1 次 L2（跨 Harness 按转移链顺延）。 */
export const DEFAULT_MAX_L2_ATTEMPTS = 1;

/* ============================================================
   B. 错误分级
   ============================================================ */

export type CommanderErrorKind =
  | 'rate_limit'
  | 'upstream_5xx'
  | 'quota_exhausted'
  | 'auth_or_region'
  | 'timeout'
  | 'aborted'
  | 'invalid_input'
  | 'unknown';

export interface ClassifiedCommanderError {
  kind: CommanderErrorKind;
  /** 是否允许触发故障转移（L1/L2）。`false` 表示必须原样交给用户。 */
  retryable: boolean;
  /** 从错误里提取到的 HTTP 状态码（若有）。 */
  status: number | null;
  /** 归一化后的错误文本（单行、截断）。 */
  message: string;
}

const RETRYABLE_KINDS: ReadonlySet<CommanderErrorKind> = new Set<CommanderErrorKind>([
  'rate_limit',
  'upstream_5xx',
  'quota_exhausted',
  'auth_or_region',
  'timeout',
]);

const TIMEOUT_RE =
  /\betimedout\b|\beconnreset\b|\beconnrefused\b|idle[_-]?timeout|\btimed?[ _-]?out\b|\btimeout\b|request timed out|deadline exceeded|超时/;
const ABORT_RE =
  /aborterror|\babort(ed|ing)?\b|\babort_err\b|user cancell?ed|cancell?ed by user|cancell?ed|\b已取消\b|用户中止|主动中止|中止请求/;
const QUOTA_RE =
  /quota|insufficient[ _-]?(quota|credit|credits|balance|funds)|credit[s]? (balance|exhausted|limit)|billing|payment required|余额|配额|额度不足|欠费/;
const RATE_RE = /\brate[ _-]?limit|too many requests|\b429\b|\brpm\b|\btpm\b|requests per minute|限流|过于频繁/;
const AUTH_RE =
  /\b401\b|\b403\b|unauthori[sz]ed|forbidden|invalid[ _-]?api[ _-]?key|authentication|permission denied|region[ _-]?blocked|not available in your (country|region)|unsupported[ _-]?region|country not supported|未授权|权限不足|地区不支持/;
const UPSTREAM_RE =
  /overloaded|service unavailable|bad gateway|gateway time ?out|internal server error|upstream|\b500\b|\b502\b|\b503\b|\b504\b|\b529\b/;
const INVALID_RE =
  /bad request|invalid[ _-]?request|invalid[ _-]?param|validation|malformed|syntax error|unexpected token|json parse|schema (error|validation)|invalid input|参数错误|校验失败|语法错误/;

/** 从任意抛出物里提取可读文本（含 cause 链，最多 3 层）。 */
function extractErrorText(error: unknown, depth = 0): string {
  if (error === null || error === undefined) return '';
  if (depth > 3) return '';
  if (typeof error === 'string') return error;
  if (typeof error === 'number') return String(error);
  if (error instanceof Error) {
    const own = [error.name, error.message].filter(Boolean).join(': ');
    const extra = collectErrorFields(error as unknown as Record<string, unknown>);
    const cause = extractErrorText((error as { cause?: unknown }).cause, depth + 1);
    return [own, extra, cause].filter(Boolean).join(' | ');
  }
  if (typeof error === 'object') {
    const record = error as Record<string, unknown>;
    const parts = collectErrorFields(record);
    const nested = extractErrorText(record.cause, depth + 1);
    return [parts, nested].filter(Boolean).join(' | ');
  }
  return String(error);
}

/** 收集 status / code / error 等常见字段，拼成可判定的文本。 */
function collectErrorFields(record: Record<string, unknown>): string {
  const parts: string[] = [];
  const push = (value: unknown): void => {
    if (value === null || value === undefined) return;
    if (typeof value === 'string') {
      if (value.trim()) parts.push(value);
      return;
    }
    if (typeof value === 'number') {
      parts.push(String(value));
      return;
    }
    if (typeof value === 'object') {
      const nested = value as Record<string, unknown>;
      if (nested.status !== undefined) parts.push(String(nested.status));
      if (typeof nested.message === 'string') parts.push(nested.message);
      if (typeof nested.code === 'string') parts.push(nested.code);
      if (typeof nested.type === 'string') parts.push(nested.type);
    }
  };
  push(record.status);
  push(record.statusCode);
  push(record.code);
  push(record.error);
  push(record.type);
  push(record.response);
  return parts.join(' | ');
}

/** 提取 HTTP 状态码（数字字段或文本中的 3 位状态码）。 */
function extractStatus(error: unknown): number | null {
  const candidates: unknown[] = [];
  const read = (source: unknown): void => {
    if (!source || typeof source !== 'object') return;
    const record = source as Record<string, unknown>;
    candidates.push(record.status, record.statusCode);
    const response = record.response;
    if (response && typeof response === 'object') {
      candidates.push((response as Record<string, unknown>).status);
    }
    const nested = record.error;
    if (nested && typeof nested === 'object') {
      const inner = nested as Record<string, unknown>;
      candidates.push(inner.status, inner.statusCode, inner.code);
    }
    if (record.cause) read(record.cause);
  };
  read(error);

  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isInteger(candidate) && candidate >= 100 && candidate <= 599) {
      return candidate;
    }
    if (typeof candidate === 'string') {
      const parsed = Number.parseInt(candidate.trim(), 10);
      if (Number.isInteger(parsed) && parsed >= 100 && parsed <= 599) return parsed;
    }
  }

  const text = extractErrorText(error);
  const match = /(?:^|[^0-9])([45][0-9]{2})(?:[^0-9]|$)/.exec(text);
  return match ? Number.parseInt(match[1], 10) : null;
}

function normalizeErrorText(error: unknown): string {
  const raw = extractErrorText(error).replace(/\s+/g, ' ').trim();
  return raw.length > 400 ? `${raw.slice(0, 399)}…` : raw;
}

/**
 * 错误分级：准确区分「可转移故障」与「必须原样交给用户的错误」。
 *
 * 可转移：`rate_limit`（429）、`upstream_5xx`（500/502/503/504/overloaded）、
 * `quota_exhausted`（余额/配额/credit）、`auth_or_region`（401/403/region blocked）、
 * `timeout`（ETIMEDOUT/ECONNRESET/IDLE_TIMEOUT）。
 *
 * 不可转移（`retryable: false`）：用户主动中止（AbortError / cancelled）、
 * 参数与逻辑校验错、普通 400 语法错，以及无法归类的未知错误（不做盲目转移）。
 */
export function classifyCommanderError(error: unknown): ClassifiedCommanderError {
  const message = normalizeErrorText(error);
  const text = message.toLowerCase();
  const status = extractStatus(error);
  const name = error instanceof Error ? error.name.toLowerCase() : '';

  const make = (kind: CommanderErrorKind): ClassifiedCommanderError => ({
    kind,
    retryable: RETRYABLE_KINDS.has(kind),
    status,
    message,
  });

  // —— 第一优先：显式 HTTP 状态码（最可靠，避免 504 "Gateway Timeout" 被误判成超时）——
  if (status === 402) return make('quota_exhausted');
  if (status === 429) return make('rate_limit');
  if (status === 401 || status === 403) return make('auth_or_region');
  if (status !== null && status >= 500 && status <= 599) return make('upstream_5xx');
  if (status === 400 || status === 422) return make('invalid_input');

  // —— 第二优先：文本 / 错误码特征 ——
  // 超时优先于中止：`AbortSignal.timeout()` 抛出的是 AbortError("…due to timeout")，
  // 语义上属于可转移的超时，而不是用户主动取消。
  if (TIMEOUT_RE.test(text)) return make('timeout');

  if (name === 'aborterror' || ABORT_RE.test(text)) return make('aborted');

  if (QUOTA_RE.test(text)) return make('quota_exhausted');

  if (RATE_RE.test(text)) return make('rate_limit');

  if (AUTH_RE.test(text)) return make('auth_or_region');

  if (UPSTREAM_RE.test(text)) return make('upstream_5xx');

  if (INVALID_RE.test(text)) return make('invalid_input');

  return make('unknown');
}

/* ============================================================
   C. 本轮写操作幂等追踪器
   ============================================================ */

/** 单轮内已成功执行的带副作用 MCP 工具调用。 */
export interface TurnSideEffect {
  /** MCP 工具名，如 `dispatch_operator` / `merge_operator_branch`。 */
  tool: string;
  /** 受影响的 Operator ID。 */
  operatorId?: string | null;
  /** 一行摘要。 */
  summary?: string | null;
  /** 相关分支（合并类工具用）。 */
  branch?: string | null;
  /** 发生时间（ISO 字符串）。 */
  at: string;
}

export interface RecordTurnSideEffectInput {
  tool: string;
  operatorId?: string | null;
  summary?: string | null;
  branch?: string | null;
  /** 缺省使用 tracker 注入的时钟。 */
  at?: string | null;
}

/**
 * 与 `commander-handover` 的 `HandoverSideEffect` 结构兼容的形状
 * （不 import 该模块，保持零耦合）。
 */
export interface HandoverCompatibleSideEffect {
  tool: string;
  operatorId: string | null;
  summary: string | null;
  outcome: string;
  at: string;
}

/** 判定副作用强度用的工具名集合（其余工具不参与防重追踪）。 */
export const SIDE_EFFECT_TOOL_NAMES: ReadonlySet<string> = new Set<string>([
  'dispatch_operator',
  'merge_operator_branch',
  'stop_operator',
  'send_to_operator',
  'approve_merge',
  'create_operator',
  'write_file',
  'edit_file',
  'apply_patch',
  'create_file',
  'replace_file',
  'multiedit',
  'write',
  'edit',
]);

const TOOL_OUTCOME_LABELS: Record<string, string> = {
  dispatch_operator: '已派发',
  merge_operator_branch: '已合并',
  stop_operator: '已停止',
  send_to_operator: '已发送消息',
  write_file: '已写入文件',
  edit_file: '已编辑文件',
  apply_patch: '已应用补丁',
  create_file: '已创建文件',
  replace_file: '已替换文件',
  multiedit: '已批量编辑',
  write: '已写入文件',
  edit: '已编辑文件',
};

function cleanText(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

/**
 * 单轮写操作幂等追踪器：记录本轮已经成功执行的带副作用 MCP 工具，
 * L2 交接时喂给新引擎，防止重复派单 / 重复合并 / 重复停止。
 */
export class TurnSideEffectsTracker {
  private readonly effects: TurnSideEffect[] = [];
  private readonly now: () => string;

  constructor(now?: () => string) {
    this.now = now ?? (() => new Date().toISOString());
  }

  /** 记录一次已成功执行的带副作用调用（工具名去空白后为空则忽略）。 */
  record(effect: RecordTurnSideEffectInput): TurnSideEffect {
    const tool = cleanText(effect?.tool);
    if (!tool) throw new Error('TurnSideEffectsTracker.record requires a non-empty `tool` name.');
    const entry: TurnSideEffect = {
      tool,
      operatorId: cleanText(effect.operatorId) || null,
      summary: cleanText(effect.summary) || null,
      branch: cleanText(effect.branch) || null,
      at: cleanText(effect.at) || this.now(),
    };
    this.effects.push(entry);
    return entry;
  }

  /**
   * 记录一次工具调用：仅当工具属于副作用工具集合时才真正入库，
   * 返回是否被记录（供 MCP 桥接层直接调用）。
   */
  recordIfSideEffect(effect: RecordTurnSideEffectInput): boolean {
    const tool = cleanText(effect?.tool);
    if (!tool || !SIDE_EFFECT_TOOL_NAMES.has(tool)) return false;
    this.record(effect);
    return true;
  }

  /** 本轮已落地操作快照（浅拷贝，防止外部改写内部状态）。 */
  list(): TurnSideEffect[] {
    return this.effects.map((effect) => ({ ...effect }));
  }

  /** 本轮是否已产生副作用。 */
  hasSideEffects(): boolean {
    return this.effects.length > 0;
  }

  /** 已记录条数。 */
  get size(): number {
    return this.effects.length;
  }

  /** 清空（新一轮用户消息开始时调用）。 */
  clear(): void {
    this.effects.length = 0;
  }

  /**
   * 转换为可直接传给 `buildObjectiveFactSkeleton({ turnSideEffects })` 的形状：
   * 已派发 / 已合并 / 已停止 等动作标签在此统一生成。
   */
  toFactSkeletonEffects(): HandoverCompatibleSideEffect[] {
    return this.effects.map((effect) => ({
      tool: effect.tool,
      operatorId: effect.operatorId ?? null,
      summary: effect.summary ?? (effect.branch ? `分支 ${effect.branch}` : null),
      outcome: TOOL_OUTCOME_LABELS[effect.tool] ?? '已执行',
      at: effect.at,
    }));
  }
}

/* ============================================================
   D. 故障转移决策器
   ============================================================ */

/** 转移链上的单个 Harness 候选（含 L1 可顺延的凭据列表）。 */
export interface FailoverHarnessCandidate {
  harnessId: string;
  /** 备选凭据 ID（按优先级；第一个视为该 Harness 的默认凭据）。 */
  credentials?: readonly string[];
  /** 切换后可用的模型 ID（可选）。 */
  modelId?: string | null;
  /** 该 harness 当前是否可用（离线 / 未配置时 false，L2 会跳过）。 */
  available?: boolean;
}

export interface StickyFailoverState {
  /** 原主引擎（绝不自动切回）。 */
  primaryHarnessId: string;
  /** 当前生效的备选引擎。 */
  activeHarnessId: string;
  /** 切到备选引擎的时间（ISO）。 */
  switchedAt: string;
  /** 切换原因（错误类型描述）。 */
  reason: string;
  /** 主引擎是否已被标记为恢复（仅提示，不自动回切）。 */
  primaryRecovered: boolean;
  /** 恢复提示置位时间（ISO）；未置位为 null。 */
  primaryRecoveredAt: string | null;
}

export interface CommanderFailoverOptions {
  /** 主 Harness ID（项目当前绑定）。 */
  primaryHarnessId: string;
  /** 当前使用的凭据 ID（可选）。 */
  currentCredentialId?: string | null;
  /** 当前模型 ID（可选）。 */
  currentModelId?: string | null;
  /** L2 转移链（按优先级排列；主引擎可放在首位，会被自动识别）。 */
  harnessChain?: readonly FailoverHarnessCandidate[];
  /** 单条用户消息 L1 上限，默认 1。 */
  maxL1Attempts?: number;
  /** 单条用户消息 L2 上限，默认 1。 */
  maxL2Attempts?: number;
  /** 时钟注入（单测确定性用）。 */
  now?: () => string;
}

export type FailoverAction = 'switch_credential' | 'switch_harness' | 'abort';

export interface FailoverDecisionInput {
  /** 触发故障转移的原始错误。 */
  error: unknown;
  /** 旧引擎是否已向用户吐出半截输出（护栏 ③）。 */
  hasEmittedPartialOutput?: boolean;
  /** 本轮写操作追踪器（可选）：L2 交接时给出防重提示。 */
  sideEffects?: TurnSideEffectsTracker;
}

export interface FailoverDecision {
  action: FailoverAction;
  /** `L1` = 同 Harness 换凭据；`L2` = 跨 Harness；`null` = 不转移。 */
  level: 'L1' | 'L2' | null;
  errorKind: CommanderErrorKind;
  /** 切换前的引擎 / 凭据。 */
  fromHarnessId: string;
  fromCredentialId: string | null;
  /** 目标引擎 / 凭据（`abort` 时为 null）。 */
  targetHarnessId: string | null;
  targetCredentialId: string | null;
  targetModelId: string | null;
  /** 护栏 ③：旧气泡是否需要标记为「已中断」。 */
  markPreviousAsInterrupted: boolean;
  /** 是否需要为新引擎注入交接上下文（L2 或已产生副作用时）。 */
  requiresHandover: boolean;
  /** 本轮已落地副作用条数（0 表示无重复执行风险）。 */
  pendingSideEffects: number;
  /** 错误不可转移（用户中止 / 校验错 / 未知错误）。 */
  nonRetryable: boolean;
  /** 单轮尝试次数已达上限（护栏 ①）。 */
  limitReached: boolean;
  /** 人类可读的原因说明（可直接进时间线）。 */
  reason: string;
  attempts: { l1: number; l2: number };
  limits: { maxL1: number; maxL2: number };
  /** 当前黏性状态（若尚未 L2 切换则为 null）。 */
  sticky: StickyFailoverState | null;
}

function normalizeBudget(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.trunc(value));
}

/**
 * 两级故障转移控制器。
 *
 * 调用约定：每条新的用户消息开始时调用 `resetTurn()` 清空单轮计数（**保留**黏性状态），
 * 随后每次引擎失败调用一次 `decide()` 并按其结果执行切换 / 熔断。
 */
export class CommanderFailoverController {
  private readonly primaryHarnessId: string;
  private readonly chain: FailoverHarnessCandidate[];
  private readonly maxL1: number;
  private readonly maxL2: number;
  private readonly now: () => string;

  private activeHarnessId: string;
  private activeCredentialId: string | null;
  private activeModelId: string | null;

  private l1Used = 0;
  private l2Used = 0;
  private stickyState: StickyFailoverState | null = null;
  /** 本轮已消耗的凭据（按 harness 分组），避免 L1 重复选同一个。 */
  private usedCredentials = new Map<string, Set<string>>();
  /** 本轮已尝试过的 harness，避免 L2 回退到已失败的引擎。 */
  private triedHarnesses = new Set<string>();

  constructor(options: CommanderFailoverOptions) {
    this.primaryHarnessId = cleanText(options.primaryHarnessId) || 'unknown-harness';
    this.maxL1 = normalizeBudget(options.maxL1Attempts, DEFAULT_MAX_L1_ATTEMPTS);
    this.maxL2 = normalizeBudget(options.maxL2Attempts, DEFAULT_MAX_L2_ATTEMPTS);
    this.now = options.now ?? (() => new Date().toISOString());

    this.chain = (options.harnessChain ?? []).filter(
      (candidate): candidate is FailoverHarnessCandidate => Boolean(candidate && cleanText(candidate.harnessId)),
    );
    // 主引擎一定在链上（缺省插到最前）。
    if (!this.chain.some((c) => c.harnessId === this.primaryHarnessId)) {
      this.chain.unshift({ harnessId: this.primaryHarnessId });
    }

    this.activeHarnessId = this.primaryHarnessId;
    this.activeCredentialId =
      cleanText(options.currentCredentialId) || this.firstCredential(this.primaryHarnessId);
    this.activeModelId = cleanText(options.currentModelId) || null;
    this.markCredentialUsed(this.activeHarnessId, this.activeCredentialId);
    this.triedHarnesses.add(this.activeHarnessId);
  }

  /* ---------- 状态读取 ---------- */

  get activeHarness(): string {
    return this.activeHarnessId;
  }

  get activeCredential(): string | null {
    return this.activeCredentialId;
  }

  get activeModel(): string | null {
    return this.activeModelId;
  }

  get sticky(): StickyFailoverState | null {
    return this.stickyState ? { ...this.stickyState } : null;
  }

  get attempts(): { l1: number; l2: number } {
    return { l1: this.l1Used, l2: this.l2Used };
  }

  get limits(): { maxL1: number; maxL2: number } {
    return { maxL1: this.maxL1, maxL2: this.maxL2 };
  }

  get primary(): string {
    return this.primaryHarnessId;
  }

  /* ---------- 单轮生命周期 ---------- */

  /** 新的一条用户消息开始：清空单轮计数与尝试记录，**保留**黏性状态。 */
  resetTurn(): void {
    this.l1Used = 0;
    this.l2Used = 0;
    this.usedCredentials = new Map();
    this.triedHarnesses = new Set([this.activeHarnessId]);
    this.markCredentialUsed(this.activeHarnessId, this.activeCredentialId);
  }

  /* ---------- 护栏 ②：黏性滞后 ---------- */

  /**
   * 标记主引擎已恢复：**只置位恢复提示**，绝不自动切回。
   * 前端据此显示「切回主引擎」按钮，用户点击后再调用 `clearSticky()`。
   */
  markPrimaryHealthy(): StickyFailoverState | null {
    if (!this.stickyState) return null;
    if (this.stickyState.primaryRecovered) return { ...this.stickyState };
    this.stickyState = {
      ...this.stickyState,
      primaryRecovered: true,
      primaryRecoveredAt: this.now(),
    };
    return { ...this.stickyState };
  }

  /** 用户显式确认回切主引擎：清除黏性并复位到主引擎。 */
  clearSticky(): void {
    this.stickyState = null;
    this.activeHarnessId = this.primaryHarnessId;
    this.activeCredentialId = this.firstCredential(this.primaryHarnessId);
    this.usedCredentials = new Map();
    this.markCredentialUsed(this.activeHarnessId, this.activeCredentialId);
    this.triedHarnesses = new Set([this.activeHarnessId]);
  }

  /* ---------- 决策 ---------- */

  /**
   * 对一次引擎失败做故障转移决策。
   *
   * 顺序：错误分级 → L1（换凭据，默认预算 0 即跳过）→ L2（跨 Harness，写黏性）→ 熔断 abort。
   * 任何阶段都不会重复选择本轮已尝试过的凭据 / Harness。
   */
  decide(input: FailoverDecisionInput): FailoverDecision {
    const classified = classifyCommanderError(input?.error);
    const markPreviousAsInterrupted = Boolean(input?.hasEmittedPartialOutput);
    const pendingSideEffects = input?.sideEffects?.size ?? 0;

    const base = {
      errorKind: classified.kind,
      fromHarnessId: this.activeHarnessId,
      fromCredentialId: this.activeCredentialId,
      markPreviousAsInterrupted,
      pendingSideEffects,
      attempts: { l1: this.l1Used, l2: this.l2Used },
      limits: { maxL1: this.maxL1, maxL2: this.maxL2 },
      sticky: this.sticky,
    };

    const abort = (
      reason: string,
      flags: { nonRetryable: boolean; limitReached: boolean },
    ): FailoverDecision => ({
      ...base,
      ...flags,
      action: 'abort',
      level: null,
      targetHarnessId: null,
      targetCredentialId: null,
      targetModelId: null,
      requiresHandover: false,
      reason,
      attempts: { l1: this.l1Used, l2: this.l2Used },
      sticky: this.sticky,
    });

    // —— 不可转移错误：绝不触发任何切换 ——
    if (!classified.retryable) {
      const reason =
        classified.kind === 'aborted'
          ? '用户主动中止，不做故障转移'
          : classified.kind === 'invalid_input'
            ? '请求参数 / 校验错误，故障转移无法解决'
            : '无法归类的错误，保守起见不自动转移';
      return abort(`${reason}（${classified.message || classified.kind}）`, {
        nonRetryable: true,
        limitReached: false,
      });
    }

    // —— L1：同 Harness 顺延备选凭据（默认 `maxL1 = 0`，该分支直接跳过）——
    if (this.l1Used < this.maxL1) {
      const nextCredential = this.nextCredential(this.activeHarnessId);
      if (nextCredential) {
        this.l1Used += 1;
        const from = this.activeCredentialId;
        this.markCredentialUsed(this.activeHarnessId, nextCredential);
        this.activeCredentialId = nextCredential;
        return {
          ...base,
          action: 'switch_credential',
          level: 'L1',
          targetHarnessId: this.activeHarnessId,
          targetCredentialId: nextCredential,
          targetModelId: this.activeModelId,
          requiresHandover: pendingSideEffects > 0,
          nonRetryable: false,
          limitReached: false,
          reason: `${classified.kind}：同引擎顺延备选凭据（${from ?? '默认'} → ${nextCredential}）`,
          attempts: { l1: this.l1Used, l2: this.l2Used },
          sticky: this.sticky,
        };
      }
    }

    // —— L2：跨 Harness 顺延（写黏性，绝不自动回主引擎）——
    if (this.l2Used < this.maxL2) {
      const nextHarness = this.nextHarness();
      if (nextHarness) {
        this.l2Used += 1;
        const from = this.activeHarnessId;
        this.triedHarnesses.add(nextHarness.harnessId);
        this.activeHarnessId = nextHarness.harnessId;
        this.activeCredentialId = this.nextCredential(nextHarness.harnessId) ?? this.firstCredential(nextHarness.harnessId);
        this.markCredentialUsed(this.activeHarnessId, this.activeCredentialId);
        this.activeModelId = cleanText(nextHarness.modelId) || null;
        this.stickyState = {
          primaryHarnessId: this.primaryHarnessId,
          activeHarnessId: nextHarness.harnessId,
          switchedAt: this.now(),
          reason: `${classified.kind}: ${classified.message || '引擎不可用'}`,
          primaryRecovered: false,
          primaryRecoveredAt: null,
        };
        return {
          ...base,
          action: 'switch_harness',
          level: 'L2',
          targetHarnessId: nextHarness.harnessId,
          targetCredentialId: this.activeCredentialId,
          targetModelId: this.activeModelId,
          requiresHandover: true,
          nonRetryable: false,
          limitReached: false,
          reason: `${classified.kind}：跨引擎转移（${from} → ${nextHarness.harnessId}），后续保持黏性不回切`,
          attempts: { l1: this.l1Used, l2: this.l2Used },
          sticky: this.sticky,
        };
      }
    }

    // —— 护栏 ①：上限熔断，交用户决定 ——
    return abort(
      `本轮故障转移已达上限（L1 ${this.l1Used}/${this.maxL1}，L2 ${this.l2Used}/${this.maxL2}），交由用户决定`,
      { nonRetryable: false, limitReached: true },
    );
  }

  /* ---------- 内部工具 ---------- */

  private candidate(harnessId: string): FailoverHarnessCandidate | undefined {
    return this.chain.find((c) => c.harnessId === harnessId);
  }

  private firstCredential(harnessId: string): string | null {
    const credentials = this.candidate(harnessId)?.credentials ?? [];
    for (const credential of credentials) {
      const cleaned = cleanText(credential);
      if (cleaned) return cleaned;
    }
    return null;
  }

  private markCredentialUsed(harnessId: string, credentialId: string | null): void {
    if (!credentialId) return;
    const set = this.usedCredentials.get(harnessId) ?? new Set<string>();
    set.add(credentialId);
    this.usedCredentials.set(harnessId, set);
  }

  /** 下一个尚未尝试过的凭据（`null` 表示该 Harness 无备选凭据）。 */
  private nextCredential(harnessId: string): string | null {
    const used = this.usedCredentials.get(harnessId) ?? new Set<string>();
    const credentials = this.candidate(harnessId)?.credentials ?? [];
    for (const credential of credentials) {
      const cleaned = cleanText(credential);
      if (cleaned && !used.has(cleaned)) return cleaned;
    }
    return null;
  }

  /**
   * 转移链上的下一个可用 Harness：只在当前引擎之后的候选里顺延，
   * 因此天然不会自动回到主引擎（护栏 ②）。
   */
  private nextHarness(): FailoverHarnessCandidate | null {
    const currentIndex = this.chain.findIndex((c) => c.harnessId === this.activeHarnessId);
    const start = currentIndex < 0 ? 0 : currentIndex + 1;
    for (let i = start; i < this.chain.length; i += 1) {
      const candidate = this.chain[i];
      if (candidate.harnessId === this.primaryHarnessId && currentIndex >= 0) continue;
      if (candidate.available === false) continue;
      if (this.triedHarnesses.has(candidate.harnessId)) continue;
      return candidate;
    }
    return null;
  }
}
