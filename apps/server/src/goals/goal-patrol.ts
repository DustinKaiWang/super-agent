/**
 * Goal Patrol (巡查官) — 长程任务的分级自治巡检核心。
 *
 * 设计目标：
 *   1. 零循环依赖：不 import Orchestrator / GoalService，所有能力通过
 *      `GoalPatrolDeps` 反向注入，便于独立单测。
 *   2. 分级自治：瞬态故障（限流/超时/5xx/网络抖动）走规则自愈
 *      （退避重试 / 轮转 Runner / 续推 nudge）；复杂或自愈超限的问题
 *      冻结 Goal 并唤醒主 Commander 做决策。
 *   3. Fail-open：廉价 Referee 不可用时绝不抛错、绝不阻塞主流程，
 *      统一降级到调用方给出的兜底动作。
 *
 * 纯函数（classifyGoalError / buildGoalRefereePrompt /
 * parseGoalRefereeVerdict / runGoalPatrolReferee /
 * formatGoalEscalationMessage）全部导出，可脱离定时器单测。
 */

import type {
  GoalAnomalyKind,
  GoalDetail,
  GoalEvent,
  GoalPatrolAction,
  GoalPatrolVerdict,
} from '@super-agent/protocol';
import type { PatrolRefereeProvider } from '../operator-patrol.js';

/* ============================================================
   A. DEFAULT CONFIG
   ============================================================ */

export interface GoalPatrolConfig {
  /** 心跳扫描间隔（毫秒）。 */
  pollIntervalMs: number;
  /** Runner 无活动多久视为僵死（毫秒）。 */
  stallIdleMs: number;
  /** 同一类异常最多自愈多少次。 */
  maxHealsPerKind: number;
  /** 单个 Goal 全生命周期最多自愈多少次。 */
  maxTotalHealsPerGoal: number;
  /** 两次自愈之间的最小间隔，防同一错误短时连爆。 */
  healCooldownMs: number;
  /** 退避重试延迟阶梯（毫秒），第 N 次取 min(N, len-1)。 */
  retryBackoffMs: number[];
  /** 升级主 Commander 的冷却时间，防刷屏。 */
  escalationCooldownMs: number;
  /** 可注入的时钟，便于测试。 */
  now?: () => number;
}

export const DEFAULT_GOAL_PATROL_CONFIG: Omit<GoalPatrolConfig, 'now'> = {
  pollIntervalMs: 60_000,
  stallIdleMs: 300_000,
  maxHealsPerKind: 3,
  maxTotalHealsPerGoal: 5,
  healCooldownMs: 60_000,
  retryBackoffMs: [15_000, 45_000],
  escalationCooldownMs: 120_000,
};

/** 不可通过简单重试解决的复杂/硬阻断异常。 */
const COMPLEX_ANOMALY_KINDS: ReadonlySet<GoalAnomalyKind> = new Set<GoalAnomalyKind>([
  'consecutive_failures',
  'merge_failed',
  'guardrail_exceeded',
  'criterion_stuck',
]);

/* ============================================================
   B. PURE FUNCTIONS — ERROR CLASSIFICATION
   ============================================================ */

export type GoalErrorClass = 'transient' | 'complex' | 'ambiguous';

const COMPLEX_MARKERS: RegExp[] = [
  /\b401\b/,
  /\b403\b/,
  /invalid[ _-]?api[ _-]?key/,
  /unauthorized/,
  /forbidden/,
  /budget_limit/,
  /duration_limit/,
  /dispatch_limit/,
  /consecutive_failures/,
  /merge_failed/,
];

const TRANSIENT_MARKERS: RegExp[] = [
  /\b429\b/,
  /rate[ _-]?limit/,
  /too many requests/,
  /timeout/,
  /timed out/,
  /etimedout/,
  /econnreset/,
  /econnrefused/,
  /econnaborted/,
  /\bepipe\b/,
  /\b500\b/,
  /\b502\b/,
  /\b503\b/,
  /\b504\b/,
  /overloaded/,
  /temporarily unavailable/,
  /service unavailable/,
  /network/,
  /socket hang up/,
  /fetch failed/,
  /runner_start_failed/,
  /no available route/,
  /无可用路由/,
];

/**
 * 把 Runner 的错误码/错误消息粗分类：
 *   - `transient`：瞬态故障，退避重试或换路由即可恢复。
 *   - `complex`：鉴权/预算/护栏/合并失败等，简单重试解决不了，必须升级。
 *   - `ambiguous`：信息不足，交给廉价 Referee 裁决（或直接升级）。
 *
 * 复杂标记优先于瞬态标记：明确配额/鉴权类错误不能被消息里的
 * 噪声词（如附带 "timeout"）盖过去。
 */
export function classifyGoalError(
  errorCode?: string | null,
  errorMessage?: string | null,
): GoalErrorClass {
  const haystack = `${errorCode ?? ''} ${errorMessage ?? ''}`.toLowerCase();
  if (haystack.trim() === '') return 'ambiguous';
  if (COMPLEX_MARKERS.some((re) => re.test(haystack))) return 'complex';
  if (TRANSIENT_MARKERS.some((re) => re.test(haystack))) return 'transient';
  return 'ambiguous';
}

/* ============================================================
   C. PURE FUNCTIONS — REFEREE PROMPT & VERDICT
   ============================================================ */

export interface GoalRefereeEventDigest {
  kind: string;
  summary: string;
}

