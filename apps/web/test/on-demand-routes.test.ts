import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { buildCredentialRouteOptions } from '../src/lib/operator-pool.ts';
import { hydrateRoleSelection } from '../src/components/role-engine-selector-helpers.ts';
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

test('buildCredentialRouteOptions filters remote nodes only when localOnly is true', () => {
  const harnesses = [
    {
      id: 'h-local',
      adapterId: 'claude-code',
      nodeId: 'local-1',
      name: 'Claude Local',
      enabled: true,
      availability: 'available',
      credentialId: 'cred-1',
      credentialName: 'Main Cred',
      credentialKind: 'api' as const,
      models: [{ id: 'm-local', name: 'Model Local', enabled: true }],
    },
    {
      id: 'h-remote',
      adapterId: 'claude-code',
      nodeId: 'remote-1',
      name: 'Claude Remote',
      enabled: true,
      availability: 'available',
      credentialId: 'cred-1',
      credentialName: 'Main Cred',
      credentialKind: 'api' as const,
      models: [{ id: 'm-remote', name: 'Model Remote', enabled: true }],
    },
    {
      id: 'h-unknown',
      adapterId: 'claude-code',
      nodeId: 'missing-node',
      name: 'Claude Unknown Node',
      enabled: true,
      availability: 'available',
      credentialId: 'cred-1',
      credentialName: 'Main Cred',
      credentialKind: 'api' as const,
      models: [{ id: 'm-unknown', name: 'Model Unknown', enabled: true }],
    },
  ];
  const nodes = [
    { id: 'local-1', name: 'Local Host', kind: 'local' as const, enabled: true, status: 'online' as const, lastSeenAt: null, capabilities: [] },
    { id: 'remote-1', name: 'Remote Box', kind: 'remote' as const, enabled: true, status: 'online' as const, lastSeenAt: null, capabilities: [] },
  ];
  const engines = [{ id: 'claude-code', name: 'Claude Code', description: '' }];

  // Default (Operator): keeps remote + local routes.
  const operatorOptions = buildCredentialRouteOptions(harnesses, nodes, engines);
  assert.deepEqual(
    operatorOptions.map((o) => o.modelId),
    ['m-local', 'm-remote', 'm-unknown'],
  );

  // localOnly (Commander / Pelican): strictly excludes remote & non-local node routes.
  const localOptions = buildCredentialRouteOptions(harnesses, nodes, engines, { localOnly: true });
  assert.deepEqual(
    localOptions.map((o) => o.modelId),
    ['m-local'],
  );

  // Stale saved remote route gets a clear remote-node reason without crashing.
  const staleRemote = buildStaleSavedRouteOption(
    { credentialId: 'cred-1', harnessId: 'h-remote', modelId: 'm-remote' },
    harnesses,
    nodes,
    engines,
    { localOnly: true },
  );
  assert.ok(staleRemote);
  assert.equal(staleRemote.available, false);
  assert.equal(staleRemote.unavailableReason, 'Remote nodes not supported yet');
});

test('hydrateRoleSelection enforces localOnly when requested', () => {
  const engines = [{ id: 'codex', name: 'Codex', defaultMode: 'cli' as const, supportedModes: ['cli' as const] }];
  const nodes = [
    { id: 'local-1', name: 'Local', kind: 'local' as const, status: 'online' as const, enabled: true },
    { id: 'remote-1', name: 'Remote', kind: 'remote' as const, status: 'online' as const, enabled: true },
  ];

  // Operator / default keeps remote selection.
  const allowRemote = hydrateRoleSelection({
    selection: { adapterId: 'codex', mode: 'cli', nodeId: 'remote-1', modelId: 'gpt-5-codex' },
    engines,
    nodes,
    credentials: [],
  });
  assert.equal(allowRemote.nodeId, 'remote-1');
  assert.equal(allowRemote.repaired, false);

  // Commander / Pelican localOnly repairs remote selection to local node.
  const localOnly = hydrateRoleSelection({
    selection: { adapterId: 'codex', mode: 'cli', nodeId: 'remote-1', modelId: 'gpt-5-codex' },
    engines,
    nodes,
    credentials: [],
    localOnly: true,
  });
  assert.equal(localOnly.nodeId, 'local-1');
  assert.equal(localOnly.repaired, true);
});
