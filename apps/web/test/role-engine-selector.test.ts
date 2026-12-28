import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import {
  filterCompatibleCredentials,
  getEngineSupportedModes,
  getSdkSelectableModels,
  hydrateRoleSelection,
  type RoleCredentialLike,
  type RoleEngineLike,
  type RoleHarnessLike,
  type RoleNodeLike,
} from '../src/components/role-engine-selector-helpers.ts';

/* ============================================================
   RoleEngineSelector pure helpers — normal + boundary cases.
   Only the framework-free helper module is imported, so this
   runs under plain `node --import tsx --test`.
   ============================================================ */

const claude: RoleEngineLike = {
  id: 'claude-code',
  name: 'Claude Code',
  defaultMode: 'sdk',
  cliBinaryHint: 'claude',
};
const pi: RoleEngineLike = {
  id: 'pi',
  name: 'Pi',
  defaultMode: 'sdk',
  supportedModes: ['sdk'],
  cliBinaryHint: '',
};
const codex: RoleEngineLike = {
  id: 'codex',
  name: 'Codex',
  defaultMode: 'cli',
  cliBinaryHint: 'codex',
};

const nodes: RoleNodeLike[] = [
  { id: 'node-local', name: '本地', kind: 'local', status: 'online', enabled: true },
  { id: 'node-remote', name: '远端', kind: 'remote', status: 'online', enabled: true },
  { id: 'node-offline', name: '离线机', kind: 'remote', status: 'offline', enabled: true },
  { id: 'node-disabled', name: '停用机', kind: 'local', status: 'online', enabled: false },
];

