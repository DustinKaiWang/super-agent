import type { PermissionLevel } from '@super-agent/protocol';

export type PiToolName = 'read' | 'bash' | 'edit' | 'write' | 'grep' | 'find' | 'ls';

export const READ_ONLY_TOOL_NAMES: readonly PiToolName[] = ['read', 'grep', 'find', 'ls'];

export const CODING_TOOL_NAMES: readonly PiToolName[] = [
  'read',
  'bash',
  'edit',
  'write',
  'grep',
  'find',
  'ls',
];

/**
 * Map Super Agent permission levels to explicit Pi built-in tool allowlists.
 * `read-only` exposes only non-mutating inspection tools; `workspace-auto` and
 * `full-auto` expose the full built-in coding toolset.
 */
export function toolsForPermissionLevel(level: PermissionLevel): PiToolName[] {
  if (level === 'read-only') {
    return [...READ_ONLY_TOOL_NAMES];
  }
  return [...CODING_TOOL_NAMES];
}
