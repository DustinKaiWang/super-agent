import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import type { CredentialProtocol } from '@super-agent/protocol';
import {
  alignModelsToEnabledProtocols,
  countCustomEndpointOverrides,
  filterCompatibleEnabledAdapters,
  findModelsWithoutEnabledProtocol,
  formatProbeSummary,
  inferCredentialEndpoints,
  isCredentialHttpUrl,
  normalizeCredentialBaseUrl,
  resolveCompatibleAdaptersForProtocols,
  syncOrphanedModelsToProtocol,
  type ModelProtocolLike,
} from '../src/lib/credential-endpoints.ts';

describe('normalizeCredentialBaseUrl', () => {
  it('strips trailing slashes and /v1 for Anthropic while keeping subpaths', () => {
    for (const input of [
      'https://aigw.telecomjs.com',
      'https://aigw.telecomjs.com/',
      'https://aigw.telecomjs.com/v1',
      'https://aigw.telecomjs.com/v1/',
      'https://aigw.telecomjs.com/v1/v1/',
    ]) {
      assert.equal(normalizeCredentialBaseUrl('anthropic', input), 'https://aigw.telecomjs.com');
    }
    assert.equal(
      normalizeCredentialBaseUrl('anthropic', 'https://host/api/anthropic/'),
      'https://host/api/anthropic',
    );
    assert.equal(
      normalizeCredentialBaseUrl('anthropic', 'https://host/api/anthropic/v1'),
      'https://host/api/anthropic',
    );
  });

  it('appends /v1 to bare OpenAI URLs and dedupes repeated /v1', () => {
    for (const protocol of ['openai-responses', 'openai-chat'] as const) {
      assert.equal(
        normalizeCredentialBaseUrl(protocol, 'https://aigw.telecomjs.com'),
        'https://aigw.telecomjs.com/v1',
      );
      assert.equal(
        normalizeCredentialBaseUrl(protocol, 'https://aigw.telecomjs.com/'),
        'https://aigw.telecomjs.com/v1',
      );
      assert.equal(
        normalizeCredentialBaseUrl(protocol, 'https://aigw.telecomjs.com/v1/'),
        'https://aigw.telecomjs.com/v1',
      );
      assert.equal(
        normalizeCredentialBaseUrl(protocol, 'https://aigw.telecomjs.com/v1/v1'),
        'https://aigw.telecomjs.com/v1',
      );
    }
  });

  it('preserves explicit non-root paths for OpenAI protocols', () => {
    for (const protocol of ['openai-responses', 'openai-chat'] as const) {
      assert.equal(
        normalizeCredentialBaseUrl(protocol, 'https://open.bigmodel.cn/api/paas/v4/'),
        'https://open.bigmodel.cn/api/paas/v4',
      );
      assert.equal(
        normalizeCredentialBaseUrl(protocol, 'https://dashscope.aliyuncs.com/compatible-mode/v1'),
        'https://dashscope.aliyuncs.com/compatible-mode/v1',
      );
      assert.equal(
        normalizeCredentialBaseUrl(protocol, 'https://host/v1beta/openai/'),
        'https://host/v1beta/openai',
      );
    }
  });

  it('rejects non-http(s) schemes and malformed URLs', () => {
    for (const bad of ['', '   ', 'ftp://example.com', 'file:///etc/passwd', 'javascript:alert(1)', 'not-a-url']) {
      assert.equal(isCredentialHttpUrl(bad), false);
      assert.equal(normalizeCredentialBaseUrl('anthropic', bad), '');
      assert.equal(normalizeCredentialBaseUrl('openai-chat', bad), '');
    }
    assert.equal(isCredentialHttpUrl('http://localhost:8080'), true);
    assert.equal(isCredentialHttpUrl('https://api.example.com/v1'), true);
  });
});

