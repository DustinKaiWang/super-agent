/**
 * 跨 Harness 自动交接引擎（Commander Handover Engine）。
 *
 * 目标：当 Commander 的当前引擎失效（L2 跨 Harness 故障转移）或用户手动切换
 * 引擎时，把「与引擎无关的客观事实」与「最近对话脉络」压缩成一份确定性的交接
 * 材料，注入新引擎的首轮上下文，避免重复派单 / 重复合并 / 重复排查。
 *
 * 设计约束：
 * 1. 零耦合：只依赖 Node 内建能力（快模型摘要走注入回调，由上层复用 Patrol 的
 *    运输层），不引用 orchestrator / db / protocol，可独立单测。
 * 2. 零崩溃：快模型不可用（未配置 / 超时 / 抛错 / 空输出）时降级为「客观事实骨架
 *    + 最近对话纯文本节选」，任何情况下都能产出可用交接材料。
 * 3. 客观事实永不依赖模型：`buildObjectiveFactSkeleton` 是纯函数、逐字节确定性，
 *    可脱离 LLM 单独注入。
 */

import type { DatabaseSync } from 'node:sqlite';

/* ============================================================
   A. 常量
   ============================================================ */

/** 快模型摘要调用的默认硬超时（毫秒）。 */
export const HANDOVER_DEFAULT_TIMEOUT_MS = 9_000;
/** 交接摘要默认字数上限。 */
export const HANDOVER_DEFAULT_MAX_SUMMARY_CHARS = 800;
/** 降级节选默认保留的最近对话轮数（6–8 轮之间）。 */
export const HANDOVER_DEFAULT_MAX_RECENT_MESSAGES = 8;
/** 降级节选里单条消息的默认截断长度。 */
export const HANDOVER_DEFAULT_MAX_MESSAGE_CHARS = 400;

/** 骨架里最多列出的 Operator 条数（超出折叠，避免上下文爆炸）。 */
const MAX_SKELETON_OPERATORS = 20;
/** 骨架里最多列出的本轮副作用条数。 */
const MAX_SKELETON_EFFECTS = 20;
/** 路由策略摘要的截断长度。 */
const MAX_ROUTING_POLICY_CHARS = 600;

