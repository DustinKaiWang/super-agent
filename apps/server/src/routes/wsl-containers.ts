import { Hono, type Context } from 'hono';
import {
  CreateWslContainerRequestSchema,
  RecreateWslContainerRequestSchema,
  UpdateWslContainerMountsInputSchema,
} from '@super-agent/protocol';
import { WslContainerError, type WslContainerManager } from '../wsl-containers.js';

export interface WslContainerRouteDeps {
  manager: WslContainerManager;
  /** Optional synchronous hook invoked after a container node comes online. */
  onNodesChanged?: () => void;
}

function handleError(c: Context, err: unknown) {
  if (err instanceof WslContainerError) {
    return c.json({ error: err.message }, err.status as 400 | 403 | 404 | 409 | 500);
  }
  const message = err instanceof Error ? err.message : String(err);
  return c.json({ error: message }, 400);
}

export function createWslContainerRoutes(deps: WslContainerRouteDeps): Hono {
  const app = new Hono();
  const { manager, onNodesChanged } = deps;

  app.get('/env', async (c) => {
    try {
      const refreshParam = c.req.query('refresh');
      const forceRefresh = refreshParam === '1' || refreshParam === 'true';
      const env = await manager.getEnvStatus(forceRefresh ? { forceRefresh: true } : undefined);
      return c.json({ env });
    } catch (err) {
      return handleError(c, err);
    }
  });

  app.get('/', async (c) => {
    try {
      const containers = await manager.list();
      return c.json({ containers });
    } catch (err) {
      return handleError(c, err);
    }
  });

  app.post('/', async (c) => {
    try {
      const raw = await c.req.json();
      const body = CreateWslContainerRequestSchema.parse(raw);
      const result = await manager.create(body);
      onNodesChanged?.();
      return c.json(result, 201);
    } catch (err) {
      return handleError(c, err);
    }
  });

  app.post('/:nodeId/start', async (c) => {
    try {
      const result = await manager.start(c.req.param('nodeId'));
      onNodesChanged?.();
      return c.json(result);
    } catch (err) {
      return handleError(c, err);
    }
  });

  app.post('/:nodeId/stop', async (c) => {
    try {
      const result = await manager.stop(c.req.param('nodeId'));
      return c.json(result);
    } catch (err) {
      return handleError(c, err);
    }
  });

  app.post('/:nodeId/restart', async (c) => {
    try {
      const result = await manager.restart(c.req.param('nodeId'));
      onNodesChanged?.();
      return c.json(result);
    } catch (err) {
      return handleError(c, err);
    }
  });

  app.post('/:nodeId/recreate', async (c) => {
    try {
      let raw: unknown = {};
      try {
        raw = await c.req.json();
      } catch {
        // Empty body is allowed for recreate.
      }
      const body = RecreateWslContainerRequestSchema.parse(raw);
      const result = await manager.recreate(c.req.param('nodeId'), body);
      onNodesChanged?.();
      return c.json(result);
    } catch (err) {
      return handleError(c, err);
    }
  });

  app.put('/:nodeId/mounts', async (c) => {
    try {
      const raw = await c.req.json();
      const body = UpdateWslContainerMountsInputSchema.parse(raw);
      const result = await manager.updateMountedProjects(
        c.req.param('nodeId'),
        body.mountedProjectIds,
      );
      onNodesChanged?.();
      return c.json(result);
    } catch (err) {
      return handleError(c, err);
    }
  });

  app.delete('/:nodeId', async (c) => {
    try {
      const result = await manager.remove(c.req.param('nodeId'));
      return c.json(result);
    } catch (err) {
      return handleError(c, err);
    }
  });

  return app;
}