export interface GoalRefereeContext {
  goalId: string;
  goalTitle: string;
  goalStatus: string;
  /** 形如 `Phase 2/4「实现」running`。 */
  phaseSummary: string;
  /** 进行中/阻塞 Todo 摘要。 */
  todoSummary: string;
  anomalyKind: GoalAnomalyKind;
  errorClass?: GoalErrorClass;
  errorCode?: string | null;
  errorMessage?: string | null;
  /** 僵死时长（毫秒），仅 runner_stalled 有意义。 */
  stallDurationMs?: number | null;
  recentEvents?: GoalRefereeEventDigest[];
  runnerMessages?: Array<{ role: string; text: string }>;
  /** 巡查官已尝试的自愈次数。 */
  healsAttempted?: number;
  /** 已执行过的自愈动作（按时间顺序）。 */
  healActions?: string[];
}

/** user prompt 的硬上限（字符）。 */
const REFEREE_USER_PROMPT_MAX = 1600;

function formatDurationShort(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '未知';
  if (ms < 60_000) return `${Math.round(ms / 1000)}秒`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return seconds > 0 ? `${minutes}分${seconds}秒` : `${minutes}分`;
}

const GOAL_REFEREE_SYSTEM_PROMPT = [
  '你是长程任务（Goal）的巡查官裁决模型（Referee），只负责控制面的分级裁决，',
  '不改代码、不改计划、不写实现方案，只判断该不该介入以及介入强度。',
  '',
  '严格只输出一行 JSON，不要 markdown 代码块、不要任何额外解释：',
  '{"action":"IGNORE"|"NUDGE_RUNNER"|"RETRY_RUNNER"|"ROTATE_RUNNER"|"ESCALATE_COMMANDER","reason":"<=80字中文说明"}',
  '',
  '判定准则：',
  '- IGNORE：Runner 仍在正常推进，或异常无需介入（继续观察即可）。',
  '- NUDGE_RUNNER：Runner 还活着但停顿/跑偏，注入一句简短续推即可恢复。',
  '- RETRY_RUNNER：瞬态故障（限流/超时/5xx/网络抖动），原路由退避重试即可。',
  '- ROTATE_RUNNER：同一瞬态故障反复出现、原路由不健康或 Runner 卡死无响应，需要换路由/轮转新 Runner。',
  '- ESCALATE_COMMANDER：需求歧义、代码死循环、验收反复失败、架构阻塞、预算或护栏耗尽、变更合并失败等复杂问题，必须交给主 Commander。',
  '',
  '红线：巡查官不改代码、不改计划。仅在瞬态或简单停顿可恢复时选 NUDGE/RETRY/ROTATE；',
  '遇到需求歧义、代码死循环、验收反复失败或架构阻塞时必须选 ESCALATE_COMMANDER。',
].join('\n');

function section(title: string, lines: string[]): string {
  return [`【${title}】`, ...lines].join('\n');
}

/** 构造 Referee prompt，user 部分严格截断到 ≤1600 字符。 */
export function buildGoalRefereePrompt(context: GoalRefereeContext): {
  system: string;
  user: string;
} {
  const parts: string[] = [];

  parts.push(
    section('Goal', [
      `标题：${(context.goalTitle || '未命名').slice(0, 80)}（${context.goalId}）`,
      `状态：${context.goalStatus}`,
    ]),
  );

  parts.push(section('进度', [context.phaseSummary || '无 Phase 信息', context.todoSummary || '无 Todo 信息']));

  const anomalyLines: string[] = [`类型：${context.anomalyKind}`];
  if (context.errorClass) anomalyLines.push(`错误分级：${context.errorClass}`);
  if (context.errorCode) anomalyLines.push(`错误码：${String(context.errorCode).slice(0, 60)}`);
  if (context.errorMessage) anomalyLines.push(`错误摘要：${String(context.errorMessage).slice(0, 200)}`);
  if (context.stallDurationMs !== undefined && context.stallDurationMs !== null) {
    anomalyLines.push(`僵死时长：${formatDurationShort(context.stallDurationMs)}`);
  }
  parts.push(section('异常', anomalyLines));

  const events = context.recentEvents ?? [];
  if (events.length > 0) {
    parts.push(
      section(
        '最近事件',
        events.slice(-6).map((e) => `- ${e.kind}: ${String(e.summary || '').slice(0, 60)}`),
      ),
    );
  }

  const messages = context.runnerMessages ?? [];
  if (messages.length > 0) {
    parts.push(
      section(
        'Runner 最近消息',
        messages.slice(-2).map((m) => `- ${m.role}: ${String(m.text || '').slice(0, 120)}`),
      ),
    );
  }

  const heals = context.healsAttempted ?? 0;
  const actions = (context.healActions ?? []).slice(-5).join(' → ');
  parts.push(
    section('巡查官已尝试的自愈', [
      `次数：${heals}`,
      `动作：${actions || '无'}`,
    ]),
  );

  parts.push('请给出你的裁决（单行 JSON）。');

  const user = parts.join('\n');
  return {
    system: GOAL_REFEREE_SYSTEM_PROMPT,
    user: user.length <= REFEREE_USER_PROMPT_MAX ? user : `${user.slice(0, REFEREE_USER_PROMPT_MAX - 1)}…`,
  };
}

const GOAL_PATROL_ACTIONS: ReadonlySet<string> = new Set<string>([
  'IGNORE',
  'NUDGE_RUNNER',
  'RETRY_RUNNER',
  'ROTATE_RUNNER',
  'ESCALATE_COMMANDER',
]);

function extractJsonCandidate(raw: string): string | null {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced ? fenced[1] : raw;
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  return body.slice(start, end + 1);
}

/**
 * 解析 Referee 输出。支持纯 JSON 与 ```json 代码块；任何解析失败都降级到
 * `fallbackAction`（默认 `ESCALATE_COMMANDER`，宁可叫醒主 Commander 也不
 * 让僵死 Goal 静默挂着）。
 */
