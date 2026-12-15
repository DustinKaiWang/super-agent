import type { OperatorWarning, Session } from '@super-agent/protocol';

export type SortableOperator = Pick<Session, 'id' | 'status' | 'createdAt' | 'updatedAt'> & {
  pinned?: boolean;
};

/**
 * Sidebar Operator sort priority:
 * 1. Pinned Operators always stay at the top.
 * 2. Within the same pin state, running Operators with an active warning come first.
 * 3. Most-recently-updated, with createdAt as a stable fallback.
 *
 * A warning only top-boosts a running Operator; once the session leaves `running`
 * the boost expires.
 */
export function sortOperators<T extends SortableOperator>(
  list: readonly T[],
  warnings?: Record<string, OperatorWarning>,
): T[] {
  const warned = (operator: SortableOperator) =>
    Boolean(warnings?.[operator.id]) && operator.status === 'running';
  return [...list].sort((a, b) => {
    const pinDiff = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
    if (pinDiff !== 0) return pinDiff;
    const warnDiff = Number(warned(b)) - Number(warned(a));
    if (warnDiff !== 0) return warnDiff;
    const aTime = Date.parse(a.updatedAt || a.createdAt) || 0;
    const bTime = Date.parse(b.updatedAt || b.createdAt) || 0;
    return bTime - aTime;
  });
}
