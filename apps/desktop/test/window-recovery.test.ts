import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  appendDesktopCrashLog,
  buildRecoveryDataUrl,
  buildRecoveryPageHtml,
  createReloadBudget,
  DESKTOP_CRASH_LOG_FILENAME,
  escapeHtml,
} from '../src/window-recovery.js';

test('createReloadBudget allows up to maxRetries within windowMs and resets after expiry', () => {
  let nowMs = 1_000;
  const budget = createReloadBudget({
    maxRetries: 2,
    windowMs: 30_000,
    now: () => nowMs,
  });

  assert.deepEqual(budget.consume(), { allowed: true, attempt: 1, maxRetries: 2 });
  nowMs += 5_000;
  assert.deepEqual(budget.consume(), { allowed: true, attempt: 2, maxRetries: 2 });
  nowMs += 5_000;
  assert.deepEqual(budget.consume(), { allowed: false, attempt: 2, maxRetries: 2 });
  assert.equal(budget.count(), 2);

  // Move past the first attempt (1_000 + 30_000 = 31_000)
  nowMs = 31_001;
  assert.equal(budget.count(), 1);
  assert.deepEqual(budget.consume(), { allowed: true, attempt: 2, maxRetries: 2 });
  assert.deepEqual(budget.consume(), { allowed: false, attempt: 2, maxRetries: 2 });

  budget.reset();
  assert.equal(budget.count(), 0);
  assert.deepEqual(budget.consume(), { allowed: true, attempt: 1, maxRetries: 2 });
});

test('escapeHtml neutralizes special HTML characters', () => {
  assert.equal(
    escapeHtml(`<script>alert("x" & 'y')</script>`),
    '&lt;script&gt;alert(&quot;x&quot; &amp; &#39;y&#39;)&lt;/script&gt;',
  );
});

test('buildRecoveryPageHtml escapes dynamic fields and allows only http(s) target URLs', () => {
  const html = buildRecoveryPageHtml({
    title: 'Crash <b>Title</b>',
    message: 'Details "here"',
    detail: '<img src=x onerror=alert(1)>',
    targetUrl: 'http://127.0.0.1:4310/',
  });

  assert.match(html, /Crash &lt;b&gt;Title&lt;\/b&gt;/);
  assert.match(html, /Details &quot;here&quot;/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /href="http:\/\/127\.0\.0\.1:4310\/"/);
  assert.doesNotMatch(html, /<img src=x/);

  const unsafe = buildRecoveryPageHtml({
    title: 'Oops',
    message: 'Bad URL',
    targetUrl: 'javascript:alert(1)',
  });
  assert.doesNotMatch(unsafe, /javascript:/);
  assert.match(unsafe, /window\.location\.reload\(\)/);

  const dataUrl = buildRecoveryDataUrl({ title: 'T', message: 'M' });
  assert.ok(dataUrl.startsWith('data:text/html;charset=utf-8,'));

  const withRestart = buildRecoveryPageHtml({
    title: 'T',
    message: 'M',
    restartButtonLabel: '重启 <b>服务</b>',
  });
  assert.match(withRestart, /重启 &lt;b&gt;服务&lt;\/b&gt;/);
  assert.match(withRestart, /superAgentDesktop\.restartBackend/);
});

test('appendDesktopCrashLog writes timestamped entries and truncates when exceeding maxBytes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-crash-log-'));
  try {
    const fixedDate = new Date('2026-12-28T08:00:00.000Z');
    appendDesktopCrashLog(
      dir,
      'render-process-gone',
      { reason: 'crashed', exitCode: 1 },
      { maxBytes: 120, now: () => fixedDate },
    );

    const logPath = path.join(dir, DESKTOP_CRASH_LOG_FILENAME);
    const first = fs.readFileSync(logPath, 'utf8');
    assert.match(first, /^\[2026-12-28T08:00:00\.000Z\] render-process-gone \{"reason":"crashed","exitCode":1\}\n$/);

    // Exceed maxBytes -> truncates to only the new entry
    appendDesktopCrashLog(
      dir,
      'did-fail-load',
      { errorCode: -102, errorDescription: 'ERR_CONNECTION_REFUSED' },
      { maxBytes: 120, now: () => fixedDate },
    );
    const second = fs.readFileSync(logPath, 'utf8');
    assert.match(second, /^\[2026-12-28T08:00:00\.000Z\] did-fail-load/);
    assert.doesNotMatch(second, /render-process-gone/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('appendDesktopCrashLog swallows filesystem errors gracefully', () => {
  assert.doesNotThrow(() => {
    appendDesktopCrashLog('', 'event', 'detail');
  });
});
