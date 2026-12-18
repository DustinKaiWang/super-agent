/**
 * 纯函数：Operator 错误信息的结构化精简。
 *
 * 目标是把动辄 100KB+、包含大量 node_modules 内部调用栈与重复错误块的
 * 原始日志，压缩成可安全送入 Commander 上下文与前端时间线的短文本。
 * 不依赖任何运行时状态，便于单测。
 */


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
 * 压缩 Operator 原始错误日志，供 sessions.summary、完成回执与 MCP 返回使用。
 * 保留首行核心错误、剥离 node_modules 内部栈、合并重复错误块，并硬限长。
 */
export function summarizeOperatorError(raw: string, maxChars = 800): string {
  if (!raw) return '';
  const limit = Math.max(1, Math.floor(maxChars));
  const lines = raw.replace(/\r\n?/g, '\n').split('\n').filter((line) => !isInternalFrame(line));
  return truncate(dedupeLines(lines).join('\n').trim(), limit);
}

/**
 * 落库到 session_events 的 error 事件详情：去重并硬限长，防止 SQLite 与 UI 膨胀。
 */
export function boundErrorDetail(raw: string, maxChars = 4096): string {
  if (!raw) return '';
  const limit = Math.max(1, Math.floor(maxChars));
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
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
