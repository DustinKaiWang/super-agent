import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { SuperAgentDb } from '../src/db.ts';
import {
  describeCredentialSourcesForSdkHarness,
  maskApiKey,
} from '../src/credentials/credential-store.ts';

function createDb(): SuperAgentDb {
  return new SuperAgentDb(':memory:');
}

describe('SDK harness credentialSources', () => {
  it('exposes live credential sources with strict protocol isolation', () => {
    const db = createDb();
    const store = db.getCredentialStore();
    const credential = store.createCredential({
      name: 'Anthropic Relay',
      apiKey: 'sk-ant-secret-1234',
      endpoints: [
        { protocol: 'anthropic', baseUrl: 'https://aigw.telecomjs.com/v1/', enabled: true },
      ],
      models: [{ id: 'claude-sonnet', name: 'Claude Sonnet', protocols: ['anthropic'] }],
    });

    const claude = db.createHarness({
      adapterId: 'claude-code',
      name: 'Claude Code',
      mode: 'sdk',
    });
    const codex = db.createHarness({
      adapterId: 'codex',
      name: 'Codex',
      mode: 'sdk',
    });
    const deepseek = db.createHarness({
      adapterId: 'deepseek',
      name: 'DeepSeek',
      mode: 'sdk',
    });

    const harnesses = db.listHarnesses();
    const claudeCfg = harnesses.find((h) => h.id === claude.id)!;
    const codexCfg = harnesses.find((h) => h.id === codex.id)!;
    const deepseekCfg = harnesses.find((h) => h.id === deepseek.id)!;

    assert.deepEqual(claudeCfg.credentialSources, [
      {
        credentialId: credential.id,
        credentialName: 'Anthropic Relay',
        protocol: 'anthropic',
        baseUrl: 'https://aigw.telecomjs.com',
        maskedKey: maskApiKey('sk-ant-secret-1234'),
      },
    ]);
    // Strict same-protocol isolation: an Anthropic-only credential must never
    // leak into codex (`openai-responses`) or deepseek (`openai-chat`).
    assert.deepEqual(codexCfg.credentialSources, []);
    assert.deepEqual(deepseekCfg.credentialSources, []);

    // Direct helper mirrors the exact same isolation.
    assert.equal(describeCredentialSourcesForSdkHarness(db.getRawDb(), 'claude-code').length, 1);
    assert.deepEqual(describeCredentialSourcesForSdkHarness(db.getRawDb(), 'codex'), []);
    assert.deepEqual(describeCredentialSourcesForSdkHarness(db.getRawDb(), 'deepseek'), []);
  });

  it('drops a credential from credentialSources after it is disabled', () => {
    const db = createDb();
    const store = db.getCredentialStore();
    const credential = store.createCredential({
      name: 'Anthropic Relay',
      apiKey: 'sk-ant-secret-1234',
      endpoints: [{ protocol: 'anthropic', baseUrl: 'https://host.example', enabled: true }],
      models: [{ id: 'claude-sonnet', name: 'Claude Sonnet', protocols: ['anthropic'] }],
    });
    const harness = db.createHarness({
      adapterId: 'claude-code',
      name: 'Claude Code',
      mode: 'sdk',
    });

    const before = db.listHarnesses().find((h) => h.id === harness.id)!;
    assert.equal(before.credentialSources?.length, 1);
    assert.equal(before.credentialSources?.[0].credentialId, credential.id);

    store.updateCredential(credential.id, { enabled: false });

    const after = db.listHarnesses().find((h) => h.id === harness.id)!;
    assert.deepEqual(after.credentialSources, []);
  });

  it('omits credentialSources for CLI harnesses', () => {
    const db = createDb();
    db.getCredentialStore().createCredential({
      name: 'Anthropic Relay',
      apiKey: 'sk-ant-secret-1234',
      endpoints: [{ protocol: 'anthropic', baseUrl: 'https://host.example', enabled: true }],
    });
    const harness = db.createHarness({
      adapterId: 'antigravity',
      name: 'Antigravity',
      mode: 'cli',
    });
    const cfg = db.listHarnesses().find((h) => h.id === harness.id)!;
    assert.equal(cfg.credentialSources, undefined);
  });
});

describe('harness legacy static config clearing', () => {
  it('clears legacy base_url and api_key with baseUrl: "" and clearApiKey: true', () => {
    const db = createDb();
    const harness = db.createHarness({
      adapterId: 'claude-code',
      name: 'Legacy Claude',
      mode: 'sdk',
      baseUrl: 'https://legacy.example.com',
      apiKey: 'sk-legacy-secret-0000',
    });

    const seeded = db.listHarnesses().find((h) => h.id === harness.id)!;
    assert.equal(seeded.baseUrl, 'https://legacy.example.com');
    assert.equal(seeded.hasApiKey, true);

    db.updateHarness(harness.id, { baseUrl: '', clearApiKey: true });

    const cleared = db.listHarnesses().find((h) => h.id === harness.id)!;
    assert.equal(cleared.baseUrl, '');
    assert.equal(cleared.hasApiKey, false);
    assert.equal(cleared.apiKeyMasked, '');

    const raw = db
      .getRawDb()
      .prepare('SELECT base_url, api_key FROM harnesses WHERE id = ?')
      .get(harness.id) as { base_url: string; api_key: string };
    assert.equal(raw.base_url, '');
    assert.equal(raw.api_key, '');
  });

  it('preserves legacy base_url and api_key when patch fields are omitted', () => {
    const db = createDb();
    const harness = db.createHarness({
      adapterId: 'claude-code',
      name: 'Legacy Claude',
      mode: 'sdk',
      baseUrl: 'https://legacy.example.com',
      apiKey: 'sk-legacy-secret-0000',
    });

    db.updateHarness(harness.id, { note: 'updated' });

    const cfg = db.listHarnesses().find((h) => h.id === harness.id)!;
    assert.equal(cfg.baseUrl, 'https://legacy.example.com');
    assert.equal(cfg.hasApiKey, true);
    assert.equal(cfg.note, 'updated');
  });
});
