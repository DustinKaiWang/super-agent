/**
 * Local-path helpers for the "Add Local Project" modal.
 *
 * Kept dependency-free so they can be unit-tested with `node --test`.
 */

/**
 * Extract the last path segment of a directory path, tolerating both Windows
 * (`\`) and POSIX (`/`) separators as well as trailing / repeated slashes.
 *
 * `C:\projects\my-app\` → `my-app`
 * `/home/me/my app/`    → `my app`
 *
 * Returns `''` for empty input, bare roots (`/`) and drive-only paths (`C:\`).
 */
export function extractFolderName(dirPath: string): string {
  const raw = (dirPath ?? '').trim();
  if (!raw) return '';
  const segments = raw.split(/[\\/]+/).filter((seg) => seg.length > 0 && seg !== '.');
  const last = segments[segments.length - 1] ?? '';
  if (!last) return '';
  // `C:\` / `C:/` only yields the drive letter — there is no folder name.
  if (segments.length === 1 && /^[a-zA-Z]:$/.test(last)) return '';
  return last;
}