/** 带副作用工具的中文动作标签（与 `### 本轮已落地操作` 区块对应）。 */
const SIDE_EFFECT_ACTION_LABELS: Record<string, string> = {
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

/* ============================================================
   B. 客观事实骨架
   ============================================================ */

/** Operator 快照（在途或近期结束），只保留与交接相关的字段。 */
export interface HandoverOperatorSnapshot {
  id: string;
  title: string;
  status: string;
  nodeId?: string | null;
  modelId?: string | null;
  branch?: string | null;
  summary?: string | null;
}

/** 本轮失败前已经成功执行的带副作用工具调用。 */
export interface HandoverSideEffect {
  /** MCP 工具名，例如 `dispatch_operator`。 */
  tool: string;
  /** 受影响的 Operator ID（若有）。 */
  operatorId?: string | null;
  /** 一行摘要（标题 / 分支 / 结果）。 */
  summary?: string | null;
  /** 可选显式动作标签；缺省时按工具名推导。 */
  outcome?: string | null;
  /** 可选发生时间（ISO 字符串）。 */
  at?: string | null;
}

export interface ObjectiveFactSkeletonInput {
  /** 项目名（必填）。 */
  projectName: string;
  /** 当前工作分支。 */
  workBranch?: string | null;
  /** 项目默认分支（可选，用于提示）。 */
  defaultBranch?: string | null;
  /** 当前工作分支是否受保护（`protectMainBranch`）。 */
  protectedBranch?: boolean;
  /** 路由策略（模型与 Harness 调度策略）摘要，长文本会被折叠截断。 */
  routingPolicySummary?: string | null;
  /** 在途 / 近期 Operator 列表。 */
  operators?: readonly HandoverOperatorSnapshot[];
  /** 本轮已经落地的带副作用操作；非空时生成显眼防重区块。 */
  turnSideEffects?: readonly HandoverSideEffect[];
  /** 可选时间戳（注入后骨架完全确定，便于单测）。 */
  now?: string | null;
}

function oneLine(input: string | null | undefined): string {
  return (input ?? '').replace(/\s+/g, ' ').trim();
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

function sideEffectLabel(effect: HandoverSideEffect): string {
  const byTool = SIDE_EFFECT_ACTION_LABELS[effect.tool.trim()];
  if (byTool) return byTool;
  const outcome = oneLine(effect.outcome ?? '');
  return outcome || '已执行';
}

/**
 * 生成「客观事实骨架」：紧凑、逐字节确定的 Markdown。
 *
 * 该函数是纯函数，不含时间/随机数（除非显式传入 `now`），因此同一输入永远
 * 产出同一文本，可直接做单测快照，也可以脱离 LLM 单独注入新引擎。
 */
export function buildObjectiveFactSkeleton(input: ObjectiveFactSkeletonInput): string {
  const lines: string[] = [];

  lines.push('## 客观事实骨架（系统生成，与引擎无关）');
  lines.push('');
  lines.push('### 项目与分支');
  lines.push(`- 项目：${oneLine(input.projectName) || '（未知项目）'}`);

  const workBranch = oneLine(input.workBranch ?? '');
  const protectNote =
    input.protectedBranch === undefined
      ? ''
      : input.protectedBranch
        ? '（受保护分支：禁止直接推送 / 直接提交）'
        : '（非保护分支）';
  lines.push(`- 当前工作分支：${workBranch ? `\`${workBranch}\`` : '（未切分支）'}${protectNote}`);
  if (input.defaultBranch) {
    lines.push(`- 默认分支：\`${oneLine(input.defaultBranch)}\``);
  }

  const policy = oneLine(input.routingPolicySummary ?? '');
  lines.push(`- 调度策略摘要：${policy ? clip(policy, MAX_ROUTING_POLICY_CHARS) : '（未配置）'}`);
  if (input.now) lines.push(`- 生成时间：${oneLine(input.now)}`);

  // —— 本轮已落地操作（防重区块，最显眼位置，紧跟项目信息）——
  const effects = (input.turnSideEffects ?? []).filter(
    (e): e is HandoverSideEffect => Boolean(e && oneLine(e.tool)),
  );
  if (effects.length > 0) {
    lines.push('');
    lines.push('### 本轮已落地操作（严禁重复执行）');
    lines.push(
      '> 以下带副作用的工具调用在本轮**已经成功执行**。新引擎不得再次执行同样的调用；' +
        '如需追加、修改或回滚，必须先向用户确认。',
    );
    for (const effect of effects.slice(0, MAX_SKELETON_EFFECTS)) {
      const tool = oneLine(effect.tool);
      const operatorId = oneLine(effect.operatorId ?? '');
      const idPart = operatorId ? ` Operator \`${operatorId}\`` : '';
      const summary = oneLine(effect.summary ?? '');
      const summaryPart = summary ? ` — ${clip(summary, 160)}` : '';
      lines.push(`- ${sideEffectLabel(effect)}（\`${tool}\`）${idPart}${summaryPart}`);
    }
    if (effects.length > MAX_SKELETON_EFFECTS) {
      lines.push(`- …其余 ${effects.length - MAX_SKELETON_EFFECTS} 条已落地操作已省略`);
    }
  }

  // —— Operator 状态 ——
  lines.push('');
  const operators = (input.operators ?? []).filter((o): o is HandoverOperatorSnapshot =>
    Boolean(o && oneLine(o.id)),
  );
  if (operators.length === 0) {
    lines.push('### Operator 状态');
    lines.push('- （当前无在途或近期 Operator）');
  } else {
    lines.push('### Operator 状态（在途 / 近期）');
    for (const op of operators.slice(0, MAX_SKELETON_OPERATORS)) {
      const parts = [
        `\`${oneLine(op.id)}\``,
        oneLine(op.title) || '（无标题）',
        `状态：${oneLine(op.status) || 'unknown'}`,
      ];
      const nodeId = oneLine(op.nodeId ?? '');
      if (nodeId) parts.push(`节点：${nodeId}`);
      const modelId = oneLine(op.modelId ?? '');
      if (modelId) parts.push(`模型：${modelId}`);
      const branch = oneLine(op.branch ?? '');
      if (branch) parts.push(`分支：\`${branch}\``);
      lines.push(`- ${parts.join(' ｜ ')}`);
      const summary = oneLine(op.summary ?? '');
      if (summary) lines.push(`  - 摘要：${clip(summary, 200)}`);
    }
    if (operators.length > MAX_SKELETON_OPERATORS) {
      lines.push(`- …其余 ${operators.length - MAX_SKELETON_OPERATORS} 个 Operator 已省略`);
    }
  }

  return `${lines.join('\n').trimEnd()}\n`;
}

