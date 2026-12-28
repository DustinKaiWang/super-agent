import type { McpServerConfig } from '@super-agent/protocol';

export interface RewriteRemoteMcpDeps {
  execPath: string;
  controlUrl?: string;
  resolveBrowserBridge: () => string | null;
  resolveSkillBridge: () => string | null;
}

/**
 * Rewrite control-plane MCP servers so a remote node can drive them locally:
 * - `browser` / `skills` point at this node's Node binary and local node-runtime bridge.
 * - Any server carrying `SUPER_AGENT_API_URL` (including `super_agent`) has its URL
 *   rewritten to the node's reachable `controlUrl` when configured.
 */
export function rewriteRemoteMcpServers(
  servers: Record<string, McpServerConfig> | undefined,
  deps: RewriteRemoteMcpDeps,
): Record<string, McpServerConfig> | undefined {
  if (!servers || typeof servers !== 'object') return undefined;
  const out: Record<string, McpServerConfig> = { ...servers };
  const controlUrl = deps.controlUrl?.trim();

  for (const [key, server] of Object.entries(out)) {
    if (!server || typeof server !== 'object') continue;

    if (key === 'browser') {
      const env: Record<string, string> = { ...(server.env ?? {}) };
      if (controlUrl) {
        env.SUPER_AGENT_API_URL = controlUrl;
      } else if (!env.SUPER_AGENT_API_URL) {
        env.SUPER_AGENT_API_URL = 'http://127.0.0.1:4310';
      }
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
      if (controlUrl) {
        env.SUPER_AGENT_API_URL = controlUrl;
      } else if (!env.SUPER_AGENT_API_URL) {
        env.SUPER_AGENT_API_URL = 'http://127.0.0.1:4310';
      }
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
      if (controlUrl) {
        env.SUPER_AGENT_API_URL = controlUrl;
      }
      out[key] = {
        ...server,
        env,
      };
    }
  }

  return Object.keys(out).length > 0 ? out : undefined;
}
