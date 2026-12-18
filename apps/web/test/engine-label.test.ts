import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import type { HarnessConfig, HarnessEngine } from '@super-agent/protocol';
import { composeEngineValue, engineDisplayName } from '../src/lib/engine-label.ts';

const deepseekEngine = { id: 'deepseek', name: 'DeepSeek Harness' } as HarnessEngine;

function harness(overrides: Partial<HarnessConfig> = {}): HarnessConfig {
  return {
    id: 'h1',
    adapterId: 'deepseek',
    nodeId: '',
    name: 'DeepSeek Harness · SDK',
    protocol: '',
    mode: 'sdk',
    cliPath: '',
    enabled: true,
    note: 'DeepSeek Harness 引擎，支持独立 DeepSeek / OpenAI 兼容 API（SDK 模式，开箱即用）',
    baseUrl: '',
    hasApiKey: false,
    apiKeyMasked: '',
    customHeaders: '',
    lastSyncedAt: null,
    models: [],
    nodes: [],
    availableNodes: [],
    availability: 'available',
    supportsCompact: false,
    ...overrides,
  };
}

describe('engineLabel', () => {
  it('omits harness.note and renders engine name plus mode only', () => {
    assert.equal(
      composeEngineValue([deepseekEngine], harness(), 'DeepSeek Harness · SDK'),
      'DeepSeek Harness · SDK',
    );
  });

  it('does not duplicate a mode suffix already present in the fallback name', () => {
    assert.equal(
      composeEngineValue([], harness({ adapterId: 'custom' }), 'DeepSeek Harness · SDK'),
      'DeepSeek Harness · SDK',
    );
    assert.equal(
      composeEngineValue([], harness({ adapterId: 'custom', mode: 'cli' }), 'Codex · CLI'),
      'Codex · CLI',
    );
  });

  it('keeps a custom harness note out of the display and falls back cleanly', () => {
    assert.equal(
      composeEngineValue([deepseekEngine], harness({ note: 'SDK' }), 'h1'),
      'DeepSeek Harness · SDK',
    );
    assert.equal(composeEngineValue([], undefined, 'legacy-harness'), 'legacy-harness');
    assert.equal(engineDisplayName([deepseekEngine], 'deepseek', 'h1'), 'DeepSeek Harness');
  });
});
