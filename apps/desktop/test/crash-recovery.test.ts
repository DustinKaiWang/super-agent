import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildGpuFallbackMarker,
  clearGpuFallbackMarker,
  createGpuCrashTracker,
  createStabilityResetTimer,
  createUnresponsiveWatchdog,
  decideDisableHardwareAcceleration,
  decideGpuRecovery,
  DEFAULT_GPU_FALLBACK_TTL_MS,
  GPU_FALLBACK_FILENAME,
  hasUserDataDirArg,
  readGpuFallbackMarker,
  resolveDesktopUserDataDir,
  writeGpuFallbackMarker,
} from '../src/crash-recovery.js';

test('resolveDesktopUserDataDir unifies all child processes under SuperAgent/desktop', () => {
  const appData = path.resolve('/appdata');
  assert.equal(
    resolveDesktopUserDataDir(appData),
    path.join(appData, 'SuperAgent', 'desktop'),
  );
});

test('hasUserDataDirArg detects explicit user-data-dir flags', () => {
  assert.equal(hasUserDataDirArg(['electron', '.']), false);
  assert.equal(hasUserDataDirArg(['electron', '--user-data-dir=/tmp/x']), true);
  assert.equal(hasUserDataDirArg(['electron', '--user-data-dir', '/tmp/x']), true);
});

test('gpu fallback marker round-trips, honors TTL and clears', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-gpu-fallback-'));
  try {
    const marker = buildGpuFallbackMarker('gpu-crash x2', 1_000);
    assert.equal(marker.expiresAt, 1_000 + DEFAULT_GPU_FALLBACK_TTL_MS);
    assert.equal(writeGpuFallbackMarker(dir, marker), true);
    assert.ok(fs.existsSync(path.join(dir, GPU_FALLBACK_FILENAME)));

    assert.deepEqual(readGpuFallbackMarker(dir, 2_000), marker);
    // Expired after TTL
    assert.equal(readGpuFallbackMarker(dir, marker.expiresAt + 1), null);

    clearGpuFallbackMarker(dir);
    assert.equal(readGpuFallbackMarker(dir, 2_000), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readGpuFallbackMarker tolerates corrupt or missing files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-gpu-fallback-bad-'));
  try {
    assert.equal(readGpuFallbackMarker(dir, 1), null);
    fs.writeFileSync(path.join(dir, GPU_FALLBACK_FILENAME), '{not json', 'utf8');
    assert.equal(readGpuFallbackMarker(dir, 1), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('decideDisableHardwareAcceleration honors --disable-gpu and active marker', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-disable-gpu-'));
  try {
    assert.deepEqual(decideDisableHardwareAcceleration({ argv: [], userDataDir: dir }), {
      disable: false,
      reason: null,
    });
    assert.deepEqual(decideDisableHardwareAcceleration({ argv: ['--disable-gpu'] }), {
      disable: true,
      reason: 'cli:--disable-gpu',
    });
    writeGpuFallbackMarker(dir, buildGpuFallbackMarker('boom', 1_000, 10_000));
    assert.deepEqual(decideDisableHardwareAcceleration({ argv: [], userDataDir: dir, nowMs: 2_000 }), {
      disable: true,
      reason: 'boom',
    });
    assert.deepEqual(decideDisableHardwareAcceleration({ argv: [], userDataDir: dir, nowMs: 11_001 }), {
      disable: false,
      reason: null,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('gpu crash tracker counts crashes within sliding window and resets', () => {
  let nowMs = 1_000;
  const tracker = createGpuCrashTracker({ windowMs: 60_000, threshold: 2, now: () => nowMs });
  assert.deepEqual(tracker.record(), { crashesInWindow: 1, threshold: 2 });
  nowMs += 10_000;
  assert.deepEqual(tracker.record(), { crashesInWindow: 2, threshold: 2 });
  nowMs += 60_001;
  assert.equal(tracker.count(), 0);
  assert.deepEqual(tracker.record(), { crashesInWindow: 1, threshold: 2 });
  tracker.reset();
  assert.equal(tracker.count(), 0);
});

test('decideGpuRecovery escalates from reload to software relaunch to recovery page', () => {
  assert.equal(
    decideGpuRecovery({ crashesInWindow: 1, threshold: 2, softwareRenderingActive: false }),
    'invalidate-and-reload',
  );
  assert.equal(
    decideGpuRecovery({ crashesInWindow: 2, threshold: 2, softwareRenderingActive: false }),
    'relaunch-software-rendering',
  );
  assert.equal(
    decideGpuRecovery({
      crashesInWindow: 2,
      threshold: 2,
      softwareRenderingActive: false,
      relaunchAlreadyAttempted: true,
    }),
    'recovery-page',
  );
  assert.equal(
    decideGpuRecovery({ crashesInWindow: 3, threshold: 2, softwareRenderingActive: true }),
    'recovery-page',
  );
});

test('unresponsive watchdog arms once, cancels on responsive, fires once on timeout', () => {
  type Pending = { callback: () => void; ms: number; cancelled: boolean };
  const scheduled: Pending[] = [];
  let timeouts = 0;
  const watchdog = createUnresponsiveWatchdog({
    graceMs: 10_000,
    onTimeout: () => {
      timeouts += 1;
    },
    schedule: (callback, ms) => {
      const entry: Pending = { callback, ms, cancelled: false };
      scheduled.push(entry);
      return {
        cancel: () => {
          entry.cancelled = true;
        },
      };
    },
  });

  assert.equal(watchdog.markUnresponsive(), true);
  assert.equal(watchdog.isPending(), true);
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].ms, 10_000);
  // Second unresponsive event while armed does not stack timers.
  assert.equal(watchdog.markUnresponsive(), false);
  assert.equal(scheduled.length, 1);

  // Recovered within grace period.
  assert.equal(watchdog.markResponsive(), true);
  assert.equal(scheduled[0].cancelled, true);
  assert.equal(watchdog.isPending(), false);
  assert.equal(watchdog.markResponsive(), false);

  // Times out without recovery.
  assert.equal(watchdog.markUnresponsive(), true);
  scheduled[1].callback();
  assert.equal(timeouts, 1);
  assert.equal(watchdog.isPending(), false);
});

test('stability reset timer reschedules and cancels', () => {
  type Pending = { callback: () => void; ms: number; cancelled: boolean };
  const scheduled: Pending[] = [];
  let resets = 0;
  const timer = createStabilityResetTimer({
    delayMs: 15_000,
    onStable: () => {
      resets += 1;
    },
    schedule: (callback, ms) => {
      const entry: Pending = { callback, ms, cancelled: false };
      scheduled.push(entry);
      return {
        cancel: () => {
          entry.cancelled = true;
        },
      };
    },
  });

  timer.schedule();
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].ms, 15_000);
  timer.schedule(); // replaces previous timer
  assert.equal(scheduled[0].cancelled, true);
  scheduled[1].callback();
  assert.equal(resets, 1);
  assert.equal(timer.isPending(), false);

  timer.schedule();
  timer.cancel();
  assert.equal(scheduled[2].cancelled, true);
  assert.equal(timer.isPending(), false);
});
