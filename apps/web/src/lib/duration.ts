/** Compact elapsed duration, e.g. `4s`, `1m 13s`. Locale-neutral (no i18n needed). */
export function formatDuration(totalSec: number): string {
  const s = Math.max(0, Math.floor(totalSec));
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m ${s % 60}s`;
}
