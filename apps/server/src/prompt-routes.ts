import { Hono } from 'hono';
import { z } from 'zod';
import {
  PromptTemplateKeySchema,
  UpdatePromptTemplateInputSchema,
  type PromptTemplateEntry,
  type PromptTemplateKey,
  type PromptTemplateMode,
} from '@super-agent/protocol';
import type { PromptComposer } from './prompt-composer.js';

export interface PromptTemplateRouteDeps {
  composer: PromptComposer;
  /** Notified after any template mutation (e.g. to broadcast `settings.promptTemplates.updated`). */
  onUpdated?: (templates: PromptTemplateEntry[]) => void;
}

const PreviewDraftBodySchema = z
  .object({
    mode: z.enum(['append', 'override']).optional(),
    customContent: z.string().optional(),
  })
  .partial();

type KeyParseResult =
  | { ok: true; key: PromptTemplateKey }
  | { ok: false; error: string };

function parseKey(raw: string): KeyParseResult {
  const parsed = PromptTemplateKeySchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, error: `未知的提示词模板 key：${raw}` };
  }
  return { ok: true, key: parsed.data };
}

/** Reads an optional JSON body; an empty body is treated as `{}`. */
async function readOptionalJson(req: { text: () => Promise<string> }): Promise<unknown> {
  const raw = await req.text();
  if (!raw.trim()) return {};
  return JSON.parse(raw) as unknown;
}

export function createPromptTemplateRoutes(deps: PromptTemplateRouteDeps): Hono {
  const app = new Hono();
  const { composer } = deps;

  app.get('/api/prompts/templates', (c) => {
    return c.json({ templates: composer.listTemplates() });
  });

  app.put('/api/prompts/templates/:key', async (c) => {
    const keyResult = parseKey(c.req.param('key'));
    if (!keyResult.ok) return c.json({ error: keyResult.error }, 400);

    let rawBody: unknown;
    try {
      rawBody = await readOptionalJson(c.req);
    } catch {
      return c.json({ error: '请求体不是合法的 JSON' }, 400);
    }

    const parsed = UpdatePromptTemplateInputSchema.safeParse({
      ...(typeof rawBody === 'object' && rawBody !== null ? rawBody : {}),
      key: keyResult.key,
    });
    if (!parsed.success) {
      const detail = parsed.error.issues[0];
      const field = detail?.path.join('.') || 'body';
      return c.json({ error: `模板更新参数无效：${field} ${detail?.message ?? ''}`.trim() }, 400);
    }

    const template = composer.updateTemplate(parsed.data);
    const templates = composer.listTemplates();
    deps.onUpdated?.(templates);
    return c.json({ template, templates });
  });

  app.post('/api/prompts/templates/:key/reset', (c) => {
    const keyResult = parseKey(c.req.param('key'));
    if (!keyResult.ok) return c.json({ error: keyResult.error }, 400);

    const template = composer.resetTemplate(keyResult.key);
    const templates = composer.listTemplates();
    deps.onUpdated?.(templates);
    return c.json({ template, templates });
  });

  app.post('/api/prompts/templates/:key/preview', async (c) => {
    const keyResult = parseKey(c.req.param('key'));
    if (!keyResult.ok) return c.json({ error: keyResult.error }, 400);

    let rawBody: unknown;
    try {
      rawBody = await readOptionalJson(c.req);
    } catch {
      return c.json({ error: '请求体不是合法的 JSON' }, 400);
    }

    const parsed = PreviewDraftBodySchema.safeParse(
      typeof rawBody === 'object' && rawBody !== null ? rawBody : {},
    );
    if (!parsed.success) {
      return c.json({ error: '预览草稿参数无效：mode 仅支持 append | override' }, 400);
    }

    const draft: { mode?: PromptTemplateMode; customContent?: string } = {};
    if (parsed.data.mode !== undefined) draft.mode = parsed.data.mode;
    if (parsed.data.customContent !== undefined) draft.customContent = parsed.data.customContent;

    return c.json(composer.previewEffective(keyResult.key, draft));
  });

  return app;
}
