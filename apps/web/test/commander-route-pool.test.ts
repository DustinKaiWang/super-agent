import assert from 'node:assert/strict';
import { register } from 'node:module';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { HarnessEngine, NodeInfo } from '@super-agent/protocol';

// Components import their stylesheet for Vite; stub `.css` so Node can load it.
register(
  'data:text/javascript,' +
    encodeURIComponent(`
export async function resolve(specifier, context, nextResolve) {
  if (specifier.endsWith('.css')) {
    return { url: 'data:text/javascript,export default {}', shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
`),
);

const { buildCredentialRouteOptions } = await import('../src/lib/operator-pool.ts');
const { formatRouteOptionLabel } = await import(
  '../src/components/settings/CredentialRoutePicker.tsx'
);
const { buildOutsidePoolCurrentItem, buildSwitcherItems, CommanderEngineSwitcher } = await import(
  '../src/components/CommanderEngineSwitcher.tsx'
);
const { buildEngineFilterItems, CommanderPoolAddModal, filterPoolCandidates } = await import(
  '../src/components/settings/CommanderPoolAddModal.tsx'
);
const { CommanderRouteSection, resolveCommanderPoolRows } = await import(
  '../src/components/settings/CommanderRouteSection.tsx'
);

const localNode: NodeInfo = {
  id: 'node-local',
  name: 'local-asus',
  kind: 'local',
  enabled: true,
  status: 'online',
  lastSeenAt: null,
  capabilities: [],
};

const remoteNode: NodeInfo = {
  id: 'node-remote',
  name: 'remote-box',
  kind: 'remote',
  enabled: true,
  status: 'online',
  lastSeenAt: null,
  capabilities: [],
};

const engines: HarnessEngine[] = [
  { id: 'antigravity', name: 'Antigravity', description: '' },
  { id: 'claude-code', name: 'Claude Code', description: '' },
  { id: 'codex', name: 'Codex', description: '' },
];

