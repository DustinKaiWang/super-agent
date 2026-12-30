import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createStartupLogger,
  DESKTOP_STARTUP_LOG_DIR,
  DESKTOP_STARTUP_LOG_FILENAME,
  resolveStartupLogPath,
  STARTUP_LOG_ROTATED_SUFFIX,
} from '../src/startup-log.js';

test('resolveStartupLogPath targets <userData>/logs/startup.log', () => {
  const userData = path.resolve('/tmp/sa-userdata');
  assert.equal(
    resolveStartupLogPath(userData),
    path.join(userData, DESKTOP_STARTUP_LOG_DIR, DESKTOP_STARTUP_LOG_FILENAME),
  );
});

test('createStartupLogger writes ISO-timestamped entries with elapsed ms', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-startup-log-'));
  try {
    let clockMs = 1_000;
    const logger = createStartupLogger(dir, {
      now: () => new Date('2026-12-30T01:02:03.456Z'),
      nowMs: () => clockMs,
    });
    logger.log('app-ready', { electron: '35.7.5' });
    clockMs = 1_250;
    logger.log('reveal', { trigger: 'ready-to-show' });

    const content = fs.readFileSync(logger.getLogPath(), 'utf8').trim().split('\n');
    assert.equal(content.length, 2);
    assert.equal(content[0], '[2026-12-30T01:02:03.456Z] [+0ms] app-ready electron=35.7.5');
    assert.equal(content[1], '[2026-12-30T01:02:03.456Z] [+250ms] reveal trigger=ready-to-show');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('createStartupLogger rotates previous startup.log to .1 on new launch', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-startup-rotate-'));
  try {
    const first = createStartupLogger(dir, {
      now: () => new Date('2026-12-30T00:00:00.000Z'),
      nowMs: () => 0,
    });
    first.log('app-ready');

    const second = createStartupLogger(dir, {
      now: () => new Date('2026-12-30T00:01:00.000Z'),
      nowMs: () => 100,
    });
    second.log('splash-shown');

    const current = fs.readFileSync(second.getLogPath(), 'utf8');
    const rotated = fs.readFileSync(
      `${second.getLogPath()}${STARTUP_LOG_ROTATED_SUFFIX}`,
      'utf8',
    );
    assert.match(current, /splash-shown/);
    assert.doesNotMatch(current, /app-ready/);
    assert.match(rotated, /app-ready/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('createStartupLogger truncates when exceeding maxBytes mid-session', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-startup-cap-'));
  try {
    const logger = createStartupLogger(dir, {
      maxBytes: 120,
      now: () => new Date('2026-12-30T00:00:00.000Z'),
      nowMs: () => 0,
    });
    logger.log('first', { pad: 'x'.repeat(80) });
    logger.log('second', { pad: 'y'.repeat(80) });

    const content = fs.readFileSync(logger.getLogPath(), 'utf8');
    assert.doesNotMatch(content, /first/);
    assert.match(content, /second/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('createStartupLogger swallows filesystem errors when path is invalid', () => {
  const blocker = path.join(os.tmpdir(), `sa-startup-blocker-${process.pid}-${Date.now()}`);
  fs.writeFileSync(blocker, 'file-not-dir', 'utf8');
  try {
    const logger = createStartupLogger(blocker);
    assert.doesNotThrow(() => logger.log('app-ready'));
  } finally {
    fs.rmSync(blocker, { force: true });
  }
});
