import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_BROWSER_CAPS } from '@super-agent/protocol';
import {
  BROWSER_MCP_CAPS,
  BrowserService,
  resolveBrowserMcpCaps,
} from './browser-service.ts';

function makeSession(projectId, status, cdpUrl, mode = 'headed', extra = {}) {
  return {
    projectId,
    status,
    mode,
    cdpUrl: status === 'closed' ? null : cdpUrl,
    pid: status === 'closed' ? null : 4321,
    userDataDir: '/tmp/profile',
    chrome: { found: true, executablePath: '/usr/bin/chrome', source: 'system', hint: null },
    updatedAt: new Date().toISOString(),
    lastError: null,
    connectionSource: 'managed',
    devtoolsMcpEnabled: false,
    devtoolsMcpStatus: 'off',
    devtoolsMcpError: null,
    ...extra,
  };
}

function makeChrome(getSession, onStart, onRefresh, hooks = {}) {
  return {
    getState: (projectId) => ({ ...getSession(), projectId }),
    refreshState: onRefresh
      ? async (projectId) => ({ ...(await onRefresh(projectId, getSession())), projectId })
      : undefined,
    start: async (_projectId, opts) => {
      onStart?.(opts?.mode ?? 'headed');
      return getSession();
    },
    attach: hooks.onAttach
      ? async (projectId, opts) => ({ ...(await hooks.onAttach(projectId, opts)), projectId })
      : undefined,
    stop: hooks.onStop
      ? async (projectId) => ({ ...(await hooks.onStop(projectId)), projectId })
      : async () => getSession(),
    switchMode: async () => getSession(),
    setTakeover: () => getSession(),
    disposeAll: async () => {},
  };
}

function makeFakeClient(log, result) {
  return {
    async listTools() {
      return {
        tools: [
          { name: 'browser_snapshot', description: 'snapshot the page' },
          { name: 'browser_mouse_click_xy', description: 'click by coordinate' },
        ],
      };
    },
    async callTool(params) {
      log.calls.push(params);
      return result ?? { content: [{ type: 'text', text: 'ok' }] };
    },
    async close() {
      log.closed.push(log.currentCdp);
    },
  };
}

function makeService({
  getSession,
  log,
  result,
  createClient,
  createDevtoolsClient,
  discoverCdp,
  caps,
  broadcast,
  onStart,
  onRefresh,
  onAttach,
  onStop,
  detectChrome,
}) {
  return new BrowserService({
    profilesRootDir: '/tmp/profiles',
    broadcast: broadcast ?? (() => {}),
    caps,
    discoverCdp,
    chromeManager: makeChrome(getSession, onStart, onRefresh, { onAttach, onStop }),
    detectChrome:
      detectChrome ??
      (() => ({ found: true, executablePath: '/usr/bin/chrome', source: 'system', hint: null })),
    createClient:
      createClient ??
      (async (cdpUrl) => {
        log.created.push(cdpUrl);
        log.currentCdp = cdpUrl;
        return makeFakeClient(log, result);
      }),
    createDevtoolsClient,
  });
}

test('takeover blocks write tools but allows read-only tools', async () => {
  const log = { created: [], calls: [], closed: [], currentCdp: null };
  const service = makeService({ getSession: () => makeSession('p1', 'takeover', 'http://127.0.0.1:2222'), log });

  const blocked = await service.callTool('p1', 'browser_click', { element: 'button' });
  assert.equal(blocked.isError, true);
  assert.match(blocked.content[0].text, /人工接管/);
  assert.equal(log.calls.length, 0, 'write tool must not reach the underlying client');

  const allowed = await service.callTool('p1', 'browser_snapshot', {});
  assert.notEqual(allowed.isError, true);
  assert.equal(allowed.content[0].text, 'ok');
  assert.equal(log.calls.length, 1);
  assert.equal(log.calls[0].name, 'browser_snapshot');

  // browser_tabs is allowed only for the list action.
  const tabsList = await service.callTool('p1', 'browser_tabs', { action: 'list' });
  assert.notEqual(tabsList.isError, true);
  const tabsNew = await service.callTool('p1', 'browser_tabs', { action: 'new' });
  assert.equal(tabsNew.isError, true);
});

test('closed session without Chrome reports a clear hint and never downloads', async () => {
  const log = { created: [], calls: [], closed: [], currentCdp: null };
  const starts = [];
  const service = makeService({
    getSession: () => makeSession('p1', 'closed', null),
    log,
    onStart: (mode) => starts.push(mode),
    detectChrome: () => ({ found: false, executablePath: null, source: 'none', hint: '未检测到本机 Chrome' }),
  });

  assert.equal(service.isAvailable(), false);
  const result = await service.callTool('p1', 'browser_snapshot', {});
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /未检测到本机 Chrome/);
  assert.match(result.content[0].text, /右侧栏 Chrome 按钮/);
  assert.equal(starts.length, 0, 'must not try to launch a missing browser');
  assert.equal(log.created.length, 0, 'must not connect an MCP client when Chrome is missing');
});