export function parseGoalRefereeVerdict(
  raw: string,
  fallbackAction?: GoalPatrolAction,
): GoalPatrolVerdict {
  const fallback: GoalPatrolVerdict = {
    action: fallbackAction ?? 'ESCALATE_COMMANDER',
    reason: '巡查模型输出无法解析，按兜底策略处理',
  };
  if (typeof raw !== 'string' || raw.trim() === '') return fallback;

  const candidate = extractJsonCandidate(raw);
  if (!candidate) return fallback;

  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return fallback;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fallback;

  const record = parsed as Record<string, unknown>;
  const actionRaw = typeof record.action === 'string' ? record.action.trim().toUpperCase() : '';
  if (!GOAL_PATROL_ACTIONS.has(actionRaw)) return fallback;

  const reasonRaw = typeof record.reason === 'string' ? record.reason.trim() : '';
  return {
    action: actionRaw as GoalPatrolAction,
    reason: (reasonRaw || '巡查模型未给出原因').slice(0, 80),
  };
}

/* ============================================================
   D. REFEREE INVOCATION (FAIL-OPEN)
   ============================================================ */

export interface RunGoalPatrolRefereeParams {
  context: GoalRefereeContext;
  provider: PatrolRefereeProvider;
  /** Referee 不可用时的兜底动作（默认 ESCALATE_COMMANDER）。 */
  fallbackAction?: GoalPatrolAction;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface GoalPatrolRefereeResult {
  action: GoalPatrolAction;
  reason: string;
  usedReferee: boolean;
}

const DEFAULT_REFEREE_TIMEOUT_MS = 20_000;
const REFEREE_MAX_TOKENS = 160;

function parseCustomHeaders(raw?: string): Record<string, string> {
  if (!raw || raw.trim() === '') return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof value === 'string') headers[key] = value;
      }
      return headers;
    }
  } catch {
    // 头部配置损坏绝不能影响巡查链路。
  }
  return {};
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

function extractOpenAIText(json: unknown): string {
  const root = json as { choices?: Array<{ message?: { content?: unknown } }> };
  const content = root?.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') {
          return (part as { text: string }).text;
        }
        return '';
      })
      .join('');
  }
  return '';
}

function extractAnthropicText(json: unknown): string {
  const root = json as { content?: Array<{ type?: string; text?: unknown }>; completion?: unknown };
  if (Array.isArray(root?.content)) {
    return root.content
      .filter((block) => block?.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text as string)
      .join('');
  }
  return typeof root?.completion === 'string' ? root.completion : '';
}

/**
 * 调用廉价 Referee 模型做一次分级裁决。
 *
 * 端点适配与 operator-patrol 的 Referee 保持一致：
 * `adapterId === 'claude-code'` 走 Anthropic `/v1/messages`，其余走
 * OpenAI 兼容 `/chat/completions`；`temperature: 0`、`max_tokens: 160`、
 * 默认 20s 超时。
 *
 * Fail-open：网络异常 / 超时 / 非 2xx / 解析异常一律不抛错，返回
 * `{ action: fallbackAction, ..., usedReferee: false }`。
 */
export async function runGoalPatrolReferee(
  params: RunGoalPatrolRefereeParams,
): Promise<GoalPatrolRefereeResult> {
  const fallbackAction = params.fallbackAction ?? 'ESCALATE_COMMANDER';
  const failOpen: GoalPatrolRefereeResult = {
    action: fallbackAction,
    reason: '巡查模型不可用，按兜底策略处理',
    usedReferee: false,
  };

  const { provider, context } = params;
  const timeoutMs = params.timeoutMs ?? DEFAULT_REFEREE_TIMEOUT_MS;
  const fetchImpl = params.fetchImpl ?? fetch;
  const isAnthropic = provider.adapterId === 'claude-code';
  const base = stripTrailingSlash(provider.baseUrl ?? '');
  const custom = parseCustomHeaders(provider.customHeaders);

  try {
    const { system, user } = buildGoalRefereePrompt(context);
    let url: string;
    let headers: Record<string, string>;
    let body: unknown;

    if (isAnthropic) {
      url = `${base}/v1/messages`;
      headers = {
        'content-type': 'application/json',
        'x-api-key': provider.apiKey,
        'anthropic-version': '2023-06-01',
        ...custom,
      };
      body = {
        model: provider.model,
        max_tokens: REFEREE_MAX_TOKENS,
        temperature: 0,
        system,
        messages: [{ role: 'user', content: user }],
      };
    } else {
      url = `${base}/chat/completions`;
      headers = {
        'content-type': 'application/json',
        authorization: `Bearer ${provider.apiKey}`,
        ...custom,
      };
      body = {
        model: provider.model,
        max_tokens: REFEREE_MAX_TOKENS,
        temperature: 0,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
      };
    }

    const response = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return failOpen;

    const json = (await response.json()) as unknown;
    const text = isAnthropic ? extractAnthropicText(json) : extractOpenAIText(json);
    const verdict = parseGoalRefereeVerdict(text, fallbackAction);
    return { ...verdict, usedReferee: true };
  } catch {
    return failOpen;
  }
}

/* ============================================================
   E. PURE FUNCTIONS — ESCALATION BRIEF
   ============================================================ */

const ANOMALY_LABELS: Record<GoalAnomalyKind, string> = {
  runner_stalled: 'Runner 僵死停顿',
  runner_error: 'Runner 异常终止',
  runner_start_failed: 'Runner 启动失败',
  consecutive_failures: '连续失败超限',
  merge_failed: '合入失败',
  criterion_stuck: '验收卡住',
  guardrail_exceeded: '护栏触发',
};

