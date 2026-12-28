/**
 * Pure, cross-platform path validation for the desktop "reveal in folder" IPC.
 *
 * The renderer may hand us an arbitrary string (it originates from chat
 * markdown), so this module is the security boundary before the main process
 * ever touches `shell.openPath` / `shell.showItemInFolder`. It is deliberately
 * free of Electron imports and never reads the real filesystem unless a caller
 * relies on the default `exists` / `isDirectory` probes — tests inject fake
 * predicates and pass Windows-style paths on any host without feeding them to
 * real `fs` / `path.resolve`.
 *
 * Rules:
 * - non-empty string, no NUL byte;
 * - reject UNC paths (`\\server\share`, `//server/share`);
 * - must be absolute: Windows drive (`D:\` / `D:/`) or POSIX (`/...`);
 * - when the normalized target itself exists and is a directory, return
 *   `{ action: 'open-dir', target }` so the caller opens the folder directly;
 * - when the normalized target exists and is a file, return
 *   `{ action: 'reveal-file', target }` so the caller highlights it without
 *   ever executing it;
 * - when only the parent directory exists (missing target fallback), return
 *   `{ action: 'reveal-file', target: parent }` (never `open-dir` on fallback);
 * - otherwise return `null`.
 */

import fs from 'node:fs';
import path from 'node:path';

export interface RevealAction {
  action: 'open-dir' | 'reveal-file';
  target: string;
}

export interface RevealPathOptions {
  /** Injectable existence probe (defaults to `fs.existsSync`). */
  exists?: (candidate: string) => boolean;
  /** Injectable directory probe (defaults to `fs.statSync(c).isDirectory()`). */
  isDirectory?: (candidate: string) => boolean;
}

/** True for a Windows drive absolute path (`D:\foo` / `D:/foo`). */
function isWindowsAbsolute(candidate: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(candidate);
}

/** Remove trailing separators on non-root normalized paths (`C:\a\` -> `C:\a`). */
function stripTrailingSep(candidate: string, windowsAbs: boolean): string {
  if (windowsAbs) {
    if (/^[A-Za-z]:\\$/.test(candidate)) return candidate;
    return candidate.replace(/\\+$/, '');
  }
  if (candidate === '/') return candidate;
  return candidate.replace(/\/+$/, '');
}

function defaultIsDirectory(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Validate and normalize a reveal target along with the safe shell action.
 * Windows and POSIX paths are normalized with the matching `path` flavour so
 * results are identical on every CI host.
 */
export function resolveRevealAction(raw: unknown, options: RevealPathOptions = {}): RevealAction | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  if (raw.includes('\0')) return null;
  if (raw.startsWith('\\\\') || raw.startsWith('//')) return null; // UNC

  const windowsAbs = isWindowsAbsolute(raw);
  const posixAbs = raw.startsWith('/');
  if (!windowsAbs && !posixAbs) return null;

  const normalize = windowsAbs ? path.win32.normalize : path.posix.normalize;
  const dirname = windowsAbs ? path.win32.dirname : path.posix.dirname;
  const exists = options.exists ?? fs.existsSync;
  const isDirectory = options.isDirectory ?? defaultIsDirectory;

  const normalized = stripTrailingSep(normalize(raw), windowsAbs);
  if (exists(normalized)) {
    return {
      action: isDirectory(normalized) ? 'open-dir' : 'reveal-file',
      target: normalized,
    };
  }

  const parent = dirname(normalized);
  if (parent && parent !== normalized && exists(parent)) {
    return {
      action: 'reveal-file',
      target: parent,
    };
  }

  return null;
}

/**
 * Validate and normalize a reveal target. Returns the normalized path (or its
 * parent directory when only the parent exists), or `null` when the input is
 * unsafe or missing.
 */
export function resolveRevealPath(raw: unknown, options: RevealPathOptions = {}): string | null {
  return resolveRevealAction(raw, options)?.target ?? null;
}
