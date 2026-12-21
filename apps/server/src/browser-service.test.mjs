import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BrowserService } from './browser-service.ts';

function makeSession(projectId, status, cdpUrl, mode = 'headed') {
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
  };
}

function makeChrome(getSession, onStart, onRefresh) {
  return {
    getState: (projectId) => ({ ...getSession(), projectId }),
    refreshState: onRefresh
      ? async (projectId) => ({ ...(await onRefresh(projectId, getSession())), projectId })
      : undefined,
    start: async (_projectId, opts) => {
      onStart?.(opts?.mode ?? 'headed');
      return getSession();
    },
    stop: async () => getSession(),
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

function makeService({ getSession, log, result, createClient, onStart, onRefresh, detectChrome }) {
  return new BrowserService({
    profilesRootDir: '/tmp/profiles',
    broadcast: () => {},
    chromeManager: makeChrome(getSession, onStart, onRefresh),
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