describe('inferCredentialEndpoints', () => {
  it('fills a shared base when every enabled endpoint derives from it', () => {
    const inferred = inferCredentialEndpoints([
      { protocol: 'anthropic', baseUrl: 'https://host', enabled: true },
      { protocol: 'openai-responses', baseUrl: 'https://host/v1', enabled: true },
      { protocol: 'openai-chat', baseUrl: 'https://host/v1', enabled: true },
    ]);
    assert.equal(inferred.baseUrl, 'https://host');
    assert.deepEqual(inferred.overrides, {});
  });

  it('normalizes an all-/v1 credential back to the bare shared base', () => {
    const inferred = inferCredentialEndpoints([
      { protocol: 'anthropic', baseUrl: 'https://host/v1', enabled: true },
      { protocol: 'openai-responses', baseUrl: 'https://host/v1/', enabled: true },
    ]);
    assert.equal(inferred.baseUrl, 'https://host');
    assert.deepEqual(inferred.overrides, {});
  });

  it('prefers the bare origin for a single OpenAI endpoint', () => {
    const inferred = inferCredentialEndpoints([
      { protocol: 'openai-chat', baseUrl: 'https://host/v1', enabled: true },
    ]);
    assert.equal(inferred.baseUrl, 'https://host');
    assert.deepEqual(inferred.overrides, {});
  });

  it('keeps custom paths as overrides instead of dropping them', () => {
    const inferred = inferCredentialEndpoints([
      { protocol: 'anthropic', baseUrl: 'https://host/api/anthropic', enabled: true },
      { protocol: 'openai-chat', baseUrl: 'https://host/api/paas/v4', enabled: true },
    ]);
    assert.equal(inferred.baseUrl, 'https://host');
    assert.equal(inferred.overrides.anthropic, 'https://host/api/anthropic');
    assert.equal(inferred.overrides['openai-chat'], 'https://host/api/paas/v4');
  });

  it('marks only the mismatched protocol when others derive from the shared base', () => {
    const inferred = inferCredentialEndpoints([
      { protocol: 'anthropic', baseUrl: 'https://host/api/anthropic', enabled: true },
      { protocol: 'openai-responses', baseUrl: 'https://host/v1', enabled: true },
    ]);
    assert.equal(inferred.baseUrl, 'https://host');
    assert.equal(inferred.overrides.anthropic, 'https://host/api/anthropic');
    assert.equal(inferred.overrides['openai-responses'], undefined);
  });

  it('handles different domains and preserves disabled endpoint overrides', () => {
    const different = inferCredentialEndpoints([
      { protocol: 'anthropic', baseUrl: 'https://a.example.com', enabled: true },
      { protocol: 'openai-chat', baseUrl: 'https://b.example.com/v1', enabled: true },
    ]);
    assert.equal(different.baseUrl, 'https://a.example.com');
    assert.equal(different.overrides['openai-chat'], 'https://b.example.com/v1');

    const disabled = inferCredentialEndpoints([
      { protocol: 'anthropic', baseUrl: 'https://host', enabled: true },
      { protocol: 'openai-chat', baseUrl: 'https://other.example.com/v1', enabled: false },
    ]);
    assert.equal(disabled.baseUrl, 'https://host');
    assert.equal(disabled.overrides['openai-chat'], 'https://other.example.com/v1');
  });

  it('returns empty state when no endpoint URLs are configured', () => {
    assert.deepEqual(inferCredentialEndpoints([]), { baseUrl: '', overrides: {} });
    assert.deepEqual(
      inferCredentialEndpoints([{ protocol: 'anthropic', baseUrl: '', enabled: true }]),
      { baseUrl: '', overrides: {} },
    );
  });
});