const anthropicCred: RoleCredentialLike = {
  id: 'cred-anthropic',
  name: 'Anthropic 官方',
  enabled: true,
  endpoints: [{ protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', enabled: true }],
  models: [
    { id: 'claude-sonnet-4', name: 'Sonnet 4', protocols: ['anthropic'], enabled: true },
    { id: 'claude-opus-4', name: 'Opus 4', protocols: ['anthropic'], enabled: true },
    { id: 'claude-off', name: '停用模型', protocols: ['anthropic'], enabled: false },
  ],
};

const openaiCred: RoleCredentialLike = {
  id: 'cred-openai',
  name: 'OpenAI 代理',
  enabled: true,
  endpoints: [
    { protocol: 'openai-responses', baseUrl: 'https://relay.example.com/v1', enabled: true },
    { protocol: 'anthropic', baseUrl: 'https://relay.example.com', enabled: true },
  ],
  models: [
    { id: 'gpt-5', name: 'GPT-5', protocols: ['openai-responses'], enabled: true },
    { id: 'claude-sonnet-4', name: 'Sonnet 4 (relay)', protocols: ['anthropic'], enabled: true },
  ],
};

const truncatedCred: RoleCredentialLike = {
  id: 'cred-disabled',
  name: '停用凭据',
  enabled: false,
  endpoints: [{ protocol: 'anthropic', baseUrl: 'https://x.example.com', enabled: true }],
  models: [{ id: 'claude-sonnet-4', protocols: ['anthropic'], enabled: true }],
};

const noBaseUrlCred: RoleCredentialLike = {
  id: 'cred-nourl',
  name: '缺 Base URL',
  enabled: true,
  endpoints: [{ protocol: 'anthropic', baseUrl: '   ', enabled: true }],
  models: [{ id: 'claude-sonnet-4', protocols: ['anthropic'], enabled: true }],
};

const endpointDisabledCred: RoleCredentialLike = {
  id: 'cred-epoff',
  name: '端点停用',
  enabled: true,
  endpoints: [{ protocol: 'anthropic', baseUrl: 'https://y.example.com', enabled: false }],
  models: [{ id: 'claude-sonnet-4', protocols: ['anthropic'], enabled: true }],
};

const credentials: RoleCredentialLike[] = [
  anthropicCred,
  openaiCred,
  truncatedCred,
  noBaseUrlCred,
  endpointDisabledCred,
];

describe('getEngineSupportedModes', () => {
  it('defaults to sdk + cli when no restriction and a CLI hint exists', () => {
    assert.deepEqual(getEngineSupportedModes(claude), ['sdk', 'cli']);
  });

  it('defaults to sdk only when the CLI hint is empty or whitespace', () => {
    assert.deepEqual(getEngineSupportedModes({ id: 'x', cliBinaryHint: '' }), ['sdk']);
    assert.deepEqual(getEngineSupportedModes({ id: 'x', cliBinaryHint: '   ' }), ['sdk']);
    assert.deepEqual(getEngineSupportedModes({ id: 'x' }), ['sdk']);
  });

  it('honors an explicit supportedModes list and ignores the CLI hint', () => {
    assert.deepEqual(getEngineSupportedModes(pi), ['sdk']);
    assert.deepEqual(getEngineSupportedModes({ id: 'y', supportedModes: ['cli'] }), ['cli']);
  });

  it('returns canonical order regardless of the declared order', () => {
    assert.deepEqual(getEngineSupportedModes({ id: 'z', supportedModes: ['cli', 'sdk'] }), [
      'sdk',
      'cli',
    ]);
  });

  it('an explicit empty supportedModes means no mode at all', () => {
    assert.deepEqual(getEngineSupportedModes({ id: 'z', supportedModes: [] }), []);
  });

  it('returns [] for a missing engine', () => {
    assert.deepEqual(getEngineSupportedModes(null), []);
    assert.deepEqual(getEngineSupportedModes(undefined), []);
  });
});

describe('filterCompatibleCredentials', () => {
  it('keeps credentials with an enabled endpoint carrying a Base URL in a matching protocol', () => {
    const ids = filterCompatibleCredentials('claude-code', credentials).map((c) => c.id);
    assert.deepEqual(ids, ['cred-anthropic', 'cred-openai']);
  });

  it('matches multi-protocol credentials by any usable protocol', () => {
    const ids = filterCompatibleCredentials('codex', credentials).map((c) => c.id);
    assert.deepEqual(ids, ['cred-openai']);
  });

  it('matches pi against every credential protocol it speaks (anthropic / chat / responses)', () => {
    const chatCred: RoleCredentialLike = {
      id: 'cred-chat',
      name: 'Chat 中转',
      enabled: true,
      endpoints: [{ protocol: 'openai-chat', baseUrl: 'https://chat.example.com/v1', enabled: true }],
      models: [{ id: 'gpt-chat', protocols: ['openai-chat'], enabled: true }],
    };
    const list = [...credentials, chatCred];
    const ids = filterCompatibleCredentials('pi', list).map((c) => c.id);
    assert.deepEqual(ids, ['cred-anthropic', 'cred-openai', 'cred-chat']);
  });

  it('drops disabled credentials, empty Base URLs and disabled endpoints', () => {
    const ids = filterCompatibleCredentials('claude-code', credentials).map((c) => c.id);
    for (const dropped of ['cred-disabled', 'cred-nourl', 'cred-epoff']) {
      assert.equal(ids.includes(dropped), false, `${dropped} must not be compatible`);
    }
  });

  it('returns [] for unknown adapters and blank adapter ids', () => {
    assert.deepEqual(filterCompatibleCredentials('no-such-engine', credentials), []);
    assert.deepEqual(filterCompatibleCredentials('', credentials), []);
    assert.deepEqual(filterCompatibleCredentials('  ', credentials), []);
  });

  it('tolerates empty, null and undefined credential lists', () => {
    assert.deepEqual(filterCompatibleCredentials('claude-code', []), []);
    assert.deepEqual(filterCompatibleCredentials('claude-code', null), []);
    assert.deepEqual(filterCompatibleCredentials('claude-code', undefined), []);
  });

  it('treats a credential with a missing endpoints array as incompatible', () => {
    const bare: RoleCredentialLike = { id: 'bare', enabled: true };
    assert.deepEqual(filterCompatibleCredentials('claude-code', [bare]), []);
  });

  it('preserves the incoming credential order', () => {
    const ids = filterCompatibleCredentials('claude-code', [openaiCred, anthropicCred]).map(
      (c) => c.id,
    );
    assert.deepEqual(ids, ['cred-openai', 'cred-anthropic']);
  });
});

describe('getSdkSelectableModels', () => {
  it('lists every enabled model matching a usable protocol, first credential wins on id clashes', () => {
    const models = getSdkSelectableModels('claude-code', credentials);
    assert.deepEqual(
      models.map((m) => m.id),
      ['claude-sonnet-4', 'claude-opus-4'],
    );
    assert.equal(models[0].credentialId, 'cred-anthropic');
    assert.equal(models[0].name, 'Sonnet 4');
    assert.deepEqual(models[0].protocols, ['anthropic']);
  });

  it('filters down to one pinned credential', () => {
    const models = getSdkSelectableModels('claude-code', credentials, {
      credentialId: 'cred-openai',
    });
    assert.deepEqual(
      models.map((m) => m.id),
      ['claude-sonnet-4'],
    );
    assert.equal(models[0].credentialId, 'cred-openai');
    assert.equal(models[0].name, 'Sonnet 4 (relay)');
  });

  it('lists pi models from Anthropic, OpenAI Chat and Responses credentials', () => {
    const chatCred: RoleCredentialLike = {
      id: 'cred-chat',
      name: 'Chat 中转',
      enabled: true,
      endpoints: [{ protocol: 'openai-chat', baseUrl: 'https://chat.example.com/v1', enabled: true }],
      models: [{ id: 'gpt-chat', protocols: ['openai-chat'], enabled: true }],
    };
    const models = getSdkSelectableModels('pi', [...credentials, chatCred]);
    assert.deepEqual(
      models.map((m) => m.id),
      ['claude-sonnet-4', 'claude-opus-4', 'gpt-5', 'gpt-chat'],
    );
  });

  it('keeps only protocol-matching models of a multi-protocol credential', () => {
    const models = getSdkSelectableModels('codex', credentials);
    assert.deepEqual(
      models.map((m) => m.id),
      ['gpt-5'],
    );
  });

  it('skips disabled models, disabled credentials and models with no usable protocol', () => {
    const ids = getSdkSelectableModels('claude-code', credentials).map((m) => m.id);
    assert.equal(ids.includes('claude-off'), false);
    assert.equal(ids.includes('gpt-5'), false);
  });

  it('falls back to the model id when the credential carries no name', () => {
    const models = getSdkSelectableModels('codex', [
      {
        id: 'c1',
        endpoints: [{ protocol: 'openai-responses', baseUrl: 'https://a.example.com', enabled: true }],
        models: [{ id: 'gpt-5', protocols: ['openai-responses'], enabled: true }],
      },
    ]);
    assert.equal(models.length, 1);
    assert.equal(models[0].name, 'gpt-5');
    assert.equal(models[0].credentialName, 'c1');
  });

  it('drops models with an empty id', () => {
    const models = getSdkSelectableModels('claude-code', [
      {
        id: 'c1',
        endpoints: [{ protocol: 'anthropic', baseUrl: 'https://a.example.com', enabled: true }],
        models: [
          { id: '  ', protocols: ['anthropic'], enabled: true },
          { id: 'ok', protocols: ['anthropic'], enabled: true },
        ],
      },
    ]);
    assert.deepEqual(
      models.map((m) => m.id),
      ['ok'],
    );
  });

  it('returns [] for unknown adapters, empty credential lists and unknown pins', () => {
    assert.deepEqual(getSdkSelectableModels('nope', credentials), []);
    assert.deepEqual(getSdkSelectableModels('claude-code', []), []);
    assert.deepEqual(getSdkSelectableModels('claude-code', null), []);
    assert.deepEqual(
      getSdkSelectableModels('claude-code', credentials, { credentialId: 'missing' }),
      [],
    );
  });

  it('treats a blank pin as "no pin" and returns the full list', () => {
    const models = getSdkSelectableModels('claude-code', credentials, { credentialId: '  ' });
    assert.equal(models.length, 2);
  });
});

describe('hydrateRoleSelection', () => {
  const base = { engines: [claude, pi, codex], nodes, credentials };

  it('resolves an empty selection to the first engine, its default mode and a default node', () => {
    const out = hydrateRoleSelection({ selection: null, ...base });
    assert.equal(out.adapterId, 'claude-code');
    assert.equal(out.mode, 'sdk');
    assert.equal(out.nodeId, 'node-local');
    assert.equal(out.credentialId, null);
    assert.equal(out.modelId, 'claude-sonnet-4');
    assert.equal(out.cliPath, '');
    assert.deepEqual(out.modeOptions, ['sdk', 'cli']);
    assert.equal(out.compatibleCredentials.length, 2);
    assert.equal(out.repaired, true);
  });

  it('is idempotent: re-hydrating its own output reports repaired === false', () => {
    const first = hydrateRoleSelection({ selection: null, ...base });
    const second = hydrateRoleSelection({ selection: first, ...base });
    assert.equal(second.repaired, false);
    assert.equal(second.adapterId, first.adapterId);
    assert.equal(second.mode, first.mode);
    assert.equal(second.nodeId, first.nodeId);
    assert.equal(second.credentialId, first.credentialId);
    assert.equal(second.modelId, first.modelId);
    assert.equal(second.cliPath, first.cliPath);
  });

  it('keeps a fully valid selection untouched', () => {
    const out = hydrateRoleSelection({
      selection: {
        adapterId: 'claude-code',
        mode: 'sdk',
        nodeId: 'node-remote',
        credentialId: 'cred-openai',
        modelId: 'claude-sonnet-4',
        cliPath: '',
      },
      ...base,
    });
    assert.equal(out.repaired, false);
    assert.equal(out.nodeId, 'node-remote');
    assert.equal(out.credentialId, 'cred-openai');
    assert.equal(out.modelId, 'claude-sonnet-4');
  });

  it('repairs an unknown adapter to the first engine', () => {
    const out = hydrateRoleSelection({
      selection: { adapterId: 'ghost' },
      ...base,
    });
    assert.equal(out.adapterId, 'claude-code');
    assert.equal(out.repaired, true);
  });

  it('downgrades an unsupported mode to the engine default', () => {
    const out = hydrateRoleSelection({
      selection: { adapterId: 'pi', mode: 'cli' },
      ...base,
    });
    assert.equal(out.mode, 'sdk');
    assert.equal(out.repaired, true);
  });

  it('falls back to the first supported mode when the defaultMode is unsupported', () => {
    const out = hydrateRoleSelection({
      selection: { adapterId: 'odd', mode: 'sdk' },
      engines: [{ id: 'odd', name: 'Odd', defaultMode: 'sdk', supportedModes: ['cli'] }],
      nodes,
      credentials: [],
    });
    assert.equal(out.mode, 'cli');
    assert.equal(out.repaired, true);
  });

  it('replaces a disabled node; picks an online local node first', () => {
    const disabled = hydrateRoleSelection({
      selection: { adapterId: 'claude-code', mode: 'sdk', nodeId: 'node-disabled' },
      ...base,
    });
    assert.equal(disabled.nodeId, 'node-local');

    const offlineOnly = hydrateRoleSelection({
      selection: { adapterId: 'claude-code', mode: 'sdk', nodeId: 'node-offline' },
      engines: [claude],
      nodes: [
        { id: 'n-off', kind: 'remote', status: 'offline', enabled: true },
        { id: 'n-on', kind: 'remote', status: 'online', enabled: true },
      ],
      credentials: [],
    });
    assert.equal(offlineOnly.nodeId, 'n-on');
  });

  it('keeps an offline-but-enabled node when it is explicitly selected', () => {
    const out = hydrateRoleSelection({
      selection: { adapterId: 'claude-code', mode: 'cli', nodeId: 'node-offline' },
      ...base,
    });
    assert.equal(out.nodeId, 'node-offline');
  });

  it('adopts the harness-bound node when the request carries none', () => {
    const harnesses: RoleHarnessLike[] = [
      { id: 'h1', adapterId: 'claude-code', mode: 'sdk', nodeId: 'node-remote' },
    ];
    const out = hydrateRoleSelection({
      selection: { adapterId: 'claude-code', mode: 'sdk', nodeId: '' },
      ...base,
      harnesses,
    });
    assert.equal(out.nodeId, 'node-remote');
  });

  it('ignores a harness bound to a disabled node', () => {
    const harnesses: RoleHarnessLike[] = [
      { id: 'h1', adapterId: 'claude-code', mode: 'sdk', nodeId: 'node-disabled' },
    ];
    const out = hydrateRoleSelection({
      selection: { adapterId: 'claude-code', mode: 'sdk', nodeId: '' },
      ...base,
      harnesses,
    });
    assert.equal(out.nodeId, 'node-local');
  });

  it('drops an incompatible credential pin back to auto', () => {
    const out = hydrateRoleSelection({
      selection: {
        adapterId: 'claude-code',
        mode: 'sdk',
        nodeId: 'node-local',
        credentialId: 'cred-disabled',
        modelId: 'claude-sonnet-4',
      },
      ...base,
    });
    assert.equal(out.credentialId, null);
    assert.equal(out.repaired, true);
  });

  it('replaces an unselectable model with the first selectable one', () => {
    const out = hydrateRoleSelection({
      selection: {
        adapterId: 'claude-code',
        mode: 'sdk',
        nodeId: 'node-local',
        credentialId: 'cred-anthropic',
        modelId: 'gpt-5',
      },
      ...base,
    });
    assert.equal(out.modelId, 'claude-sonnet-4');
    assert.equal(out.repaired, true);
  });

  it('returns an empty model id when the credential backs no enabled model', () => {
    const out = hydrateRoleSelection({
      selection: { adapterId: 'claude-code', mode: 'sdk', nodeId: 'node-local' },
      engines: [claude],
      nodes,
      credentials: [
        {
          id: 'c-empty',
          enabled: true,
          endpoints: [{ protocol: 'anthropic', baseUrl: 'https://a.example.com', enabled: true }],
          models: [],
        },
      ],
    });
    assert.equal(out.modelId, '');
    assert.deepEqual(out.models, []);
  });

  it('reports zero compatible credentials for an engine with no protocol mapping', () => {
    const out = hydrateRoleSelection({
      selection: { adapterId: 'mystery', mode: 'sdk' },
      engines: [...base.engines, { id: 'mystery', name: 'Mystery', defaultMode: 'sdk' }],
      nodes,
      credentials,
    });
    assert.deepEqual(out.compatibleCredentials, []);
    assert.deepEqual(out.models, []);
    assert.equal(out.modelId, '');
    assert.equal(out.credentialId, null);
  });

  it('clears credential, model list and cliPath when the resolved mode is sdk', () => {
    const out = hydrateRoleSelection({
      selection: {
        adapterId: 'claude-code',
        mode: 'sdk',
        nodeId: 'node-local',
        credentialId: 'cred-anthropic',
        modelId: 'claude-opus-4',
        cliPath: '/usr/local/bin/claude',
      },
      ...base,
    });
    assert.equal(out.cliPath, '');
    assert.deepEqual(out.models.map((m) => m.id), ['claude-sonnet-4', 'claude-opus-4']);
  });

  it('inherits cliPath from the harness row in cli mode when the request has none', () => {
    const harnesses: RoleHarnessLike[] = [
      {
        id: 'h-cli',
        adapterId: 'claude-code',
        mode: 'cli',
        nodeId: 'node-local',
        cliPath: '/opt/claude/bin/claude',
      },
    ];
    const out = hydrateRoleSelection({
      selection: { adapterId: 'claude-code', mode: 'cli', nodeId: 'node-local' },
      ...base,
      harnesses,
    });
    assert.equal(out.cliPath, '/opt/claude/bin/claude');
    assert.equal(out.repaired, true);
  });

  it('keeps an explicit cliPath and returns no sdk models in cli mode', () => {
    const out = hydrateRoleSelection({
      selection: {
        adapterId: 'claude-code',
        mode: 'cli',
        nodeId: 'node-local',
        cliPath: '/custom/claude',
        modelId: 'claude-sonnet-4',
      },
      ...base,
    });
    assert.equal(out.cliPath, '/custom/claude');
    assert.equal(out.modelId, 'claude-sonnet-4');
    assert.deepEqual(out.models, []);
    assert.equal(out.credentialId, null);
  });

  it('keeps cliPath inherited from the harness when a different cliPath was requested', () => {
    const harnesses: RoleHarnessLike[] = [
      {
        id: 'h-cli',
        adapterId: 'codex',
        mode: 'cli',
        nodeId: 'node-local',
        cliPath: '/opt/codex',
      },
    ];
    const out = hydrateRoleSelection({
      selection: { adapterId: 'codex', mode: 'cli', nodeId: 'node-local' },
      ...base,
      harnesses,
    });
    assert.equal(out.cliPath, '/opt/codex');
  });

  it('handles an empty engine catalog without throwing', () => {
    const out = hydrateRoleSelection({
      selection: { adapterId: 'claude-code', mode: 'sdk' },
      engines: [],
      nodes: [],
      credentials: [],
    });
    assert.equal(out.adapterId, '');
    assert.equal(out.engine, null);
    assert.equal(out.nodeId, '');
    assert.equal(out.mode, 'sdk');
    assert.equal(out.credentialId, null);
    assert.equal(out.modelId, '');
    assert.equal(out.cliPath, '');
  });

  it('returns the resolved engine object and its supported modes', () => {
    const out = hydrateRoleSelection({
      selection: { adapterId: 'pi' },
      ...base,
    });
    assert.equal(out.engine?.id, 'pi');
    assert.deepEqual(out.modeOptions, ['sdk']);
  });

  it('normalizes whitespace around adapter, node and credential ids', () => {
    const out = hydrateRoleSelection({
      selection: {
        adapterId: '  claude-code  ',
        mode: 'sdk',
        nodeId: '  node-remote  ',
        credentialId: '  cred-anthropic  ',
        modelId: '  claude-opus-4  ',
      },
      ...base,
    });
    assert.equal(out.adapterId, 'claude-code');
    assert.equal(out.nodeId, 'node-remote');
    assert.equal(out.credentialId, 'cred-anthropic');
    assert.equal(out.modelId, 'claude-opus-4');
  });
});
