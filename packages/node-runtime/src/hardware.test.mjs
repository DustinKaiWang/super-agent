import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';

import { HardwareSampler, detectNodeToolchains } from './hardware.ts';

/**
 * Toolchain detection tests stay hermetic and cross-platform: process spawning is
 * always answered by an injected `runProbe`, and executable existence is answered
 * by an injected `existsSync`, so no real command or filesystem lookup happens.
 */

function makeProbe(responses = {}) {
  const calls = [];
  const runProbe = (command, args, options) => {
    const key = `${command} ${args.join(' ')}`.trim();
    calls.push({ command, args, options, key });
    const response = responses[key];
    if (response instanceof Error) throw response;
    if (response === undefined || response === null) {
      throw new Error(`spawn ${command} ENOENT`);
    }
    return response;
  };
  return { runProbe, calls };
}

const noExecutables = () => false;

/* ==================== 1. POSIX detection ==================== */

test('detectNodeToolchains parses all toolchains on POSIX', () => {
  const { runProbe, calls } = makeProbe({
    'uv --version': 'uv 0.6.12 (a1b2c3d4 2025-02-01)\n',
    'python3 --version': 'Python 3.12.3\n',
    'ffmpeg -version':
      'ffmpeg version 7.1.1 Copyright (c) 2000-2024 the FFmpeg developers\nbuilt with gcc 13.2.0\n',
    'soffice --version': 'LibreOffice 24.2.7.2 420(Build:2)\n',
  });

  const result = detectNodeToolchains({
    platform: 'linux',
    env: { ODA_FILE_CONVERTER: '/opt/oda/ODAFileConverter' },
    runProbe,
    existsSync: noExecutables,
  });

  assert.deepEqual(result, {
    python: '3.12.3',
    uv: '0.6.12',
    ffmpeg: '7.1.1',
    libreoffice: '24.2.7.2',
    oda: 'available',
  });
  assert.equal(calls.some((call) => call.command === 'python'), false);
  for (const call of calls) {
    assert.equal(call.options.timeoutMs, 1500);
    assert.equal(call.options.windowsHide, true);
  }
});

test('detectNodeToolchains falls back to python and libreoffice on POSIX', () => {
  const { runProbe, calls } = makeProbe({
    'python --version': 'Python 3.11.9\n',
    'libreoffice --version': 'LibreOffice 7.6.4.1 420(Build:2)\n',
  });

  const result = detectNodeToolchains({
    platform: 'darwin',
    env: {},
    runProbe,
    existsSync: noExecutables,
  });

  assert.deepEqual(result, {
    python: '3.11.9',
    libreoffice: '7.6.4.1',
  });
  assert.deepEqual(
    calls.filter((call) => call.command === 'python3' || call.command === 'python').map((call) => call.key),
    ['python3 --version', 'python --version'],
  );
  assert.deepEqual(
    calls.filter((call) => call.command === 'soffice' || call.command === 'libreoffice').map((call) => call.key),
    ['soffice --version', 'libreoffice --version'],
  );
});

test('detectNodeToolchains finds ODAFileConverter on POSIX PATH and conventional dirs', () => {
  const odaBin = '/usr/local/bin/ODAFileConverter';
  const result = detectNodeToolchains({
    platform: 'linux',
    env: { PATH: '/opt/custom/bin' },
    runProbe: makeProbe().runProbe,
    existsSync: (target) => target === odaBin,
  });

  assert.deepEqual(result, { oda: 'available' });
});

test('detectNodeToolchains extracts the ffmpeg version from the first line only', () => {
  const result = detectNodeToolchains({
    platform: 'linux',
    env: {},
    runProbe: makeProbe({
      'ffmpeg -version': 'ffmpeg version 6.1.1 Copyright (c) 2000-2024 the FFmpeg developers\nlibavcodec 60.31.102\n',
    }).runProbe,
    existsSync: noExecutables,
  });

  assert.deepEqual(result, { ffmpeg: '6.1.1' });
});