/* ============================================================
   C. 交接摘要生成
   ============================================================ */

export interface HandoverMessageLike {
  role: string;
  text: string;
}

/** 快模型摘要回调：单轮、无工具、受 `AbortSignal` 硬超时约束。 */
export type HandoverSummarize = (prompt: string, signal: AbortSignal) => Promise<string>;

export interface GenerateHandoffBriefInput {
  /** 客观事实骨架输入。 */
  facts: ObjectiveFactSkeletonInput;
  /** 近期对话轮次（role / text）。 */
  recentMessages?: readonly HandoverMessageLike[];
  /** 快模型摘要回调；未提供则直接走确定性降级。 */
  summarize?: HandoverSummarize;
  /** 硬超时（毫秒），默认 `9000`。 */
  timeoutMs?: number;
  /** 摘要字数上限，默认 `800`。 */
  maxSummaryChars?: number;
  /** 参与摘要/节选的最近轮数，默认 `8`。 */
  maxRecentMessages?: number;
  /** 单条消息截断长度，默认 `400`。 */
  maxMessageChars?: number;
  /** 可选时钟注入（单测确定性用）。 */
  now?: () => number;
}

export type HandoffBriefMode = 'llm' | 'fallback';

export interface HandoffBrief {
  /** `llm` = 快模型摘要；`fallback` = 客观事实骨架 + 对话节选降级。 */
  mode: HandoffBriefMode;
  /** 叙事性交接摘要（LLM 输出或确定性对话节选）。 */
  summary: string;
  /** 客观事实骨架（始终存在，永不依赖模型）。 */
  objectiveFacts: string;
  /** 降级原因（仅 `mode === 'fallback'` 时存在）。 */
  fallbackReason?: string;
  /** 生成耗时（毫秒）。 */
  durationMs: number;
  /** LLM 输出是否被 `maxSummaryChars` 截断。 */
  truncated: boolean;
  /** 实际参与的对话消息条数。 */
  messageCount: number;
}

