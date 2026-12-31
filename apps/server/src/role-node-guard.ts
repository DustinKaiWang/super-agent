import type { NodeInfo } from '@super-agent/protocol';
import type { SuperAgentDb } from './db.js';

export const REMOTE_NODE_UNSUPPORTED_ERROR =
  'Commander 与鹈鹕助理暂不支持远程节点，请选择本机节点';

export function wslProjectNotMountedError(nodeName: string): string {
  return `项目尚未挂载到 WSL 容器节点「${nodeName}」，请先在「执行节点」中挂载该项目`;
}

export type RoleNodeGuardDb = Pick<SuperAgentDb, 'getNode' | 'getHarnessNodeId' | 'listHarnesses'>;

function resolveTargetNode(
  db: RoleNodeGuardDb,
  target: { harnessId?: string | null; nodeId?: string | null },
): NodeInfo | null {
  const explicitNodeId = target.nodeId?.trim() || '';
  if (explicitNodeId) {
    return db.getNode(explicitNodeId) ?? null;
  }
  const harnessId = target.harnessId?.trim() || '';
  if (!harnessId) return null;
  const boundNodeId =
    db.getHarnessNodeId(harnessId) ||
    db.listHarnesses().find((h) => h.id === harnessId)?.nodeId?.trim() ||
    '';
  if (!boundNodeId) return null;
  return db.getNode(boundNodeId) ?? null;
}

/**
 * Returns true when `node` is either the host local node (`kind === 'local'`)
 * or a managed local WSL container node (`isLocalWsl === true`).
 */
export function isLocalOrWslNode(
  node: Pick<NodeInfo, 'kind' | 'isLocalWsl'> | null | undefined,
): boolean {
  if (!node) return false;
  return node.kind === 'local' || node.isLocalWsl === true;
}

/**
 * Returns true when the given `harnessId` or explicit `nodeId` resolves to a
 * remote node (`node.kind === 'remote'`), including WSL container nodes.
 * Used for strict host-local-only roles (Pelican, Goal Runner).
 */
export function isRemoteNodeBinding(
  db: RoleNodeGuardDb,
  target: { harnessId?: string | null; nodeId?: string | null },
): boolean {
  return resolveTargetNode(db, target)?.kind === 'remote';
}

/**
 * Returns true when the given `harnessId` or explicit `nodeId` resolves to an
 * ordinary remote LAN node (`kind === 'remote' && isLocalWsl !== true`).
 * Host local nodes and managed local WSL container nodes are allowed for Commander.
 */
export function isDisallowedCommanderNodeBinding(
  db: RoleNodeGuardDb,
  target: { harnessId?: string | null; nodeId?: string | null },
): boolean {
  const node = resolveTargetNode(db, target);
  if (!node) return false;
  return node.kind === 'remote' && node.isLocalWsl !== true;
}

/**
 * Returns true when `node` is usable for `projectId`:
 * - Non-WSL nodes (host local or ordinary remote LAN) are always allowed here.
 * - Managed local WSL container nodes require `projectId` to be in `mountedProjectIds`.
 */
export function isNodeMountedForProject(
  node: Pick<NodeInfo, 'isLocalWsl' | 'mountedProjectIds'> | null | undefined,
  projectId?: string | null,
): boolean {
  if (!node) return false;
  if (node.isLocalWsl !== true) return true;
  const pid = projectId?.trim() || '';
  if (!pid) return false;
  return Array.isArray(node.mountedProjectIds) && node.mountedProjectIds.includes(pid);
}

/**
 * Throw a clear error if `node` is a managed local WSL container node and
 * `projectId` has not been mounted into it yet.
 */
export function assertNodeMountedForProject(
  node: Pick<NodeInfo, 'id' | 'name' | 'isLocalWsl' | 'mountedProjectIds'> | null | undefined,
  projectId?: string | null,
): void {
  if (!node || node.isLocalWsl !== true) return;
  if (!isNodeMountedForProject(node, projectId)) {
    throw new Error(wslProjectNotMountedError(node.name || node.id));
  }
}

/**
 * Check a list of harness/node targets and return the standard 400 error
 * message when any target resolves to a remote node (strict local-only).
 */
export function validateLocalOnlyRoleTargets(
  db: RoleNodeGuardDb,
  targets: ReadonlyArray<{ harnessId?: string | null; nodeId?: string | null }>,
): string | null {
  for (const target of targets) {
    if (isRemoteNodeBinding(db, target)) {
      return REMOTE_NODE_UNSUPPORTED_ERROR;
    }
  }
  return null;
}

/**
 * Check a Commander role target against a concrete project: if it resolves to a
 * managed local WSL container node, require `projectId` to be mounted into it.
 * Returns the standard 400 error message, or null when allowed.
 */
export function validateCommanderProjectMount(
  db: RoleNodeGuardDb,
  target: { harnessId?: string | null; nodeId?: string | null },
  projectId?: string | null,
): string | null {
  const node = resolveTargetNode(db, target);
  if (!node || node.isLocalWsl !== true) return null;
  try {
    assertNodeMountedForProject(node, projectId);
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  return null;
}

/**
 * Check a list of Commander harness/node targets and return the standard 400
 * error message when any target resolves to an ordinary remote LAN node
 * (`kind === 'remote' && isLocalWsl !== true`). Local and managed WSL nodes pass.
 */
export function validateCommanderRoleTargets(
  db: RoleNodeGuardDb,
  targets: ReadonlyArray<{ harnessId?: string | null; nodeId?: string | null }>,
): string | null {
  for (const target of targets) {
    if (isDisallowedCommanderNodeBinding(db, target)) {
      return REMOTE_NODE_UNSUPPORTED_ERROR;
    }
  }
  return null;
}
