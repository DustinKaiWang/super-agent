import { Hono } from 'hono';
import type { CommanderFailoverConfig } from '@super-agent/protocol';
import type { SuperAgentDb } from '../db.js';
import type { Orchestrator } from '../orchestrator.js';
import { validateLocalOnlyRoleTargets } from '../role-node-guard.js';

export interface CommanderResilienceRouteDeps {
  db: SuperAgentDb;
  orchestrator: Orchestrator;
}

/**
 * REST surface for Commander cross-harness handover / two-tier failover:
 *   - GET/PUT  /api/settings/commander-failover
 *   - GET      /api/sessions/:id/failover-status
 *   - POST     /api/sessions/:id/failover-switch-back
 *
 * Responses expose the canonical payload both flattened (convenience for
 * clients) and under `config` / `status` / `failover` keys so callers can pick
 * whichever envelope matches their existing API style.
 */
export function createCommanderResilienceRoutes(
  deps: CommanderResilienceRouteDeps,
): Hono {
  const { db, orchestrator } = deps;
  const app = new Hono();

  const configPayload = (config: CommanderFailoverConfig) => ({
    config,
    commanderFailover: config,
    ...config,
  });

  app.get('/api/settings/commander-failover', (c) => {
    const config = db.getCommanderFailoverConfig();
    return c.json(configPayload(config));
  });

  app.put('/api/settings/commander-failover', async (c) => {
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      return c.json({ error: '请求体必须是有效 JSON' }, 400);
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return c.json({ error: '请求体必须是配置对象' }, 400);
    }
    const rawChain = (raw as Record<string, unknown>).fallbackChain;
    if (Array.isArray(rawChain)) {
      const targets: Array<{ harnessId?: string | null; nodeId?: string | null }> = [];
      for (const entry of rawChain) {
        if (!entry || typeof entry !== 'object') continue;
        const r = entry as Record<string, unknown>;
        targets.push({
          harnessId: typeof r.harnessId === 'string' ? r.harnessId : null,
          nodeId: typeof r.nodeId === 'string' ? r.nodeId : null,
        });
      }
      const remoteError = validateLocalOnlyRoleTargets(db, targets);
      if (remoteError) {
        return c.json({ error: remoteError }, 400);
      }
    }
    const config = db.saveCommanderFailoverConfig(raw);
    orchestrator.reloadCommanderFailoverConfig();
    return c.json(configPayload(config));
  });

  app.get('/api/sessions/:id/failover-status', (c) => {
    const sessionId = c.req.param('id');
    if (!db.getSession(sessionId)) {
      return c.json({ error: '会话不存在' }, 404);
    }
    const status = orchestrator.getCommanderFailoverStatus(sessionId);
    return c.json({ status, failover: status, ...status });
  });

  app.post('/api/sessions/:id/failover-switch-back', async (c) => {
    const sessionId = c.req.param('id');
    const result = await orchestrator.switchBackCommanderPrimary(sessionId);
    if (!result.ok) {
      const status = (result.status ?? 400) as 400 | 404 | 409;
      return c.json({ ok: false, error: result.error ?? '回切主引擎失败' }, status);
    }
    const status =
      result.failoverStatus ?? orchestrator.getCommanderFailoverStatus(sessionId);
    return c.json({
      ok: true,
      session: result.session,
      status,
      failover: status,
      ...status,
    });
  });

  return app;
}
