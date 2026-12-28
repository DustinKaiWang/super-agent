import type { SuperAgentDb } from './db.js';

export const REMOTE_NODE_UNSUPPORTED_ERROR =
  'Commander 与鹈鹕助理暂不支持远程节点，请选择本机节点';

export type RoleNodeGuardDb = Pick<SuperAgentDb, 'getNode' | 'getHarnessNodeId' | 'listHarnesses'>;

/**
 * Returns true when the given `harnessId` or explicit `nodeId` resolves to a
 * remote node (`node.kind === 'remote'`). Unbound harnesses or unknown ids
 * return false so existing validation handles them.
 */
export function isRemoteNodeBinding(
  db: RoleNodeGuardDb,
  target: { harnessId?: string | null; nodeId?: string | null },
): boolean {
  const explicitNodeId = target.nodeId?.trim() || '';
  if (explicitNodeId && db.getNode(explicitNodeId)?.kind === 'remote') {
    return true;
  }
  const harnessId = target.harnessId?.trim() || '';
  if (!harnessId) return false;
  const boundNodeId =
    db.getHarnessNodeId(harnessId) ||
    db.listHarnesses().find((h) => h.id === harnessId)?.nodeId?.trim() ||
    '';
  if (!boundNodeId) return false;
  return db.getNode(boundNodeId)?.kind === 'remote';
}

/**
 * Check a list of harness/node targets and return the standard 400 error
 * message when any target resolves to a remote node.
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
