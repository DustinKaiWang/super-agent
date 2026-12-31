import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';

import {
  buildChromeArgs,
  ChromeManager,
  detectSystemChrome,
  discoverExistingChromeCdp,
  parseDevToolsActivePort,
  validateLocalCdpUrl,
} from './chrome-runner.ts';

/* ------------------------------------------------------------
   detectSystemChrome — pure detection, fully injected (hermetic)
   ------------------------------------------------------------ */

test('detectSystemChrome: env override wins over any platform path', () => {
  const res = detectSystemChrome({
    platform: 'linux',
    env: { SUPER_AGENT_CHROME_PATH: '/opt/custom/chrome' },
    existsSync: (p) => p === '/opt/custom/chrome',
  });
  assert.equal(res.found, true);
  assert.equal(res.source, 'env');
  assert.equal(res.executablePath, '/opt/custom/chrome');
  assert.equal(res.hint, null);
});

test('detectSystemChrome: windows standard Program Files path', () => {
  const env = {
    ProgramFiles: 'C:\\Program Files',
    'ProgramFiles(x86)': 'C:\\Program Files (x86)',
    LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local',
  };
  const target = path.win32.join(env.ProgramFiles, 'Google', 'Chrome', 'Application', 'chrome.exe');
  const res = detectSystemChrome({
    platform: 'win32',
    env,
    existsSync: (p) => p === target,
  });
  assert.equal(res.found, true);
  assert.equal(res.source, 'system');
  assert.equal(res.executablePath, target);
});