const ACTION_LABELS: Record<string, string> = {
  IGNORE: '观察',
  NUDGE_RUNNER: '续推 Runner',
  RETRY_RUNNER: '退避重试',
  ROTATE_RUNNER: '轮转 Runner',
  ESCALATE_COMMANDER: '升级主 Commander',
};

export interface GoalEscalationBriefInput {
  goalId: string;
  goalTitle: string;
  goalStatus?: string;
  phaseSummary: string;
  todoSummary: string;
  anomalyKind: GoalAnomalyKind;
  errorClass?: GoalErrorClass;
  errorCode?: string | null;
  errorMessage?: string | null;
  stallDurationMs?: number | null;
  healsAttempted: number;
  healActions: string[];
  /** 触发升级的直接原因（自愈失败/预算耗尽等）。 */
  reason?: string;
}

/** 紧凑（≤600 字符）的中文升级汇报，供唤醒项目主 Commander。 */
export function formatGoalEscalationMessage(input: GoalEscalationBriefInput): string {
  const label = ANOMALY_LABELS[input.anomalyKind] ?? input.anomalyKind;

  const rootCauseBits: string[] = [];
  if (input.errorClass) rootCauseBits.push(`分级 ${input.errorClass}`);
  if (input.errorCode) rootCauseBits.push(`错误码 ${String(input.errorCode).slice(0, 40)}`);
  if (input.errorMessage) rootCauseBits.push(String(input.errorMessage).slice(0, 120));
  if (input.stallDurationMs !== undefined && input.stallDurationMs !== null) {
    rootCauseBits.push(`僵死 ${formatDurationShort(input.stallDurationMs)}`);
  }
  if (input.reason) rootCauseBits.push(String(input.reason).slice(0, 120));

  const healCounts = new Map<string, number>();
  for (const action of input.healActions) {
    const key = ACTION_LABELS[action] ?? action;
    healCounts.set(key, (healCounts.get(key) ?? 0) + 1);
  }
  const healText =
    healCounts.size > 0
      ? `${[...healCounts.entries()].map(([k, v]) => `${k}×${v}`).join(' → ')}（共 ${input.healsAttempted} 次）`
      : `无（已尝试 ${input.healsAttempted} 次）`;

  const lines = [
    '[巡查官 · 长程任务异常升级]',
    `Goal「${input.goalTitle || '未命名'}」(${input.goalId})${input.goalStatus ? ` · 状态 ${input.goalStatus}` : ''}`,
    `卡点：${(input.phaseSummary || '无 Phase 信息').slice(0, 90)}；${(input.todoSummary || '无 Todo 信息').slice(0, 90)}`,
    `异常：${label}；根因：${rootCauseBits.join('；') || '未提供'}`,
    `自愈记录：${healText}`,
    '建议下一步：先 goal_get_active 查看详情，再决定用 goal_control（append_note + resume）继续，或直接向用户汇报并请示。',
  ];

  const text = lines.join('\n');
  return text.length <= 600 ? text : `${text.slice(0, 599)}…`;
}

/* ============================================================
   F. CORE SERVICE
   ============================================================ */

export interface GoalPatrolDeps {
  isPatrolEnabled: () => boolean;
  resolveRefereeProvider: () => PatrolRefereeProvider | null;
  listRunningGoals: () => GoalDetail[] | Promise<GoalDetail[]>;
  getGoalDetail: (goalId: string) => GoalDetail | null;
  isGoalRotating: (goalId: string) => boolean;
  isGoalRunnerBusy: (goalId: string) => boolean;
  getGoalActiveOperatorCount: (goalId: string) => number;
  getGoalRunnerLastActivityAt: (goalId: string) => number | null;
  getGoalRecentEvents: (goalId: string, limit: number) => GoalEvent[];
  getGoalRunnerRecentMessages: (
    goalId: string,
    limit: number,
  ) => Array<{ role: string; text: string }>;
  isRunnerRouteUnhealthy?: (goalId: string) => boolean;
  nudgeGoalRunner: (goalId: string, prompt: string) => Promise<boolean>;
  retryGoalRunner: (goalId: string, reason: string) => Promise<boolean>;
  rotateGoalRunner: (goalId: string, reason: string) => Promise<boolean>;
  pauseGoalForEscalation: (goalId: string, reason: string) => Promise<void> | void;
  recordPatrolEvent: (
    goalId: string,
    kind: 'patrol_healed' | 'patrol_escalated',
    summary: string,
    payload?: Record<string, unknown>,
  ) => void;
  escalateToMainCommander: (
    projectId: string,
    goalId: string,
    brief: string,
  ) => Promise<boolean> | boolean;
  fetchImpl?: typeof fetch;
}

export interface GoalAnomalySignal {
  goalId: string;
  kind: GoalAnomalyKind;
  errorCode?: string | null;
  errorMessage?: string | null;
  /** 可选补充说明。 */
  detail?: string;
  /** 仅 runner_stalled：已知的空闲毫秒数（测试/预计算时传入）。 */
  idleMs?: number;
}

export interface GoalPatrolHandleResult {
  outcome: 'ignored' | 'healed' | 'escalated';
  action: GoalPatrolAction;
  reason: string;
  /** 已排程退避重试时给出延迟毫秒数。 */
  scheduledDelayMs?: number;
}

interface PendingRetry {
  timer: ReturnType<typeof setTimeout>;
  action: GoalPatrolAction;
  dueAt: number;
  reason: string;
}

interface GoalPatrolState {
  healsByKind: Map<GoalAnomalyKind, number>;
  totalHeals: number;
  healActions: string[];
  lastHealAt: number | null;
  lastEscalationAt: number | null;
  /** Referee 判定 IGNORE 后的静默时间戳，避免每 60s 反复打扰。 */
  lastStallIgnoreAt: number | null;
}

