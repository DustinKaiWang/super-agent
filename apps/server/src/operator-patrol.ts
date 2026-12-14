/**
 * Operator patrol (两级巡视系统).
 *
 * Phase 1 — deterministic, zero-cost heuristics run in-process:
 *   - repeated-action fingerprinting ("doom loop") on a sliding window;
 *   - a per-turn hard budget on tool calls and elapsed wall-clock time.
 *
 * Phase 2 — a cheap "referee" model performs a single compact health check and
 * returns a structured verdict (CONTINUE / WARN_COMMANDER / ABORT_AND_REPORT).
 *
 * Everything here is pure / dependency-free (Node 22 built-ins only) so it can
 * be unit-tested without a database, network or orchestrator.
 */

import { PatrolSettingsSchema } from '@super-agent/protocol';
import type {
  OperatorWarningKind,
  PatrolRefereeAction,
  PatrolSettings,
} from '@super-agent/protocol';

/* ============================================================
   A. DEFAULT SETTINGS & SAFE DESERIALIZATION
   ============================================================ */

export const DEFAULT_PATROL_SETTINGS: PatrolSettings = {
  refereeEnabled: false,
  refereeHarnessId: '',
  refereeModelId: '',
  doomLoopWindow: 12,
  doomLoopThreshold: 4,
  maxToolCallsPerTurn: 60,
  maxTurnDurationMs: 1_200_000,
};

/**
 * Parse a `PatrolSettings` JSON blob read from the DB. Missing fields fall back
 * to defaults; malformed JSON or invalid values return the full defaults. Never
 * throws — a bad settings row must not take the patrol path down.
 */
export function parsePatrolSettings(rawJson: string | null | undefined): PatrolSettings {
  if (!rawJson || rawJson.trim() === '') return { ...DEFAULT_PATROL_SETTINGS };
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { ...DEFAULT_PATROL_SETTINGS };
  }
  const result = PatrolSettingsSchema.safeParse(parsed);
  return result.success ? result.data : { ...DEFAULT_PATROL_SETTINGS };
}

/* ============================================================
   B. REPEATED-ACTION FINGERPRINT (DOOM LOOP)
   ============================================================ */

/** Shell-like tools whose mutation semantics are opaque (treated as non-write). */
const COMMAND_TOOLS = new Set([
  'run_command',
  'bash',
  'shell',
  'exec_command',
  'execute_command',
  'terminal',
]);

/** Tools that change files on disk (Windows-style names accepted). */
const WRITE_TOOLS = new Set([
  'write_file',
  'edit_file',
  'apply_patch',
  'replace_file',
  'create_file',
  'write',
  'edit',
  'multiedit',
]);

/** Read-only exploration tools. */
const READ_TOOLS = new Set([
  'read_file',
  'read',
  'grep',
  'glob',
  'search',
  'list_dir',
  'find',
]);

function pickInputString(input: unknown, keys: string[]): string | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const record = input as Record<string, unknown>;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  return undefined;
}

