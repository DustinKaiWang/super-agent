import { Hono, type Context } from 'hono';
import { z } from 'zod';
import {
  UsageGroupBySchema,
  UsageRangeSchema,
  type UsageGroupBy,
  type UsageRange,
} from '@super-agent/protocol';
import type { SuperAgentDb } from '../db.js';
import type { UsageLedger } from '../usage/usage-ledger.js';
import { getPricingPresets } from '../usage/pricing-presets.js';

export interface UsageRouteDeps {
  db: SuperAgentDb;
  ledger: UsageLedger;
}

const AlertSettingsPatchSchema = z.object({
  dailyTokenLimit: z.number().int().nonnegative().nullable().optional(),
  feishuCompletionFooter: z.boolean().optional(),
});

const LimitQuerySchema = z.coerce.number().int().min(1).max(100);

function parseRangeParams(
  c: Context,
): { ok: true; range: UsageRange; projectId: string | null } | { ok: false; error: string } {
  const rawRange = (c.req.query('range') ?? '').trim();
  const parsedRange = UsageRangeSchema.safeParse(rawRange || '7d');
  if (!parsedRange.success) {
    return { ok: false, error: 'range 参数无效，仅支持 today | 7d | 30d | all' };
  }
  const rawProject = c.req.query('projectId');
  const projectId = rawProject !== undefined ? rawProject.trim() || null : null;
  return { ok: true, range: parsedRange.data, projectId };
}

function parseGroupBy(c: Context): { ok: true; groupBy: UsageGroupBy } | { ok: false; error: string } {
  const raw = (c.req.query('groupBy') ?? '').trim();
  const parsed = UsageGroupBySchema.safeParse(raw || 'project');
  if (!parsed.success) {
    return {
      ok: false,
      error: 'groupBy 参数无效，仅支持 project | model | role | harness | node | credential',
    };
  }
  return { ok: true, groupBy: parsed.data };
}

export function createUsageRoutes(deps: UsageRouteDeps): Hono {
  const { db, ledger } = deps;
  const app = new Hono();

  app.get('/api/usage/summary', (c) => {
    const params = parseRangeParams(c);
    if (!params.ok) return c.json({ error: params.error }, 400);
    const summary = ledger.getSummary({
      range: params.range,
      projectId: params.projectId,
    });
    return c.json(summary);
  });

  app.get('/api/usage/breakdown', (c) => {
    const params = parseRangeParams(c);
    if (!params.ok) return c.json({ error: params.error }, 400);
    const groupBy = parseGroupBy(c);
    if (!groupBy.ok) return c.json({ error: groupBy.error }, 400);
    const breakdown = ledger.getBreakdown({
      range: params.range,
      projectId: params.projectId,
      groupBy: groupBy.groupBy,
    });
    return c.json(breakdown);
  });

  app.get('/api/usage/sessions', (c) => {
    const params = parseRangeParams(c);
    if (!params.ok) return c.json({ error: params.error }, 400);
    let limit = 20;
    const rawLimit = (c.req.query('limit') ?? '').trim();
    if (rawLimit) {
      const parsedLimit = LimitQuerySchema.safeParse(rawLimit);
      if (!parsedLimit.success) {
        return c.json({ error: 'limit 参数必须为 1-100 的整数' }, 400);
      }
      limit = parsedLimit.data;
    }
    const sessions = ledger.getTopSessions({
      range: params.range,
      projectId: params.projectId,
      limit,
    });
    return c.json(sessions);
  });

  app.get('/api/usage/sessions/:id/subtree', (c) => {
    let sessionId = c.req.param('id');
    try {
      sessionId = decodeURIComponent(sessionId);
    } catch {
      // Keep raw path segment when not valid percent-encoding.
    }
    if (!sessionId.trim()) {
      return c.json({ error: '缺少会话 ID' }, 400);
    }
    return c.json(ledger.getSessionSubtree(sessionId));
  });

  app.get('/api/usage/export.csv', (c) => {
    const params = parseRangeParams(c);
    if (!params.ok) return c.json({ error: params.error }, 400);
    const csv = ledger.csvExport({
      range: params.range,
      projectId: params.projectId,
    });
    return new Response(csv, {
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="super-agent-usage-${params.range}.csv"`,
        'Cache-Control': 'no-store',
      },
    });
  });

  app.get('/api/usage/alerts', (c) => {
    return c.json(db.getUsageAlertSettings());
  });

  app.put('/api/usage/alerts', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: '请求体必须是有效 JSON' }, 400);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ error: '请求体必须是设置对象' }, 400);
    }
    const parsed = AlertSettingsPatchSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: '每日 Token 上限必须为非负整数或 null，飞书页脚开关必须为布尔值' }, 400);
    }
    try {
      const saved = db.saveUsageAlertSettings(parsed.data);
      return c.json(saved);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.get('/api/usage/pricing-presets', (c) => {
    return c.json({ presets: getPricingPresets() });
  });

  return app;
}

/** Mount all `/api/usage/*` endpoints onto an existing Hono app. */
export function mountUsageRoutes(app: Hono, deps: UsageRouteDeps): void {
  app.route('/', createUsageRoutes(deps));
}
