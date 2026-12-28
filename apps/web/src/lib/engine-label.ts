import type { HarnessConfig, HarnessEngine } from '@super-agent/protocol';

const ENGINE_FALLBACK_LABELS: Record<string, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
  pi: 'Pi',
  'grok-build': 'Grok Build',
};

/** Legacy `· SDK` / `· CLI` tail left on older harness names. */
const MODE_SUFFIX_RE = /\s*·\s*(?:SDK|CLI)\s*$/iu;

/**
 * Drop a trailing `· SDK` / `· CLI` from a display label. Harness rows created
 * before the suffix was abolished may still carry it in their name, so every
 * label goes through here before it reaches the UI.
 */
export function stripModeSuffix(label: string): string {
  return (label ?? '').replace(MODE_SUFFIX_RE, '').trim();
}

/** Engine display name for the compact Operator metadata row. */
export function engineDisplayName(engines: HarnessEngine[], adapterId: string, fallback: string): string {
  if (adapterId) {
    const engine = engines.find((e) => e.id === adapterId);
    if (engine?.name) return stripModeSuffix(engine.name);
    if (ENGINE_FALLBACK_LABELS[adapterId]) return ENGINE_FALLBACK_LABELS[adapterId];
  }
  return stripModeSuffix(fallback);
}

/**
 * Compose the concise engine description for the detail modal: the engine
 * display name only.
 *
 * The transport mode is deliberately NOT appended — `· SDK` / `· CLI` suffixes
 * are gone from every user-facing label. The harness `note` is omitted too:
 * synthesized defaults and legacy engine descriptions are either redundant with
 * the engine name or too verbose for a compact read-only metadata row.
 */
export function composeEngineValue(
  engines: HarnessEngine[],
  harness: HarnessConfig | undefined,
  fallbackName: string,
): string {
  const adapterId = harness?.adapterId ?? '';
  return engineDisplayName(engines, adapterId, fallbackName).trim();
}
