/**
 * Lightweight startup-stage diagnostic logger for the Super Agent desktop shell.
 *
 * Writes ISO-timestamped, monotonic-elapsed entries to
 * `<userData>/logs/startup.log`. On each new launch (`reset: true`, the default)
 * any existing `startup.log` is rotated to `startup.log.1` (overwriting older
 * archives) so the current run starts fresh while the immediately preceding
 * run stays available for post-mortem diagnosis of splash/reveal stalls.
 *
 * Kept free of Electron imports so it is directly unit-testable on any OS.
 */

import fs from 'node:fs';
import path from 'node:path';

export const DESKTOP_STARTUP_LOG_DIR = 'logs';
export const DESKTOP_STARTUP_LOG_FILENAME = 'startup.log';
export const STARTUP_LOG_ROTATED_SUFFIX = '.1';
export const DEFAULT_STARTUP_LOG_MAX_BYTES = 256 * 1024;

export interface StartupLogOptions {
  /** Rotate existing `startup.log` to `startup.log.1` when creating the logger. Default true. */
  reset?: boolean;
  /** Maximum log file size before truncating mid-session. Default 256KB. */
  maxBytes?: number;
  /** Wall clock source for ISO timestamps (tests). */
  now?: () => Date;
  /** Monotonic/elapsed clock source in ms (tests). */
  nowMs?: () => number;
}

export interface StartupLogger {
  log(stage: string, detail?: Record<string, unknown> | string): void;
  getLogPath(): string;
}

/** Canonical path: `<userDataDir>/logs/startup.log`. */
export function resolveStartupLogPath(userDataDir: string): string {
  return path.join(userDataDir, DESKTOP_STARTUP_LOG_DIR, DESKTOP_STARTUP_LOG_FILENAME);
}

function formatDetail(detail: Record<string, unknown> | string | undefined): string {
  if (detail === undefined) return '';
  if (typeof detail === 'string') return detail ? ` ${detail}` : '';
  const entries = Object.entries(detail).filter(([, value]) => value !== undefined);
  if (entries.length === 0) return '';
  return (
    ' ' +
    entries
      .map(([key, value]) => {
        const serialized =
          typeof value === 'string'
            ? value
            : typeof value === 'number' || typeof value === 'boolean' || value === null
              ? String(value)
              : JSON.stringify(value);
        return `${key}=${serialized}`;
      })
      .join(' ')
  );
}

export function createStartupLogger(
  userDataDir: string,
  options: StartupLogOptions = {},
): StartupLogger {
  const reset = options.reset ?? true;
  const maxBytes = options.maxBytes ?? DEFAULT_STARTUP_LOG_MAX_BYTES;
  const now = options.now ?? (() => new Date());
  const nowMs = options.nowMs ?? (() => Date.now());
  const logPath = userDataDir ? resolveStartupLogPath(userDataDir) : '';
  const startMs = nowMs();
  let initialized = false;

  const ensureInitialized = (): void => {
    if (initialized || !logPath) return;
    initialized = true;
    try {
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      if (reset && fs.existsSync(logPath)) {
        const rotated = `${logPath}${STARTUP_LOG_ROTATED_SUFFIX}`;
        try {
          fs.rmSync(rotated, { force: true });
        } catch {
          // ignore — rename below may still overwrite
        }
        fs.renameSync(logPath, rotated);
      }
    } catch {
      // Never let startup logging block app startup.
    }
  };

  return {
    log(stage: string, detail?: Record<string, unknown> | string): void {
      if (!logPath) return;
      try {
        ensureInitialized();
        const elapsedMs = Math.max(0, Math.round(nowMs() - startMs));
        const line = `[${now().toISOString()}] [+${elapsedMs}ms] ${stage}${formatDetail(detail)}\n`;
        let existingSize = 0;
        try {
          existingSize = fs.statSync(logPath).size;
        } catch {
          existingSize = 0;
        }
        if (existingSize + Buffer.byteLength(line, 'utf8') > maxBytes) {
          fs.writeFileSync(logPath, line, 'utf8');
        } else {
          fs.appendFileSync(logPath, line, 'utf8');
        }
      } catch {
        // Logging must never throw during startup.
      }
    },
    getLogPath(): string {
      return logPath;
    },
  };
}
