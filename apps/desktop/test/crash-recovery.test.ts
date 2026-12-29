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
  LOCAL_STATE_BACKUP_FILENAME,
  LOCAL_STATE_FILENAME,
  migrateLegacyLocalStateOsCrypt,
  OS_CRYPT_MIGRATED_SENTINEL,
  readGpuFallbackMarker,
  resolveDesktopUserDataDir,
  resolveLegacyDesktopUserDataDir,
  writeGpuFallbackMarker,
} from '../src/crash-recovery.js';
import { SAFE_MASTER_KEY_FILE } from '../src/secret-master-key.js';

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

function setupOsCryptFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-os-crypt-'));
  const appDataDir = path.join(root, 'appData');
  const dataDir = path.join(root, 'data');
  const legacyDir = resolveLegacyDesktopUserDataDir(appDataDir);
  const targetDir = resolveDesktopUserDataDir(appDataDir);
  const legacyLocalState = path.join(legacyDir, LOCAL_STATE_FILENAME);
  const targetLocalState = path.join(targetDir, LOCAL_STATE_FILENAME);
  const backupLocalState = path.join(targetDir, LOCAL_STATE_BACKUP_FILENAME);
  const sentinelPath = path.join(targetDir, OS_CRYPT_MIGRATED_SENTINEL);
  const safeKeyPath = path.join(dataDir, SAFE_MASTER_KEY_FILE);
  fs.mkdirSync(dataDir, { recursive: true });
  return {
    root,
    appDataDir,
    dataDir,
    legacyDir,
    targetDir,
    legacyLocalState,
    targetLocalState,
    backupLocalState,
    sentinelPath,
    safeKeyPath,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

test('migrateLegacyLocalStateOsCrypt: scenario A copies legacy Local State and writes sentinel', () => {
  const fx = setupOsCryptFixture();
  try {
    fs.writeFileSync(fx.safeKeyPath, Buffer.from('sealed-key'));
    fs.mkdirSync(fx.legacyDir, { recursive: true });
    const legacyContent = JSON.stringify({
      os_crypt: { encrypted_key: 'OLD_SECRET_KEY_VALUE', audit_enabled: true },
      browser: { enabled_labs_experiments: ['test'] },
    });
    fs.writeFileSync(fx.legacyLocalState, legacyContent, 'utf8');

    const logs: string[] = [];
    const result = migrateLegacyLocalStateOsCrypt({
      appDataDir: fx.appDataDir,
      desktopUserDataDir: fx.targetDir,
      dataDir: fx.dataDir,
      logger: {
        info: (m) => logs.push(m),
        warn: (m) => logs.push(m),
      },
    });

    assert.equal(result.action, 'copied');
    assert.equal(result.migrated, true);
    assert.equal(fs.readFileSync(fx.targetLocalState, 'utf8'), legacyContent);
    assert.ok(fs.existsSync(fx.sentinelPath));
    assert.ok(logs.every((line) => !line.includes('OLD_SECRET_KEY_VALUE')));
  } finally {
    fx.cleanup();
  }
});

test('migrateLegacyLocalStateOsCrypt: scenario B backs up target, merges legacy os_crypt, preserves other fields and existing backup', () => {
  const fx = setupOsCryptFixture();
  try {
    fs.writeFileSync(fx.safeKeyPath, Buffer.from('sealed-key'));
    fs.mkdirSync(fx.legacyDir, { recursive: true });
    fs.mkdirSync(fx.targetDir, { recursive: true });

    fs.writeFileSync(
      fx.legacyLocalState,
      JSON.stringify({
        os_crypt: { encrypted_key: 'LEGACY_ENC_KEY_XYZ', audit_enabled: true },
        legacy_only: true,
      }),
      'utf8',
    );
    const originalTarget = JSON.stringify({
      os_crypt: { encrypted_key: 'NEW_WRONG_KEY_ABC' },
      profile: { info_cache: { Default: { name: 'User' } } },
    });
    fs.writeFileSync(fx.targetLocalState, originalTarget, 'utf8');

    const logs: string[] = [];
    const result = migrateLegacyLocalStateOsCrypt({
      appDataDir: fx.appDataDir,
      desktopUserDataDir: fx.targetDir,
      dataDir: fx.dataDir,
      logger: {
        info: (m) => logs.push(m),
        warn: (m) => logs.push(m),
      },
    });

    assert.equal(result.action, 'merged');
    assert.equal(result.migrated, true);
    assert.equal(fs.readFileSync(fx.backupLocalState, 'utf8'), originalTarget);
    const merged = JSON.parse(fs.readFileSync(fx.targetLocalState, 'utf8')) as Record<string, unknown>;
    assert.deepEqual(merged.os_crypt, {
      encrypted_key: 'LEGACY_ENC_KEY_XYZ',
      audit_enabled: true,
    });
    assert.deepEqual(merged.profile, { info_cache: { Default: { name: 'User' } } });
    assert.equal('legacy_only' in merged, false);
    assert.ok(fs.existsSync(fx.sentinelPath));
    assert.ok(logs.every((line) => !line.includes('LEGACY_ENC_KEY_XYZ') && !line.includes('NEW_WRONG_KEY_ABC')));

    // Verify existing backup is never overwritten on a second run (e.g. if sentinel was removed).
    fs.rmSync(fx.sentinelPath, { force: true });
    fs.writeFileSync(
      fx.targetLocalState,
      JSON.stringify({ os_crypt: { encrypted_key: 'THIRD_KEY' }, extra: 1 }),
      'utf8',
    );
    const second = migrateLegacyLocalStateOsCrypt({
      appDataDir: fx.appDataDir,
      desktopUserDataDir: fx.targetDir,
      dataDir: fx.dataDir,
    });
    assert.equal(second.action, 'merged');
    assert.equal(fs.readFileSync(fx.backupLocalState, 'utf8'), originalTarget);
  } finally {
    fx.cleanup();
  }
});

test('migrateLegacyLocalStateOsCrypt: scenario C writes sentinel when keys already match', () => {
  const fx = setupOsCryptFixture();
  try {
    fs.writeFileSync(fx.safeKeyPath, Buffer.from('sealed-key'));
    fs.mkdirSync(fx.legacyDir, { recursive: true });
    fs.mkdirSync(fx.targetDir, { recursive: true });

    const sharedKey = 'SAME_ENC_KEY_123';
    fs.writeFileSync(
      fx.legacyLocalState,
      JSON.stringify({ os_crypt: { encrypted_key: sharedKey } }),
      'utf8',
    );
    const targetRaw = JSON.stringify({
      os_crypt: { encrypted_key: sharedKey },
      other: 'keep',
    });
    fs.writeFileSync(fx.targetLocalState, targetRaw, 'utf8');

    const result = migrateLegacyLocalStateOsCrypt({
      appDataDir: fx.appDataDir,
      desktopUserDataDir: fx.targetDir,
      dataDir: fx.dataDir,
    });

    assert.equal(result.action, 'already-synced');
    assert.equal(result.migrated, false);
    assert.equal(fs.readFileSync(fx.targetLocalState, 'utf8'), targetRaw);
    assert.equal(fs.existsSync(fx.backupLocalState), false);
    assert.ok(fs.existsSync(fx.sentinelPath));
  } finally {
    fx.cleanup();
  }
});

test('migrateLegacyLocalStateOsCrypt: idempotent sentinel skips migration', () => {
  const fx = setupOsCryptFixture();
  try {
    fs.writeFileSync(fx.safeKeyPath, Buffer.from('sealed-key'));
    fs.mkdirSync(fx.legacyDir, { recursive: true });
    fs.mkdirSync(fx.targetDir, { recursive: true });
    fs.writeFileSync(fx.sentinelPath, '{}', 'utf8');
    fs.writeFileSync(
      fx.legacyLocalState,
      JSON.stringify({ os_crypt: { encrypted_key: 'OLD' } }),
      'utf8',
    );
    const targetRaw = JSON.stringify({ os_crypt: { encrypted_key: 'NEW' } });
    fs.writeFileSync(fx.targetLocalState, targetRaw, 'utf8');

    const result = migrateLegacyLocalStateOsCrypt({
      appDataDir: fx.appDataDir,
      desktopUserDataDir: fx.targetDir,
      dataDir: fx.dataDir,
    });

    assert.equal(result.action, 'noop-sentinel');
    assert.equal(result.migrated, false);
    assert.equal(fs.readFileSync(fx.targetLocalState, 'utf8'), targetRaw);
  } finally {
    fx.cleanup();
  }
});

test('migrateLegacyLocalStateOsCrypt: skips when .master.key.safe is absent or target is non-canonical', () => {
  const fx = setupOsCryptFixture();
  try {
    fs.mkdirSync(fx.legacyDir, { recursive: true });
    fs.writeFileSync(
      fx.legacyLocalState,
      JSON.stringify({ os_crypt: { encrypted_key: 'OLD' } }),
      'utf8',
    );

    const noSafeKey = migrateLegacyLocalStateOsCrypt({
      appDataDir: fx.appDataDir,
      desktopUserDataDir: fx.targetDir,
      dataDir: fx.dataDir,
    });
    assert.equal(noSafeKey.action, 'noop-no-safe-key');
    assert.equal(noSafeKey.migrated, false);
    assert.equal(fs.existsSync(fx.targetLocalState), false);
    assert.equal(fs.existsSync(fx.sentinelPath), false);

    fs.writeFileSync(fx.safeKeyPath, Buffer.from('sealed-key'));
    const nonCanonical = migrateLegacyLocalStateOsCrypt({
      appDataDir: fx.appDataDir,
      desktopUserDataDir: path.join(fx.appDataDir, 'Other', 'desktop'),
      dataDir: fx.dataDir,
    });
    assert.equal(nonCanonical.action, 'noop-not-canonical-target');
    assert.equal(nonCanonical.migrated, false);
  } finally {
    fx.cleanup();
  }
});

test('migrateLegacyLocalStateOsCrypt: corrupt legacy or target JSON degrades safely without throwing', () => {
  const fx = setupOsCryptFixture();
  try {
    fs.writeFileSync(fx.safeKeyPath, Buffer.from('sealed-key'));
    fs.mkdirSync(fx.legacyDir, { recursive: true });
    fs.writeFileSync(fx.legacyLocalState, '{broken json', 'utf8');

    const warnings: string[] = [];
    const badLegacy = migrateLegacyLocalStateOsCrypt({
      appDataDir: fx.appDataDir,
      desktopUserDataDir: fx.targetDir,
      dataDir: fx.dataDir,
      logger: { warn: (m) => warnings.push(m) },
    });
    assert.equal(badLegacy.action, 'noop-invalid-legacy');
    assert.equal(badLegacy.migrated, false);
    assert.ok(warnings.length >= 1);

    // Valid legacy, corrupt target
    fs.writeFileSync(
      fx.legacyLocalState,
      JSON.stringify({ os_crypt: { encrypted_key: 'SECRET_SHOULD_NOT_LOG' } }),
      'utf8',
    );
    fs.mkdirSync(fx.targetDir, { recursive: true });
    fs.writeFileSync(fx.targetLocalState, '{corrupt target', 'utf8');

    const targetWarnings: string[] = [];
    const badTarget = migrateLegacyLocalStateOsCrypt({
      appDataDir: fx.appDataDir,
      desktopUserDataDir: fx.targetDir,
      dataDir: fx.dataDir,
      logger: { warn: (m) => targetWarnings.push(m) },
    });
    assert.equal(badTarget.action, 'error');
    assert.equal(badTarget.migrated, false);
    assert.ok(targetWarnings.length >= 1);
    assert.ok(targetWarnings.every((line) => !line.includes('SECRET_SHOULD_NOT_LOG')));
  } finally {
    fx.cleanup();
  }
});
