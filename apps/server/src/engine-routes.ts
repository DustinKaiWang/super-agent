import { Hono } from 'hono';
import { z } from 'zod';
import type { HarnessEngine, RemoteModelOption } from '@super-agent/protocol';
import type { NodeInfoRecord } from './db.js';
import {
  HarnessSynthesizerError,
  resolveOrEnsureHarness,
  type HarnessSynthesizerDeps,
} from './harness-synthesizer.js';

export interface EngineProbeCliRequest {
  adapterId: string;
  nodeId: string;
  cliPath: string;
  discoverModels: boolean;
}

export interface EngineProbeCliResult {
  ok: boolean;
  available: boolean;
  cliPath: string;
  version: string | null;
  models: RemoteModelOption[];
  error: string | null;
}

export interface EngineRouteDeps extends HarnessSynthesizerDeps {
  /** Called after a mutation that changes the harness list. */
  onMutated?: () => void;
  /**
   * Probe a CLI adapter on a concrete node. The route owns adapterId/nodeId
   * validation and response shaping, so the callback only reports the outcome.
   */
  probeCli(input: EngineProbeCliRequest): Promise<EngineProbeCliResult>;
}

const EnsureBodySchema = z.object({
  adapterId: z.string().trim().min(1),
  mode: z.enum(['sdk', 'cli']),
  nodeId: z.string().optional(),
  credentialId: z.string().nullable().optional(),
  cliPath: z.string().optional(),
});

const ProbeCliBodySchema = z.object({
  adapterId: z.string().trim().min(1),
  nodeId: z.string().optional(),
  cliPath: z.string().optional(),
  discoverModels: z.boolean().optional(),
});

async function readJson(req: { json: () => Promise<unknown> }): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    return null;
  }
}

function validationError(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return '请求参数无效';
  const field = issue.path.length > 0 ? issue.path.join('.') : 'body';
  return `请求参数无效 (${field}): ${issue.message}`;
}

function supportsCliMode(engine: HarnessEngine): boolean {
  if (engine.supportedModes) return engine.supportedModes.includes('cli');
  return String(engine.cliBinaryHint ?? '').trim().length > 0;
}

function resolveLocalNode(nodes: NodeInfoRecord[]): NodeInfoRecord | undefined {
  return (
    nodes.find((node) => node.kind === 'local' && node.enabled !== false) ??
    nodes.find((node) => node.kind === 'local')
  );
}

export function createEngineRoutes(deps: EngineRouteDeps): Hono {
  const app = new Hono();

  app.post('/api/engines/ensure', async (c) => {
    const parsed = EnsureBodySchema.safeParse(await readJson(c.req));
    if (!parsed.success) {
      return c.json({ error: validationError(parsed.error) }, 400);
    }
    try {
      const result = resolveOrEnsureHarness(deps, parsed.data);
      if (result.created) deps.onMutated?.();
      return c.json({
        harnessId: result.harnessId,
        harness: result.harness,
        created: result.created,
      });
    } catch (err) {
      if (err instanceof HarnessSynthesizerError) {
        return c.json(
          { error: err.message, code: err.code },
          err.status as 400 | 404 | 500,
        );
      }
      return c.json(
        { error: err instanceof Error ? err.message : String(err) },
        500,
      );
    }
  });

  app.post('/api/engines/probe-cli', async (c) => {
    const parsed = ProbeCliBodySchema.safeParse(await readJson(c.req));
    if (!parsed.success) {
      return c.json({ error: validationError(parsed.error) }, 400);
    }
    const body = parsed.data;
    const engine = deps.engines.find((entry) => entry.id === body.adapterId);
    if (!engine) {
      return c.json(
        { error: `未知的引擎类型: ${body.adapterId}`, code: 'unknown_adapter' },
        400,
      );
    }
    if (!supportsCliMode(engine)) {
      return c.json(
        { error: `引擎 ${engine.id} 不支持 cli 模式`, code: 'unsupported_mode' },
        400,
      );
    }

    const nodes = deps.db.listNodes();
    const requestedNodeId = body.nodeId?.trim() ?? '';
    let node: NodeInfoRecord | undefined;
    if (requestedNodeId) {
      node = nodes.find((entry) => entry.id === requestedNodeId);
      if (!node) {
        return c.json(
          { error: `节点不存在: ${requestedNodeId}`, code: 'node_not_found' },
          404,
        );
      }
    } else {
      node = resolveLocalNode(nodes);
      if (!node) {
        return c.json(
          { error: '没有可用的本地节点', code: 'node_not_found' },
          404,
        );
      }
    }

    const cliPath = body.cliPath?.trim() || '';
    const discoverModels = body.discoverModels ?? true;
    try {
      const result = await deps.probeCli({
        adapterId: engine.id,
        nodeId: node.id,
        cliPath,
        discoverModels,
      });
      return c.json({
        ok: Boolean(result.ok),
        adapterId: engine.id,
        nodeId: node.id,
        available: Boolean(result.available),
        cliPath: result.cliPath ?? '',
        version: result.version ?? null,
        models: Array.isArray(result.models) ? result.models : [],
        error: result.error ?? null,
      });
    } catch (err) {
      return c.json({
        ok: false,
        adapterId: engine.id,
        nodeId: node.id,
        available: false,
        cliPath,
        version: null,
        models: [],
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  return app;
}