import { Hono } from 'hono';
import { z } from 'zod';
import {
  DEFAULT_OPERATOR_POOL_WEIGHT,
  MAX_OPERATOR_POOL_WEIGHT,
  MIN_OPERATOR_POOL_WEIGHT,
  normalizeOperatorPoolWeight,
  type OperatorPoolConfig,
  type OperatorPoolEntry,
  type OperatorPoolSource,
  type WsServerMessage,
} from '@super-agent/protocol';
import type { SuperAgentDb } from '../db.js';

export interface OperatorPoolRouteItem {
  credentialId: string;
  credentialName: string;
  credentialKind: 'api' | 'subscription' | 'legacy';
  harnessId: string;
  adapterId: string;
  nodeId: string;
  nodeName: string;
  modelId: string;
  modelName: string;
  enabled: boolean;
  weight: number;
  available: boolean;
  unavailableReason: string | null;
  updatedBy: OperatorPoolSource | null;
}

export interface OperatorPoolSnapshot extends OperatorPoolConfig {
  routes: OperatorPoolRouteItem[];
}

export interface OperatorPoolRouteDeps {
  db: SuperAgentDb;
  broadcast: (msg: WsServerMessage) => void;
}

const OperatorPoolWeightSchema = z
  .number()
  .int()
  .min(MIN_OPERATOR_POOL_WEIGHT)
  .max(MAX_OPERATOR_POOL_WEIGHT)
  .optional();

export const OperatorPoolMutationEntrySchema = z
  .object({
    credentialId: z.string().min(1).optional(),
    harnessId: z.string().min(1).optional(),
    modelId: z.string().min(1),
    enabled: z.boolean().optional(),
    weight: OperatorPoolWeightSchema,
    nodeId: z.string().min(1).optional(),
    adapterId: z.string().min(1).optional(),
    note: z.string().optional(),
  })
  .strict();

export const McpOperatorPoolRequestSchema = z
  .object({
    projectId: z.string().optional(),
    commanderSessionId: z.string().optional(),
    action: z.enum(['list', 'add', 'remove', 'enable', 'disable', 'set']),
    credentialId: z.string().min(1).optional(),
    harnessId: z.string().min(1).optional(),
    modelId: z.string().min(1).optional(),
    weight: OperatorPoolWeightSchema,
    nodeId: z.string().min(1).optional(),
    adapterId: z.string().min(1).optional(),
    note: z.string().optional(),
    entries: z.array(OperatorPoolMutationEntrySchema).optional(),
  })
  .strict();

export type McpOperatorPoolRequest = z.infer<typeof McpOperatorPoolRequestSchema>;

const RestPutOperatorPoolSchema = z
  .object({
    entries: z.array(OperatorPoolMutationEntrySchema),
  })
  .strict();

const RestEntryPatchSchema = z
  .object({
    credentialId: z.string().min(1).optional(),
    harnessId: z.string().min(1).optional(),
    modelId: z.string().min(1),
    enabled: z.boolean().optional(),
    weight: OperatorPoolWeightSchema,
    nodeId: z.string().min(1).optional(),
    adapterId: z.string().min(1).optional(),
    note: z.string().optional(),
  })
  .strict();

function entryKey(credentialId: string, harnessId: string, modelId: string): string {
  return `${credentialId}::${harnessId}::${modelId}`;
}

/**
 * Enumerate every synthesized/available credential-backed route together with
 * its Operator dispatch pool status (`enabled`) and live availability.
 */