/* ==================== 2. Windows detection ==================== */

test('detectNodeToolchains follows Windows probe order and filters the Store shim', () => {
  const odaDir = path.win32.join('C:\\', 'Program Files', 'ODA', 'bin');
  const odaExe = path.win32.join(odaDir, 'ODAFileConverter.exe');
  const storeShim =
    'Python was not found; run without arguments to install from the Microsoft Store, or disable this shortcut from Settings > Manage App Execution Aliases.';
  const { runProbe, calls } = makeProbe({
    'python --version': storeShim,
    'py -3 --version': 'Python 3.13.1\n',
    'python3 --version': 'Python 3.12.0\n',
    'uv --version': 'uv 0.5.29 (deadbeef 2025-01-10)\n',
    'ffmpeg -version': 'ffmpeg version 6.1.1 Copyright (c) 2000-2024 the FFmpeg developers\n',
    'libreoffice --version': 'LibreOffice 7.6.4.1 420(Build:2)\n',
  });

  const result = detectNodeToolchains({
    platform: 'win32',
    env: { PATH: odaDir },
    runProbe,
    existsSync: (target) => target === odaExe,
  });

  assert.deepEqual(result, {
    python: '3.13.1',
    uv: '0.5.29',
    ffmpeg: '6.1.1',
    libreoffice: '7.6.4.1',
    oda: 'available',
  });
  assert.deepEqual(
    calls.filter((call) => ['python', 'py', 'python3'].includes(call.command)).map((call) => call.key),
    ['python --version', 'py -3 --version'],
  );
});

test('detectNodeToolchains omits python when every Windows candidate is the Store shim', () => {
  const storeShim =
    'Python was not found; run without arguments to install from the Microsoft Store, or disable this shortcut from Settings > Manage App Execution Aliases.';
  const { runProbe } = makeProbe({
    'python --version': storeShim,
    'python3 --version': storeShim,
    'py -3 --version': '',
  });

  const result = detectNodeToolchains({
    platform: 'win32',
    env: {},
    runProbe,
    existsSync: noExecutables,
  });

  assert.deepEqual(result, {});
});

/* ==================== 3. Missing toolchains ==================== */

test('detectNodeToolchains returns an empty object and never throws when all probes fail', () => {
  const { runProbe } = makeProbe({
    'python3 --version': new Error('ENOENT'),
    'uv --version': new Error('timed out'),
  });

  let result;
  assert.doesNotThrow(() => {
    result = detectNodeToolchains({
      platform: 'linux',
      env: {},
      runProbe,
      existsSync: noExecutables,
    });
  });
  assert.deepEqual(result, {});
});

/* ==================== 4. HardwareSampler TTL cache ==================== */

test('HardwareSampler caches toolchains until the TTL expires, then refreshes', async () => {
  let now = 1_000;
  let detections = 0;
  let current = { uv: '0.6.12', python: '3.12.3' };
  const sampler = new HardwareSampler({
    toolchainCacheTtlMs: 5_000,
    now: () => now,
    detectToolchains: () => {
      detections += 1;
      return current;
    },
  });

  const first = await sampler.collectSpecs(process.cwd());
  assert.deepEqual(first.toolchains, { uv: '0.6.12', python: '3.12.3' });
  assert.equal(detections, 1);

  now += 2_000;
  const second = await sampler.collectSpecs(process.cwd());
  assert.deepEqual(second.toolchains, { uv: '0.6.12', python: '3.12.3' });
  assert.equal(detections, 1);

  now += 4_000;
  current = { uv: '0.7.0' };
  const third = await sampler.collectSpecs(process.cwd());
  assert.deepEqual(third.toolchains, { uv: '0.7.0' });
  assert.equal(detections, 2);
});

test('HardwareSampler reports an empty toolchains object when detection finds nothing', async () => {
  const sampler = new HardwareSampler({ detectToolchains: () => ({}) });
  const specs = await sampler.collectSpecs(process.cwd());

  assert.deepEqual(specs.toolchains, {});
});