test('closed session with Chrome available lazily starts headless on callTool', async () => {
  const log = { created: [], calls: [], closed: [], currentCdp: null };
  const starts = [];
  let current = makeSession('p1', 'closed', null);
  const service = makeService({
    getSession: () => current,
    log,
    onStart: (mode) => {
      starts.push(mode);
      current = makeSession('p1', 'running', 'http://127.0.0.1:4567', 'headless');
    },
  });

  assert.equal(service.isAvailable(), true);
  const result = await service.callTool('p1', 'browser_snapshot', {});
  assert.notEqual(result.isError, true);
  assert.deepEqual(starts, ['headless']);
  assert.deepEqual(log.created, ['http://127.0.0.1:4567']);
  assert.equal(log.calls[0].name, 'browser_snapshot');
});

test('listTools on a closed session serves schemas without starting Chrome', async () => {
  const log = { created: [], calls: [], closed: [], currentCdp: null };
  const starts = [];
  const service = makeService({
    getSession: () => makeSession('p1', 'closed', null),
    log,
    onStart: (mode) => starts.push(mode),
  });

  const tools = await service.listTools('p1');
  assert.ok(tools.some((tool) => tool.name === 'browser_snapshot'));
  assert.equal(starts.length, 0, 'tools/list alone must not spawn a hidden Chrome');

  // The static catalog probe is a throwaway MCP process, not a live CDP connection.
  assert.deepEqual(log.created, ['http://127.0.0.1:0']);
  assert.deepEqual(log.closed, ['http://127.0.0.1:0']);

  // A second list reuses the cached catalog and does not spawn another probe.
  await service.listTools('p1');
  assert.equal(log.created.length, 1);
});

test('cdpUrl change transparently reconnects the MCP client', async () => {
  const log = { created: [], calls: [], closed: [], currentCdp: null };
  let current = makeSession('p1', 'running', 'http://127.0.0.1:1111');
  const service = makeService({ getSession: () => current, log });

  await service.callTool('p1', 'browser_snapshot', {});
  assert.deepEqual(log.created, ['http://127.0.0.1:1111']);

  // Simulate a headed/headless switch: the CDP endpoint moves to a new port.
  current = makeSession('p1', 'running', 'http://127.0.0.1:3333');
  await service.callTool('p1', 'browser_snapshot', {});

  assert.deepEqual(log.created, ['http://127.0.0.1:1111', 'http://127.0.0.1:3333']);
  assert.ok(log.closed.includes('http://127.0.0.1:1111'), 'old connection should be closed');
});

test('refreshSession delegates to live manager revalidation and closes stale MCP clients', async () => {
  const log = { created: [], calls: [], closed: [], currentCdp: null };
  let current = makeSession('p1', 'running', 'http://127.0.0.1:1111');
  const refreshes = [];
  const service = makeService({
    getSession: () => current,
    log,
    onRefresh: async (projectId) => {
      refreshes.push(projectId);
      current = makeSession(projectId, 'closed', null);
      return current;
    },
  });

  await service.callTool('p1', 'browser_snapshot', {});
  assert.deepEqual(log.created, ['http://127.0.0.1:1111']);

  const refreshed = await service.refreshSession('p1');
  assert.deepEqual(refreshes, ['p1']);
  assert.equal(refreshed.status, 'closed');
  assert.ok(log.closed.includes('http://127.0.0.1:1111'));
});


test('click-xy tool descriptions get the Chinese coordinate-click hint', async () => {
  const log = { created: [], calls: [], closed: [], currentCdp: null };
  const service = makeService({ getSession: () => makeSession('p1', 'running', 'http://127.0.0.1:1111'), log });

  const tools = await service.listTools('p1');
  const clickTool = tools.find((tool) => tool.name === 'browser_mouse_click_xy');
  assert.ok(clickTool, 'click_xy tool should be present');
  assert.match(clickTool.description, /browser_snapshot \+ browser_click/);
});

test('installChromium requires explicit confirm: true', async () => {
  const log = { created: [], calls: [], closed: [], currentCdp: null };
  const service = makeService({ getSession: () => makeSession('p1', 'closed', null), log });

  await assert.rejects(() => service.installChromium({ confirm: false }), /确认/);
  assert.equal(service.getInstallState().status, 'idle');
});

