/**
 * Tool-step input summariser.
 *
 * Harness adapters forward `tool_use` inputs as raw strings; shell-like tools
 * therefore show up as machine JSON such as `{"command":"ls -la"}` in the
 * timeline, which reads like leaked payload. Extract the command text so the
 * step stays readable, and return the original string untouched for every
 * other shape (lossless, no side effects).
 */

const COMMAND_KEYS = ['command', 'cmd'] as const;

export function formatToolStepInput(raw: string): string {
  if (!raw) return raw;
  const trimmed = raw.trim();
  // Cheap pre-filter: only object-shaped payloads can carry a command field.
  if (!trimmed.startsWith('{')) return raw;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return raw;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return raw;

  const record = parsed as Record<string, unknown>;
  for (const key of COMMAND_KEYS) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return raw;
}
