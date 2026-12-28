/**
 * 纯函数：Operator 错误信息的结构化精简。
 *
 * 目标是把动辄 100KB+、包含大量 node_modules 内部调用栈与重复错误块的
 * 原始日志，压缩成可安全送入 Commander 上下文与前端时间线的短文本。
 * 不依赖任何运行时状态，便于单测。
 */
import { getSharedSecretRedactor } from './security/shared-redactor.js';

/** 脱敏占位符。 */
const REDACTED = '[REDACTED]';

/**
 * Rule A：Authorization 头 / 内联鉴权中的 `Bearer <token>`、`Basic <token>`。
 * 保留 scheme 与原空白，仅替换 token；token 为长度 >= 8 的非空白、非引号字符。
 */
const AUTH_HEADER_TOKEN_RE = /\b(Bearer|Basic)([ \t]+)([^\s'"]{8,})/gi;

/**
 * Rule B：常见前缀密钥（sk- / sk-ant- / sk-proj- / ghp_ / xoxb-）。
 * 前置边界要求非字母数字下划线（独立出现），主体为 [A-Za-z0-9._-]；
 * 含前缀总长 >= 12 才脱敏（在 replacer 中判定，避免误伤短标识）。
 */
const PREFIXED_SECRET_RE = /(?<![A-Za-z0-9_])(?:sk-ant-|sk-proj-|sk-|ghp_|xoxb-)[A-Za-z0-9._-]+(?![A-Za-z0-9_])/g;

/** 密钥尾部可能粘连句读（如 `key sk-xxxx.`），判定长度与替换时需剔除尾部句点。 */
function replacePrefixedSecret(match: string): string {
  const trailingDots = /[.]+$/.exec(match)?.[0] ?? '';
  const core = match.slice(0, match.length - trailingDots.length);
  if (core.length < 12) return match;
  return `${REDACTED}${trailingDots}`;
}

/**
 * Rule C：http/https/ws/wss URL 中的 userinfo 凭证。
 * 必须紧跟协议 `://`，且 userinfo 不允许跨过 `/`、`?`、`#`、`@`，
 * 因此普通邮箱（dev@example.com）与作用域包名（@super-agent/server）不会被误伤。
 */
const URL_USERINFO_RE = /\b((?:https?|wss?):\/\/)([^\s/?#@'"]+)@/gi;

/**
 * Rule D：URL Query 敏感参数值（api_key / apikey / access_token / token /
 * secret / password，不区分大小写）。参数名须整体匹配（要求紧跟 `=`），
 * 因此 `tokenizer=` 这类前缀相似词不受影响；值为空时保持不变。
 */
const URL_QUERY_SECRET_RE = /([?&](?:api_key|apikey|access_token|token|secret|password)=)([^&#\s'"]+)/gi;

/** 匹配 node_modules / .pnpm 内部调用栈帧（形如 `at foo (node_modules/...)`）。 */
function isInternalFrame(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.startsWith('at ')) return false;
  if (trimmed.includes('node_modules/') || trimmed.includes('node_modules\\')) return true;
  if (trimmed.includes('.pnpm/') || trimmed.includes('.pnpm\\')) return true;
  if (/^at\s+process\.processTicksAndRejections\b/.test(trimmed)) return true;
  return false;
}

/** 对行内容做轻量归一化，仅用于判重：折叠空白并把数字统一为占位符。 */
function normalizeKey(line: string): string {
  return line.trim().replace(/\s+/g, ' ').replace(/\d+/g, '#');
}

/**
 * 去重并合并重复行（含数字归一化后的近似重复行）。
 * - 长行（trim 后 >= 8 字符）重复出现时合并为一条并标注 `(×N)`；
 * - 短行保留原始重复次数，避免误伤代码片段；
 * - 连续空行折叠为单个空行。
 */
function dedupeLines(lines: string[]): string[] {
  const counts = new Map<string, number>();
  const display = new Map<string, string>();
  const order: string[] = [];
  const BLANK = '\u0000blank';

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (!counts.has(BLANK)) {
        counts.set(BLANK, 0);
        display.set(BLANK, '');
        order.push(BLANK);
      }
      counts.set(BLANK, counts.get(BLANK)! + 1);
      continue;
    }
    const key = normalizeKey(trimmed);
    if (!counts.has(key)) {
      counts.set(key, 0);
      display.set(key, line.replace(/\s+$/, ''));
      order.push(key);
    }
    counts.set(key, counts.get(key)! + 1);
  }

  const out: string[] = [];
  for (const key of order) {
    const count = counts.get(key)!;
    const text = display.get(key)!;
    if (key === BLANK) {
      if (out.length > 0 && out[out.length - 1] !== '') out.push('');
      continue;
    }
    if (count >= 2 && text.trim().length >= 8) {
      out.push(`${text} (×${count})`);
    } else {
      for (let i = 0; i < count; i++) out.push(text);
    }
  }
  return out;
}

/** 严格保证结果长度 <= maxChars，超长时截断并附省略提示。 */
function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const suffix = '\n…（内容过长已截断）';
  if (maxChars <= suffix.length) return text.slice(0, maxChars);
  return text.slice(0, maxChars - suffix.length) + suffix;
}

/**
 * 纯函数：把错误文本中的敏感凭证替换为 `[REDACTED]`。
 *
 * 覆盖 5 条规则（A~E）：Auth Header Token、常见前缀密钥、URL userinfo 凭证、
 * URL Query 敏感参数值，以及"不误伤普通文本 + 幂等"。必须在 dedupeLines / truncate
 * 之前调用：既避免截断出半截密钥导致漏脱敏，也让仅密钥不同的重复行归一化后能正确合并。
 */
export function redactErrorSecrets(raw: string): string {
  if (!raw) return '';
  // 先用进程级共享 redactor 抹掉「已注册的真实 Key」（服务端启动 / 凭据变更时同步），
  // 再跑下面的通用规则；已掩码值（`oc_s••••ok1Y`）与 `[REDACTED]` 不会被二次改写。
  let out = getSharedSecretRedactor().redactText(raw);

  // Rule A：Bearer / Basic token，保留 scheme 与原空白。
  out = out.replace(AUTH_HEADER_TOKEN_RE, (_m, scheme: string, space: string) => `${scheme}${space}${REDACTED}`);

  // Rule B：常见前缀密钥，含前缀总长 >= 12 才整体替换。
  out = out.replace(PREFIXED_SECRET_RE, replacePrefixedSecret);

  // Rule C：URL userinfo（严格依赖协议 `://` 前缀）。
  out = out.replace(URL_USERINFO_RE, (_m, scheme: string) => `${scheme}${REDACTED}@`);

  // Rule D：URL Query 敏感参数值。
  out = out.replace(URL_QUERY_SECRET_RE, (_m, prefix: string) => `${prefix}${REDACTED}`);

  return out;
}

/**
 * 压缩 Operator 原始错误日志，供 sessions.summary、完成回执与 MCP 返回使用。
 * 保留首行核心错误、先脱敏敏感凭证、剥离 node_modules 内部栈、合并重复错误块，并硬限长。
 */
export function summarizeOperatorError(raw: string, maxChars = 800): string {
  if (!raw) return '';
  const limit = Math.max(1, Math.floor(maxChars));
  const lines = redactErrorSecrets(raw)
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .filter((line) => !isInternalFrame(line));
  return truncate(dedupeLines(lines).join('\n').trim(), limit);
}

/**
 * 落库到 session_events 的 error 事件详情：脱敏、去重并硬限长，防止 SQLite 与 UI 膨胀。
 */
export function boundErrorDetail(raw: string, maxChars = 4096): string {
  if (!raw) return '';
  const limit = Math.max(1, Math.floor(maxChars));
  const lines = redactErrorSecrets(raw).replace(/\r\n?/g, '\n').split('\n');
  return truncate(dedupeLines(lines).join('\n').trim(), limit);
}

const OPERATOR_ERROR_NOTIFICATION_SUMMARIES: Record<string, string> = {
  SDK_ERROR: '连接中断',
  CLI_EXIT_ERROR: '引擎进程异常退出',
  API_ERROR: '模型服务异常/限流',
  IDLE_TIMEOUT: '模型长时间无响应',
};

/**
 * 面向用户的通知正文摘要：仅返回一句中文概述（总长 <= 60 字），
 * 完整报错仍保留在 Operator 详情与会话事件中。
 */
export function formatOperatorErrorNotificationBody(code: string): string {
  const key = (code ?? '').trim().toUpperCase();
  const summary = OPERATOR_ERROR_NOTIFICATION_SUMMARIES[key] ?? '运行失败';
  const body = `执行异常：${summary}，请打开详情查看完整报错。`;
  return body.length <= 60 ? body : `${body.slice(0, 59)}…`;
}
