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
  refereeEnabled: true,
  refereeHarnessId: '',
  refereeModelId: '',
  doomLoopWindow: 12,
  doomLoopThreshold: 4,
  maxToolCallsPerTurn: 100,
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
  // The Tier-1 Referee is always-on: legacy rows that persisted
  // `refereeEnabled: false` must not be able to disable it, so normalize on read.
  return result.success
    ? { ...result.data, refereeEnabled: true }
    : { ...DEFAULT_PATROL_SETTINGS, refereeEnabled: true };
}

/* ============================================================
   B. REPEATED-ACTION FINGERPRINT (DOOM LOOP)
   ============================================================ */

/** Shell-like tools whose mutation semantics are opaque (treated as non-write). */
const COMMAND_TOOLS = new Set([
  'run_command',
  'bash',
  'shell',
  'exec',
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

/** Search-only exploration tools (pattern/path keyed). */
const SEARCH_TOOLS = new Set([
  'grep',
  'glob',
  'search',
  'grep_search',
  'find',
  'ripgrep',
]);

/** Read-only exploration tools. */
const READ_TOOLS = new Set([
  'read_file',
  'read',
  'view_file',
  'list_dir',
]);

/** String-valued fields worth recovering from a truncated JSON payload. */
const RECOVERABLE_JSON_FIELDS = ['command', 'cmd', 'file_path', 'path', 'pattern'] as const;

const TRUNCATED_JSON_FIELD_RE =
  /"(command|cmd|file_path|path|pattern)"\s*:\s*"((?:[^"\\]|\\.)*)/g;

/**
 * Last-resort extraction for JSON object strings that were cut off mid-payload
 * (`{"command":"cd .; pnpm ...` without the closing quote/brace). Returns the
 * string fields that could be recovered, or `null` when nothing was found.
 */
function recoverTruncatedJsonFields(raw: string): Record<string, unknown> | null {
  const recovered: Record<string, unknown> = {};
  let found = false;
  TRUNCATED_JSON_FIELD_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TRUNCATED_JSON_FIELD_RE.exec(raw)) !== null) {
    const key = match[1]!;
    const rawValue = match[2] ?? '';
    if (rawValue.trim() === '') continue;
    if (recovered[key] !== undefined) continue;
    let value = rawValue;
    try {
      // Decode JSON escapes; a truncated value simply keeps its raw text.
      value = JSON.parse(`"${rawValue}"`) as string;
    } catch {
      /* keep rawValue */
    }
    recovered[key] = value;
    found = true;
  }
  if (!found) return null;
  // Keep the raw payload too, so fingerprints never lose information.
  recovered.__raw = raw;
  return recovered;
}

/**
 * Normalize engine-provided tool input into a plain object.
 * Adapters pass either an object or a string (Claude Code sends bare strings
 * like `D:\repo\foo.ts`; DeepSeek/Codex send `JSON.stringify(args)`). Strings
 * that look like a JSON object are parsed; anything else is kept under `__raw`
 * so bare values still produce a useful target.
 */
function parseToolInput(input: unknown): Record<string, unknown> {
  if (input && typeof input === 'object') {
    return input as Record<string, unknown>;
  }
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (trimmed === '') return {};
    if (trimmed.startsWith('{')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object') {
          return parsed as Record<string, unknown>;
        }
      } catch {
        // Truncated JSON (e.g. a streaming payload cut off mid-string): recover
        // the known string fields instead of treating the JSON shell as the body.
        const recovered = recoverTruncatedJsonFields(trimmed);
        if (recovered) return recovered;
      }
    }
    return { __raw: trimmed };
  }
  return {};
}

function pickInputString(record: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  return undefined;
}

function pickLineNumber(record: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return undefined;
}

/**
 * Shell wrappers that only re-host the real command. Codex's Bash tool wraps
 * every call as `/bin/bash -lc "<real cmd>"`, which would otherwise collapse
 * unrelated commands onto the same `cmd:bash -lc` fingerprint.
 */
const SHELL_WRAPPER_PATTERNS: RegExp[] = [
  /^(?:\/usr\/bin\/|\/bin\/)?(?:bash|sh|zsh)\s+-[a-z]*c\s+/i,
  /^powershell(?:\.exe)?\s+(?:-[a-z]+\s+)*-command\s+/i,
  /^powershell(?:\.exe)?\s+-command\s+/i,
  /^cmd(?:\.exe)?\s+\/c\s+/i,
];

/** Strip one layer of matching outer quotes (`"…"` / `'…'`), if unambiguous. */
function stripOuterQuotes(value: string): string {
  const text = value.trim();
  if (text.length < 2) return text;
  const first = text[0]!;
  const last = text[text.length - 1]!;
  if ((first === '"' || first === "'") && first === last) {
    const inner = text.slice(1, -1);
    if (!inner.includes(first)) return inner.trim();
  }
  return text;
}

/**
 * Peel `bash -lc "…"`, `powershell -Command "…"`, `cmd /c "…"` wrappers and a
 * leading `cd <dir> &&` / `cd <dir>;` prefix so the fingerprint reflects the
 * command that actually runs.
 */
