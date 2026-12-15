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
 * Compose the verbose engine description for the detail modal:
 * `<engine name> · <SDK|CLI>[ · <custom note>]`.
 *
 * Segments are de-duplicated case-insensitively, so a harness whose free-form
 * note repeats the mode label (e.g. note "SDK" on an SDK-mode DeepSeek harness)
 * no longer renders the old `DeepSeek Harness · SDK · SDK` duplication.
 */
export function composeEngineValue(
  engines: HarnessEngine[],
  harness: HarnessConfig | undefined,
  fallbackName: string,
): string {
  const adapterId = harness?.adapterId ?? '';
  const segments = [engineDisplayName(engines, adapterId, fallbackName)];
  if (harness) {
    segments.push(harness.mode === 'cli' ? 'CLI' : 'SDK');
    segments.push(harness.note.trim());
  }
  const unique: string[] = [];
  for (const seg of segments) {
    if (!seg) continue;
    if (unique.some((s) => s.toLowerCase() === seg.toLowerCase())) continue;
    unique.push(seg);
  }
  return unique.join(' · ');
}
