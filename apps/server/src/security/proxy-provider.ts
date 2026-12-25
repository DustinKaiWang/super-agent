/**
 * 本机子进程「零真 Key」接线的纯函数部分（`orchestrator.ts` 与单测共用）。
 *
 * 代理必须与直连**逐字节等价**：子进程把 `baseUrl` 换成
 * `http://127.0.0.1:<port>/internal/llm-proxy`，各引擎各自追加的子路径
 * （Claude Agent SDK `/v1/messages`、Codex `/responses`、Pi `/chat/completions`）
 * 原样交给 `buildUpstreamUrl` 拼回真实上游，真实 Key 与真实 `customHeaders`
 * 由代理在服务端侧注入。
 */
import type { ProxyProtocol } from './credential-proxy.js';

/** 本机代理 base URL（子进程侧看到的唯一地址）。 */
export function localProxyBaseUrl(port: number): string {
  return `http://127.0.0.1:${port}/internal/llm-proxy`;
}

/** 统一凭据协议 → 代理注入协议；未知协议返回 null（保持直连）。 */
export function toProxyProtocol(protocol: string | null | undefined): ProxyProtocol | null {
  const normalized = (protocol ?? '').trim();
  if (normalized === 'anthropic') return 'anthropic';
  if (normalized === 'openai-responses') return 'openai-responses';
  if (normalized === 'openai-chat') return 'openai-chat';
  return null;
}

/**
 * 上游 base 的路径与「引擎追加的子路径」拼起来是否与直连完全一致。
 *
 * 唯一会改变路径的组合是：base 已以 `/v1` 结尾且引擎再追加 `/v1/...`
 * （`buildUpstreamUrl` 会折叠成一个 `/v1`）。此时宁可退回直连，也不改变
 * 线上请求路径。
 */
export function isProxyPathEquivalent(
  upstreamBaseUrl: string,
  protocol: ProxyProtocol,
): boolean {
  let pathname: string;
  try {
    pathname = new URL(upstreamBaseUrl).pathname.replace(/\/+$/, '');
  } catch {
    return false;
  }
  if (!pathname.endsWith('/v1')) return true;
  // Anthropic 引擎固定追加 `/v1/messages`；OpenAI 侧追加 `/responses` 或
  // `/chat/completions`，不会与 base 的 `/v1` 重复。
  return protocol !== 'anthropic';
}

/**
 * 解析 harness 侧的 `Key: Value` 多行自定义头，供代理在服务端注入。
 * `{{ session_id }}` 统一归一化为代理识别的 `{{session_id}}` 占位符。
 */
export function parseCustomHeadersRecord(
  raw: string | null | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const index = trimmed.indexOf(':');
    if (index <= 0) continue;
    const key = trimmed.slice(0, index).trim();
    if (!key) continue;
    const value = trimmed
      .slice(index + 1)
      .trim()
      .replace(/\{\{\s*session_id\s*\}\}/g, '{{session_id}}');
    out[key] = value;
  }
  return out;
}