const MSG_PATROL_DISABLED = 'patrol_disabled';
const MSG_ROTATING = 'runner_rotating';

export class GoalPatrolService {
  private readonly config: GoalPatrolConfig;
  private readonly deps: GoalPatrolDeps;
  private readonly states = new Map<string, GoalPatrolState>();
  private readonly pendingRetries = new Map<string, PendingRetry>();
  private readonly inFlight = new Set<string>();
  private heartbeat: ReturnType<typeof setInterval> | null = null;

  constructor(deps: GoalPatrolDeps, config: Partial<GoalPatrolConfig> = {}) {
    this.deps = deps;
    this.config = { ...DEFAULT_GOAL_PATROL_CONFIG, ...config };
  }

  /* ---------------- lifecycle ---------------- */

  start(): void {
    if (this.heartbeat) return;
    const timer = setInterval(() => {
      void this.scanStalledGoals().catch(() => {
        /* 心跳扫描永不抛出，避免打断定时器 */
      });
    }, this.config.pollIntervalMs);
    timer.unref?.();
    this.heartbeat = timer;
  }

  stop(): void {
    if (this.heartbeat) {
      clearInterval(this.heartbeat);
      this.heartbeat = null;
    }
    for (const [goalId] of this.pendingRetries) {
      this.clearPending(goalId);
    }
    this.inFlight.clear();
  }

  /** 取消某 Goal 挂起的退避重试（手工 pause / abort / complete 时调用）。 */
  cancelPendingForGoal(goalId: string): void {
    this.clearPending(goalId);
  }

  /** 手工 resume / approve_gate 后清空该 Goal 的自愈预算与冷却。 */
  resetGoalBudget(goalId: string): void {
    this.clearPending(goalId);
    this.states.delete(goalId);
  }

  /* ---------------- internals ---------------- */

  private now(): number {
    return (this.config.now ?? Date.now)();
  }

  private ensureState(goalId: string): GoalPatrolState {
    let state = this.states.get(goalId);
    if (!state) {
      state = {
        healsByKind: new Map(),
        totalHeals: 0,
        healActions: [],
        lastHealAt: null,
        lastEscalationAt: null,
        lastStallIgnoreAt: null,
      };
      this.states.set(goalId, state);
    }
    return state;
  }