/** Normalize the leading 1-2 words of a command into a stable fingerprint head. */
function normalizeCommandHead(raw: string): string {
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  const words: string[] = [];
  for (const token of tokens) {
    // Drop surrounding quotes.
    let word = token.replace(/^['"]+/, '').replace(/['"]+$/, '');
    // Strip a path prefix (`/usr/bin/node`, `.\\bin\\pnpm` → `node`, `pnpm`).
    if (word.includes('/') || word.includes('\\')) {
      const segments = word.split(/[\\/]/).filter(Boolean);
      if (segments.length > 0) word = segments[segments.length - 1]!;
    }
    word = word.toLowerCase();
    if (word === '') continue;
    // Skip bare numeric arguments — they carry no stable command identity.
    if (/^\d+$/.test(word)) continue;
    words.push(word);
    if (words.length >= 2) break;
  }
  return words.join(' ');
}

/** Unify separators and keep only the final two path segments. */
function shortPath(rawPath: string): string {
  const parts = rawPath.replace(/\\/g, '/').split('/').filter(Boolean);
  if (parts.length === 0) return '';
  return parts.slice(-2).join('/');
}

/**
 * Derive a stable action fingerprint from a tool call.
 * - command tools → `cmd:<head>` (e.g. `cmd:node -e`, `cmd:pnpm test`);
 * - write tools   → `edit:<shortPath>`, flagged as a mutation;
 * - read tools    → `read:<target>`;
 * - everything else → `tool:<lowercased name>`.
 */
export function extractActionFingerprint(
  toolName: string,
  input: unknown,
): { fingerprint: string; isMutation: boolean } {
  const name = (toolName ?? '').toLowerCase();

  if (COMMAND_TOOLS.has(name)) {
    const command = pickInputString(input, ['command', 'cmd', 'CommandLine', 'Command']);
    return {
      fingerprint: `cmd:${command ? normalizeCommandHead(command) : ''}`,
      isMutation: false,
    };
  }

  if (WRITE_TOOLS.has(name)) {
    const rawPath = pickInputString(input, ['path', 'file_path', 'Path', 'filePath', 'filename']);
    return {
      fingerprint: `edit:${rawPath ? shortPath(rawPath) : ''}`,
      isMutation: true,
    };
  }

  if (READ_TOOLS.has(name)) {
    const rawPath = pickInputString(input, ['path', 'file_path', 'Path', 'filePath']);
    const rawQuery = pickInputString(input, ['query', 'pattern', 'q', 'glob', 'search', 'term']);
    const target = rawPath ? shortPath(rawPath) : (rawQuery ?? '');
    return {
      fingerprint: `read:${target.slice(0, 24)}`,
      isMutation: false,
    };
  }

  return { fingerprint: `tool:${name}`, isMutation: false };
}

/* ============================================================
   B. PER-TURN TRACKER (doom loop + hard budget)
   ============================================================ */

export interface PatrolTrackerOptions {
  settings?: Partial<PatrolSettings>;
}

export interface PatrolTrackerStartOptions {
  readOnly?: boolean;
  /** Epoch millis used as the turn start; defaults to `Date.now()`. */
  nowMs?: number;
}

/** A signal emitted by the tracker for the orchestrator to turn into a warning. */
export interface PatrolSignal {
  kind: OperatorWarningKind;
  detail: string;
  fingerprint: string;
  toolCalls: number;
  elapsedMs: number;
}

interface SessionState {
  readOnly: boolean;
  fingerprints: string[];
  toolCalls: number;
  sinceLastMutationCalls: number;
  alertedKinds: Set<OperatorWarningKind>;
  startedAt: number;
}

export class OperatorPatrolTracker {
  private readonly settings: PatrolSettings;
  private readonly sessions = new Map<string, SessionState>();

  constructor(options: PatrolTrackerOptions = {}) {
    this.settings = { ...DEFAULT_PATROL_SETTINGS, ...options.settings };
  }

  /** Arm a fresh turn for a session, resetting all counters and dedupe state. */
  start(sessionId: string, options: PatrolTrackerStartOptions = {}): void {
    this.sessions.set(sessionId, {
      readOnly: options.readOnly ?? false,
      fingerprints: [],
      toolCalls: 0,
      sinceLastMutationCalls: 0,
      alertedKinds: new Set(),
      startedAt: options.nowMs ?? Date.now(),
    });
  }

  /**
   * Record a tool call and return any signals it triggers (usually empty).
   * Each kind (`doom_loop`, `budget_exceeded`) fires at most once per turn.
   */
  recordToolCall(
    sessionId: string,
    toolName: string,
    input: unknown,
    nowMs: number = Date.now(),
  ): PatrolSignal[] {
    const state = this.ensureState(sessionId, nowMs);
    const { fingerprint, isMutation } = extractActionFingerprint(toolName, input);

    state.toolCalls += 1;
    if (isMutation) state.sinceLastMutationCalls = 0;
    else state.sinceLastMutationCalls += 1;

    const window = this.settings.doomLoopWindow;
    state.fingerprints.push(fingerprint);
    while (state.fingerprints.length > window) state.fingerprints.shift();

    const elapsedMs = Math.max(0, nowMs - state.startedAt);
    const signals: PatrolSignal[] = [];

    // --- doom_loop -------------------------------------------------------
    if (!state.alertedKinds.has('doom_loop')) {
      const sameCount = state.fingerprints.filter((f) => f === fingerprint).length;
      const repeated = sameCount >= this.settings.doomLoopThreshold;
      // Pure read-only tasks are exempt from the "no writes" rule to avoid
      // false positives while auditing / reading many files.
      const noWriteStreak =
        !state.readOnly &&
        state.sinceLastMutationCalls >= window &&
        state.toolCalls >= window;

      if (repeated || noWriteStreak) {
        state.alertedKinds.add('doom_loop');
        const detail = repeated
          ? `重复动作检测：窗口内「${fingerprint}」已出现 ${sameCount} 次`
          : `连续 ${state.sinceLastMutationCalls} 次工具调用均未修改文件，疑似空转`;
        signals.push({
          kind: 'doom_loop',
          detail,
          fingerprint,
          toolCalls: state.toolCalls,
          elapsedMs,
        });
      }
    }

    // --- budget_exceeded -------------------------------------------------
    const budget = this.evaluateBudget(state, nowMs, elapsedMs);
    if (budget) signals.push(budget);

    return signals;
  }

  /** Check the hard budget from a timer / event hook (no tool call involved). */
  checkDurationBudget(sessionId: string, nowMs: number = Date.now()): PatrolSignal | null {
    const state = this.sessions.get(sessionId);
    if (!state) return null;
    return this.evaluateBudget(state, nowMs, Math.max(0, nowMs - state.startedAt));
  }

  /** Disarm a session (turn finished, errored, stopped or deleted). */
  stop(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  /** Drop all state (server shutdown). */
  clear(): void {
    this.sessions.clear();
  }

  private ensureState(sessionId: string, nowMs: number): SessionState {
    let state = this.sessions.get(sessionId);
    if (!state) {
      state = {
        readOnly: false,
        fingerprints: [],
        toolCalls: 0,
        sinceLastMutationCalls: 0,
        alertedKinds: new Set(),
        startedAt: nowMs,
      };
      this.sessions.set(sessionId, state);
    }
    return state;
  }

  private evaluateBudget(
    state: SessionState,
    nowMs: number,
    elapsedMs: number,
  ): PatrolSignal | null {
    if (state.alertedKinds.has('budget_exceeded')) return null;

    const callLimit = this.settings.maxToolCallsPerTurn;
    const timeLimit = this.settings.maxTurnDurationMs;
    const callExceeded = callLimit > 0 && state.toolCalls >= callLimit;
    const timeExceeded = timeLimit > 0 && elapsedMs >= timeLimit;
    if (!callExceeded && !timeExceeded) return null;

    state.alertedKinds.add('budget_exceeded');
    const detail = callExceeded
      ? `单轮工具调用已达 ${state.toolCalls} 次（上限 ${callLimit}）`
      : `单轮执行时长已达 ${formatDuration(elapsedMs)}（上限 ${formatDuration(timeLimit)}）`;
    return {
      kind: 'budget_exceeded',
      detail,
      fingerprint: 'budget',
      toolCalls: state.toolCalls,
      elapsedMs: Math.max(0, nowMs - state.startedAt),
    };
  }
}

/* ============================================================
   C. PHASE 2 TIER-1 REFEREE (cheap model health check)
   ============================================================ */

export interface PatrolDigest {
  operatorId: string;
  title: string;
  anomalyKind: string;
  anomalyDetail: string;
  elapsedMs: number;
  toolCalls: number;
  failedToolCalls: number;
  recentActions: string[];
  recentMessages: string[];
}

/** Compact, bounded referee prompt (~800 chars total). */
export function buildRefereePrompt(digest: PatrolDigest): { system: string; user: string } {
  const system = [
    '你是 Super Agent 的巡检官（Referee），只做运行体检，绝不执行任务本身。',
    '根据 Operator 摘要判断其是否陷入异常（重复动作、无进展、预算超限等）。',
    '只返回一个 JSON 对象：',
    '{"action":"CONTINUE"|"WARN_COMMANDER"|"ABORT_AND_REPORT","reason":"不超过40字的中文原因"}',
    'CONTINUE=继续；WARN_COMMANDER=提醒指挥官；ABORT_AND_REPORT=立即中止并报告。',
    '禁止输出 JSON 之外的任何内容。',
  ].join('\n');

  const actions = digest.recentActions.slice(-5).join(' | ').slice(0, 160);
  const messages = digest.recentMessages.slice(-3).join(' | ').slice(0, 160);

  const rawUser = [
    `Operator：${digest.title}（${digest.operatorId}）`.slice(0, 120),
    `异常：${digest.anomalyKind} · ${digest.anomalyDetail.slice(0, 120)}`,
    `耗时 ${formatDuration(digest.elapsedMs)} · 工具 ${digest.toolCalls} 次 · 失败 ${digest.failedToolCalls} 次`,
    actions ? `最近动作：${actions}` : '',
    messages ? `最近输出：${messages}` : '',
    '请判断并仅返回 JSON。',
  ]
    .filter(Boolean)
    .join('\n');

  const maxTotal = 800;
  const overflow = system.length + rawUser.length - maxTotal;
  const user = overflow > 0 ? rawUser.slice(0, Math.max(0, rawUser.length - overflow)) : rawUser;
  return { system, user };
}

const REFEREE_ACTIONS = new Set<PatrolRefereeAction>([
  'CONTINUE',
  'WARN_COMMANDER',
  'ABORT_AND_REPORT',
]);

const FALLBACK_VERDICT: { action: PatrolRefereeAction; reason: string } = {
  action: 'WARN_COMMANDER',
  reason: '巡检模型输出无法解析，已转交 Commander 核查',
};

/**
 * Parse a referee reply into a verdict. Accepts plain JSON or a fenced
 * ```json block; any malformed / unknown output degrades safely to
 * `WARN_COMMANDER`.
 */
export function parseRefereeVerdict(rawText: string): {
  action: PatrolRefereeAction;
  reason: string;
} {
  if (!rawText || rawText.trim() === '') return { ...FALLBACK_VERDICT };

  let text = rawText.trim();
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) text = fenced[1]!.trim();

  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first >= 0 && last > first) text = text.slice(first, last + 1);

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ...FALLBACK_VERDICT };
  }
  if (!parsed || typeof parsed !== 'object') return { ...FALLBACK_VERDICT };

  const record = parsed as Record<string, unknown>;
  const actionRaw = typeof record.action === 'string' ? record.action.trim().toUpperCase() : '';
  if (!REFEREE_ACTIONS.has(actionRaw as PatrolRefereeAction)) return { ...FALLBACK_VERDICT };

  const reasonRaw = typeof record.reason === 'string' ? record.reason.trim() : '';
  const reason = (reasonRaw || '巡检模型未给出原因').slice(0, 80);
  return { action: actionRaw as PatrolRefereeAction, reason };
}

