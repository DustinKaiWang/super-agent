import assert from 'node:assert/strict';
import test from 'node:test';
import { rewriteRemoteMcpServers } from './mcp-rewrite.ts';

test('rewriteRemoteMcpServers rewrites super_agent, browser, skills, and custom servers with SUPER_AGENT_API_URL', () => {
  const result = rewriteRemoteMcpServers(
    {
      super_agent: {
        command: '/old/node',
        args: ['/old/mcp-bridge.js'],
        env: {
          SUPER_AGENT_API_URL: 'http://127.0.0.1:4310',
          SUPER_AGENT_PROJECT_ID: 'proj-1',
          SUPER_AGENT_COMMANDER_ID: 'cmd-1',
          SUPER_AGENT_MCP_ROLE: 'commander',
        },
      },
      browser: {
        command: '/old/node',
        args: ['/old/browser-mcp-bridge.js'],
        env: {
          SUPER_AGENT_API_URL: 'http://127.0.0.1:4310',
          SUPER_AGENT_PROJECT_ID: 'proj-1',
        },
      },
      skills: {
        command: '/old/node',
        args: ['/old/skill-mcp-bridge.js'],
        env: {
          SUPER_AGENT_API_URL: 'http://127.0.0.1:4310',
          SUPER_AGENT_PROJECT_ID: 'proj-1',
          SUPER_AGENT_SKILL_ROLE: 'operator',
        },
      },
      custom_internal: {
        command: '/custom/bin',
        args: [],
        env: {
          SUPER_AGENT_API_URL: 'http://127.0.0.1:4310',
          CUSTOM_TOKEN: 'keep-me',
        },
      },
      unrelated: {
        command: '/other/bin',
        args: ['--flag'],
        env: {
          FOO: 'bar',
        },
      },
    },
    {
      execPath: '/node22/bin/node',
      controlUrl: 'http://192.168.1.50:4310',
      resolveBrowserBridge: () => '/runtime/browser-mcp-bridge.js',
      resolveSkillBridge: () => '/runtime/skill-mcp-bridge.js',
    },
  );

  assert.ok(result);
  assert.equal(result.super_agent?.env?.SUPER_AGENT_API_URL, 'http://192.168.1.50:4310');
  assert.equal(result.super_agent?.env?.SUPER_AGENT_PROJECT_ID, 'proj-1');
  assert.equal(result.super_agent?.env?.SUPER_AGENT_COMMANDER_ID, 'cmd-1');
  assert.equal(result.super_agent?.env?.SUPER_AGENT_MCP_ROLE, 'commander');

  assert.equal(result.browser?.command, '/node22/bin/node');
  assert.deepEqual(result.browser?.args, ['/runtime/browser-mcp-bridge.js']);
  assert.equal(result.browser?.env?.SUPER_AGENT_API_URL, 'http://192.168.1.50:4310');

  assert.equal(result.skills?.command, '/node22/bin/node');
  assert.deepEqual(result.skills?.args, ['/runtime/skill-mcp-bridge.js']);
  assert.equal(result.skills?.env?.SUPER_AGENT_API_URL, 'http://192.168.1.50:4310');
  assert.equal(result.skills?.env?.SUPER_AGENT_SKILL_ROLE, 'operator');

  assert.equal(result.custom_internal?.env?.SUPER_AGENT_API_URL, 'http://192.168.1.50:4310');
  assert.equal(result.custom_internal?.env?.CUSTOM_TOKEN, 'keep-me');

  assert.deepEqual(result.unrelated, {
    command: '/other/bin',
    args: ['--flag'],
    env: { FOO: 'bar' },
  });
});

test('rewriteRemoteMcpServers returns undefined for empty input and falls back to default for browser/skills', () => {
  assert.equal(
    rewriteRemoteMcpServers(undefined, {
      execPath: '/node',
      resolveBrowserBridge: () => null,
      resolveSkillBridge: () => null,
    }),
    undefined,
  );

  const res = rewriteRemoteMcpServers(
    {
      browser: { command: '/old', args: ['/old/b.js'], env: {} },
      skills: { command: '/old', args: ['/old/s.js'], env: {} },
    },
    {
      execPath: '/node',
      resolveBrowserBridge: () => null,
      resolveSkillBridge: () => null,
    },
  );
  assert.equal(res?.browser?.env?.SUPER_AGENT_API_URL, 'http://127.0.0.1:4310');
  assert.equal(res?.skills?.env?.SUPER_AGENT_API_URL, 'http://127.0.0.1:4310');
});

test('rewriteRemoteMcpServers honors requestControlUrl precedence, preserves non-loopback server URL, and updates NO_PROXY', () => {
  // 1. Already-rewritten non-loopback URL is preserved over stale daemon fallback controlUrl
  const preserved = rewriteRemoteMcpServers(
    {
      super_agent: {
        command: '/bin/node',
        args: ['/bridge.js'],
        env: {
          SUPER_AGENT_API_URL: 'http://172.21.144.1:4311',
          NO_PROXY: 'corp.internal,10.0.0.1',
        },
      },
      browser: {
        command: '/bin/node',
        args: ['/old-browser.js'],
        env: {
          SUPER_AGENT_API_URL: 'http://127.0.0.1:4310',
        },
      },
    },
    {
      execPath: '/node22/bin/node',
      controlUrl: 'http://192.168.1.99:4310',
      resolveBrowserBridge: () => '/runtime/browser-mcp-bridge.js',
      resolveSkillBridge: () => '/runtime/skill-mcp-bridge.js',
    },
  );

  assert.equal(preserved?.super_agent?.env?.SUPER_AGENT_API_URL, 'http://172.21.144.1:4311');
  assert.equal(
    preserved?.super_agent?.env?.NO_PROXY,
    'corp.internal,10.0.0.1,172.21.144.1',
  );
  assert.equal(
    preserved?.super_agent?.env?.no_proxy,
    'corp.internal,10.0.0.1,172.21.144.1',
  );
  // Loopback browser URL falls back to daemon controlUrl
  assert.equal(preserved?.browser?.env?.SUPER_AGENT_API_URL, 'http://192.168.1.99:4310');
  assert.equal(preserved?.browser?.env?.NO_PROXY, '192.168.1.99');

  // 2. Per-request requestControlUrl overrides both non-loopback server URL and daemon fallback
  const overridden = rewriteRemoteMcpServers(
    {
      super_agent: {
        command: '/bin/node',
        args: ['/bridge.js'],
        env: {
          SUPER_AGENT_API_URL: 'http://172.21.144.1:4311',
          NO_PROXY: '172.21.144.2',
        },
      },
    },
    {
      execPath: '/node22/bin/node',
      controlUrl: 'http://192.168.1.99:4310',
      requestControlUrl: 'http://172.21.144.2:4311',
      resolveBrowserBridge: () => null,
      resolveSkillBridge: () => null,
    },
  );
  assert.equal(overridden?.super_agent?.env?.SUPER_AGENT_API_URL, 'http://172.21.144.2:4311');
  // Deduplicated
  assert.equal(overridden?.super_agent?.env?.NO_PROXY, '172.21.144.2');
  assert.equal(overridden?.super_agent?.env?.no_proxy, '172.21.144.2');
});
