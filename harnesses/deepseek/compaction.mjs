// Lightweight context auto-compaction helpers for the DeepSeek harness adapter.
// Zero-dependency Node >= 22 ESM: preserves the leading system message and the
// most recent complete semantic units (never splitting assistant(tool_calls)
// from its `tool` responses), replacing middle history with a summary.

export const DEFAULT_AUTO_COMPACT_TOKENS = 120000;
export const SUMMARY_MARKER = '[Auto-compacted conversation summary]';
const DEFAULT_KEEP_TAIL_UNITS = 2;
const SUMMARY_TIMEOUT_MS = 30_000;

// Precedence: provider.autoCompactTokens (finite positive number)
// > DEEPSEEK_AUTO_COMPACT_TOKENS > SUPER_AGENT_AUTO_COMPACT_TOKENS
// > 120000 default. `0` disables (null); invalid/negative values fall back.
export function resolveProviderAutoCompactTokens(provider) {
  const tokens = provider && typeof provider === 'object' ? provider.autoCompactTokens : undefined;
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens <= 0) return null;
  return Math.floor(tokens);
}

export function resolveAutoCompactTokens(env = process.env, provider = null) {
  const fromProvider = resolveProviderAutoCompactTokens(provider);
  if (fromProvider !== null) return fromProvider;
  let raw;
  for (const key of ['DEEPSEEK_AUTO_COMPACT_TOKENS', 'SUPER_AGENT_AUTO_COMPACT_TOKENS']) {
    let value;
    if (Object.prototype.hasOwnProperty.call(env, key)) {
      value = env[key];
    } else {
      const lower = key.toLowerCase();
      for (const [k, v] of Object.entries(env)) {
        if (k.toLowerCase() === lower) {
          value = v;
          break;
        }
      }
    }
    if (value !== undefined && String(value).trim() !== '') {
      raw = String(value).trim();
      break;
    }
  }
  if (raw === undefined) return DEFAULT_AUTO_COMPACT_TOKENS;
  if (!/^[+-]?\d+$/.test(raw)) return DEFAULT_AUTO_COMPACT_TOKENS;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) return DEFAULT_AUTO_COMPACT_TOKENS;
  if (n === 0) return null;
  return n;
}

// Conservative per-message token estimate (~3 chars per token + framing).
export function estimateMessageTokens(message) {
  if (!message || typeof message !== 'object') return 1;
  let chars = 0;
  const add = (value) => {
    if (typeof value === 'string') chars += value.length;
  };
  add(message.role);
  add(message.name);
  add(message.tool_call_id);
  if (typeof message.content === 'string') {
    add(message.content);
  } else if (Array.isArray(message.content)) {
    for (const part of message.content) {
      if (typeof part === 'string') add(part);
      else if (part && typeof part === 'object') {
        add(part.text);
        if (part.type === 'image_url') chars += 400;
      }
    }
  }
  if (Array.isArray(message.tool_calls)) {
    for (const tc of message.tool_calls) {
      if (!tc || typeof tc !== 'object') continue;
      add(tc.id);
      add(tc.type);
      if (tc.function && typeof tc.function === 'object') {
        add(tc.function.name);
        add(tc.function.arguments);
      }
    }
  }
  return Math.ceil(chars / 3) + 4;
}

export function estimateTokens(messages) {
  if (!Array.isArray(messages)) return 0;
  return messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0);
}

// Keep leading system messages plus the newest complete semantic units within
// maxMessages; never drops the latest message or splits assistant/tool pairs.
export function trimHistoryForPersistence(messages, maxMessages = 40) {
  const list = Array.isArray(messages) ? messages : [];
  const limit = Number.isInteger(maxMessages) && maxMessages > 0 ? maxMessages : 40;
  let systemCount = 0;
  while (systemCount < list.length && list[systemCount] && list[systemCount].role === 'system') systemCount += 1;
  const systemMessages = list.slice(0, systemCount).slice(0, limit);
  const budget = limit - systemMessages.length;
  if (budget <= 0) return systemMessages;
  const units = groupMessageUnits(list.slice(systemCount));
  const selected = [];
  let used = 0;
  for (let i = units.length - 1; i >= 0; i -= 1) {
    const size = units[i].length;
    if (selected.length > 0 && used + size > budget) break;
    selected.unshift(...units[i]);
    used += size;
    if (used >= budget) break;
  }
  return [...systemMessages, ...selected];
}

// Bundle each assistant(tool_calls) with immediately following tool messages so
// trimming at unit boundaries can never orphan a tool response.
export function groupMessageUnits(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const units = [];
  for (let i = 0; i < list.length; ) {
    const msg = list[i];
    if (msg && msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      let j = i + 1;
      while (j < list.length && list[j] && list[j].role === 'tool') j += 1;
      units.push(list.slice(i, j));
      i = j;
    } else {
      units.push([msg]);
      i += 1;
    }
  }
  return units;
}

function flattenContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (part && typeof part === 'object' ? part.text ?? part.type ?? '' : String(part)))
    .join(' ');
}

