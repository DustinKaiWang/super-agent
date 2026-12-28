import assert from 'node:assert/strict';
import { register } from 'node:module';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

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

const { CredentialModelsEditor } = await import(
  '../src/components/credentials/CredentialModelsEditor.tsx'
);
const {
  mergeImportedModels,
  mergeManualModel,
  runCredentialModelFetch,
} = await import('../src/components/credentials/api-credential-actions.ts');
const { CommanderRouteSection } = await import(
  '../src/components/settings/CommanderRouteSection.tsx'
);
const { buildSwitcherItems, CommanderEngineSwitcher } = await import(
  '../src/components/CommanderEngineSwitcher.tsx'
);
const { ProjectModelsModal } = await import('../src/components/ProjectModelsModal.tsx');
const { countAggregatedPoolModels } = await import('../src/lib/operator-pool.ts');

/* ---------- 1. API credential model catalog: no per-model protocol config ---------- */

const editorProps = {
  models: [
    {
      id: 'model-a',
      name: 'Model A',
      protocols: [],
      defaultPerm: 'workspace-auto' as const,
      enabled: true,
    },
  ],
  enabledProtocols: ['anthropic', 'openai-responses'] as const,
  fetchingModels: false,
  fetchError: null,
  fetchedModels: [],
  fetchSelected: new Set<string>(),
  onToggleFetchSelect: () => {},
  onSelectAllFetched: () => {},
  onInvertFetched: () => {},
  onFetchModels: () => {},
  onImportFetched: () => {},
  onManualAdd: () => {},
  onToggleModelContext1m: () => {},
  onToggleModelEnabled: () => {},
  onRemoveModel: () => {},
  pricingDrafts: {},
  openPricingId: null,
  onOpenPricingIdChange: () => {},
  pricingPresets: [],
  onPricingFieldChange: () => {},
  onPricingCurrencyChange: () => {},
  onApplyPricingPreset: () => {},
  onClearModelPricing: () => {},
};

test('model catalog renders no protocol dropdown, protocol chips or orphan warning', () => {
  const html = renderToStaticMarkup(
    React.createElement(CredentialModelsEditor, editorProps),
  );
  assert.ok(!html.includes('<select'), 'no protocol <select> next to 拉取模型');
  assert.ok(!html.includes('cv-proto-chip'), 'no per-model protocol buttons');
  assert.ok(!html.includes('cv-orphan-bar'), 'no orphan protocol warning bar');
  assert.ok(html.includes('拉取模型'));
  assert.ok(html.includes('Model A'));
  // Anthropic-capable credential → the 1M toggle stays available.
  assert.ok(html.includes('cv-1m-toggle'));
});

test('1M toggle is hidden when neither the credential nor the model speaks Anthropic', () => {
  const html = renderToStaticMarkup(
    React.createElement(CredentialModelsEditor, {
      ...editorProps,
      enabledProtocols: ['openai-chat'] as const,
    }),
  );
  assert.ok(!html.includes('cv-1m-toggle'));
});

test('imported and manually added models inherit the credential protocols (empty list)', () => {
  const imported = mergeImportedModels([], [{ id: 'm1', name: 'Model 1' }]);
  assert.deepEqual(imported[0]!.protocols, []);
  assert.equal(imported[0]!.enabled, true);

  const manual = mergeManualModel(imported, 'm2');
  assert.deepEqual(manual[1]!.protocols, []);

  // Existing rows keep their stored protocols untouched.
  const existing = [{ id: 'm1', name: 'Model 1', protocols: ['anthropic' as const], defaultPerm: 'workspace-auto' as const, enabled: true }];
  assert.deepEqual(mergeImportedModels(existing, [{ id: 'm1', name: 'Model 1' }])[0]!.protocols, ['anthropic']);
  assert.equal(mergeManualModel(existing, 'm1').length, 1);
});

/* ---------- fetch: aggregated first, per-protocol fallback ---------- */

