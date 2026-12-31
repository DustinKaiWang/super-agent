import type { McpServerConfig } from '@super-agent/protocol';

export interface RewriteRemoteMcpDeps {
  execPath: string;
  /** Daemon-level fallback control plane URL (from env). */
  controlUrl?: string;
  /** Per-request dynamic control plane URL override (takes highest precedence). */
  requestControlUrl?: string;
  resolveBrowserBridge: () => string | null;
  resolveSkillBridge: () => string | null;
}

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

function extractHostname(rawUrl: string): string | null {
  try {
    const host = new URL(rawUrl).hostname.trim();
    return host || null;
  } catch {
    return null;
  }
}

function appendNoProxy(existing: string | undefined, hostname: string): string {
  const parts = (existing ?? '')
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  const lower = new Set(parts.map((p) => p.toLowerCase()));
  if (!lower.has(hostname.toLowerCase())) {
    parts.push(hostname);
  }
  return parts.join(',');
}

function resolveEffectiveControlUrl(
  existingUrl: string | undefined,
  requestControlUrl: string | undefined,
  fallbackControlUrl: string | undefined,
): string | undefined {
  if (requestControlUrl) return requestControlUrl;
  const trimmedExisting = existingUrl?.trim();
  if (trimmedExisting && !isLoopbackUrl(trimmedExisting)) {
    return trimmedExisting;
  }
  return fallbackControlUrl || trimmedExisting || undefined;
}

function applyControlUrlAndNoProxy(
  env: Record<string, string>,
  effectiveUrl: string,
): void {
  env.SUPER_AGENT_API_URL = effectiveUrl;
  if (!isLoopbackUrl(effectiveUrl)) {
    const host = extractHostname(effectiveUrl);
    if (host) {
      env.NO_PROXY = appendNoProxy(env.NO_PROXY ?? env.no_proxy, host);
      env.no_proxy = appendNoProxy(env.no_proxy ?? env.NO_PROXY, host);
    }
  }
}

/**
 * Rewrite control-plane MCP servers so a remote node can drive them locally:
 * - `browser` / `skills` point at this node's Node binary and local node-runtime bridge.
 * - Any server carrying `SUPER_AGENT_API_URL` (including `super_agent`) prefers:
 *   1. `deps.requestControlUrl` (per-request dynamic gateway URL from control plane)
 *   2. An already-rewritten non-loopback `server.env.SUPER_AGENT_API_URL`
 *   3. `deps.controlUrl` (daemon env fallback)
 *   4. Existing URL or `http://127.0.0.1:4310` (for `browser`/`skills`).
 * - Non-loopback control-plane hosts are appended to `NO_PROXY`/`no_proxy`.
 */
export function rewriteRemoteMcpServers(
  servers: Record<string, McpServerConfig> | undefined,
  deps: RewriteRemoteMcpDeps,
): Record<string, McpServerConfig> | undefined {
  if (!servers || typeof servers !== 'object') return undefined;
  const out: Record<string, McpServerConfig> = { ...servers };
  const requestControlUrl = deps.requestControlUrl?.trim() || undefined;
  const fallbackControlUrl = deps.controlUrl?.trim() || undefined;

  for (const [key, server] of Object.entries(out)) {
    if (!server || typeof server !== 'object') continue;

    if (key === 'browser') {
      const env: Record<string, string> = { ...(server.env ?? {}) };
      const effectiveUrl =
        resolveEffectiveControlUrl(
          env.SUPER_AGENT_API_URL,
          requestControlUrl,
          fallbackControlUrl,
        ) ?? 'http://127.0.0.1:4310';
      applyControlUrlAndNoProxy(env, effectiveUrl);
      const bridge = deps.resolveBrowserBridge();
      out.browser = {
        command: deps.execPath,
        args: bridge ? [bridge] : (server.args ?? []),
        env,
      };
      continue;
    }

    if (key === 'skills') {
      const env: Record<string, string> = { ...(server.env ?? {}) };
      const effectiveUrl =
        resolveEffectiveControlUrl(
          env.SUPER_AGENT_API_URL,
          requestControlUrl,
          fallbackControlUrl,
        ) ?? 'http://127.0.0.1:4310';
      applyControlUrlAndNoProxy(env, effectiveUrl);
      const skillBridge = deps.resolveSkillBridge();
      out.skills = {
        command: deps.execPath,
        args: skillBridge ? [skillBridge] : (server.args ?? []),
        env,
      };
      continue;
    }

    if (server.env && 'SUPER_AGENT_API_URL' in server.env) {
      const env: Record<string, string> = { ...server.env };
      const effectiveUrl = resolveEffectiveControlUrl(
        env.SUPER_AGENT_API_URL,
        requestControlUrl,
        fallbackControlUrl,
      );
      if (effectiveUrl) {
        applyControlUrlAndNoProxy(env, effectiveUrl);
      }
      out[key] = {
        ...server,
        env,
      };
    }
  }

  return Object.keys(out).length > 0 ? out : undefined;
}
