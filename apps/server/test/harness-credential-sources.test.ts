import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { SuperAgentDb } from '../src/db.ts';
import type { ModelConfig } from '@super-agent/protocol';
import {
  deriveModelsForSdkHarness,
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

const LEGACY_SDK_MODEL: ModelConfig = {
  id: 'legacy-model',
  harnessId: 'legacy-harness',
  name: 'Legacy Model',
  requestModel: 'legacy-model',
  context1m: false,
  source: 'detected',
  enabled: true,
  defaultPerm: 'workspace-auto',
  note: '',
  baseUrl: '',
  hasApiKey: false,
  apiKeyMasked: '',
  customHeaders: '',
};

describe('deriveModelsForSdkHarness credential-center SSOT fallback', () => {
  it('returns legacy models untouched on a pure legacy install with zero credentials', () => {
    const db = createDb();
    const raw = db.getRawDb();
    assert.deepEqual(
      deriveModelsForSdkHarness(
        raw,
        { id: 'cc-legacy', adapterId: 'claude-code', mode: 'sdk', hasDirectLegacyApiKey: true },
        [LEGACY_SDK_MODEL],
      ),
      [LEGACY_SDK_MODEL],
    );
  });

  it('returns [] when a credential covers the adapter protocol but no model matches', () => {
    const db = createDb();
    // Enabled anthropic endpoint whose only declared model is disabled: the
    // protocol is covered, the derived list is legitimately empty, and the
    // anchor `[]` wins over the legacy models even with a direct legacy key.
    db.getCredentialStore().createCredential({
      name: 'Disabled Models Relay',
      apiKey: 'sk-ant-secret-9999',
      endpoints: [{ protocol: 'anthropic', baseUrl: 'https://empty.example.com', enabled: true }],
      models: [{ id: 'disabled-model', name: 'Disabled', protocols: ['anthropic'], enabled: false }],
    });
    assert.deepEqual(
      deriveModelsForSdkHarness(
        db.getRawDb(),
        { id: 'cc-no-models', adapterId: 'claude-code', mode: 'sdk', hasDirectLegacyApiKey: true },
        [LEGACY_SDK_MODEL],
      ),
      [],
    );
  });

  it('ignores keyless credentials: they contribute no models and never resurrect legacy', () => {
    const db = createDb();
    const raw = db.getRawDb();
    raw
      .prepare(
        `INSERT INTO credentials (id, name, api_key, endpoints_json, models_json, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
      )
      .run(
        'cred-keyless',
        'Keyless Relay',
        '   ',
        JSON.stringify([{ protocol: 'anthropic', baseUrl: 'https://keyless.example.com', enabled: true }]),
        JSON.stringify([{ id: 'ghost-model', name: 'Ghost', protocols: ['anthropic'] }]),
        '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:00.000Z',
      );
    assert.deepEqual(
      deriveModelsForSdkHarness(
        raw,
        { id: 'cc-keyless', adapterId: 'claude-code', mode: 'sdk', hasDirectLegacyApiKey: true },
        [LEGACY_SDK_MODEL],
      ),
      [],
    );
  });

  it('returns [] for adapters whose protocols are uncovered, legacy only with a direct key', () => {
    const db = createDb();
    const raw = db.getRawDb();
    db.getCredentialStore().createCredential({
      name: 'Anthropic Relay',
      apiKey: 'sk-ant-secret-1234',
      endpoints: [{ protocol: 'anthropic', baseUrl: 'https://anthropic.example.com', enabled: true }],
      models: [{ id: 'claude-sonnet', name: 'Claude Sonnet', protocols: ['anthropic'] }],
    });
    const noDirectKey = deriveModelsForSdkHarness(
      raw,
      { id: 'ds-no-key', adapterId: 'deepseek', mode: 'sdk' },
      [LEGACY_SDK_MODEL],
    );
    assert.deepEqual(noDirectKey, []);
    const directKey = deriveModelsForSdkHarness(
      raw,
      { id: 'ds-direct', adapterId: 'deepseek', mode: 'sdk', hasDirectLegacyApiKey: true },
      [LEGACY_SDK_MODEL],
    );
    assert.deepEqual(directKey, [LEGACY_SDK_MODEL]);
  });

  it('db wiring passes hasDirectLegacyApiKey from the harness row', () => {
    const db = createDb();
    db.getCredentialStore().createCredential({
      name: 'Anthropic Relay',
      apiKey: 'sk-ant-secret-1234',
      endpoints: [{ protocol: 'anthropic', baseUrl: 'https://anthropic.example.com', enabled: true }],
      models: [{ id: 'claude-sonnet', name: 'Claude Sonnet', protocols: ['anthropic'] }],
    });
    const legacy = db.createHarness({
      adapterId: 'deepseek',
      name: 'Legacy DeepSeek',
      mode: 'sdk',
      apiKey: 'sk-deepseek-direct-0001',
    });
    const fresh = db.createHarness({
      adapterId: 'deepseek',
      name: 'Fresh DeepSeek',
      mode: 'sdk',
    });
    db.getRawDb()
      .prepare(
        `INSERT INTO models (harness_id, id, name, source, enabled, default_perm, note)
         VALUES (?, ?, ?, 'detected', 1, 'workspace-auto', '')`,
      )
      .run(legacy.id, 'legacy-model', 'Legacy Model');
    db.getRawDb()
      .prepare(
        `INSERT INTO models (harness_id, id, name, source, enabled, default_perm, note)
         VALUES (?, ?, ?, 'detected', 1, 'workspace-auto', '')`,
      )
      .run(fresh.id, 'legacy-model', 'Legacy Model');
    const legacyCfg = db.listHarnesses().find((h) => h.id === legacy.id)!;
    const freshCfg = db.listHarnesses().find((h) => h.id === fresh.id)!;
    assert.deepEqual(legacyCfg.models.map((m) => m.id), ['legacy-model']);
    assert.deepEqual(freshCfg.models, []);
  });
});
