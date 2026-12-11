import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BrowserService } from './browser-service.ts';

function makeSession(projectId, status, cdpUrl) {
  return {
    projectId,
    status,
    mode: 'headed',
    cdpUrl: status === 'closed' ? null : cdpUrl,
    pid: status === 'closed' ? null : 4321,
    userDataDir: '/tmp/profile',
    chrome: { found: true, executablePath: '/usr/bin/chrome', source: 'system', hint: null },
    updatedAt: new Date().toISOString(),
    lastError: null,
  };
}

function makeChrome(getSession) {
  return {
    getState: (projectId) => ({ ...getSession(), projectId }),
    start: async () => getSession(),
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

function makeService({ getSession, log, result, createClient }) {
  return new BrowserService({
    profilesRootDir: '/tmp/profiles',
    broadcast: () => {},
    chromeManager: makeChrome(getSession),
    detectChrome: () => ({ found: true, executablePath: '/usr/bin/chrome', source: 'system', hint: null }),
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

test('closed session blocks every tool call and never creates a client', async () => {
  const log = { created: [], calls: [], closed: [], currentCdp: null };
  const service = makeService({ getSession: () => makeSession('p1', 'closed', null), log });

  const result = await service.callTool('p1', 'browser_snapshot', {});
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /浏览器未开启/);
  assert.equal(log.created.length, 0);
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