export function resolveOperatorPoolRoutes(db: SuperAgentDb): OperatorPoolRouteItem[] {
  const pool = db.getOperatorPoolConfig();
  const poolEntryByKey = new Map(
    pool.entries.map((entry) => [entryKey(entry.credentialId, entry.harnessId, entry.modelId), entry]),
  );
  const nodes = db.listNodes();
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const credentials = db.getCredentialStore().listCredentials();
  const credById = new Map(credentials.map((cred) => [cred.id, cred]));
  const harnesses = db.listHarnesses();

  const items: OperatorPoolRouteItem[] = [];
  const seen = new Set<string>();

  for (const h of harnesses) {
    const boundNode = h.nodeId ? nodeById.get(h.nodeId) : undefined;
    const nodeName = boundNode?.name ?? (h.nodeId || '');
    const harnessCredId = h.credentialId ?? h.preferredCredentialId ?? null;
    const harnessCred = harnessCredId ? credById.get(harnessCredId) : undefined;

    for (const m of h.models) {
      // Strictly exclude models disabled in their credential or subscription so
      // they never pollute the Operator dispatch pool.
      if (!m.enabled) continue;

      const credentialId =
        m.credentialId || harnessCredId || `legacy:${h.id}`;
      const credRecord = credById.get(credentialId);
      const credentialName =
        m.credentialName ||
        credRecord?.name ||
        harnessCred?.name ||
        h.credentialName ||
        h.name;
      const credentialKind: 'api' | 'subscription' | 'legacy' =
        m.credentialKind ??
        credRecord?.kind ??
        harnessCred?.kind ??
        h.credentialKind ??
        'legacy';
      const key = entryKey(credentialId, h.id, m.id);
      if (seen.has(key)) continue;
      seen.add(key);

      const poolEntry = poolEntryByKey.get(key);
      const enabledInPool = pool.configured ? Boolean(poolEntry?.enabled) : m.enabled;

      let available = true;
      let unavailableReason: string | null = null;
      if (!h.enabled) {
        available = false;
        unavailableReason = `引擎「${h.name}」已停用`;
      } else if (h.availability !== 'available') {
        available = false;
        unavailableReason = h.unavailableReason ?? '引擎或节点当前不可用';
      } else if (!m.enabled) {
        available = false;
        unavailableReason = `模型 ${m.id} 已停用`;
      } else if (credRecord && !credRecord.enabled) {
        available = false;
        unavailableReason = `凭据「${credRecord.name}」已停用`;
      } else if (boundNode && (!boundNode.enabled || boundNode.status !== 'online')) {
        available = false;
        unavailableReason = `节点「${boundNode.name}」离线或已停用`;
      }

      items.push({
        credentialId,
        credentialName,
        credentialKind,
        harnessId: h.id,
        adapterId: h.adapterId,
        nodeId: h.nodeId || '',
        nodeName,
        modelId: m.id,
        modelName: m.name || m.id,
        enabled: enabledInPool,
        weight: normalizeOperatorPoolWeight(poolEntry?.weight),
        available,
        unavailableReason,
        updatedBy: poolEntry?.updatedBy ?? null,
      });
    }
  }

  return items;
}

export function getOperatorPoolSnapshot(db: SuperAgentDb): OperatorPoolSnapshot {
  const pool = db.getOperatorPoolConfig();
  return {
    ...pool,
    routes: resolveOperatorPoolRoutes(db),
  };
}

interface RouteSelector {
  credentialId?: string;
  harnessId?: string;
  modelId?: string;
  nodeId?: string;
  adapterId?: string;
}

function resolveUniqueRouteForMutation(
  routes: OperatorPoolRouteItem[],
  selector: RouteSelector,
  action: string,
): { credentialId: string; harnessId: string; modelId: string; nodeId?: string } {
  const modelId = selector.modelId?.trim() || '';
  const credentialId = selector.credentialId?.trim() || '';
  const harnessId = selector.harnessId?.trim() || '';
  const nodeId = selector.nodeId?.trim() || '';
  const adapterId = selector.adapterId?.trim() || '';

  if (!modelId) {
    throw new Error(`operator_pool ${action}: 必须提供 modelId`);
  }

  const matched = routes.filter((route) => {
    if (route.modelId !== modelId) return false;
    if (credentialId && route.credentialId !== credentialId) return false;
    if (harnessId && route.harnessId !== harnessId) return false;
    if (nodeId && route.nodeId !== nodeId) return false;
    if (adapterId && route.adapterId !== adapterId) return false;
    return true;
  });

  if (matched.length > 1) {
    const distinctKeys = new Set(matched.map((r) => entryKey(r.credentialId, r.harnessId, r.modelId)));
    if (distinctKeys.size > 1) {
      const options = matched
        .map((r) => `${r.credentialId} (harness=${r.harnessId}, name=${r.credentialName})`)
        .join('; ');
      throw new Error(
        `模型「${modelId}」存在多条同名凭据路由，请明确指定 credentialId 或 harnessId 以避免误操作：${options}`,
      );
    }
  }

  if (matched.length === 1) {
    const target = matched[0]!;
    return {
      credentialId: target.credentialId,
      harnessId: target.harnessId,
      modelId: target.modelId,
      ...(target.nodeId ? { nodeId: target.nodeId } : {}),
    };
  }

  // Fallback when caller explicitly specifies full exact tuple (e.g. removing an
  // entry whose credential/model was already removed from the live catalog).
  if (credentialId && harnessId) {
    return {
      credentialId,
      harnessId,
      modelId,
      ...(nodeId ? { nodeId } : {}),
    };
  }

  if (!credentialId && !harnessId) {
    throw new Error(
      `未找到模型「${modelId}」对应的唯一路由，请同时指定 credentialId 或 harnessId。`,
    );
  }
  throw new Error(
    `未找到匹配路由（credentialId=${credentialId || '*'}, harnessId=${harnessId || '*'}, modelId=${modelId}）。`,
  );
}