describe('formatProbeSummary', () => {
  it('shows latency for successful probes', () => {
    assert.deepEqual(formatProbeSummary({ ok: true, latencyMs: 717 }), {
      text: '✓ 717ms',
      title: '✓ 717ms',
    });
  });

  it('extracts HTTP status codes from statusCode or error text', () => {
    assert.deepEqual(formatProbeSummary({ ok: false, statusCode: 404, error: '接口地址不存在（HTTP 404），请检查 Base URL' }), {
      text: '× HTTP 404',
      title: '接口地址不存在（HTTP 404），请检查 Base URL',
    });
    assert.deepEqual(formatProbeSummary({ ok: false, error: '鉴权失败：API Key 无效或无权限（HTTP 401）' }), {
      text: '× HTTP 401',
      title: '鉴权失败：API Key 无效或无权限（HTTP 401）',
    });
    assert.deepEqual(formatProbeSummary({ ok: false, error: '请求失败（HTTP 500）' }).text, '× HTTP 500');
  });

  it('maps timeouts and network failures to compact labels', () => {
    assert.equal(formatProbeSummary({ ok: false, error: '请求超时（10000ms）' }).text, '× 连接超时');
    assert.equal(formatProbeSummary({ ok: false, error: 'request timed out' }).text, '× 连接超时');
    assert.equal(formatProbeSummary({ ok: false, error: '网络请求失败：fetch failed' }).text, '× 网络错误');
  });

  it('extracts HTTP status codes from Request failed (NNN) and maps validation errors', () => {
    assert.deepEqual(formatProbeSummary({ ok: false, error: 'Request failed (404)' }), {
      text: '× HTTP 404',
      title: 'Request failed (404)',
    });
    assert.equal(formatProbeSummary({ ok: false, error: '未填写 API Key' }).text, '× 未填 Key');
    assert.equal(
      formatProbeSummary({ ok: false, error: 'Base URL 需为 http(s):// 开头的完整地址' }).text,
      '× 地址无效',
    );
  });

  it('falls back gracefully with the full error in title', () => {
    const summary = formatProbeSummary({ ok: false, error: 'Base URL 不能为空' });
    assert.equal(summary.text, '× 地址无效');
    assert.equal(summary.title, 'Base URL 不能为空');
    const unknown = formatProbeSummary({ ok: false, error: '未知异常' });
    assert.equal(unknown.text, '× 失败');
    assert.equal(unknown.title, '未知异常');
    const empty = formatProbeSummary({ ok: false });
    assert.equal(empty.text, '× 失败');
    assert.equal(empty.title, '失败');
  });
});

interface SeedModel extends ModelProtocolLike {
  id: string;
  protocols: CredentialProtocol[];
  enabled?: boolean;
}

function model(seed: SeedModel): SeedModel {
  return { ...seed, protocols: [...seed.protocols] };
}

