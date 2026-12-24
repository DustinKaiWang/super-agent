import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import type { HarnessConfig, HarnessEngine } from '@super-agent/protocol';
import {
  composeEngineValue,
  engineDisplayName,
  stripModeSuffix,
} from '../src/lib/engine-label.ts';

const piEngine = { id: 'pi', name: 'Pi' } as HarnessEngine;

function harness(overrides: Partial<HarnessConfig> = {}): HarnessConfig {
  return {
    id: 'h1',
    adapterId: 'pi',
    nodeId: '',
    name: 'Pi · SDK',
    protocol: '',
    mode: 'sdk',
    cliPath: '',
    enabled: true,
    note: 'Pi Harness 引擎（仅 SDK 模式）：已内置纯 Node SDK，独立隔离凭据，无需安装外部 CLI',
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
  it('renders the engine name only — never a `· SDK` / `· CLI` suffix', () => {
    assert.equal(composeEngineValue([piEngine], harness(), 'Pi · SDK'), 'Pi');
    assert.equal(
      composeEngineValue([], harness({ adapterId: 'custom' }), 'Pi · SDK'),
      'Pi',
    );
    assert.equal(
      composeEngineValue([], harness({ adapterId: 'custom', mode: 'cli' }), 'Codex · CLI'),
      'Codex',
    );
  });

  it('never appends the harness transport mode', () => {
    assert.equal(composeEngineValue([piEngine], harness({ mode: 'cli' }), 'h1'), 'Pi');
    assert.equal(composeEngineValue([piEngine], harness({ mode: 'sdk' }), 'h1'), 'Pi');
  });

  it('keeps a custom harness note out of the display and falls back cleanly', () => {
    assert.equal(composeEngineValue([piEngine], harness({ note: 'SDK' }), 'h1'), 'Pi');
    assert.equal(composeEngineValue([], undefined, 'legacy-harness'), 'legacy-harness');
    assert.equal(engineDisplayName([piEngine], 'pi', 'h1'), 'Pi');
  });

  it('resolves the Pi fallback label when the engine catalog omits it', () => {
    assert.equal(engineDisplayName([], 'pi', 'h1'), 'Pi');
    assert.equal(engineDisplayName([], 'PI', 'h1'), 'h1');
  });

  it('strips legacy mode suffixes from labels that already carry one', () => {
    assert.equal(stripModeSuffix('Pi · SDK'), 'Pi');
    assert.equal(stripModeSuffix('Codex · CLI'), 'Codex');
    assert.equal(stripModeSuffix('Claude Code'), 'Claude Code');
    assert.equal(stripModeSuffix(''), '');
  });
});