describe('buildCredentialRouteOptions hygiene', () => {
  it('filters disabled harnesses only when excludeDisabledHarnesses is true', () => {
    const harnesses = [
      {
        id: 'h-on',
        adapterId: 'antigravity',
        nodeId: 'node-local',
        name: 'Antigravity Local',
        enabled: true,
        availability: 'available',
        credentialId: 'cred-ag',
        credentialName: 'AG Sub',
        credentialKind: 'subscription' as const,
        models: [{ id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', enabled: true }],
      },
      {
        id: 'h-off',
        adapterId: 'codex',
        nodeId: 'node-local',
        name: 'Codex Disabled',
        enabled: false,
        availability: 'unavailable',
        credentialId: 'cred-cx',
        credentialName: 'CX Sub',
        credentialKind: 'subscription' as const,
        models: [{ id: 'gpt-5', name: 'GPT-5', enabled: true }],
      },
    ];

    const defaultOpts = buildCredentialRouteOptions(harnesses, [localNode], engines);
    assert.equal(defaultOpts.length, 2, 'default keeps disabled harness for Operator compat');

    const cleanedOpts = buildCredentialRouteOptions(harnesses, [localNode], engines, {
      localOnly: true,
      excludeDisabledHarnesses: true,
    });
    assert.deepEqual(
      cleanedOpts.map((o) => o.harnessId),
      ['h-on'],
    );
  });

  it('defensively deduplicates by (credentialId, adapterId, nodeId, modelId) preferring available entries', () => {
    const harnesses = [
      {
        id: 'h-stale',
        adapterId: 'claude-code',
        nodeId: 'node-local',
        name: 'Claude Old',
        enabled: false,
        availability: 'unavailable',
        credentialId: 'cred-main',
        credentialName: 'Main API',
        credentialKind: 'api' as const,
        models: [{ id: 'claude-sonnet-4', name: 'Claude Sonnet 4', enabled: true }],
      },
      {
        id: 'h-live',
        adapterId: 'claude-code',
        nodeId: 'node-local',
        name: 'Claude Live',
        enabled: true,
        availability: 'available',
        credentialId: 'cred-main',
        credentialName: 'Main API',
        credentialKind: 'api' as const,
        models: [{ id: 'claude-sonnet-4', name: 'Claude Sonnet 4', enabled: true }],
      },
    ];

    const opts = buildCredentialRouteOptions(harnesses, [localNode], engines);
    assert.equal(opts.length, 1);
    assert.equal(opts[0]!.harnessId, 'h-live');
    assert.equal(opts[0]!.available, true);
  });

  it('formatRouteOptionLabel hides node name when hideNodeName is true', () => {
    const [opt] = buildCredentialRouteOptions(
      [
        {
          id: 'h-ag',
          adapterId: 'antigravity',
          nodeId: 'node-local',
          name: 'Antigravity',
          enabled: true,
          availability: 'available',
          credentialId: 'cred-ag',
          credentialName: 'AG Sub',
          credentialKind: 'subscription' as const,
          models: [{ id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', enabled: true }],
        },
      ],
      [localNode],
      engines,
    );
    assert.ok(opt);
    assert.ok(formatRouteOptionLabel(opt).includes('local-asus'));
    assert.ok(!formatRouteOptionLabel(opt, { hideNodeName: true }).includes('local-asus'));
  });
});

describe('CommanderEngineSwitcher pooled behavior', () => {
  const harnesses = [
    {
      id: 'h-ag',
      adapterId: 'antigravity',
      nodeId: 'node-local',
      name: 'Antigravity',
      enabled: true,
      availability: 'available',
      credentialId: 'cred-ag',
      credentialName: 'AG Sub',
      credentialKind: 'subscription' as const,
      models: [
        { id: 'gemini-pro', name: 'Gemini Pro', enabled: true },
        { id: 'gemini-flash', name: 'Gemini Flash', enabled: true },
      ],
    },
    {
      id: 'h-cc',
      adapterId: 'claude-code',
      nodeId: 'node-local',
      name: 'Claude Code',
      enabled: true,
      availability: 'available',
      credentialId: 'cred-cc',
      credentialName: 'CC API',
      credentialKind: 'api' as const,
      models: [{ id: 'claude-opus', name: 'Claude Opus', enabled: true }],
    },
    {
      id: 'h-remote',
      adapterId: 'claude-code',
      nodeId: 'node-remote',
      name: 'Claude Remote',
      enabled: true,
      availability: 'available',
      credentialId: 'cred-cc',
      credentialName: 'CC API',
      credentialKind: 'api' as const,
      models: [{ id: 'remote-model', name: 'Remote Model', enabled: true }],
    },
  ];

  it('lists only allowedRoutes entries and ignores extra Operator models', () => {
    const items = buildSwitcherItems({
      harnesses,
      nodes: [localNode, remoteNode],
      engines,
      allowedRoutes: [{ credentialId: 'cred-ag', harnessId: 'h-ag', modelId: 'gemini-pro' }],
      currentHarnessId: 'h-ag',
      currentModelId: 'gemini-pro',
      currentCredentialId: 'cred-ag',
      defaultHarnessId: 'h-ag',
      defaultModelId: 'gemini-pro',
      defaultCredentialId: 'cred-ag',
    });
    assert.deepEqual(
      items.map((item) => item.modelId),
      ['gemini-pro'],
    );
    assert.equal(items[0]!.isDefault, true);
    assert.equal(items[0]!.isCurrent, true);
  });

  it('returns an outside-pool current item when the active route is not in allowedRoutes', () => {
    const allowedRoutes = [{ credentialId: 'cred-ag', harnessId: 'h-ag', modelId: 'gemini-pro' }];
    const items = buildSwitcherItems({
      harnesses,
      nodes: [localNode],
      engines,
      allowedRoutes,
      currentHarnessId: 'h-cc',
      currentModelId: 'claude-opus',
      currentCredentialId: 'cred-cc',
    });
    const outside = buildOutsidePoolCurrentItem({
      items,
      harnesses,
      nodes: [localNode],
      engines,
      allowedRoutes,
      currentHarnessId: 'h-cc',
      currentModelId: 'claude-opus',
      currentCredentialId: 'cred-cc',
    });
    assert.ok(outside);
    assert.equal(outside.isOutsidePool, true);
    assert.equal(outside.modelId, 'claude-opus');
    assert.equal(outside.available, true);
  });

  it('does not fall back to Operator models when allowedRoutes is empty, and keeps trigger clickable for manage', () => {
    const items = buildSwitcherItems({
      harnesses,
      nodes: [localNode],
      engines,
      allowedRoutes: [],
      currentHarnessId: '',
      currentModelId: '',
    });
    assert.deepEqual(items, []);

    const html = renderToStaticMarkup(
      React.createElement(CommanderEngineSwitcher, {
        harnesses,
        nodes: [localNode],
        engines,
        allowedRoutes: [],
        currentHarnessId: '',
        currentModelId: '',
        onSelect: () => {},
        onManagePool: () => {},
      }),
    );
    assert.ok(!html.includes('local-asus'), 'trigger hides local node suffix');
    assert.ok(!html.includes('disabled=""'), 'trigger stays clickable when pool is empty');
  });
});

describe('CommanderRouteSection & CommanderPoolAddModal', () => {
  const harnesses = [
    {
      id: 'h-ag',
      adapterId: 'antigravity',
      nodeId: 'node-local',
      name: 'Antigravity',
      enabled: true,
      availability: 'available' as const,
      credentialId: 'cred-ag',
      credentialName: 'AG Sub',
      credentialKind: 'subscription' as const,
      models: [
        { id: 'gemini-pro', name: 'Gemini Pro', enabled: true },
        { id: 'gemini-flash', name: 'Gemini Flash', enabled: true },
      ],
    },
    {
      id: 'h-cc',
      adapterId: 'claude-code',
      nodeId: 'node-local',
      name: 'Claude Code',
      enabled: true,
      availability: 'available' as const,
      credentialId: 'cred-cc',
      credentialName: 'CC API',
      credentialKind: 'api' as const,
      models: [{ id: 'claude-opus', name: 'Claude Opus', enabled: true }],
    },
  ];

  it('resolves live and stale rows and marks the active default without exposing node names', () => {
    const rows = resolveCommanderPoolRows({
      allowedRoutes: [
        { credentialId: 'cred-ag', harnessId: 'h-ag', modelId: 'gemini-pro' },
        { credentialId: 'cred-old', harnessId: 'h-old', modelId: 'retired-model' },
      ],
      defaultRoute: { credentialId: 'cred-ag', harnessId: 'h-ag', modelId: 'gemini-pro' },
      harnesses,
      nodes: [localNode],
      engines,
    });
    assert.equal(rows.length, 2);
    assert.equal(rows[0]!.isDefault, true);
    assert.equal(rows[0]!.option.available, true);
    assert.equal(rows[1]!.isDefault, false);
    assert.equal(rows[1]!.option.available, false);

    const html = renderToStaticMarkup(
      React.createElement(CommanderRouteSection, {
        harnesses: [],
        nodes: [localNode],
        engines,
        onToast: () => {},
      }),
    );
    assert.ok(html.includes('Commander 可选路由'));
    assert.ok(html.includes('+ 添加路由'));
  });

  it('builds dynamic engine filter pills, filters candidates, and marks existing pool cards', () => {
    const candidates = buildCredentialRouteOptions(harnesses, [localNode], engines, {
      localOnly: true,
      excludeDisabledHarnesses: true,
    });
    const pills = buildEngineFilterItems(candidates);
    assert.deepEqual(
      pills.map((p) => p.label),
      ['Antigravity', 'Claude Code'],
    );

    const byQuery = filterPoolCandidates(candidates, 'opus', '');
    assert.deepEqual(
      byQuery.map((o) => o.modelId),
      ['claude-opus'],
    );

    const byEngine = filterPoolCandidates(candidates, '', 'antigravity');
    assert.deepEqual(
      byEngine.map((o) => o.modelId),
      ['gemini-pro', 'gemini-flash'],
    );

    const html = renderToStaticMarkup(
      React.createElement(CommanderPoolAddModal, {
        harnesses,
        nodes: [localNode],
        engines,
        existingRoutes: [{ credentialId: 'cred-ag', harnessId: 'h-ag', modelId: 'gemini-pro' }],
        onAdd: () => {},
        onClose: () => {},
      }),
    );
    assert.ok(html.includes('cpadd-grid'), 'renders 2-column compact card grid');
    assert.ok(html.includes('已在池中'), 'marks already-pooled route');
    assert.ok(html.includes('添加所选 (0)'));
    assert.ok(!html.includes('local-asus'), 'never shows local node suffix');
  });
});