class HandoverTimeoutError extends Error {
  readonly timeoutMs: number;
  constructor(timeoutMs: number) {
    super(`handoff summary timed out after ${timeoutMs}ms`);
    this.name = 'HandoverTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function normalizeMessages(
  messages: readonly HandoverMessageLike[] | undefined,
  maxMessages: number,
  maxChars: number,
): Array<{ role: string; text: string }> {
  const out: Array<{ role: string; text: string }> = [];
  for (const message of messages ?? []) {
    if (!message) continue;
    const text = oneLine(typeof message.text === 'string' ? message.text : String(message.text ?? ''));
    if (!text) continue;
    const rawRole = oneLine(typeof message.role === 'string' ? message.role : '').toLowerCase();
    const role = rawRole === 'user' || rawRole === 'assistant' || rawRole === 'system' ? rawRole : 'other';
    out.push({ role, text: clip(text, maxChars) });
  }
  return out.slice(-maxMessages);
}

/** 构造送入快模型的单轮摘要 prompt（无工具）。 */
export function buildHandoffSummaryPrompt(params: {
  objectiveFacts: string;
  messages: ReadonlyArray<{ role: string; text: string }>;
  maxSummaryChars: number;
}): string {
  const { objectiveFacts, messages, maxSummaryChars } = params;
  const transcript =
    messages.length > 0
      ? messages.map((m) => `- [${m.role}] ${m.text}`).join('\n')
      : '（无最近对话记录）';

  return [
    '你是跨引擎交接摘要器。请把下面这段 Commander 会话压成一份给「新引擎」看的交接摘要。',
    '',
    '硬性要求：',
    `1. 总长度不超过 ${maxSummaryChars} 个字符，中文书写，不要 Markdown 标题。`,
    '2. 只复述材料里已有的事实，禁止推测、禁止补全、禁止声称执行过任何操作。',
    '3. 按这个顺序输出 4 段短句：用户在做什么 → 已完成 → 未完成 / 卡住的点 → 建议的下一步。',
    '4. 如果材料里出现「本轮已落地操作」，必须逐条保留 Operator ID 与动作，并注明不得重复执行。',
    '',
    '=== 客观事实骨架 ===',
    objectiveFacts.trim(),
    '',
    '=== 最近对话 ===',
    transcript,
    '',
    '现在直接输出摘要正文：',
  ].join('\n');
}

/** 规范化 LLM 输出：折叠空白、去壳、去空行噪声。 */
function normalizeLlmSummary(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.replace(/\r\n?/g, '\n').trim();
  const unfenced = trimmed
    .replace(/^```[a-zA-Z]*\n?/, '')
    .replace(/```$/, '')
    .trim();
  return unfenced
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function clipSummary(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  return { text: `${text.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`, truncated: true };
}

/** 确定性降级摘要：最近若干轮纯文本对话节选。 */
function buildFallbackSummary(messages: ReadonlyArray<{ role: string; text: string }>): string {
  if (messages.length === 0) {
    return '（无最近对话可节选；新引擎请仅依据上方客观事实骨架继续推进，并在动手前先向用户确认未决事项。）';
  }
  return messages.map((m) => `- [${m.role}] ${m.text}`).join('\n');
}

/**
 * 在硬超时内执行快模型摘要调用。超时会 `abort` 传入的 signal，
 * 并保证底层 promise 的后续落定不会产生未处理拒绝。
 */
async function runWithHardTimeout(
  summarize: HandoverSummarize,
  prompt: string,
  timeoutMs: number,
): Promise<string> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const guard = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new HandoverTimeoutError(timeoutMs));
    }, timeoutMs);
  });

  try {
    const task = Promise.resolve().then(() => summarize(prompt, controller.signal));
    return await Promise.race([task, guard]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * 生成交接摘要。
 *
 * - 提供 `summarize` 时：硬超时单轮无工具摘要，输出规范化并截断到 `maxSummaryChars`；
 * - 未提供 / 超时 / 抛错 / 空输出时：零崩溃降级为「客观事实骨架 + 最近 6–8 轮节选」，
 *   并通过 `mode: 'fallback'` 与 `fallbackReason` 明确标记。
 */
export async function generateHandoffBrief(input: GenerateHandoffBriefInput): Promise<HandoffBrief> {
  const clock = input.now ?? (() => Date.now());
  const startedAt = clock();
  const elapsed = (): number => Math.max(0, Math.round(clock() - startedAt));

  const maxSummaryChars = clampInt(input.maxSummaryChars, HANDOVER_DEFAULT_MAX_SUMMARY_CHARS, 80, 4_000);
  const maxRecent = clampInt(input.maxRecentMessages, HANDOVER_DEFAULT_MAX_RECENT_MESSAGES, 1, 20);
  const maxMessageChars = clampInt(input.maxMessageChars, HANDOVER_DEFAULT_MAX_MESSAGE_CHARS, 40, 2_000);
  const timeoutMs = clampInt(input.timeoutMs, HANDOVER_DEFAULT_TIMEOUT_MS, 1, 120_000);

  const objectiveFacts = buildObjectiveFactSkeleton(input.facts);
  const messages = normalizeMessages(input.recentMessages, maxRecent, maxMessageChars);

  const fallback = (fallbackReason: string): HandoffBrief => ({
    mode: 'fallback',
    summary: buildFallbackSummary(messages),
    objectiveFacts,
    fallbackReason,
    durationMs: elapsed(),
    truncated: false,
    messageCount: messages.length,
  });

  if (typeof input.summarize !== 'function') return fallback('summarize_unavailable');

  const prompt = buildHandoffSummaryPrompt({ objectiveFacts, messages, maxSummaryChars });
  try {
    const raw = await runWithHardTimeout(input.summarize, prompt, timeoutMs);
    const normalized = normalizeLlmSummary(raw);
    if (!normalized) return fallback('empty_summary');
    const { text, truncated } = clipSummary(normalized, maxSummaryChars);
    return {
      mode: 'llm',
      summary: text,
      objectiveFacts,
      durationMs: elapsed(),
      truncated,
      messageCount: messages.length,
    };
  } catch (error) {
    const reason =
      error instanceof HandoverTimeoutError
        ? `timeout_${timeoutMs}ms`
        : `summarize_failed: ${clip(oneLine(error instanceof Error ? error.message : String(error)), 120) || 'unknown'}`;
    return fallback(reason);
  }
}

/**
 * 把交接摘要包装成注入新 Harness 首轮的标准上下文指令块。
 * 输出与 `brief.mode` 对应：LLM 摘要或确定性降级节选都能生成完整指令。
 */
export function buildHandoverPromptPrefix(brief: HandoffBrief): string {
  const sourceLabel =
    brief.mode === 'llm'
      ? '快速模型摘要'
      : `确定性降级节选${brief.fallbackReason ? `（${brief.fallbackReason}）` : ''}`;

  const lines: string[] = [];
  lines.push('## 跨引擎自动交接上下文');
  lines.push('');
  lines.push('你在本轮接手一个由其他引擎中断的 Commander 会话。请先读完下面的交接材料，再继续推进任务。');
  lines.push('');
  lines.push(`### 交接摘要（来源：${sourceLabel}）`);
  lines.push(clipSummary(brief.summary.trim(), 8_000).text || '（无摘要）');
  lines.push('');
  lines.push(brief.objectiveFacts.trim());
  lines.push('');
  lines.push('### 交接纪律');
  lines.push('1. 上方「本轮已落地操作（严禁重复执行）」中的调用已在本轮生效：禁止重复派单、重复合并、重复停止或重复发送同一指令。');
  lines.push('2. 交接材料与用户最新指令冲突时，以用户最新指令为准，并先用一句话向用户确认差异。');
  lines.push('3. 缺失或不确定的信息，先调用只读工具（inspect / list 类）重新查证，不要凭空假设。');
  lines.push('4. 收尾时用一句结论汇报，并给出关键证据（Operator ID / 分支 / 文件路径）。');
  lines.push('');

  return lines.join('\n');
}

/* ============================================================
   D. 增量缓存存储
   ============================================================ */

export interface HandoverCacheEntry {
  sessionId: string;
  summary: string;
  lastMessageId: string | null;
  sourceHarnessId: string | null;
  updatedAt: string;
}

export interface SaveHandoverCacheInput {
  sessionId: string;
  summary: string;
  lastMessageId?: string | null;
  sourceHarnessId?: string | null;
  /** 缺省使用构造函数注入的时钟（默认 `new Date().toISOString()`）。 */
  updatedAt?: string;
}

/** 自建交接缓存表（幂等；表结构与 `commander_handover_cache` 约定一致）。 */
export function initHandoverSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS commander_handover_cache (
      session_id TEXT PRIMARY KEY,
      summary TEXT NOT NULL,
      last_message_id TEXT,
      source_harness_id TEXT,
      updated_at TEXT NOT NULL
    );
  `);
}

interface CacheRow {
  session_id: string;
  summary: string;
  last_message_id: string | null;
  source_harness_id: string | null;
  updated_at: string;
}

function rowToEntry(row: CacheRow): HandoverCacheEntry {
  return {
    sessionId: String(row.session_id),
    summary: String(row.summary ?? ''),
    lastMessageId: row.last_message_id === null || row.last_message_id === undefined
      ? null
      : String(row.last_message_id),
    sourceHarnessId:
      row.source_harness_id === null || row.source_harness_id === undefined
        ? null
        : String(row.source_harness_id),
    updatedAt: String(row.updated_at ?? ''),
  };
}

/**
 * 交接摘要增量缓存：`last_message_id` 未推进时直接复用缓存摘要，
 * 避免重复消耗快模型额度。
 */
export class HandoverCacheStore {
  private readonly db: DatabaseSync;
  private readonly now: () => string;

  constructor(db: DatabaseSync, now?: () => string) {
    this.db = db;
    this.now = now ?? (() => new Date().toISOString());
    initHandoverSchema(db);
  }

  /** 读取缓存；不存在返回 `null`。 */
  getCache(sessionId: string): HandoverCacheEntry | null {
    const row = this.db
      .prepare(
        'SELECT session_id, summary, last_message_id, source_harness_id, updated_at FROM commander_handover_cache WHERE session_id = ?',
      )
      .get(sessionId) as CacheRow | undefined;
    return row ? rowToEntry(row) : null;
  }

  /** 写入 / 覆盖缓存（UPSERT）。 */
  saveCache(input: SaveHandoverCacheInput): HandoverCacheEntry {
    const entry: HandoverCacheEntry = {
      sessionId: input.sessionId,
      summary: input.summary,
      lastMessageId: input.lastMessageId ?? null,
      sourceHarnessId: input.sourceHarnessId ?? null,
      updatedAt: input.updatedAt ?? this.now(),
    };
    this.db
      .prepare(
        `INSERT INTO commander_handover_cache
           (session_id, summary, last_message_id, source_harness_id, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           summary = excluded.summary,
           last_message_id = excluded.last_message_id,
           source_harness_id = excluded.source_harness_id,
           updated_at = excluded.updated_at`,
      )
      .run(
        entry.sessionId,
        entry.summary,
        entry.lastMessageId,
        entry.sourceHarnessId,
        entry.updatedAt,
      );
    return entry;
  }

  /**
   * 缓存是否仍然新鲜：缓存存在且（未知最新消息 ID 或与缓存记录的
   * `lastMessageId` 一致）时返回 `true`。新鲜即意味着可以直接秒级复用。
   */
  isCacheFresh(sessionId: string, latestMessageId?: string | null): boolean {
    const row = this.getCache(sessionId);
    if (!row) return false;
    const latest = (latestMessageId ?? '').trim();
    if (!latest) return true;
    return row.lastMessageId !== null && row.lastMessageId === latest;
  }

  /** 删除缓存（引擎切换失败、需要强制重算时使用）。 */
  deleteCache(sessionId: string): void {
    this.db.prepare('DELETE FROM commander_handover_cache WHERE session_id = ?').run(sessionId);
  }
}

/**
 * 便捷入口：缓存新鲜则直接复用，否则调用 `generate` 重算并回写缓存。
 * 命中缓存时不会触发快模型调用。
 */
export async function resolveHandoffBrief(params: {
  store: HandoverCacheStore;
  sessionId: string;
  latestMessageId?: string | null;
  sourceHarnessId?: string | null;
  generate: () => Promise<HandoffBrief>;
  /** 缓存命中的简报元信息（默认 `cached`）。 */
  onCacheHit?: (entry: HandoverCacheEntry) => void;
}): Promise<{ brief: HandoffBrief; cached: boolean }> {
  const { store, sessionId } = params;
  if (store.isCacheFresh(sessionId, params.latestMessageId)) {
    const entry = store.getCache(sessionId);
    if (entry) {
      params.onCacheHit?.(entry);
      return {
        brief: {
          mode: 'fallback',
          summary: entry.summary,
          objectiveFacts: '',
          fallbackReason: 'cache_hit',
          durationMs: 0,
          truncated: false,
          messageCount: 0,
        },
        cached: true,
      };
    }
  }

  const brief = await params.generate();
  store.saveCache({
    sessionId,
    summary: brief.summary,
    lastMessageId: params.latestMessageId ?? null,
    sourceHarnessId: params.sourceHarnessId ?? null,
  });
  return { brief, cached: false };
}
