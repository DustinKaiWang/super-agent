import fs from 'node:fs';
import path from 'node:path';

export const DESKTOP_CRASH_LOG_FILENAME = 'desktop-crash.log';
export const DEFAULT_CRASH_LOG_MAX_BYTES = 512 * 1024;
export const DEFAULT_MAX_AUTO_RELOADS = 2;
export const DEFAULT_RELOAD_WINDOW_MS = 30_000;

export interface ReloadBudgetOptions {
  /** Maximum automatic retries permitted inside `windowMs`. Default 2. */
  maxRetries?: number;
  /** Sliding window length in milliseconds. Default 30_000 (30s). */
  windowMs?: number;
  /** Clock provider for deterministic testing. */
  now?: () => number;
}

export interface ReloadBudgetResult {
  allowed: boolean;
  attempt: number;
  maxRetries: number;
}

export interface ReloadBudget {
  consume(): ReloadBudgetResult;
  reset(): void;
  count(): number;
}

/**
 * Sliding-window retry limiter so crash/load-failure auto-reloads never turn
 * into an infinite reload loop.
 */
export function createReloadBudget(options: ReloadBudgetOptions = {}): ReloadBudget {
  const maxRetries = Math.max(0, options.maxRetries ?? DEFAULT_MAX_AUTO_RELOADS);
  const windowMs = Math.max(1, options.windowMs ?? DEFAULT_RELOAD_WINDOW_MS);
  const now = options.now ?? (() => Date.now());
  let timestamps: number[] = [];

  const prune = (currentMs: number): void => {
    const cutoff = currentMs - windowMs;
    timestamps = timestamps.filter((ts) => ts > cutoff);
  };

  return {
    consume(): ReloadBudgetResult {
      const currentMs = now();
      prune(currentMs);
      if (timestamps.length >= maxRetries) {
        return { allowed: false, attempt: timestamps.length, maxRetries };
      }
      timestamps.push(currentMs);
      return { allowed: true, attempt: timestamps.length, maxRetries };
    },
    reset(): void {
      timestamps = [];
    },
    count(): number {
      prune(now());
      return timestamps.length;
    },
  };
}

export interface CrashLogOptions {
  maxBytes?: number;
  now?: () => Date;
}

function formatCrashDetail(detail: unknown): string {
  if (typeof detail === 'string') return detail;
  if (detail instanceof Error) {
    return detail.stack || detail.message || String(detail);
  }
  try {
    return JSON.stringify(detail);
  } catch {
    return String(detail);
  }
}

/**
 * Safely append a timestamped diagnostic entry to `<userDataDir>/desktop-crash.log`.
 * Truncates the file once it reaches `maxBytes` (default 512KB) so it never grows
 * unbounded, and swallows any filesystem error so logging can never break recovery.
 */
export function appendDesktopCrashLog(
  userDataDir: string,
  event: string,
  detail: unknown,
  options: CrashLogOptions = {},
): void {
  const maxBytes = options.maxBytes ?? DEFAULT_CRASH_LOG_MAX_BYTES;
  const now = options.now ?? (() => new Date());
  try {
    if (!userDataDir) return;
    fs.mkdirSync(userDataDir, { recursive: true });
    const logPath = path.join(userDataDir, DESKTOP_CRASH_LOG_FILENAME);
    const line = `[${now().toISOString()}] ${event} ${formatCrashDetail(detail)}\n`;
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
    // Logging must never throw during crash handling.
  }
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export interface RecoveryPageOptions {
  title: string;
  message: string;
  detail?: string;
  targetUrl?: string;
  buttonLabel?: string;
  /** Optional label for a second button that asks the main process to restart the backend. */
  restartButtonLabel?: string;
}

function sanitizeHttpUrl(url?: string): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Generates a self-contained dark-mode recovery page so the main window never
 * stays on a blank black screen after repeated renderer crashes or load failures.
 */
export function buildRecoveryPageHtml(options: RecoveryPageOptions): string {
  const title = escapeHtml(options.title);
  const message = escapeHtml(options.message);
  const detail = options.detail ? escapeHtml(options.detail) : '';
  const buttonLabel = escapeHtml(options.buttonLabel ?? '重新加载');
  const safeTarget = sanitizeHttpUrl(options.targetUrl);
  const buttonMarkup = safeTarget
    ? `<a class="btn" href="${escapeHtml(safeTarget)}">${buttonLabel}</a>`
    : `<button class="btn" type="button" onclick="window.location.reload()">${buttonLabel}</button>`;
  const restartMarkup = options.restartButtonLabel
    ? `<button class="btn btn-secondary" type="button" onclick="if(window.superAgentDesktop&&window.superAgentDesktop.restartBackend){window.superAgentDesktop.restartBackend()}">${escapeHtml(options.restartButtonLabel)}</button>`
    : '';

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>${title}</title>
<style>
  html, body {
    margin: 0;
    padding: 0;
    height: 100%;
    background: #0B0C0F;
    color: #F0F1F5;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei UI", sans-serif;
  }
  body {
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px;
    box-sizing: border-box;
  }
  .card {
    width: 100%;
    max-width: 440px;
    background: #15171E;
    border: 1px solid rgba(255, 255, 255, 0.10);
    border-radius: 12px;
    padding: 24px;
    box-sizing: border-box;
    text-align: left;
  }
  h1 {
    margin: 0 0 8px 0;
    font-size: 16px;
    font-weight: 600;
    color: #F0F1F5;
  }
  p {
    margin: 0 0 16px 0;
    font-size: 13px;
    line-height: 1.6;
    color: #B0B4C0;
  }
  pre {
    margin: 0 0 18px 0;
    padding: 10px 12px;
    background: #0B0C0F;
    border: 1px solid rgba(255, 255, 255, 0.07);
    border-radius: 8px;
    color: #7E8391;
    font-size: 12px;
    line-height: 1.5;
    white-space: pre-wrap;
    word-break: break-word;
    max-height: 120px;
    overflow: auto;
  }
  .btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    height: 34px;
    padding: 0 16px;
    border-radius: 8px;
    border: 1px solid rgba(138, 180, 248, 0.35);
    background: rgba(138, 180, 248, 0.14);
    color: #8AB4F8;
    font-size: 13px;
    font-weight: 500;
    text-decoration: none;
    cursor: pointer;
  }
  .btn:hover {
    background: rgba(138, 180, 248, 0.22);
  }
  .btn-secondary {
    margin-left: 10px;
    border-color: rgba(255, 255, 255, 0.16);
    background: rgba(255, 255, 255, 0.06);
    color: #D6D9E2;
  }
  .btn-secondary:hover {
    background: rgba(255, 255, 255, 0.12);
  }
</style>
</head>
<body>
  <div class="card">
    <h1>${title}</h1>
    <p>${message}</p>
    ${detail ? `<pre>${detail}</pre>` : ''}
    ${buttonMarkup}${restartMarkup}
  </div>
</body>
</html>`;
}

export function buildRecoveryDataUrl(options: RecoveryPageOptions): string {
  return `data:text/html;charset=utf-8,${encodeURIComponent(buildRecoveryPageHtml(options))}`;
}