function oneLine(text, max = 240) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function messageSnippet(message) {
  if (!message || typeof message !== 'object') return '';
  const content = flattenContent(message.content);
  if (message.role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
    const names = message.tool_calls.map((tc) => tc?.function?.name || tc?.name || 'tool').join(', ');
    const args = message.tool_calls.map((tc) => tc?.function?.arguments || '').join(' ');
    return `assistant called ${names}(${oneLine(args, 160)})${content ? `: ${oneLine(content, 160)}` : ''}`;
  }
  if (message.role === 'tool') {
    return `tool result${message.tool_call_id ? ` (${message.tool_call_id})` : ''}: ${oneLine(content, 200)}`;
  }
  return `${message.role || 'message'}: ${oneLine(content, 220)}`;
}

// Deterministic fallback summary when the summary API is unavailable.
export function buildDeterministicSummary(messages, note = '') {
  const list = Array.isArray(messages) ? messages : [];
  const counts = {};
  const lines = [];
  for (const msg of list) {
    const role = String(msg?.role || 'message');
    counts[role] = (counts[role] || 0) + 1;
    if (lines.length < 24) lines.push(`- ${messageSnippet(msg)}`);
  }
  const tally = Object.entries(counts).map(([role, n]) => `${role}=${n}`).join(', ');
  const header = `${note ? `${note} ` : ''}Earlier conversation excerpt (${list.length} messages: ${tally}):`;
  return [header, ...lines].join('\n').slice(0, 4000);
}

function buildTranscript(messages, maxChars = 24000) {
  const text = (Array.isArray(messages) ? messages : [])
    .map((msg) => messageSnippet(msg).slice(0, 1200))
    .join('\n');
  if (text.length <= maxChars) return text;
  const headLen = Math.floor(maxChars * 0.4);
  return `${text.slice(0, headLen)}\n...[middle truncated]...\n${text.slice(-(maxChars - headLen))}`;
}

// Ask the same DeepSeek-compatible endpoint for a summary (no tools).
export async function summarizeWithApi(messages, options = {}) {
  const {
    endpoint,
    headers = {},
    model = 'deepseek-chat',
    fetchImpl = globalThis.fetch,
    timeoutMs = SUMMARY_TIMEOUT_MS,
  } = options;
  if (!endpoint || typeof fetchImpl !== 'function') throw new Error('summary endpoint unavailable');
  const body = {
    model,
    stream: false,
    messages: [
      {
        role: 'system',
        content:
          'You compact earlier coding-agent conversation history. Produce a concise, factual plain-text summary ' +
          'preserving goals, decisions, file paths, commands, errors, and pending tasks.',
      },
      {
        role: 'user',
        content: `Summarize this earlier conversation excerpt for continued work:\n\n${buildTranscript(messages)}`,
      },
    ],
  };
  const signal = typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined;
  const resp = await fetchImpl(endpoint, { method: 'POST', headers, body: JSON.stringify(body), signal });
  if (!resp || !resp.ok) throw new Error(`summary HTTP ${resp ? resp.status : 'unknown'}`);
  const data = await resp.json();
  const text = data?.choices?.[0]?.message?.content;
  if (typeof text !== 'string' || !text.trim()) throw new Error('empty summary');
  return text.trim();
}

// Returns a new messages array; never throws on summary failure.
export async function compactMessages(messages, options = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const keepTailUnits =
    Number.isInteger(options.keepTailUnits) && options.keepTailUnits >= 1
      ? options.keepTailUnits
      : DEFAULT_KEEP_TAIL_UNITS;
  let systemCount = 0;
  while (systemCount < list.length && list[systemCount] && list[systemCount].role === 'system') systemCount += 1;
  const systemMessages = list.slice(0, systemCount);
  const units = groupMessageUnits(list.slice(systemCount));
  const preTokens = estimateTokens(list);
  if (units.length <= keepTailUnits) {
    return {
      compacted: false,
      messages: list,
      summary: null,
      usedFallback: false,
      droppedMessages: 0,
      keptMessages: list.length - systemCount,
      preTokens,
      postTokens: preTokens,
    };
  }

  const middleMessages = units.slice(0, units.length - keepTailUnits).flat();
  const tailMessages = units.slice(units.length - keepTailUnits).flat();
  let summary = '';
  let usedFallback = false;
  try {
    if (typeof options.summarize === 'function') {
      const result = await options.summarize(middleMessages);
      if (typeof result === 'string' && result.trim()) summary = result.trim();
    } else if (options.endpoint) {
      summary = await summarizeWithApi(middleMessages, options);
    }
  } catch {
    summary = '';
  }
  if (!summary) {
    usedFallback = true;
    summary = buildDeterministicSummary(
      middleMessages,
      'Summary API unavailable; deterministic truncation summary.',
    );
  }

  const nextMessages = [
    ...systemMessages,
    { role: 'user', content: `${SUMMARY_MARKER}\n${summary}` },
    ...tailMessages,
  ];
  return {
    compacted: true,
    messages: nextMessages,
    summary,
    usedFallback,
    droppedMessages: middleMessages.length,
    keptMessages: tailMessages.length,
    preTokens,
    postTokens: estimateTokens(nextMessages),
  };
}