test('default caps equal DEFAULT_BROWSER_CAPS and support override and env parsing', () => {
  assert.deepEqual(BROWSER_MCP_CAPS, DEFAULT_BROWSER_CAPS);
  assert.deepEqual(resolveBrowserMcpCaps(undefined, undefined), ['vision']);
  assert.deepEqual(resolveBrowserMcpCaps(undefined, ''), []);
  assert.deepEqual(resolveBrowserMcpCaps(undefined, '   '), []);
  assert.deepEqual(
    resolveBrowserMcpCaps(undefined, 'network, invalid_cap, storage, network'),
    ['network', 'storage'],
  );
  assert.deepEqual(resolveBrowserMcpCaps(['pdf', 'vision']), ['pdf', 'vision']);

  const log = { created: [], calls: [], closed: [], currentCdp: null };
  const defaultSvc = makeService({ getSession: () => makeSession('p1', 'closed', null), log });
  assert.deepEqual(defaultSvc.getCaps(), DEFAULT_BROWSER_CAPS);

  const customSvc = makeService({
    getSession: () => makeSession('p1', 'closed', null),
    log,
    caps: ['vision', 'network'],
  });
  assert.deepEqual(customSvc.getCaps(), ['vision', 'network']);
});

test('discoverExistingCdp + attach + stop closes MCP connections without killing managed Chrome', async () => {
  const log = { created: [], calls: [], closed: [], currentCdp: null };
  const dtLog = { created: [], calls: [], closed: [] };
  const broadcasts = [];
  let current = makeSession('p1', 'running', 'http://127.0.0.1:1111');
  let managedKilled = false;

  const service = makeService({
    getSession: () => current,
    log,
    broadcast: (msg) => broadcasts.push(msg),
    discoverCdp: async () => ({
      found: true,
      cdpUrl: 'http://127.0.0.1:9222',
      source: 'default-port',
      portFile: null,
      browserVersion: 'Chrome/130.0',
      hint: null,
    }),
    onAttach: async (projectId, opts) => {
      current = makeSession(projectId, 'running', opts.cdpUrl ?? 'http://127.0.0.1:9222', 'headed', {
        connectionSource: 'attached',
        pid: null,
      });
      return current;
    },
    onStop: async (projectId) => {
      if (current.connectionSource === 'managed') managedKilled = true;
      current = makeSession(projectId, 'closed', null, 'headed', {
        connectionSource: 'managed',
        pid: null,
      });
      return current;
    },
    createDevtoolsClient: async (cdpUrl) => {
      dtLog.created.push(cdpUrl);
      return {
        async listTools() {
          return { tools: [{ name: 'performance_start_trace', description: 'start trace' }] };
        },
        async callTool(params) {
          dtLog.calls.push(params);
          return { content: [{ type: 'text', text: `dt:${params.name}` }] };
        },
        async close() {
          dtLog.closed.push(cdpUrl);
        },
      };
    },
  });

  const discovery = await service.discoverExistingCdp();
  assert.equal(discovery.found, true);
  assert.equal(discovery.cdpUrl, 'http://127.0.0.1:9222');

  // Establish Playwright + DevTools connections on the original session.
  await service.callTool('p1', 'browser_snapshot', {});
  await service.setDevtoolsMcpEnabled('p1', true);
  assert.deepEqual(log.created, ['http://127.0.0.1:1111']);
  assert.deepEqual(dtLog.created, ['http://127.0.0.1:1111']);

  // Attach closes old connections and reconnects DevTools MCP to the attached endpoint.
  const attached = await service.attach('p1', { cdpUrl: discovery.cdpUrl });
  assert.equal(attached.connectionSource, 'attached');
  assert.equal(attached.cdpUrl, 'http://127.0.0.1:9222');
  assert.equal(attached.devtoolsMcpEnabled, true);
  assert.equal(attached.devtoolsMcpStatus, 'ready');
  assert.ok(log.closed.includes('http://127.0.0.1:1111'));
  assert.ok(dtLog.closed.includes('http://127.0.0.1:1111'));
  assert.deepEqual(dtLog.created, ['http://127.0.0.1:1111', 'http://127.0.0.1:9222']);

  // Stop closes DevTools connection and does not kill external attached Chrome.
  const stopped = await service.stop('p1');
  assert.equal(stopped.status, 'closed');
  assert.equal(managedKilled, false);
  assert.ok(dtLog.closed.includes('http://127.0.0.1:9222'));
  assert.equal(stopped.devtoolsMcpStatus, 'off');
  assert.ok(broadcasts.length >= 2);
});