export interface PatrolRefereeProvider {
  adapterId: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  /** Optional JSON object string of extra request headers. */
  customHeaders?: string;
}

export interface RunPatrolRefereeParams {
  digest: PatrolDigest;
  provider: PatrolRefereeProvider;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface PatrolRefereeResult {
  action: PatrolRefereeAction;
  reason: string;
  usedReferee: boolean;
}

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
    // Ignore malformed custom headers — they must not break the request.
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
 * Run a single cheap-model referee call against an OpenAI-compatible
 * (`/chat/completions`) or Anthropic (`/v1/messages` when `adapterId ===
 * 'claude-code'`) endpoint. Any failure degrades safely to
 * `WARN_COMMANDER` with `usedReferee: false` — this function never throws.
 */
export async function runPatrolReferee(params: RunPatrolRefereeParams): Promise<PatrolRefereeResult> {
  const { digest, provider } = params;
  const timeoutMs = params.timeoutMs ?? 20_000;
  const fetchImpl = params.fetchImpl ?? fetch;
  const isAnthropic = provider.adapterId === 'claude-code';
  const { system, user } = buildRefereePrompt(digest);
  const base = stripTrailingSlash(provider.baseUrl ?? '');
  const custom = parseCustomHeaders(provider.customHeaders);

  try {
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
        max_tokens: 120,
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
        temperature: 0,
        max_tokens: 120,
        stream: false,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
      };
    }

