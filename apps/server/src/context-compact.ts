import type { CommanderCompactLevel } from '@super-agent/protocol';

export const COMMANDER_COMPACT_THRESHOLDS = {
  standard: 120_000,
  large: 256_000,
  xlarge: 512_000,
} as const;
export const COMMANDER_COMPACT_SAFETY_RATIO = 0.85;
export const COMMANDER_COMPACT_SETTING_KEY = 'commander_context_compact_level';

export function parseCommanderCompactLevel(raw: unknown): CommanderCompactLevel | null {
  return raw === 'standard' || raw === 'large' || raw === 'xlarge' || raw === 'max'
    ? raw
    : null;
}

export function resolveEffectiveCommanderCompactLevel(
  sessionLevel: CommanderCompactLevel | null | undefined,
  globalLevel: CommanderCompactLevel | null | undefined,
): CommanderCompactLevel {
  return sessionLevel ?? globalLevel ?? 'large';
}

export function resolveCommanderCompactThreshold({
  level,
  contextLimit,
}: {
  level: CommanderCompactLevel;
  contextLimit?: number | null;
}): number {
  const limit =
    typeof contextLimit === 'number' && Number.isFinite(contextLimit) && contextLimit > 0
      ? contextLimit
      : null;
  if (limit === null) {
    return level === 'max' ? COMMANDER_COMPACT_THRESHOLDS.large : COMMANDER_COMPACT_THRESHOLDS[level];
  }
  const cap = Math.max(1, Math.floor(limit * COMMANDER_COMPACT_SAFETY_RATIO));
  return level === 'max' ? cap : Math.min(COMMANDER_COMPACT_THRESHOLDS[level], cap);
}

export function formatAutoCompactOverrideK(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '1K';
  return `${Math.max(1, Math.floor(tokens / 1000))}K`;
}
