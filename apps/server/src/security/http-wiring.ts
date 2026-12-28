/**
 * 本机 HTTP 面的安全接线（`index.ts` 与单测共用同一份实现）。
 *
 * - `createOriginGuardMiddleware`：任何携带非法 `Origin` 的浏览器跨站请求直接 403；
 *   无 `Origin`（curl / 子进程 fetch / 节点守护进程）、本机回环、`file://` 放行。
 * - `createLlmProxyHandler`：把 `/internal/llm-proxy/*` 流式透传给 `CredentialProxy`，
 *   请求体必须保持未消费状态（不得挂载任何 body 解析中间件）。
 */
import type { Context, MiddlewareHandler } from 'hono';
import { isAllowedOrigin, resolveAllowedCorsOrigin } from './origin-guard.js';
import type { CredentialProxy } from './credential-proxy.js';

/** 本机短命票据代理的挂载前缀。 */
export const LLM_PROXY_PREFIX = '/internal/llm-proxy';

/**
 * 解析 `SUPER_AGENT_ALLOWED_ORIGINS`（逗号分隔的额外白名单 Origin）。
 * 非法条目由 `origin-guard` 归一化时丢弃，不会放宽校验。
 */
export function resolveExtraAllowedOrigins(
  env: Record<string, string | undefined> = process.env,
): string[] {
  return (env.SUPER_AGENT_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

/** Hono `cors({ origin })` 回调：只回显被允许的 Origin，其余不给 ACAO 头。 */
export function corsOriginResolver(extraAllowedOrigins: string[]) {
  return (origin: string): string | null => resolveAllowedCorsOrigin(origin, extraAllowedOrigins);
}

/** 拒绝携带非法 `Origin` 头的浏览器跨站请求（403 JSON）。 */
export function createOriginGuardMiddleware(extraAllowedOrigins: string[]): MiddlewareHandler {
  return async (c, next) => {
    const origin = c.req.header('origin');
    if (!isAllowedOrigin(origin, extraAllowedOrigins)) {
      return c.json({ error: 'Forbidden origin' }, 403);
    }
    await next();
  };
}

/** WebSocket 握手校验：非法跨站 Origin 直接拒绝升级。 */
export function verifyWsOrigin(
  origin: string | undefined,
  extraAllowedOrigins: string[],
): boolean {
  return isAllowedOrigin(origin, extraAllowedOrigins);
}

/**
 * `/internal/llm-proxy/*` 处理器：剥掉挂载前缀后把子路径交给代理，
 * 由代理按票据注入真实上游凭据并流式转发。
 */
export function createLlmProxyHandler(proxy: CredentialProxy) {
  return async (c: Context): Promise<Response> => {
    const pathname = new URL(c.req.url).pathname;
    let subPath = pathname.startsWith(LLM_PROXY_PREFIX)
      ? pathname.slice(LLM_PROXY_PREFIX.length)
      : pathname;
    if (!subPath.startsWith('/')) subPath = `/${subPath}`;
    return proxy.handleFetchRequest(c.req.raw, subPath);
  };
}