    const signal = AbortSignal.timeout(timeoutMs);
    const response = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal,
    });
    if (!response.ok) throw new Error(`referee http ${response.status}`);

    const json = (await response.json()) as unknown;
    const text = isAnthropic ? extractAnthropicText(json) : extractOpenAIText(json);
    const verdict = parseRefereeVerdict(text);
    return { ...verdict, usedReferee: true };
  } catch {
    return { action: 'WARN_COMMANDER', reason: digest.anomalyDetail, usedReferee: false };
  }
}

/* ============================================================
   D. COMMANDER ALERT FORMATTING
   ============================================================ */

const KIND_LABELS: Record<OperatorWarningKind, string> = {
  consecutive_tool_failures: '连续工具失败',
  tool_loop: '工具循环',
  doom_loop: '重复动作死循环',
  long_running: '长时运行',
  budget_exceeded: '预算超限',
};

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0秒';
  if (ms < 60_000) return `${Math.round(ms / 1000)}秒`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return seconds > 0 ? `${minutes}分${seconds}秒` : `${minutes}分`;
}

export interface PatrolAlertParams {
  operatorId: string;
  title: string;
  kind: OperatorWarningKind;
  detail: string;
  action: PatrolRefereeAction;
  elapsedMs: number;
  toolCalls: number;
  failedToolCalls: number;
  recentActions?: string[];
  aborted?: boolean;
}

/** Build the compact (≤220 chars) system-event message sent to the Commander. */
export function formatPatrolAlertMessage(params: PatrolAlertParams): string {
  const header = params.aborted
    ? '[系统事件 · Operator 已自动熔断止损]'
    : '[系统事件 · Operator 运行异常预警]';
  const label = KIND_LABELS[params.kind] ?? params.kind;
  const lines = [
    header,
    `Operator「${params.title}」(${params.operatorId}) · ${label} · 处置 ${params.action}`,
    `耗时 ${formatDuration(params.elapsedMs)} · 工具 ${params.toolCalls} 次（失败 ${params.failedToolCalls}）`,
    `详情：${params.detail.slice(0, 80)}`,
  ];
  if (params.recentActions && params.recentActions.length > 0) {
    const recent = params.recentActions.slice(-3).map((a) => a.slice(0, 24)).join(' → ');
    lines.push(`最近动作：${recent}`);
  }
  const text = lines.join('\n');
  return text.length <= 220 ? text : `${text.slice(0, 219)}…`;
}
