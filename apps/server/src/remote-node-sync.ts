import type { NodeInfo } from '@super-agent/protocol';

/**
 * Seed the tracked remote node status map from the current DB snapshot at startup
 * so existing nodes do not trigger redundant sync on the first broadcast.
 */
export function seedRemoteNodeStatuses(
  knownStatuses: Map<string, NodeInfo['status']>,
  nodes: readonly Pick<NodeInfo, 'id' | 'kind' | 'status'>[],
): void {
  knownStatuses.clear();
  for (const node of nodes) {
    if (node.kind === 'remote') knownStatuses.set(node.id, node.status);
  }
}

/**
 * Update the tracked status map for remote nodes and return whether
 * managed SDK harness synthesis should run: true when a new remote node
 * appears online for the first time, or when an existing remote node's
 * status changes. Removed remote nodes are pruned from the map.
 */
export function updateRemoteNodeStatuses(
  knownStatuses: Map<string, NodeInfo['status']>,
  nodes: readonly Pick<NodeInfo, 'id' | 'kind' | 'status'>[],
): boolean {
  let shouldSync = false;
  const activeRemoteIds = new Set<string>();
  for (const node of nodes) {
    if (node.kind !== 'remote') continue;
    activeRemoteIds.add(node.id);
    const previous = knownStatuses.get(node.id);
    if (
      (previous === undefined && node.status === 'online') ||
      (previous !== undefined && node.status !== previous)
    ) {
      shouldSync = true;
    }
    knownStatuses.set(node.id, node.status);
  }
  for (const id of knownStatuses.keys()) {
    if (!activeRemoteIds.has(id)) knownStatuses.delete(id);
  }
  return shouldSync;
}
