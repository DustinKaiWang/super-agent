import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { buildCredentialRouteOptions } from '../src/lib/operator-pool.ts';
import { mergeSubscriptionModels } from '../src/lib/credentials-api.ts';
import {
  buildStaleSavedRouteOption,
  CredentialRouteSelect,
} from '../src/components/settings/CredentialRoutePicker.tsx';

test('buildCredentialRouteOptions excludes models disabled in credential or subscription', () => {
  const harnesses = [
    {
      id: 'ag-1',
      adapterId: 'antigravity',
      nodeId: 'node-1',
      name: 'Antigravity · Node 1',
      enabled: true,
      availability: 'available',
      credentialId: 'cred-ag',
      credentialName: 'Antigravity Sub',
      credentialKind: 'subscription' as const,
      models: [
        { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', enabled: true },
        { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', enabled: true },
        { id: 'disabled-a', name: 'Disabled A', enabled: false },
        { id: 'disabled-b', name: 'Disabled B', enabled: false },
      ],
    },
  ];
  const nodes = [{ id: 'node-1', name: 'Node 1', enabled: true, status: 'online' }];
  const engines = [{ id: 'antigravity', name: 'Antigravity' }];

  const options = buildCredentialRouteOptions(harnesses, nodes, engines);
  assert.deepEqual(
    options.map((o) => o.modelId),
    ['gemini-2.5-pro', 'gemini-2.5-flash'],
  );
});

test('buildStaleSavedRouteOption returns a single unavailable fallback only for the saved route', () => {
  const harnesses = [
    {
      id: 'ag-1',
      adapterId: 'antigravity',
      nodeId: 'node-1',
      name: 'Antigravity · Node 1',
      enabled: true,
      availability: 'available',
      credentialId: 'cred-ag',
      credentialName: 'Antigravity Sub',
      credentialKind: 'subscription' as const,
      models: [
        { id: 'disabled-saved', name: 'Saved Disabled', enabled: false },
        { id: 'disabled-other', name: 'Other Disabled', enabled: false },
      ],
    },
  ];
  const nodes = [{ id: 'node-1', name: 'Node 1', kind: 'local' as const, enabled: true, status: 'online' as const, lastSeenAt: null, capabilities: [] }];
  const engines = [{ id: 'antigravity', name: 'Antigravity', description: '' }];

  const stale = buildStaleSavedRouteOption(
    { credentialId: 'cred-ag', harnessId: 'ag-1', modelId: 'disabled-saved' },
    harnesses,
    nodes,
    engines,
  );
  assert.ok(stale);
  assert.equal(stale.available, false);
  assert.equal(stale.modelId, 'disabled-saved');

  const html = renderToStaticMarkup(
    React.createElement(CredentialRouteSelect, {
      options: [],
      staleOption: stale,
      value: stale.key,
      onChange: () => {},
    }),
  );
  assert.ok(html.includes('<select'));
  assert.ok(html.includes('Saved Disabled'));
  assert.ok(!html.includes('Other Disabled'));
});

test('mergeSubscriptionModels preserves existing toggles and adds new models disabled', () => {
  const existing = [
    { id: 'm1', name: 'Model 1', protocols: [], defaultPerm: 'workspace-auto' as const, enabled: true },
    { id: 'm2', name: 'Model 2', protocols: [], defaultPerm: 'workspace-auto' as const, enabled: false },
  ];
  const fetched = [
    { id: 'm1', name: 'Model 1' },
    { id: 'm2', name: 'Model 2' },
    { id: 'm3', name: 'Model 3' },
  ];

  const merged = mergeSubscriptionModels(existing, fetched);
  assert.equal(merged.added, 1);
  assert.equal(merged.models.length, 3);
  assert.equal(merged.models[0]!.enabled, true);
  assert.equal(merged.models[1]!.enabled, false);
  assert.equal(merged.models[2]!.enabled, false);
});