test('detectSystemChrome: windows LOCALAPPDATA fallback', () => {
  const env = {
    ProgramFiles: 'C:\\Program Files',
    'ProgramFiles(x86)': 'C:\\Program Files (x86)',
    LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local',
  };
  const target = path.win32.join(env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe');
  const res = detectSystemChrome({
    platform: 'win32',
    env,
    existsSync: (p) => p === target,
  });
  assert.equal(res.found, true);
  assert.equal(res.source, 'system');
  assert.equal(res.executablePath, target);
});

test('detectSystemChrome: macOS Applications bundle', () => {
  const target = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const res = detectSystemChrome({
    platform: 'darwin',
    env: { HOME: '/Users/u' },
    existsSync: (p) => p === target,
  });
  assert.equal(res.found, true);
  assert.equal(res.source, 'system');
  assert.equal(res.executablePath, target);
});

test('detectSystemChrome: linux stable binary', () => {
  const target = '/usr/bin/google-chrome-stable';
  const res = detectSystemChrome({
    platform: 'linux',
    env: {},
    existsSync: (p) => p === target,
  });
  assert.equal(res.found, true);
  assert.equal(res.source, 'system');
  assert.equal(res.executablePath, target);
});

test('detectSystemChrome: not found yields none + hint', () => {
  const res = detectSystemChrome({
    platform: 'linux',
    env: {},
    existsSync: () => false,
  });
  assert.equal(res.found, false);
  assert.equal(res.executablePath, null);
  assert.equal(res.source, 'none');
  assert.ok(typeof res.hint === 'string' && res.hint.includes('SUPER_AGENT_CHROME_PATH'));
});

/* ------------------------------------------------------------
   Fake launcher — drives the state machine with no real processes
   ------------------------------------------------------------ */

class FakeLauncher {
  constructor() {
    this.portSeq = 5100;
    this.launches = [];
    this.killedPids = [];
    this.cdpShouldFail = false;
    this.cdpError = new Error('cdp not ready');
  }

  async allocatePort() {
    const p = this.portSeq;
    this.portSeq += 1;
    return p;
  }

  launch(ctx) {
    const listeners = [];
    let resolveExited = () => {};
    const exited = new Promise((resolve) => {
      resolveExited = resolve;
    });
    let done = false;
    let alive = true;
    const handle = {
      pid: 2000 + this.launches.length,
      exited,
      isAlive() {
        return alive && !done;
      },
      setAlive(value) {
        alive = value;
      },
      onExit(listener) {
        listeners.push(listener);
      },
      triggerExit(code = 0, signal = null) {
        if (done) return;
        done = true;
        alive = false;
        resolveExited({ code, signal });
        for (const l of listeners) l({ code, signal });
      },
      kill() {
        handle.triggerExit(0, 'SIGTERM');
      },
    };
    this.launches.push({ ctx, handle });
    return handle;
  }

  async waitForCdp() {
    if (this.cdpShouldFail) throw this.cdpError;
  }

  async killTree(pid, handle) {
    this.killedPids.push(pid);
    handle.triggerExit(null, 'SIGKILL');
  }

  get last() {
    return this.launches[this.launches.length - 1];
  }
}

const DEFAULT_DETECT = () => ({
  found: true,
  executablePath: '/fake/chrome',
  source: 'system',
  hint: null,
});

const PROFILES_ROOT = path.join('tmp-root', 'sa-chrome-profiles');

function makeManager(overrides = {}) {
  const launcher = overrides.launcher ?? new FakeLauncher();
  const states = [];
  return {
    manager: new ChromeManager({
      profilesRootDir: overrides.profilesRootDir ?? PROFILES_ROOT,
      detectChrome: overrides.detectChrome ?? DEFAULT_DETECT,
      launcher,
      ensureUserDataDir: () => {},
      cdpTimeoutMs: 50,
      cdpProbeTimeoutMs: overrides.cdpProbeTimeoutMs,
      probeCdp: overrides.probeCdp,
      discoverCdp: overrides.discoverCdp,
      onStateChange: (s) => states.push(s),
    }),
    launcher,
    states,
  };
}

/* ------------------------------------------------------------
   ChromeManager — lifecycle state machine
   ------------------------------------------------------------ */

test('getState on a never-started project is closed', () => {
  const { manager } = makeManager();
  const s = manager.getState('proj-x');
  assert.equal(s.status, 'closed');
  assert.equal(s.mode, 'headed');
  assert.equal(s.pid, null);
  assert.equal(s.cdpUrl, null);
  assert.equal(s.chrome.found, true);
});

test('start boots a headed Chrome and reaches running', async () => {
  const { manager, launcher } = makeManager();
  const s = await manager.start('proj-a');

  assert.equal(s.status, 'running');
  assert.equal(s.mode, 'headed');
  assert.equal(typeof s.pid, 'number');
  assert.match(s.cdpUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(s.userDataDir, path.join(PROFILES_ROOT, 'proj-a'));
  assert.equal(launcher.launches.length, 1);

  const args = launcher.launches[0].ctx.args;
  assert.ok(args.some((a) => a.startsWith('--remote-debugging-port=')));
  assert.ok(args.includes('--remote-debugging-address=127.0.0.1'));
  assert.ok(args.includes('--no-first-run'));
  assert.ok(!args.includes('--headless=new'));
});

test('start is idempotent for the same mode', async () => {
  const { manager, launcher } = makeManager();
  await manager.start('proj-a');
  const again = await manager.start('proj-a', { mode: 'headed' });
  assert.equal(again.status, 'running');
  assert.equal(launcher.launches.length, 1);
});

test('setTakeover toggles running <-> takeover and broadcasts', async () => {
  const { manager, states } = makeManager();
  await manager.start('proj-a');

  const takeover = manager.setTakeover('proj-a', true);
  assert.equal(takeover.status, 'takeover');
  const resumed = manager.setTakeover('proj-a', false);
  assert.equal(resumed.status, 'running');

  assert.ok(states.some((s) => s.status === 'takeover'));
  assert.ok(states.some((s) => s.status === 'running'));
});

test('setTakeover rejects when nothing is running', () => {
  const { manager } = makeManager();
  assert.throws(() => manager.setTakeover('nope', true), /未运行/);
});

test('switchMode reuses profile, spawns new process, adds --headless=new', async () => {
  const { manager, launcher } = makeManager();
  const before = await manager.start('proj-a');

  const after = await manager.switchMode('proj-a', 'headless');

  assert.equal(after.status, 'running');
  assert.equal(after.mode, 'headless');
  assert.equal(after.userDataDir, before.userDataDir);
  assert.notEqual(after.pid, before.pid);
  assert.equal(launcher.launches.length, 2);
  assert.ok(launcher.launches[1].ctx.args.includes('--headless=new'));
  assert.ok(launcher.killedPids.includes(before.pid));
});

test('switchMode exits takeover back to running', async () => {
  const { manager } = makeManager();
  await manager.start('proj-a');
  const t = manager.setTakeover('proj-a', true);
  assert.equal(t.status, 'takeover');

  const switched = await manager.switchMode('proj-a', 'headless');
  assert.equal(switched.status, 'running');
  assert.equal(switched.mode, 'headless');
});

test('switchMode on a closed project launches the requested mode', async () => {
  const { manager } = makeManager();
  const s = await manager.switchMode('fresh', 'headless');
  assert.equal(s.status, 'running');
  assert.equal(s.mode, 'headless');
});

test('normal window close (exit 0) falls back to closed without an error', async () => {
  const { manager, launcher, states } = makeManager();
  await manager.start('proj-a');

  launcher.last.handle.triggerExit(0, null);

  const s = manager.getState('proj-a');
  assert.equal(s.status, 'closed');
  assert.equal(s.pid, null);
  assert.equal(s.cdpUrl, null);
  assert.equal(s.lastError, null, 'user closing the window must not show red error text');
  assert.equal(states[states.length - 1].status, 'closed');
  assert.equal(states[states.length - 1].lastError, null);
});

test('unexpected process exit falls back to closed and broadcasts', async () => {
  const { manager, launcher, states } = makeManager();
  await manager.start('proj-a');

  launcher.last.handle.triggerExit(1, null);

  const s = manager.getState('proj-a');
  assert.equal(s.status, 'closed');
  assert.equal(s.pid, null);
  assert.equal(s.cdpUrl, null);
  assert.ok(typeof s.lastError === 'string' && s.lastError.includes('意外退出'));
  assert.equal(states[states.length - 1].status, 'closed');
});

test('getState reconciles a vanished process and broadcasts closed', async () => {
  const { manager, launcher, states } = makeManager();
  await manager.start('proj-a');
  launcher.last.handle.setAlive(false);

  const s = manager.getState('proj-a');

  assert.equal(s.status, 'closed');
  assert.equal(s.pid, null);
  assert.equal(s.cdpUrl, null);
  assert.ok(s.lastError && s.lastError.includes('进程已退出'));
  assert.equal(states[states.length - 1].status, 'closed');
});

test('refreshState keeps a running session when CDP responds', async () => {
  const probes = [];
  const { manager, launcher } = makeManager({
    cdpProbeTimeoutMs: 25,
    probeCdp: async (cdpUrl, timeoutMs) => {
      probes.push({ cdpUrl, timeoutMs });
      return true;
    },
  });
  const running = await manager.start('proj-a');

  const s = await manager.refreshState('proj-a');

  assert.equal(s.status, 'running');
  assert.equal(s.pid, running.pid);
  assert.deepEqual(probes, [{ cdpUrl: running.cdpUrl, timeoutMs: 25 }]);
  assert.equal(launcher.killedPids.length, 0);
});

test('refreshState marks a session stopped and kills it when CDP is unreachable', async () => {
  const { manager, launcher, states } = makeManager({
    probeCdp: async () => false,
  });
  const running = await manager.start('proj-a');

  const s = await manager.refreshState('proj-a');

  assert.equal(s.status, 'closed');
  assert.equal(s.pid, null);
  assert.equal(s.cdpUrl, null);
  assert.ok(s.lastError && s.lastError.includes('调试端点无响应'));
  assert.ok(launcher.killedPids.includes(running.pid));
  assert.equal(states[states.length - 1].status, 'closed');
});

test('stop tree-kills our pid and returns closed', async () => {
  const { manager, launcher } = makeManager();
  const running = await manager.start('proj-a');

  const stopped = await manager.stop('proj-a');
  assert.equal(stopped.status, 'closed');
  assert.equal(stopped.pid, null);
  assert.equal(stopped.lastError, null);
  assert.ok(launcher.killedPids.includes(running.pid));
});

test('projects get isolated profiles and processes', async () => {
  const { manager } = makeManager();
  const p1 = await manager.start('p1');
  const p2 = await manager.start('p2');

  assert.notEqual(p1.userDataDir, p2.userDataDir);
  assert.notEqual(p1.pid, p2.pid);
  assert.equal(manager.listStates().length, 2);
});

test('safe project dir sanitizes path-traversal characters', async () => {
  const { manager } = makeManager();
  const s = await manager.start('../../etc/passwd');
  assert.equal(s.userDataDir, path.join(PROFILES_ROOT, '_etc_passwd'));
  assert.ok(!s.userDataDir.includes('..'));
});

test('CDP readiness failure cleans up the process and stays closed', async () => {
  const { manager, launcher, states } = makeManager();
  launcher.cdpShouldFail = true;

  await assert.rejects(manager.start('proj-a'), /未就绪/);

  const s = manager.getState('proj-a');
  assert.equal(s.status, 'closed');
  assert.equal(s.pid, null);
  assert.ok(typeof s.lastError === 'string' && s.lastError.includes('未就绪'));
  assert.equal(launcher.killedPids.length, 1);
  assert.ok(states.every((state) => state.status !== 'running'));
});

test('start rejects with the detection hint when Chrome is missing', async () => {
  const { manager, states } = makeManager({
    detectChrome: () => ({
      found: false,
      executablePath: null,
      source: 'none',
      hint: '请安装 Google Chrome',
    }),
  });
  await assert.rejects(manager.start('proj-a'), /请安装 Google Chrome/);
  const s = manager.getState('proj-a');
  assert.equal(s.status, 'closed');
  assert.ok(s.lastError && s.lastError.includes('请安装 Google Chrome'));
  assert.ok(states.every((state) => state.status !== 'running'));
});

test('disposeAll terminates every managed chrome', async () => {
  const { manager, launcher } = makeManager();
  await manager.start('d1');
  await manager.start('d2');

  await manager.disposeAll();

  assert.equal(manager.getState('d1').status, 'closed');
  assert.equal(manager.getState('d2').status, 'closed');
  assert.equal(launcher.killedPids.length, 2);
});

test('buildChromeArgs includes required flags and binds loopback', () => {
  const args = buildChromeArgs({ port: 9222, userDataDir: '/tmp/ud', mode: 'headless' });
  assert.ok(args.includes('--remote-debugging-port=9222'));
  assert.ok(args.includes('--remote-debugging-address=127.0.0.1'));
  assert.ok(args.includes('--user-data-dir=/tmp/ud'));
  assert.ok(args.includes('--no-first-run'));
  assert.ok(args.includes('--no-default-browser-check'));
  assert.ok(args.includes('--disable-background-timer-throttling'));
  assert.ok(args.includes('--headless=new'));
});

/* ------------------------------------------------------------
   validateLocalCdpUrl — SSRF guard & normalization
   ------------------------------------------------------------ */

test('validateLocalCdpUrl accepts loopback http/https/ws/wss and strips trailing slash', () => {
  assert.equal(validateLocalCdpUrl('http://127.0.0.1:9222'), 'http://127.0.0.1:9222');
  assert.equal(validateLocalCdpUrl('  http://localhost:9222/  '), 'http://localhost:9222');
  assert.equal(validateLocalCdpUrl('https://127.0.0.1:9443///'), 'https://127.0.0.1:9443');
  assert.equal(
    validateLocalCdpUrl('ws://127.0.0.1:9222/devtools/browser/abc/'),
    'ws://127.0.0.1:9222/devtools/browser/abc',
  );
  assert.equal(
    validateLocalCdpUrl('wss://[::1]:9222/devtools/browser/xyz'),
    'wss://[::1]:9222/devtools/browser/xyz',
  );
});

test('validateLocalCdpUrl rejects non-loopback, invalid protocol, empty, and bad ports', () => {
  assert.throws(() => validateLocalCdpUrl(''), /不能为空/);
  assert.throws(() => validateLocalCdpUrl('not-a-url'), /格式无效/);
  assert.throws(() => validateLocalCdpUrl('file:///etc/passwd'), /协议不受支持/);
  assert.throws(() => validateLocalCdpUrl('ftp://127.0.0.1:9222'), /协议不受支持/);
  assert.throws(() => validateLocalCdpUrl('http://example.com:9222'), /仅允许本机 loopback/);
  assert.throws(() => validateLocalCdpUrl('http://192.168.1.10:9222'), /仅允许本机 loopback/);
  assert.throws(() => validateLocalCdpUrl('ws://10.0.0.1:9222/devtools/browser/a'), /仅允许本机 loopback/);
  assert.throws(() => validateLocalCdpUrl('http://0.0.0.0:9222'), /仅允许本机 loopback/);
  assert.throws(() => validateLocalCdpUrl('http://127.0.0.1:0'), /端口非法/);
});

/* ------------------------------------------------------------
   parseDevToolsActivePort
   ------------------------------------------------------------ */

test('parseDevToolsActivePort parses valid LF and CRLF files', () => {
  assert.deepEqual(parseDevToolsActivePort('9222\n/devtools/browser/abc-123\n'), {
    port: 9222,
    wsPath: '/devtools/browser/abc-123',
  });
  assert.deepEqual(parseDevToolsActivePort('9333\r\n/devtools/browser/xyz-789\r\n'), {
    port: 9333,
    wsPath: '/devtools/browser/xyz-789',
  });
});

test('parseDevToolsActivePort rejects malformed content', () => {
  assert.equal(parseDevToolsActivePort(''), null);
  assert.equal(parseDevToolsActivePort('9222'), null);
  assert.equal(parseDevToolsActivePort('abc\n/devtools/browser/x'), null);
  assert.equal(parseDevToolsActivePort('0\n/devtools/browser/x'), null);
  assert.equal(parseDevToolsActivePort('65536\n/devtools/browser/x'), null);
  assert.equal(parseDevToolsActivePort('9222\ndevtools/browser/x'), null);
  assert.equal(parseDevToolsActivePort('9222\n/devtools/browser/has space'), null);
});

/* ------------------------------------------------------------
   discoverExistingChromeCdp — cross-platform hermetic tests
   ------------------------------------------------------------ */

test('discoverExistingChromeCdp finds Chrome DevToolsActivePort on win32', async () => {
  const portFile = path.win32.join(
    'C:\\Users\\u\\AppData\\Local',
    'Google',
    'Chrome',
    'User Data',
    'DevToolsActivePort',
  );
  const res = await discoverExistingChromeCdp({
    platform: 'win32',
    env: { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' },
    homedir: () => 'C:\\Users\\u',
    exists: (p) => p === portFile,
    readFile: () => '9333\r\n/devtools/browser/win-id\r\n',
    probeCdp: async (url) => ({
      ok: url === 'http://127.0.0.1:9333',
      browserVersion: 'Chrome/136.0.0.0',
    }),
  });
  assert.deepEqual(res, {
    found: true,
    cdpUrl: 'http://127.0.0.1:9333',
    source: 'devtools-active-port',
    portFile,
    browserVersion: 'Chrome/136.0.0.0',
    hint: null,
  });
});

test('discoverExistingChromeCdp finds Edge DevToolsActivePort on darwin', async () => {
  const portFile = path.posix.join(
    '/Users/u',
    'Library',
    'Application Support',
    'Microsoft Edge',
    'DevToolsActivePort',
  );
  const res = await discoverExistingChromeCdp({
    platform: 'darwin',
    env: {},
    homedir: () => '/Users/u',
    exists: (p) => p === portFile,
    readFile: () => '9444\n/devtools/browser/edge-id\n',
    probeCdp: async (url) => url === 'http://127.0.0.1:9444',
  });
  assert.equal(res.found, true);
  assert.equal(res.cdpUrl, 'http://127.0.0.1:9444');
  assert.equal(res.source, 'devtools-active-port');
  assert.equal(res.portFile, portFile);
  assert.equal(res.hint, null);
});

test('discoverExistingChromeCdp skips stale port file and falls back to 9222 on linux', async () => {
  const staleFile = path.posix.join('/home/u', '.config', 'google-chrome', 'DevToolsActivePort');
  const probed = [];
  const res = await discoverExistingChromeCdp({
    platform: 'linux',
    env: {},
    homedir: () => '/home/u',
    exists: (p) => p === staleFile,
    readFile: () => '9555\n/devtools/browser/stale-id\n',
    probeCdp: async (url) => {
      probed.push(url);
      if (url === 'http://127.0.0.1:9555') return false;
      if (url === 'http://127.0.0.1:9222') {
        return { ok: true, browserVersion: 'Chrome/135.0.0.0' };
      }
      return false;
    },
  });
  assert.deepEqual(probed, ['http://127.0.0.1:9555', 'http://127.0.0.1:9222']);
  assert.deepEqual(res, {
    found: true,
    cdpUrl: 'http://127.0.0.1:9222',
    source: 'default-port',
    portFile: null,
    browserVersion: 'Chrome/135.0.0.0',
    hint: null,
  });
});

test('discoverExistingChromeCdp returns none with hint when nothing responds', async () => {
  const res = await discoverExistingChromeCdp({
    platform: 'linux',
    env: {},
    homedir: () => '/home/u',
    exists: () => false,
    readFile: () => '',
    probeCdp: async () => false,
  });
  assert.equal(res.found, false);
  assert.equal(res.cdpUrl, null);
  assert.equal(res.source, 'none');
  assert.equal(res.portFile, null);
  assert.equal(res.browserVersion, null);
  assert.ok(typeof res.hint === 'string' && res.hint.includes('9222'));
});

/* ------------------------------------------------------------
   ChromeManager — attach mode & anti-kill invariants
   ------------------------------------------------------------ */

test('attach via autoConnect sets attached state with new session defaults', async () => {
  const { manager } = makeManager({
    discoverCdp: async () => ({
      found: true,
      cdpUrl: 'http://127.0.0.1:9222',
      source: 'default-port',
      portFile: null,
      browserVersion: 'Chrome/136.0.0.0',
      hint: null,
    }),
  });

  const s = await manager.attach('proj-att', { autoConnect: true });
  assert.equal(s.status, 'running');
  assert.equal(s.mode, 'headed');
  assert.equal(s.connectionSource, 'attached');
  assert.equal(s.cdpUrl, 'http://127.0.0.1:9222');
  assert.equal(s.pid, null);
  assert.equal(s.userDataDir, null);
  assert.equal(s.lastError, null);
  assert.equal(s.devtoolsMcpEnabled, false);
  assert.equal(s.devtoolsMcpStatus, 'off');
  assert.equal(s.devtoolsMcpError, null);
});

test('attach via explicit ws cdpUrl probes http origin and rejects remote host', async () => {
  const probed = [];
  const { manager } = makeManager({
    probeCdp: async (url) => {
      probed.push(url);
      return true;
    },
  });

  await assert.rejects(
    manager.attach('proj-att', { cdpUrl: 'http://192.168.1.5:9222' }),
    /仅允许本机 loopback/,
  );

  const s = await manager.attach('proj-att', {
    cdpUrl: 'ws://127.0.0.1:9222/devtools/browser/abc/',
  });
  assert.equal(s.status, 'running');
  assert.equal(s.connectionSource, 'attached');
  assert.equal(s.cdpUrl, 'ws://127.0.0.1:9222/devtools/browser/abc');
  assert.deepEqual(probed, ['http://127.0.0.1:9222']);
});

test('attach kills previous managed Chrome but never kills attached Chrome on stop/disposeAll', async () => {
  const { manager, launcher } = makeManager({
    probeCdp: async () => true,
  });

  const managed = await manager.start('p1');
  assert.equal(managed.connectionSource, 'managed');

  await manager.attach('p1', { cdpUrl: 'http://127.0.0.1:9222' });
  assert.deepEqual(launcher.killedPids, [managed.pid]);

  const stopped = await manager.stop('p1');
  assert.equal(stopped.status, 'closed');
  assert.equal(stopped.connectionSource, 'managed');
  assert.equal(stopped.cdpUrl, null);
  assert.equal(stopped.pid, null);
  assert.deepEqual(launcher.killedPids, [managed.pid]);

  const m2 = await manager.start('managed-proj');
  await manager.attach('attached-proj', { cdpUrl: 'http://127.0.0.1:9333' });
  await manager.disposeAll();

  assert.equal(manager.getState('managed-proj').status, 'closed');
  assert.equal(manager.getState('attached-proj').status, 'closed');
  assert.equal(manager.getState('attached-proj').connectionSource, 'managed');
  assert.deepEqual(launcher.killedPids, [managed.pid, m2.pid]);
});

test('refreshState on attached session falls back cleanly to closed without kill when CDP drops', async () => {
  let alive = true;
  const { manager, launcher, states } = makeManager({
    probeCdp: async () => alive,
  });

  await manager.attach('proj-att', { cdpUrl: 'http://127.0.0.1:9222' });
  const stillUp = await manager.refreshState('proj-att');
  assert.equal(stillUp.status, 'running');
  assert.equal(stillUp.connectionSource, 'attached');

  alive = false;
  const dropped = await manager.refreshState('proj-att');
  assert.equal(dropped.status, 'closed');
  assert.equal(dropped.connectionSource, 'managed');
  assert.equal(dropped.cdpUrl, null);
  assert.equal(dropped.pid, null);
  assert.ok(dropped.lastError && dropped.lastError.includes('外部 Chrome'));
  assert.equal(launcher.killedPids.length, 0);
  assert.equal(states[states.length - 1].status, 'closed');
});

test('switchMode throws on attached session without killing anything', async () => {
  const { manager, launcher } = makeManager({
    probeCdp: async () => true,
  });
  await manager.attach('proj-att', { cdpUrl: 'http://127.0.0.1:9222' });

  await assert.rejects(
    manager.switchMode('proj-att', 'headless'),
    /附着外部 Chrome 模式，不支持切换有头\/无头/,
  );
  assert.equal(manager.getState('proj-att').status, 'running');
  assert.equal(launcher.killedPids.length, 0);
});
