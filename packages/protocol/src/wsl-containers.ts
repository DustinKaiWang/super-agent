import { z } from 'zod';

/* ============================================================
   WSL2 STATELESS LIGHTWEIGHT DOCKER CONTAINER NODES
   Control-plane-only schemas; does not alter existing node wire contracts.
   ============================================================ */

export const WslContainerCliIdSchema = z.enum(['claude-code', 'codex', 'grok-build']);
export type WslContainerCliId = z.infer<typeof WslContainerCliIdSchema>;

export const WSL_CONTAINER_CLI_ORDER: readonly WslContainerCliId[] = [
  'claude-code',
  'codex',
  'grok-build',
];

export const WSL_CONTAINER_PROJECTS_ROOT = '/projects';

/** Compute the stable container-side read-only mount path for a project ID. */
export function getWslContainerProjectMountPath(projectId: string): string {
  const safeId = projectId.replace(/[^a-zA-Z0-9._-]/g, '_');
  return `${WSL_CONTAINER_PROJECTS_ROOT}/${safeId}`;
}

export const WslContainerRuntimeStateSchema = z.enum([
  'running',
  'stopped',
  'missing',
  'unknown',
]);
export type WslContainerRuntimeState = z.infer<typeof WslContainerRuntimeStateSchema>;

export const WslDistroInfoSchema = z.object({
  name: z.string(),
  state: z.string(),
  version: z.number().int(),
  isDefault: z.boolean(),
  dockerAvailable: z.boolean(),
  dockerVersion: z.string().nullable().optional(),
  dockerError: z.string().nullable().optional(),
});
export type WslDistroInfo = z.infer<typeof WslDistroInfoSchema>;

export const WslEnvStatusSchema = z.object({
  supported: z.boolean(),
  platform: z.string(),
  wslAvailable: z.boolean(),
  distros: z.array(WslDistroInfoSchema),
  defaultDistro: z.string().nullable(),
  linuxNodeAppReady: z.boolean(),
  linuxNodeAppDir: z.string().nullable(),
  canAutoBuildLinuxNodeApp: z.boolean(),
  error: z.string().nullable().optional(),
});
export type WslEnvStatus = z.infer<typeof WslEnvStatusSchema>;

export const WslContainerLoginCommandSchema = z.object({
  cli: WslContainerCliIdSchema,
  command: z.string(),
});
export type WslContainerLoginCommand = z.infer<typeof WslContainerLoginCommandSchema>;

export const WslManagedContainerSchema = z.object({
  nodeId: z.string(),
  name: z.string(),
  wslDistro: z.string(),
  containerName: z.string(),
  containerId: z.string().nullable(),
  liveContainerId: z.string().nullable().optional(),
  imageTag: z.string(),
  clis: z.array(WslContainerCliIdSchema),
  mountedProjectIds: z.array(z.string()).default([]),
  port: z.number().int().min(1024).max(65535),
  endpoint: z.string(),
  runtimeState: WslContainerRuntimeStateSchema,
  sameInstance: z.boolean(),
  recreateCount: z.number().int().nonnegative(),
  loginCommands: z.array(WslContainerLoginCommandSchema),
  createdAt: z.string(),
  updatedAt: z.string(),
  lastRecreatedAt: z.string().nullable(),
});
export type WslManagedContainer = z.infer<typeof WslManagedContainerSchema>;

export const CreateWslContainerRequestSchema = z.object({
  name: z.string().trim().min(1).max(80),
  wslDistro: z.string().trim().min(1).optional(),
  clis: z
    .array(WslContainerCliIdSchema)
    .default([])
    .transform((clis) => Array.from(new Set(clis))),
  mountedProjectIds: z
    .array(z.string().trim().min(1))
    .transform((ids) => Array.from(new Set(ids)))
    .optional(),
  port: z.number().int().min(1024).max(65535).optional(),
  rebuildImage: z.boolean().optional(),
});
export type CreateWslContainerRequest = z.infer<typeof CreateWslContainerRequestSchema>;

export const UpdateWslContainerMountsInputSchema = z.object({
  mountedProjectIds: z.array(z.string().trim().min(1)),
});
export type UpdateWslContainerMountsInput = z.infer<typeof UpdateWslContainerMountsInputSchema>;

export const RecreateWslContainerRequestSchema = z.object({
  clis: z
    .array(WslContainerCliIdSchema)
    .transform((clis) => Array.from(new Set(clis)))
    .optional(),
  rebuildImage: z.boolean().optional(),
});
export type RecreateWslContainerRequest = z.infer<typeof RecreateWslContainerRequestSchema>;
