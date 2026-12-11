/**
 * Pure, cross-platform path validation for the desktop "reveal in folder" IPC.
 *
 * The renderer may hand us an arbitrary string (it originates from chat
 * markdown), so this module is the security boundary before the main process
 * ever touches `shell.showItemInFolder`. It is deliberately free of Electron
 * imports and never reads the real filesystem unless a caller relies on the
 * default `exists` — tests inject a fake predicate and pass Windows-style
 * paths on any host without feeding them to real `fs` / `path.resolve`.
 *
 * Rules:
 * - non-empty string, no NUL byte;
 * - reject UNC paths (`\\server\share`, `//server/share`);
 * - must be absolute: Windows drive (`D:\` / `D:/`) or POSIX (`/...`);
 * - return the normalized target only when it (or, as a fallback, its parent
 *   directory) exists, otherwise `null`.
 */

import fs from 'node:fs';
import path from 'node:path';

export interface RevealPathOptions {
  /** Injectable existence probe (defaults to `fs.existsSync`). */
  exists?: (candidate: string) => boolean;
}

/** True for a Windows drive absolute path (`D:\foo` / `D:/foo`). */
function isWindowsAbsolute(candidate: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(candidate);
}

/**
 * Validate and normalize a reveal target. Returns the normalized path (or its
 * parent directory when only the parent exists), or `null` when the input is
 * unsafe or missing. Windows and POSIX paths are normalized with the matching
 * `path` flavour so results are identical on every CI host.
 */
export function resolveRevealPath(raw: unknown, options: RevealPathOptions = {}): string | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  if (raw.includes('\0')) return null;
  if (raw.startsWith('\\\\') || raw.startsWith('//')) return null; // UNC

  const windowsAbs = isWindowsAbsolute(raw);
  const posixAbs = raw.startsWith('/');
  if (!windowsAbs && !posixAbs) return null;

  const normalize = windowsAbs ? path.win32.normalize : path.posix.normalize;
  const dirname = windowsAbs ? path.win32.dirname : path.posix.dirname;
  const exists = options.exists ?? fs.existsSync;

  const normalized = normalize(raw);
  if (exists(normalized)) return normalized;

  const parent = dirname(normalized);
  if (parent && parent !== normalized && exists(parent)) return parent;

  return null;
}