describe('model protocol ↔ enabled endpoint alignment', () => {
  it('flags enabled models that match no enabled endpoint', () => {
    const models: SeedModel[] = [
      model({ id: 'claude', protocols: ['anthropic'] }),
      model({ id: 'gpt', protocols: ['openai-responses'] }),
      model({ id: 'off', protocols: ['openai-chat'], enabled: false }),
    ];
    assert.deepEqual(
      findModelsWithoutEnabledProtocol(models, ['openai-responses']).map((m) => m.id),
      ['claude'],
    );
    assert.deepEqual(
      findModelsWithoutEnabledProtocol(models, ['anthropic', 'openai-responses']).map((m) => m.id),
      [],
    );
  });

  it('reports every enabled model as orphaned when no endpoint is on', () => {
    const models: SeedModel[] = [
      model({ id: 'a', protocols: ['anthropic'] }),
      model({ id: 'b', protocols: ['openai-chat'], enabled: false }),
    ];
    assert.deepEqual(
      findModelsWithoutEnabledProtocol(models, []).map((m) => m.id),
      ['a'],
    );
  });

  it('rescues orphaned models by appending the newly enabled protocol, keeping history', () => {
    const models: SeedModel[] = [
      model({ id: 'claude', protocols: ['anthropic'] }),
      model({ id: 'both', protocols: ['anthropic', 'openai-responses'] }),
      model({ id: 'disabled', protocols: ['anthropic'], enabled: false }),
    ];
    const result = syncOrphanedModelsToProtocol(models, 'openai-responses', [
      'openai-responses',
    ]);
    assert.equal(result.updatedCount, 1);
    assert.deepEqual(result.models.map((m) => m.protocols), [
      ['anthropic', 'openai-responses'],
      ['anthropic', 'openai-responses'],
      ['anthropic'],
    ]);
    // Inputs are never mutated.
    assert.deepEqual(models[0].protocols, ['anthropic']);
    assert.equal(models[2].enabled, false);
    assert.equal(result.models[2].protocols.includes('openai-responses'), false);
  });

  it('never adds a protocol that is not actually enabled', () => {
    const models: SeedModel[] = [model({ id: 'claude', protocols: ['anthropic'] })];
    const result = syncOrphanedModelsToProtocol(models, 'openai-chat', ['openai-responses']);
    assert.equal(result.updatedCount, 0);
    assert.deepEqual(result.models[0].protocols, ['anthropic']);
  });

  it('aligns only orphaned enabled models and completes their protocol list', () => {
    const models: SeedModel[] = [
      model({ id: 'claude', protocols: ['anthropic'] }),
      model({ id: 'gpt', protocols: ['openai-responses'] }),
      model({ id: 'disabled', protocols: ['anthropic'], enabled: false }),
    ];
    const aligned = alignModelsToEnabledProtocols(
      models,
      ['openai-responses', 'openai-chat'],
      true,
    );
    assert.equal(aligned.updatedCount, 1);
    assert.deepEqual(aligned.models[0].protocols, [
      'anthropic',
      'openai-responses',
      'openai-chat',
    ]);
    // Already aligned models stay untouched (same reference).
    assert.equal(aligned.models[1], models[1]);
    assert.deepEqual(aligned.models[2].protocols, ['anthropic']);
  });

  it('backfills every enabled model when onlyOrphaned is false, without duplicates', () => {
    const models: SeedModel[] = [
      model({ id: 'a', protocols: ['anthropic'] }),
      model({ id: 'b', protocols: ['anthropic', 'openai-chat'] }),
      model({ id: 'off', protocols: ['anthropic'], enabled: false }),
    ];
    const aligned = alignModelsToEnabledProtocols(models, ['anthropic', 'openai-chat'], false);
    assert.equal(aligned.updatedCount, 1);
    assert.deepEqual(aligned.models.map((m) => m.protocols), [
      ['anthropic', 'openai-chat'],
      ['anthropic', 'openai-chat'],
      ['anthropic'],
    ]);
  });

  it('is a no-op when no endpoint is enabled', () => {
    const models: SeedModel[] = [model({ id: 'a', protocols: ['anthropic'] })];
    const aligned = alignModelsToEnabledProtocols(models, [], false);
    assert.equal(aligned.updatedCount, 0);
    assert.deepEqual(aligned.models[0].protocols, ['anthropic']);
  });
});

describe('credential endpoint overrides & native adapter compatibility', () => {
  it('counts only custom overrides that diverge from the shared Base URL', () => {
    assert.equal(
      countCustomEndpointOverrides(
        [
          { protocol: 'anthropic', custom: true, overrideUrl: 'https://host' },
          { protocol: 'openai-responses', custom: true, overrideUrl: 'https://host/v1' },
          { protocol: 'openai-chat', custom: false, overrideUrl: 'https://other/v1' },
        ],
        'https://host',
      ),
      0,
    );
    assert.equal(
      countCustomEndpointOverrides(
        [
          { protocol: 'anthropic', custom: true, overrideUrl: 'https://opencode.ai/zen/go' },
          { protocol: 'openai-responses', custom: true, overrideUrl: 'https://opencode.ai/zen/go/v1' },
          { protocol: 'openai-chat', custom: false, overrideUrl: '' },
        ],
        'https://opencode.ai',
      ),
      2,
    );
  });

  it('filters selected adapters strictly to native protocol compatibility', () => {
    assert.deepEqual(resolveCompatibleAdaptersForProtocols(['anthropic']), ['claude-code', 'pi']);
    assert.deepEqual(resolveCompatibleAdaptersForProtocols(['openai-responses']), ['codex', 'pi', 'grok-build']);
    assert.deepEqual(resolveCompatibleAdaptersForProtocols(['openai-chat']), ['pi', 'grok-build']);
    assert.deepEqual(
      filterCompatibleEnabledAdapters(['claude-code', 'codex', 'pi', 'antigravity', 'grok-build'], ['anthropic']),
      ['claude-code', 'pi'],
    );
    assert.deepEqual(
      filterCompatibleEnabledAdapters(['claude-code', 'codex', 'pi', 'grok-build'], ['openai-responses']),
      ['codex', 'pi', 'grok-build'],
    );
  });
});