  private clearPending(goalId: string): void {
    const pending = this.pendingRetries.get(goalId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingRetries.delete(goalId);
  }

  private hasBudget(state: GoalPatrolState, kind: GoalAnomalyKind): boolean {
    const kindCount = state.healsByKind.get(kind) ?? 0;
    return (
      kindCount < this.config.maxHealsPerKind &&
      state.totalHeals < this.config.maxTotalHealsPerGoal
    );
  }

  private inHealCooldown(state: GoalPatrolState, now: number): boolean {
    if (state.lastHealAt === null) return false;
    return now - state.lastHealAt < this.config.healCooldownMs;
  }

  private noteHeal(state: GoalPatrolState, kind: GoalAnomalyKind, action: GoalPatrolAction, now: number): void {
    state.healsByKind.set(kind, (state.healsByKind.get(kind) ?? 0) + 1);
    state.totalHeals += 1;
    state.healActions.push(action);
    state.lastHealAt = now;
  }

  private buildContext(
    goal: GoalDetail,
    signal: GoalAnomalySignal,
    state: GoalPatrolState,
    extra: { errorClass?: GoalErrorClass; stallDurationMs?: number | null },
  ): GoalRefereeContext {
    const phases = goal.phases ?? [];
    const runningPhase = phases.find((p) => p.status === 'running');
    const phaseIndex = runningPhase ? phases.indexOf(runningPhase) + 1 : 0;
    const phaseSummary = runningPhase
      ? `Phase ${phaseIndex}/${phases.length}「${runningPhase.title}」${runningPhase.status}`
      : phases.length > 0
        ? `共 ${phases.length} 个 Phase，无进行中阶段`
        : '无 Phase';

    const todos = goal.todos ?? [];
    const active = todos.filter((t) => t.status === 'in_progress');
    const blocked = todos.filter((t) => t.status === 'blocked');
    const todoBits: string[] = [];
    if (active.length > 0) {
      todoBits.push(`进行中 ${active.length}：${active.slice(0, 3).map((t) => t.title).join('、')}`);
    }
    if (blocked.length > 0) {
      todoBits.push(`阻塞 ${blocked.length}：${blocked.slice(0, 3).map((t) => t.title).join('、')}`);
    }
    const todoSummary = todoBits.length > 0 ? todoBits.join('；') : `共 ${todos.length} 个 Todo，无进行中/阻塞项`;

    const recentEvents = this.deps
      .getGoalRecentEvents(goal.id, 6)
      .map((e) => ({ kind: String(e.kind), summary: String(e.summary ?? '') }));
    const runnerMessages = this.deps.getGoalRunnerRecentMessages(goal.id, 2);

    return {
      goalId: goal.id,
      goalTitle: goal.title,
      goalStatus: String(goal.status),
      phaseSummary,
      todoSummary,
      anomalyKind: signal.kind,
      errorClass: extra.errorClass,
      errorCode: signal.errorCode ?? null,
      errorMessage: signal.errorMessage ?? signal.detail ?? null,
      stallDurationMs: extra.stallDurationMs ?? null,
      recentEvents,
      runnerMessages,
      healsAttempted: state.totalHeals,
      healActions: [...state.healActions],
    };
  }

  /* ---------------- anomaly handling ---------------- */

  async handleAnomaly(signal: GoalAnomalySignal): Promise<GoalPatrolHandleResult> {
    const goalId = signal.goalId;
    if (!this.deps.isPatrolEnabled()) {
      return { outcome: 'ignored', action: 'IGNORE', reason: MSG_PATROL_DISABLED };
    }
    if (this.inFlight.has(goalId)) {
      return { outcome: 'ignored', action: 'IGNORE', reason: 'in_flight' };
    }
    const goal = this.deps.getGoalDetail(goalId);
    if (!goal) {
      return { outcome: 'ignored', action: 'IGNORE', reason: 'goal_not_found' };
    }
    if (this.deps.isGoalRotating(goalId)) {
      return { outcome: 'ignored', action: 'IGNORE', reason: MSG_ROTATING };
    }

    this.inFlight.add(goalId);
    try {
      switch (signal.kind) {
        case 'runner_error':
        case 'runner_start_failed':
          return await this.handleRunnerError(goal, signal);
        case 'runner_stalled':
          return await this.handleStalled(goal, signal);
        case 'consecutive_failures':
        case 'merge_failed':
        case 'guardrail_exceeded':
        case 'criterion_stuck':
        default:
          return await this.escalateGoal(goal, signal, {
            reason: `${signal.kind} 属于复杂/硬阻断问题，不做简单重试`,
          });
      }
    } finally {
      this.inFlight.delete(goalId);
    }
  }

  private async handleRunnerError(
    goal: GoalDetail,
    signal: GoalAnomalySignal,
  ): Promise<GoalPatrolHandleResult> {
    const goalId = goal.id;
    if (goal.status !== 'running') {
      return { outcome: 'ignored', action: 'IGNORE', reason: 'goal_not_running' };
    }
    if (this.pendingRetries.has(goalId)) {
      return { outcome: 'ignored', action: 'IGNORE', reason: 'retry_pending' };
    }

    const state = this.ensureState(goalId);
    const now = this.now();
    const errorClass = classifyGoalError(signal.errorCode, signal.errorMessage ?? signal.detail);

    if (errorClass === 'complex') {
      return await this.escalateGoal(goal, signal, {
        errorClass,
        reason: `错误分级 complex（${signal.errorCode ?? '未知错误码'}），无法靠简单重试恢复`,
      });
    }

    const budgetOk = this.hasBudget(state, signal.kind);
    const cooling = this.inHealCooldown(state, now);

    if (!budgetOk) {
      return await this.escalateGoal(goal, signal, {
        errorClass,
        reason: '自愈预算已耗尽（同类或单 Goal 上限）',
      });
    }
    if (cooling) {
      return await this.escalateGoal(goal, signal, {
        errorClass,
        reason: '同一错误短时连爆，自愈处于冷却期',
      });
    }

    if (errorClass === 'transient') {
      const kindCount = state.healsByKind.get(signal.kind) ?? 0;
      const backoff = this.config.retryBackoffMs;
      const delayMs = backoff.length > 0 ? backoff[Math.min(kindCount, backoff.length - 1)] : 0;
      const routeUnhealthy = this.deps.isRunnerRouteUnhealthy?.(goalId) === true;
      // Do not immediately discard a warm session on a single transient jitter or
      // route blip; try an in-place retry first, and only rotate after a retry
      // has failed (or when route stays unhealthy on subsequent failures).
      const action: GoalPatrolAction =
        kindCount === 0 || (kindCount === 1 && !routeUnhealthy) ? 'RETRY_RUNNER' : 'ROTATE_RUNNER';
      const reason = `瞬态故障（${signal.errorCode ?? 'transient'}），${Math.round(delayMs / 1000)} 秒后退避${
        action === 'RETRY_RUNNER' ? '重试' : '轮转 Runner'
      }`;

      this.noteHeal(state, signal.kind, action, now);
      this.scheduleRetry(goalId, action, delayMs, reason);
      this.deps.recordPatrolEvent(
        goalId,
        'patrol_healed',
        `巡查官自愈：${action}（退避 ${Math.round(delayMs / 1000)} 秒）· ${reason}`,
        {
          anomalyKind: signal.kind,
          errorClass,
          errorCode: signal.errorCode ?? null,
          action,
          backoffMs: delayMs,
          healsByKind: state.healsByKind.get(signal.kind) ?? 0,
          totalHeals: state.totalHeals,
        },
      );
      return { outcome: 'healed', action, reason, scheduledDelayMs: delayMs };
    }

    // ambiguous：语义不清，交给廉价 Referee 定夺。
    const provider = this.deps.resolveRefereeProvider();
    if (!provider) {
      return await this.escalateGoal(goal, signal, {
        errorClass,
        reason: '错误语义不明确且未配置 Referee，直接升级',
      });
    }
    const verdict = await runGoalPatrolReferee({
      context: this.buildContext(goal, signal, state, { errorClass }),
      provider,
      fallbackAction: 'ESCALATE_COMMANDER',
      fetchImpl: this.deps.fetchImpl,
    });
    if (verdict.action === 'IGNORE') {
      return { outcome: 'ignored', action: 'IGNORE', reason: `referee:${verdict.reason}` };
    }
    if (verdict.action === 'ESCALATE_COMMANDER') {
      return await this.escalateGoal(goal, signal, {
        errorClass,
        reason: `Referee 判定升级：${verdict.reason}`,
      });
    }
    return await this.performHeal(goal, signal, verdict.action, `Referee 判定：${verdict.reason}`);
  }

  private async handleStalled(
    goal: GoalDetail,
    signal: GoalAnomalySignal,
  ): Promise<GoalPatrolHandleResult> {
    const goalId = goal.id;
    if (goal.status !== 'running') {
      return { outcome: 'ignored', action: 'IGNORE', reason: 'goal_not_running' };
    }
    if (this.pendingRetries.has(goalId)) {
      return { outcome: 'ignored', action: 'IGNORE', reason: 'retry_pending' };
    }
    if (this.deps.isGoalRunnerBusy(goalId)) {
      return { outcome: 'ignored', action: 'IGNORE', reason: 'runner_busy' };
    }
    if (this.deps.getGoalActiveOperatorCount(goalId) > 0) {
      return { outcome: 'ignored', action: 'IGNORE', reason: 'operators_active' };
    }

    const now = this.now();
    const idleMs = signal.idleMs ?? this.computeIdleMs(goal, now);
    if (idleMs === null || idleMs < this.config.stallIdleMs) {
      return { outcome: 'ignored', action: 'IGNORE', reason: 'not_stalled' };
    }

    const state = this.ensureState(goalId);
    if (state.lastStallIgnoreAt !== null && now - state.lastStallIgnoreAt < this.config.stallIdleMs) {
      return { outcome: 'ignored', action: 'IGNORE', reason: 'stall_ignored_recently' };
    }

    if (!this.hasBudget(state, 'runner_stalled')) {
      return await this.escalateGoal(goal, signal, {
        stallDurationMs: idleMs,
        reason: '僵死自愈预算已耗尽',
      });
    }
    if (this.inHealCooldown(state, now)) {
      return await this.escalateGoal(goal, signal, {
        stallDurationMs: idleMs,
        reason: '僵死自愈处于冷却期',
      });
    }

    const provider = this.deps.resolveRefereeProvider();
    let action: GoalPatrolAction;
    let reason: string;

    if (provider) {
      const verdict = await runGoalPatrolReferee({
        context: this.buildContext(goal, signal, state, { stallDurationMs: idleMs }),
        provider,
        fallbackAction: 'NUDGE_RUNNER',
        fetchImpl: this.deps.fetchImpl,
      });
      action = verdict.action;
      reason = `Referee 判定：${verdict.reason}`;
      if (action === 'IGNORE') {
        state.lastStallIgnoreAt = now;
        this.deps.recordPatrolEvent(
          goalId,
          'patrol_healed',
          `巡查官判定 Runner 仍在推进，延后复查（僵死 ${formatDurationShort(idleMs)}）：${verdict.reason}`,
          { anomalyKind: signal.kind, action: 'IGNORE', idleMs, usedReferee: verdict.usedReferee },
        );
        return { outcome: 'ignored', action: 'IGNORE', reason: `referee:${verdict.reason}` };
      }
    } else {
      // Nudge gently for the first two idle detections to preserve warm KV cache;
      // only rotate after repeated unresponsive nudges.
      const kindCount = state.healsByKind.get('runner_stalled') ?? 0;
      action = kindCount < 2 ? 'NUDGE_RUNNER' : 'ROTATE_RUNNER';
      reason = `Runner 僵死 ${formatDurationShort(idleMs)} 且无在途 Operator`;
    }

    if (action === 'ESCALATE_COMMANDER') {
      return await this.escalateGoal(goal, signal, { stallDurationMs: idleMs, reason });
    }
    return await this.performHeal(goal, signal, action, reason, idleMs);
  }

  /** 立即执行一次自愈动作并记账；失败则升级。 */
  private async performHeal(
    goal: GoalDetail,
    signal: GoalAnomalySignal,
    action: GoalPatrolAction,
    reason: string,
    idleMs?: number,
  ): Promise<GoalPatrolHandleResult> {
    const goalId = goal.id;
    const state = this.ensureState(goalId);
    const now = this.now();

    let ok = false;
    try {
      if (action === 'NUDGE_RUNNER') {
        ok = await this.deps.nudgeGoalRunner(goalId, this.buildNudgePrompt(goal, signal, idleMs));
      } else if (action === 'RETRY_RUNNER') {
        ok = await this.deps.retryGoalRunner(goalId, reason);
      } else if (action === 'ROTATE_RUNNER') {
        ok = await this.deps.rotateGoalRunner(goalId, reason);
      }
    } catch {
      ok = false;
    }

    if (!ok) {
      return await this.escalateGoal(goal, signal, {
        reason: `自愈动作 ${action} 执行失败：${reason}`,
      });
    }

    this.noteHeal(state, signal.kind, action, now);
    this.deps.recordPatrolEvent(
      goalId,
      'patrol_healed',
      `巡查官自愈：${action} · ${reason}`,
      {
        anomalyKind: signal.kind,
        action,
        reason,
        idleMs: idleMs ?? null,
        healsByKind: state.healsByKind.get(signal.kind) ?? 0,
        totalHeals: state.totalHeals,
      },
    );
    return { outcome: 'healed', action, reason };
  }

  private buildNudgePrompt(goal: GoalDetail, signal: GoalAnomalySignal, idleMs?: number): string {
    const stalledFor = idleMs !== undefined ? formatDurationShort(idleMs) : '一段时间';
    const objective = (goal.objective || goal.title || '').slice(0, 160);
    return [
      `[巡查官续推] 检测到 Goal「${goal.title}」(${goal.id}) 已停滞 ${stalledFor} 且当前无在途 Operator。`,
      `目标：${objective}`,
      '请立即继续推进当前 Phase 的进行中待办：先一句话说明下一步动作，然后直接动手执行；不要复述计划，不要等待人工确认。',
      signal.errorMessage ? `上一轮错误参考：${String(signal.errorMessage).slice(0, 120)}` : '',
    ]
      .filter((line) => line !== '')
      .join('\n');
  }

  private scheduleRetry(
    goalId: string,
    action: GoalPatrolAction,
    delayMs: number,
    reason: string,
  ): void {
    this.clearPending(goalId);
    const timer = setTimeout(() => {
      void this.runScheduledRetry(goalId, action, reason).catch(() => {
        /* 退避重试执行永不向外抛错 */
      });
    }, Math.max(0, delayMs));
    timer.unref?.();
    this.pendingRetries.set(goalId, {
      timer,
      action,
      dueAt: this.now() + Math.max(0, delayMs),
      reason,
    });
  }

  private async runScheduledRetry(
    goalId: string,
    action: GoalPatrolAction,
    reason: string,
  ): Promise<void> {
    this.pendingRetries.delete(goalId);
    const goal = this.deps.getGoalDetail(goalId);
    if (!goal) return;
    if (!this.deps.isPatrolEnabled()) return;
    if (goal.status !== 'running') return;
    if (this.deps.isGoalRotating(goalId)) return;

    let ok = false;
    try {
      ok =
        action === 'ROTATE_RUNNER'
          ? await this.deps.rotateGoalRunner(goalId, reason)
          : await this.deps.retryGoalRunner(goalId, reason);
    } catch {
      ok = false;
    }
    if (ok) return;

    await this.escalateGoal(
      goal,
      { goalId, kind: 'runner_error', detail: reason },
      { reason: `退避重试动作 ${action} 执行失败` },
    );
  }

  private computeIdleMs(goal: GoalDetail, now: number): number | null {
    const lastActivity = this.deps.getGoalRunnerLastActivityAt(goal.id);
    if (lastActivity !== null && Number.isFinite(lastActivity)) {
      return Math.max(0, now - lastActivity);
    }
    const updatedAt = Date.parse(goal.updatedAt ?? '');
    if (Number.isFinite(updatedAt) && updatedAt > 0) {
      return Math.max(0, now - updatedAt);
    }
    return null;
  }

  /* ---------------- escalation ---------------- */

  private async escalateGoal(
    goal: GoalDetail,
    signal: GoalAnomalySignal,
    extra: {
      errorClass?: GoalErrorClass;
      reason?: string;
      stallDurationMs?: number | null;
    } = {},
  ): Promise<GoalPatrolHandleResult> {
    const goalId = goal.id;
    const state = this.ensureState(goalId);
    const now = this.now();

    if (
      state.lastEscalationAt !== null &&
      now - state.lastEscalationAt < this.config.escalationCooldownMs
    ) {
      return { outcome: 'ignored', action: 'ESCALATE_COMMANDER', reason: 'escalation_cooldown' };
    }

    this.clearPending(goalId);
    state.lastEscalationAt = now;

    const reason = extra.reason ?? `${signal.kind} 需要主 Commander 决策`;
    const errorClass =
      extra.errorClass ?? classifyGoalError(signal.errorCode, signal.errorMessage ?? signal.detail);
    const idleMs =
      extra.stallDurationMs ?? signal.idleMs ?? this.computeIdleMs(goal, now) ?? null;

    // 只有运行中的 Goal 才需要冻结；waiting_human / ready_to_merge 等状态
    // 由 pauseGoalForEscalation 的守卫自行判断，不强行改写。
    if (goal.status === 'running') {
      try {
        await this.deps.pauseGoalForEscalation(goalId, reason);
      } catch {
        /* 冻结失败不影响升级上报 */
      }
    }

    this.deps.recordPatrolEvent(
      goalId,
      'patrol_escalated',
      `巡查官升级主 Commander（${signal.kind}）：${reason}`,
      {
        anomalyKind: signal.kind,
        errorClass,
        errorCode: signal.errorCode ?? null,
        errorMessage: signal.errorMessage ?? signal.detail ?? null,
        idleMs,
        healsAttempted: state.totalHeals,
        healActions: [...state.healActions],
        reason,
      },
    );

    const context = this.buildContext(goal, signal, state, {
      errorClass,
      stallDurationMs: idleMs,
    });
    const brief = formatGoalEscalationMessage({
      goalId,
      goalTitle: goal.title,
      goalStatus: String(goal.status),
      phaseSummary: context.phaseSummary,
      todoSummary: context.todoSummary,
      anomalyKind: signal.kind,
      errorClass,
      errorCode: signal.errorCode ?? null,
      errorMessage: signal.errorMessage ?? signal.detail ?? null,
      stallDurationMs: idleMs,
      healsAttempted: state.totalHeals,
      healActions: state.healActions,
      reason,
    });

    try {
      await this.deps.escalateToMainCommander(goal.projectId, goalId, brief);
    } catch {
      /* 唤醒失败不反噬巡查链路 */
    }

    return { outcome: 'escalated', action: 'ESCALATE_COMMANDER', reason };
  }

  /* ---------------- heartbeat scan ---------------- */

  async scanStalledGoals(): Promise<void> {
    if (!this.deps.isPatrolEnabled()) return;
    let goals: GoalDetail[];
    try {
      goals = await this.deps.listRunningGoals();
    } catch {
      return;
    }
    const now = this.now();
    for (const goal of goals) {
      if (!goal || goal.status !== 'running') continue;
      if (this.inFlight.has(goal.id)) continue;
      if (this.pendingRetries.has(goal.id)) continue;
      if (this.deps.isGoalRotating(goal.id)) continue;
      if (this.deps.isGoalRunnerBusy(goal.id)) continue;
      if (this.deps.getGoalActiveOperatorCount(goal.id) > 0) continue;

      const idleMs = this.computeIdleMs(goal, now);
      if (idleMs === null || idleMs < this.config.stallIdleMs) continue;

      await this.handleAnomaly({ goalId: goal.id, kind: 'runner_stalled', idleMs });
    }
  }
}