test('setDevtoolsMcpEnabled toggles tools, strips prefix, enforces takeover allowlist, and isolates errors', async () => {
  const log = { created: [], calls: [], closed: [], currentCdp: null };
  const dtLog = { created: [], calls: [], closed: [] };
  let current = makeSession('p1', 'running', 'http://127.0.0.1:5555');
  let shouldFailDevtools = false;

  const service = makeService({
    getSession: () => current,
    log,
    createDevtoolsClient: async (cdpUrl) => {
      if (shouldFailDevtools) {
        throw new Error('devtools spawn failed');
      }
      dtLog.created.push(cdpUrl);
      return {
        async listTools() {
          return {
            tools: [
              { name: 'performance_start_trace', description: 'start perf trace' },
              { name: 'devtools_already_prefixed', description: 'already prefixed' },
              { name: 'click', description: 'click element' },
            ],
          };
        },
        async callTool(params) {
          dtLog.calls.push(params);
          return { content: [{ type: 'text', text: `ok:${params.name}` }] };
        },
        async close() {
          dtLog.closed.push(cdpUrl);
        },
      };
    },
  });

  // Disabled by default: no devtools_* tools exposed and no connection created.
  const toolsOff = await service.listTools('p1');
  assert.equal(toolsOff.some((t) => t.name.startsWith('devtools_')), false);
  assert.equal(dtLog.created.length, 0);

  const callWhenOff = await service.callTool('p1', 'devtools_performance_start_trace', {});
  assert.equal(callWhenOff.isError, true);
  assert.match(callWhenOff.content[0].text, /DevTools MCP/);

  // Enable: exposes prefixed tools and strips prefix on callTool.
  const enabledSession = await service.setDevtoolsMcpEnabled('p1', true);
  assert.equal(enabledSession.devtoolsMcpEnabled, true);
  assert.equal(enabledSession.devtoolsMcpStatus, 'ready');
  assert.equal(enabledSession.devtoolsMcpError, null);

  const toolsOn = await service.listTools('p1');
  const perfTool = toolsOn.find((t) => t.name === 'devtools_performance_start_trace');
  assert.ok(perfTool);
  assert.match(perfTool.description, /\[Chrome DevTools MCP\]/);
  const noDoublePrefix = toolsOn.find((t) => t.name === 'devtools_already_prefixed');
  assert.ok(noDoublePrefix);
  assert.equal(toolsOn.some((t) => t.name === 'devtools_devtools_already_prefixed'), false);

  const perfRes = await service.callTool('p1', 'devtools_performance_start_trace', { autoStop: true });
  assert.notEqual(perfRes.isError, true);
  assert.deepEqual(dtLog.calls[0], { name: 'performance_start_trace', arguments: { autoStop: true } });

  // Takeover mode: allow read-only diagnostic tools, block write operations.
  current = makeSession('p1', 'takeover', 'http://127.0.0.1:5555');
  const allowedPerf = await service.callTool('p1', 'devtools_performance_start_trace', {});
  assert.notEqual(allowedPerf.isError, true);
  const allowedLh = await service.callTool('p1', 'devtools_lighthouse_audit', {});
  assert.notEqual(allowedLh.isError, true);
  const allowedEmulate = await service.callTool('p1', 'devtools_emulate', {});
  assert.notEqual(allowedEmulate.isError, true);
  const blockedClick = await service.callTool('p1', 'devtools_click', { uid: '1' });
  assert.equal(blockedClick.isError, true);
  assert.match(blockedClick.content[0].text, /人工接管/);

  // Disable: closes devtools connection and hides devtools_* tools again.
  current = makeSession('p1', 'running', 'http://127.0.0.1:5555');
  const disabledSession = await service.setDevtoolsMcpEnabled('p1', false);
  assert.equal(disabledSession.devtoolsMcpEnabled, false);
  assert.equal(disabledSession.devtoolsMcpStatus, 'off');
  assert.deepEqual(dtLog.closed, ['http://127.0.0.1:5555']);
  const toolsOffAgain = await service.listTools('p1');
  assert.equal(toolsOffAgain.some((t) => t.name.startsWith('devtools_')), false);

  // Failure to start DevTools MCP marks error status without breaking Playwright tools.
  shouldFailDevtools = true;
  const errSession = await service.setDevtoolsMcpEnabled('p1', true);
  assert.equal(errSession.devtoolsMcpEnabled, true);
  assert.equal(errSession.devtoolsMcpStatus, 'error');
  assert.match(errSession.devtoolsMcpError, /devtools spawn failed/);

  const pwRes = await service.callTool('p1', 'browser_snapshot', {});
  assert.notEqual(pwRes.isError, true);
  assert.equal(pwRes.content[0].text, 'ok');
});