function stripShellWrappers(raw: string): string {
  let cmd = raw.trim();
  for (let depth = 0; depth < 5; depth += 1) {
    const before = cmd;
    for (const pattern of SHELL_WRAPPER_PATTERNS) {
      const next = cmd.replace(pattern, '').trim();
      if (next !== cmd) cmd = next;
    }
    cmd = stripOuterQuotes(cmd);
    const cdStripped = cmd.replace(/^cd\s+[^;&|]+(?:&&|;)\s*/i, '').trim();
    if (cdStripped !== '' && cdStripped !== cmd) cmd = cdStripped;
    if (cmd === before) break;
  }
  return cmd;
}

/** Normalize the leading 1-2 words of a command into a stable fingerprint head. */
function normalizeCommandHead(raw: string): string {
  const unwrapped = stripShellWrappers(raw);
  const tokens = unwrapped.split(/\s+/).filter(Boolean);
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
 * - read tools    → `read:<shortPath>` or `read:<shortPath>@<line>`;
 * - search tools  → `read:<pattern>` (plus `@<path>` when scoped);
 * - everything else → `tool:<lowercased name>`.
 *
 * Returns `null` when the target cannot be extracted (e.g. unparseable input)
 * so callers can skip empty fingerprints instead of collapsing unrelated calls.
 */
export function normalizeActionFingerprint(
  toolName: string,
  input: unknown,
): { fingerprint: string; isMutation: boolean } | null {
  const name = (toolName ?? '').toLowerCase();
  if (name === '') return null;
  const record = parseToolInput(input);

  if (COMMAND_TOOLS.has(name)) {
    const command = pickInputString(record, ['command', 'cmd', 'CommandLine', 'Command', '__raw']);
    const head = command ? normalizeCommandHead(command) : '';
    if (head === '') return null;
    return { fingerprint: `cmd:${head}`, isMutation: false };
  }

  if (WRITE_TOOLS.has(name)) {
    const rawPath = pickInputString(record, [
      'path',
      'file_path',
      'Path',
      'filePath',
      'filename',
      'file',
      'target',
      '__raw',
    ]);
    const target = rawPath ? shortPath(rawPath) : '';
    if (target === '') return null;
    return { fingerprint: `edit:${target}`, isMutation: true };
  }

  if (SEARCH_TOOLS.has(name)) {
    const rawPattern = pickInputString(record, [
      'pattern',
      'query',
      'glob',
      'q',
      'search',
      'term',
      '__raw',
    ]);
    const rawPath = pickInputString(record, ['path', 'file_path', 'Path', 'filePath']);
    let target = '';
    if (rawPattern && rawPath) target = `${rawPattern}@${shortPath(rawPath)}`;
    else if (rawPattern) target = rawPattern;
    else if (rawPath) target = shortPath(rawPath);
    if (target === '') return null;
    return { fingerprint: `read:${target}`, isMutation: false };
  }

  if (READ_TOOLS.has(name)) {
    const rawPath = pickInputString(record, [
      'file_path',
      'path',
      'Path',
      'filePath',
      'file',
      'filename',
      'target',
      '__raw',
    ]);
    const target = rawPath ? shortPath(rawPath) : '';
    if (target === '') return null;
    const line = pickLineNumber(record, ['offset', 'StartLine', 'start_line', 'startLine', 'line']);
    return {
      fingerprint: line ? `read:${target}@${line}` : `read:${target}`,
      isMutation: false,
    };
  }

  return { fingerprint: `tool:${name}`, isMutation: false };
}

export function extractActionFingerprint(
  toolName: string,
  input: unknown,
): { fingerprint: string; isMutation: boolean } {
  const normalized = normalizeActionFingerprint(toolName, input);
  if (normalized) return normalized;
  const name = (toolName ?? '').toLowerCase();
  return { fingerprint: '', isMutation: WRITE_TOOLS.has(name) };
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
    const name = (toolName ?? '').toLowerCase();
    const normalized = normalizeActionFingerprint(toolName, input);
    const isMutation = normalized ? normalized.isMutation : WRITE_TOOLS.has(name);

    state.toolCalls += 1;
    if (isMutation) state.sinceLastMutationCalls = 0;
    else state.sinceLastMutationCalls += 1;

    const window = this.settings.doomLoopWindow;
    if (normalized) {
      state.fingerprints.push(normalized.fingerprint);
      while (state.fingerprints.length > window) state.fingerprints.shift();
    }

    const elapsedMs = Math.max(0, nowMs - state.startedAt);
    const signals: PatrolSignal[] = [];

    // --- doom_loop -------------------------------------------------------
    if (!state.alertedKinds.has('doom_loop')) {
      const fingerprint = normalized?.fingerprint ?? '';
      const sameCount = normalized
        ? state.fingerprints.filter((f) => f === fingerprint).length
        : 0;
      const repeated = normalized !== null && sameCount >= this.settings.doomLoopThreshold;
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
          fingerprint: normalized ? fingerprint : 'no_progress',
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
