/**
 * Pelican-badge splash screen for the Super Agent desktop shell.
 *
 * Shown immediately after `app.whenReady()` and before the backend boots, so
 * the user sees a branded window instead of a blank desktop. Rendered from a
 * single inline `data:` URL — no file I/O, no white flash, nothing external.
 * Destroyed the moment the main window is ready to show.
 */

import { BrowserWindow } from 'electron';

/** Mirror of docs/logo/super_agent_pelican_badge.svg (inlined for zero-load splash). */
const PELICAN_BADGE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" fill="none" role="img" aria-label="Super Agent Pelican Logo - Minimal Emblem">
  <defs>
    <linearGradient id="badgeBg" x1="56" y1="56" x2="456" y2="456" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#1E1B4B"/>
      <stop offset="55%" stop-color="#0F172A"/>
      <stop offset="100%" stop-color="#0C4A6E"/>
    </linearGradient>
    <linearGradient id="birdGrad" x1="120" y1="120" x2="340" y2="390" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#FFFFFF"/>
      <stop offset="100%" stop-color="#E0F2FE"/>
    </linearGradient>
    <linearGradient id="beakPouchGrad" x1="230" y1="148" x2="424" y2="296" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#FBBF24"/>
      <stop offset="55%" stop-color="#F97316"/>
      <stop offset="100%" stop-color="#EA580C"/>
    </linearGradient>
    <linearGradient id="sparkGrad" x1="310" y1="210" x2="390" y2="270" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#38BDF8"/>
      <stop offset="100%" stop-color="#818CF8"/>
    </linearGradient>
  </defs>
  <rect x="44" y="44" width="424" height="424" rx="108" fill="url(#badgeBg)"/>
  <rect x="48" y="48" width="416" height="416" rx="104" stroke="#38BDF8" stroke-opacity="0.22" stroke-width="4"/>
  <path d="M 232 192
           L 404 198
           C 394 258, 344 298, 278 292
           C 244 289, 222 266, 218 232
           Z"
        fill="url(#beakPouchGrad)"/>
  <path d="M 226 152
           C 278 152, 356 168, 408 186
           C 414 188, 415 196, 408 202
           C 405 205, 399 204, 396 198
           L 228 194
           Z"
        fill="#FDE047"/>
  <path d="M 206 136
           C 232 136, 248 152, 248 176
           C 248 198, 236 218, 232 238
           C 228 260, 250 288, 268 312
           C 288 338, 282 376, 250 394
           C 212 414, 148 408, 114 374
           C 102 362, 96 348, 94 338
           C 110 338, 126 328, 134 312
           C 128 272, 140 226, 160 192
           C 166 180, 166 170, 160 162
           L 148 154
           C 166 148, 180 136, 206 136 Z"
        fill="url(#birdGrad)"/>
  <path d="M 220 296
           C 186 298, 152 318, 130 348
           C 166 346, 204 332, 232 312
           Z"
        fill="#38BDF8"
        opacity="0.85"/>
  <circle cx="212" cy="172" r="9.5" fill="#0F172A"/>
  <circle cx="215" cy="169" r="3" fill="#FFFFFF"/>
  <circle cx="298" cy="126" r="10" fill="#38BDF8"/>
  <circle cx="338" cy="136" r="8" fill="#818CF8"/>
  <circle cx="372" cy="150" r="6.5" fill="#34D399"/>
</svg>`;

function buildSplashHtml(): string {
  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>Super Agent</title>
    <style>
      html,
      body {
        margin: 0;
        width: 100%;
        height: 100%;
        background: #111215;
        overflow: hidden;
      }
      body {
        box-sizing: border-box;
        border: 1px solid #24262c;
        display: flex;
        align-items: center;
        justify-content: center;
        font-family: "Segoe UI", system-ui, -apple-system, "Helvetica Neue", Arial, sans-serif;
        user-select: none;
        cursor: default;
      }
      .stack {
        display: flex;
        flex-direction: column;
        align-items: center;
      }
      .halo {
        position: relative;
        width: 112px;
        height: 112px;
        display: flex;
        align-items: center;
        justify-content: center;
      }
      .halo::before {
        content: "";
        position: absolute;
        inset: 0;
        border-radius: 50%;
        background: radial-gradient(circle, rgba(56, 189, 248, 0.16) 0%, rgba(56, 189, 248, 0) 68%);
        animation: breathe 3.4s ease-in-out infinite;
      }
      .halo svg {
        width: 72px;
        height: 72px;
        display: block;
        animation: drift 3.4s ease-in-out infinite;
      }
      .title {
        margin: 16px 0 4px;
        font-size: 16px;
        font-weight: 600;
        letter-spacing: 0.2px;
        color: #f4f4f5;
      }
      .status {
        font-size: 12px;
        color: #9ca3af;
      }
      .bar {
        position: relative;
        margin-top: 22px;
        width: 140px;
        height: 2px;
        border-radius: 999px;
        background: #27272a;
        overflow: hidden;
      }
      .bar::after {
        content: "";
        position: absolute;
        top: 0;
        left: -45%;
        width: 45%;
        height: 100%;
        border-radius: 999px;
        background: linear-gradient(
          90deg,
          rgba(56, 189, 248, 0) 0%,
          rgba(56, 189, 248, 0.9) 50%,
          rgba(56, 189, 248, 0) 100%
        );
        animation: flow 1.8s linear infinite;
      }
      @keyframes drift {
        0%, 100% { transform: translateY(0); }
        50% { transform: translateY(-4px); }
      }
      @keyframes breathe {
        0%, 100% { opacity: 0.5; }
        50% { opacity: 1; }
      }
      @keyframes flow {
        to { left: 105%; }
      }
    </style>
  </head>
  <body>
    <div class="stack">
      <div class="halo">${PELICAN_BADGE_SVG}</div>
      <div class="title">Super Agent</div>
      <div class="status">Starting control plane...</div>
      <div class="bar"></div>
    </div>
  </body>
</html>`;
}

let splashWindow: BrowserWindow | null = null;

/** Create (or refocus) the splash window; call once per app start. */
export function createSplashWindow(): BrowserWindow {
  if (splashWindow && !splashWindow.isDestroyed()) {
    splashWindow.focus();
    return splashWindow;
  }
  const window = new BrowserWindow({
    width: 320,
    height: 240,
    frame: false,
    resizable: false,
    center: true,
    backgroundColor: '#111215',
    skipTaskbar: false,
    alwaysOnTop: false,
    show: true,
    title: 'Super Agent',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  window.on('closed', () => {
    if (splashWindow === window) splashWindow = null;
  });
  void window.loadURL(
    `data:text/html;charset=utf-8,${encodeURIComponent(buildSplashHtml())}`,
  );
  splashWindow = window;
  return window;
}

/**
 * Focus the splash window when it is still up (e.g. a `second-instance`
 * launch arrives before the main window is ready). Returns whether one was
 * focused, so callers can fall back to showing the main window.
 */
export function focusSplashWindow(): boolean {
  if (!splashWindow || splashWindow.isDestroyed()) return false;
  if (splashWindow.isMinimized()) splashWindow.restore();
  splashWindow.show();
  splashWindow.focus();
  return true;
}

/** Hard-destroy the splash window; returns true if an open splash was destroyed. */
export function closeSplashWindow(): boolean {
  const closed = Boolean(splashWindow && !splashWindow.isDestroyed());
  if (splashWindow && !splashWindow.isDestroyed()) splashWindow.destroy();
  splashWindow = null;
  return closed;
}