export interface OperatorPoolMutationInput {
  action: 'list' | 'add' | 'remove' | 'enable' | 'disable' | 'update' | 'set' | 'reset';
  credentialId?: string;
  harnessId?: string;
  modelId?: string;
  weight?: number;
  nodeId?: string;
  adapterId?: string;
  note?: string;
  entries?: Array<{
    credentialId?: string;
    harnessId?: string;
    modelId: string;
    enabled?: boolean;
    weight?: number;
    nodeId?: string;
    adapterId?: string;
    note?: string;
  }>;
}

/**
 * Unified Operator dispatch pool mutation service shared by REST API and the
 * Commander-only MCP tool `operator_pool`. Strictly touches only
 * `app_settings['operator_pool']` and broadcasts `operator_pool.updated`.
 */
export function applyOperatorPoolMutation(
  db: SuperAgentDb,
  broadcast: (msg: WsServerMessage) => void,
  input: OperatorPoolMutationInput,
  updatedBy: OperatorPoolSource,
): OperatorPoolSnapshot {
  if (input.action === 'list') {
    return getOperatorPoolSnapshot(db);
  }

  const now = new Date().toISOString();

  if (input.action === 'reset') {
    const pool = db.resetOperatorPool(updatedBy);
    broadcast({ type: 'operator_pool.updated', pool });
    return { ...pool, routes: resolveOperatorPoolRoutes(db) };
  }

  const routes = resolveOperatorPoolRoutes(db);
  const current = db.getOperatorPoolConfig();

  if (input.action === 'set') {
    if (!Array.isArray(input.entries)) {
      throw new Error('operator_pool set: 必须提供 entries 数组');
    }
    const existingByKey = new Map(
      current.entries.map((entry) => [entryKey(entry.credentialId, entry.harnessId, entry.modelId), entry]),
    );
    const nextEntries: OperatorPoolEntry[] = input.entries.map((rawEntry) => {
      const target = resolveUniqueRouteForMutation(routes, rawEntry, 'set');
      const existing = existingByKey.get(entryKey(target.credentialId, target.harnessId, target.modelId));
      const weight =
        rawEntry.weight !== undefined
          ? normalizeOperatorPoolWeight(rawEntry.weight)
          : normalizeOperatorPoolWeight(existing?.weight);
      return {
        credentialId: target.credentialId,
        harnessId: target.harnessId,
        modelId: target.modelId,
        enabled: rawEntry.enabled !== false,
        weight,
        ...(rawEntry.nodeId ?? target.nodeId ? { nodeId: rawEntry.nodeId ?? target.nodeId } : {}),
        ...(rawEntry.note ? { note: rawEntry.note } : {}),
        updatedBy,
        updatedAt: now,
      };
    });
    const pool = db.setOperatorPoolConfig({
      configured: true,
      entries: nextEntries,
      updatedAt: now,
      updatedBy,
    });
    broadcast({ type: 'operator_pool.updated', pool });
    return { ...pool, routes: resolveOperatorPoolRoutes(db) };
  }

  // Single-entry actions: add / enable / disable / update / remove.
  // When transitioning from unconfigured (default-open) to configured on first
  // mutation, seed existing enabled catalog routes so only the targeted route
  // changes instead of unexpectedly disabling every other route.
  const baseEntries: OperatorPoolEntry[] = current.configured
    ? current.entries.map((e) => ({ ...e }))
    : routes
        .filter((r) => r.enabled)
        .map((r) => ({
          credentialId: r.credentialId,
          harnessId: r.harnessId,
          modelId: r.modelId,
          enabled: true,
          weight: normalizeOperatorPoolWeight(r.weight),
          ...(r.nodeId ? { nodeId: r.nodeId } : {}),
          updatedBy: 'system' as const,
          updatedAt: now,
        }));

  const target = resolveUniqueRouteForMutation(routes, input, input.action);
  const targetKey = entryKey(target.credentialId, target.harnessId, target.modelId);
  const idx = baseEntries.findIndex(
    (e) => entryKey(e.credentialId, e.harnessId, e.modelId) === targetKey,
  );

  if (input.action === 'remove') {
    if (idx >= 0) {
      baseEntries.splice(idx, 1);
    } else if (!current.configured) {
      // Unconfigured pool already had everything enabled; check if route exists
      // in baseEntries wasn't matched (e.g. disabled catalog model) — no-op.
    }
  } else {
    const matchedRoute = routes.find(
      (r) => entryKey(r.credentialId, r.harnessId, r.modelId) === targetKey,
    );
    const enabled =
      input.action === 'disable'
        ? false
        : input.action === 'update'
          ? idx >= 0
            ? baseEntries[idx]!.enabled
            : Boolean(matchedRoute?.enabled ?? true)
          : true;
    const weight =
      input.weight !== undefined
        ? normalizeOperatorPoolWeight(input.weight)
        : idx >= 0
          ? normalizeOperatorPoolWeight(baseEntries[idx]?.weight)
          : DEFAULT_OPERATOR_POOL_WEIGHT;
    const entry: OperatorPoolEntry = {
      credentialId: target.credentialId,
      harnessId: target.harnessId,
      modelId: target.modelId,
      enabled,
      weight,
      ...(input.nodeId ?? target.nodeId ? { nodeId: input.nodeId ?? target.nodeId } : {}),
      ...(input.note !== undefined ? { note: input.note } : idx >= 0 ? baseEntries[idx]?.note ? { note: baseEntries[idx]!.note } : {} : {}),
      updatedBy,
      updatedAt: now,
    };
    if (idx >= 0) {
      baseEntries[idx] = entry;
    } else {
      baseEntries.push(entry);
    }
  }

  const pool = db.setOperatorPoolConfig({
    configured: true,
    entries: baseEntries,
    updatedAt: now,
    updatedBy,
  });
  broadcast({ type: 'operator_pool.updated', pool });
  return { ...pool, routes: resolveOperatorPoolRoutes(db) };
}

