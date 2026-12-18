import type { HarnessConfig, HarnessEngine } from '@super-agent/protocol';

const ENGINE_FALLBACK_LABELS: Record<string, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
  deepseek: 'DeepSeek',
};

/** Engine display name for the compact Operator metadata row. */
export function engineDisplayName(engines: HarnessEngine[], adapterId: string, fallback: string): string {
  if (adapterId) {
    const engine = engines.find((e) => e.id === adapterId);
    if (engine?.name) return engine.name;
    if (ENGINE_FALLBACK_LABELS[adapterId]) return ENGINE_FALLBACK_LABELS[adapterId];
  }
  return fallback;
}

/**
 * Compose the concise engine description for the detail modal:
 * `<engine name> · <SDK|CLI>`.
 *
 * The harness `note` is intentionally omitted: synthesized defaults and legacy
 * engine descriptions are either redundant with the engine/mode or too verbose
 * for a compact read-only metadata row.
 */
export function composeEngineValue(
  engines: HarnessEngine[],
  harness: HarnessConfig | undefined,
  fallbackName: string,
): string {
  const adapterId = harness?.adapterId ?? '';
  const engineName = engineDisplayName(engines, adapterId, fallbackName).trim();
  if (!harness) return engineName;
  const mode = harness.mode === 'cli' ? 'CLI' : 'SDK';
  if (!engineName) return mode;
  const lowerName = engineName.toLowerCase();
  const lowerMode = mode.toLowerCase();
  if (lowerName === lowerMode || lowerName.endsWith(`· ${lowerMode}`)) return engineName;
  return `${engineName} · ${mode}`;
}