function jsonResponse(ok: boolean, body: unknown) {
  return {
    ok,
    status: ok ? 200 : 400,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

const fetchRows = [
  { protocol: 'anthropic' as const, enabled: true, custom: false, overrideUrl: '' },
  { protocol: 'openai-responses' as const, enabled: true, custom: false, overrideUrl: '' },
];

test('model fetch asks the backend to aggregate, then degrades to per-protocol merge', async () => {
  const calls: Array<Record<string, unknown>> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: string, init?: { body?: string }) => {
    const body = JSON.parse(init?.body ?? '{}') as Record<string, unknown>;
    calls.push(body);
    if (!body.protocol) return jsonResponse(false, { error: 'protocol is required' });
    return jsonResponse(true, {
      models:
        body.protocol === 'anthropic'
          ? [{ id: 'shared', name: 'Shared' }, { id: 'a-only', name: 'A Only' }]
          : [{ id: 'shared', name: 'Shared' }, { id: 'b-only', name: 'B Only' }],
    });
  }) as typeof fetch;
  try {
    const res = await runCredentialModelFetch({
      enabledProtocols: ['anthropic', 'openai-responses'],
      rows: fetchRows,
      sharedBaseUrl: 'https://api.example.com',
      apiKey: 'sk-test',
      credential: null,
      customHeaders: {},
      hasInvalidHeaders: false,
    });
    assert.ok(res.ok);
    assert.deepEqual(res.models.map((m) => m.id).sort(), ['a-only', 'b-only', 'shared']);
    assert.equal(calls[0]!.protocol, undefined, 'first request omits the protocol');
    assert.equal(calls.length, 3);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('model fetch with a single enabled protocol issues exactly one request', async () => {
  const calls: Array<Record<string, unknown>> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: string, init?: { body?: string }) => {
    const body = JSON.parse(init?.body ?? '{}') as Record<string, unknown>;
    calls.push(body);
    return jsonResponse(true, { models: [{ id: 'only', name: 'Only' }] });
  }) as typeof fetch;
  try {
    const res = await runCredentialModelFetch({
      enabledProtocols: ['anthropic'],
      rows: fetchRows,
      sharedBaseUrl: 'https://api.example.com',
      apiKey: 'sk-test',
      credential: null,
      customHeaders: {},
      hasInvalidHeaders: false,
    });
    assert.ok(res.ok);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.protocol, 'anthropic');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('model fetch reports the first error when every protocol fails', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => jsonResponse(false, { error: 'boom' })) as typeof fetch;
  try {
    const res = await runCredentialModelFetch({
      enabledProtocols: ['anthropic', 'openai-responses'],
      rows: fetchRows,
      sharedBaseUrl: 'https://api.example.com',
      apiKey: 'sk-test',
      credential: null,
      customHeaders: {},
      hasInvalidHeaders: false,
    });
    assert.equal(res.ok, false);
    assert.equal(res.ok === false && res.error, 'boom');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

/* ---------- 2/3. Commander route: default route only, compact select ---------- */

test('Commander route section exposes only the default route', () => {
  const html = renderToStaticMarkup(
    React.createElement(CommanderRouteSection, {
      harnesses: [],
      nodes: [],
      engines: [],
      onToast: () => {},
    }),
  );
  assert.ok(html.includes('Commander 默认路由'));
  assert.ok(!html.includes('备选路由'));
  assert.ok(!html.includes('已配置备选'));
  assert.ok(html.includes('sm-route-control'));
  // Vertical stack: the select is pinned to a single-line control, never a flex-basis box.
  assert.ok(html.includes('flex:0 0 auto'));
  assert.ok(html.includes('height:36px'));
});

/* ---------- 5. Switcher: no green check / ghost option for a retired route ---------- */

const switcherHarnesses = [
  {
    id: 'h-1',
    adapterId: 'claude-code',
    nodeId: 'node-1',
    name: 'Claude Code',
    enabled: true,
    availability: 'available' as const,
    credentialId: 'cred-1',
    credentialName: 'Cred 1',
    models: [
      { id: 'live-model', name: 'Live Model', enabled: true },
      { id: 'retired-model', name: 'Retired Model', enabled: false },
    ],
  },
];

const switcherProps = {
  harnesses: switcherHarnesses,
  nodes: [{ id: 'node-1', name: 'Node 1', kind: 'local' as const, enabled: true, status: 'online' as const }],
  engines: [{ id: 'claude-code', name: 'Claude Code' }],
  defaultHarnessId: null,
  defaultModelId: null,
  onSelect: () => {},
};

test('switcher never lists a retired route nor marks an unavailable current route with a check', () => {
  const items = buildSwitcherItems({
    ...switcherProps,
    currentHarnessId: 'h-1',
    currentModelId: 'retired-model',
    currentCredentialId: 'cred-1',
  });
  assert.deepEqual(items.map((item) => item.modelId), ['live-model']);
  assert.ok(items.every((item) => item.available));
  assert.ok(!items.some((item) => item.isCurrent), 'no ghost entry for the retired current route');

  const html = renderToStaticMarkup(
    React.createElement(CommanderEngineSwitcher, {
      ...switcherProps,
      currentHarnessId: 'h-1',
      currentModelId: 'retired-model',
      currentCredentialId: 'cred-1',
    }),
  );
  assert.ok(!html.includes('ces-check'), 'no green check for an unavailable current route');
  assert.ok(html.includes('is-unavailable'), 'trigger shows the muted unavailable state');
});

test('switcher keeps the check for an available current route', () => {
  const items = buildSwitcherItems({
    ...switcherProps,
    currentHarnessId: 'h-1',
    currentModelId: 'live-model',
    currentCredentialId: 'cred-1',
  });
  assert.equal(items.length, 1);
  assert.ok(items[0]!.isCurrent && items[0]!.available);

  const html = renderToStaticMarkup(
    React.createElement(CommanderEngineSwitcher, {
      ...switcherProps,
      currentHarnessId: 'h-1',
      currentModelId: 'live-model',
      currentCredentialId: 'cred-1',
    }),
  );
  assert.ok(!html.includes('is-unavailable'));
});

/* ---------- 4. Project models modal: self-sizing rows, 2-column grid for 4+ ---------- */

const projectHarnesses = [
  {
    id: 'h-1',
    adapterId: 'claude-code',
    nodeId: 'node-1',
    name: 'Claude Code',
    enabled: true,
    availability: 'available' as const,
    credentialId: 'cred-1',
    credentialName: 'Cred 1',
    models: ['m1', 'm2', 'm3', 'm4'].map((id) => ({ id, name: id.toUpperCase(), enabled: true })),
  },
];

test('project models modal uses the 2-column grid and self-sizing cards for 4+ models', () => {
  const html = renderToStaticMarkup(
    React.createElement(ProjectModelsModal, {
      projectId: 'p-1',
      harnesses: projectHarnesses,
      nodes: [{ id: 'node-1', name: 'Node 1', kind: 'local' as const, enabled: true, status: 'online' as const }],
      operatorPoolModelIds: new Set(['h-1::m1', 'h-1::m2', 'h-1::m3', 'h-1::m4']),
      onHarnessesChange: () => {},
      onClose: () => {},
    }),
  );
  assert.ok(html.includes('pmm-models is-grid'));
  assert.ok(html.includes('pmm-model"'), 'rows no longer inherit the fixed-height chip');
  assert.ok(!html.includes('chip clickable pmm-model'));
});

/* ---------- 6. Operator pool badge counts deduplicated model rows ---------- */

test('pool badge counts model rows, not underlying harness routes', () => {
  const route = (harnessId: string, enabled: boolean) => ({
    credentialId: 'cred-1',
    credentialName: 'Cred 1',
    credentialKind: 'api' as const,
    harnessId,
    adapterId: 'claude-code',
    nodeId: 'node-1',
    nodeName: 'Node 1',
    modelId: 'model-a',
    modelName: 'Model A',
    enabled,
    available: true,
    unavailableReason: null,
    updatedBy: null,
  });
  assert.equal(
    countAggregatedPoolModels([route('h-1', true), route('h-2', true), route('h-3', false)]),
    1,
  );
  assert.equal(countAggregatedPoolModels([]), 0);
});