export function createOperatorPoolRoutes(deps: OperatorPoolRouteDeps): Hono {
  const { db, broadcast } = deps;
  const app = new Hono();

  app.get('/api/operator-pool', (c) => {
    return c.json(getOperatorPoolSnapshot(db));
  });

  app.put('/api/operator-pool', async (c) => {
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      return c.json({ error: '请求体必须是有效 JSON' }, 400);
    }
    const parsed = RestPutOperatorPoolSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ') },
        400,
      );
    }
    try {
      const snapshot = applyOperatorPoolMutation(
        db,
        broadcast,
        { action: 'set', entries: parsed.data.entries },
        'user',
      );
      return c.json(snapshot);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/api/operator-pool/entries', async (c) => {
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      return c.json({ error: '请求体必须是有效 JSON' }, 400);
    }
    const parsed = RestEntryPatchSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ') },
        400,
      );
    }
    try {
      const action = parsed.data.enabled === false ? 'disable' : 'add';
      const snapshot = applyOperatorPoolMutation(
        db,
        broadcast,
        { ...parsed.data, action },
        'user',
      );
      return c.json(snapshot);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.patch('/api/operator-pool/entries', async (c) => {
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      return c.json({ error: '请求体必须是有效 JSON' }, 400);
    }
    const parsed = RestEntryPatchSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ') },
        400,
      );
    }
    try {
      const action =
        parsed.data.enabled === false
          ? 'disable'
          : parsed.data.enabled === true
            ? 'enable'
            : 'update';
      const snapshot = applyOperatorPoolMutation(
        db,
        broadcast,
        { ...parsed.data, action },
        'user',
      );
      return c.json(snapshot);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.delete('/api/operator-pool/entries', async (c) => {
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      raw = {
        credentialId: c.req.query('credentialId') || undefined,
        harnessId: c.req.query('harnessId') || undefined,
        modelId: c.req.query('modelId') || undefined,
        nodeId: c.req.query('nodeId') || undefined,
        adapterId: c.req.query('adapterId') || undefined,
      };
    }
    const parsed = RestEntryPatchSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ') },
        400,
      );
    }
    try {
      const snapshot = applyOperatorPoolMutation(
        db,
        broadcast,
        { ...parsed.data, action: 'remove' },
        'user',
      );
      return c.json(snapshot);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/api/operator-pool/reset', (c) => {
    const snapshot = applyOperatorPoolMutation(db, broadcast, { action: 'reset' }, 'user');
    return c.json(snapshot);
  });

  return app;
}
