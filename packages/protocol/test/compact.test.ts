import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CommanderCompactLevelSchema,
  CommanderContextCompactSettingsSchema,
  DEFAULT_COMMANDER_COMPACT_LEVEL,
  HarnessCommandSchema,
  HarnessEngineSchema,
  HarnessEventSchema,
  SessionEventTypeSchema,
  engineCompactCapability,
} from '../src/index.ts';

test('SessionEventType includes the compacted event', () => {
  assert.ok(SessionEventTypeSchema.options.includes('compacted'));
});

test('engine schema exposes compact capability fields with safe defaults', () => {
  const engine = HarnessEngineSchema.parse({
    id: 'claude-code',
    name: 'Claude',
    description: 'd',
    defaultMode: 'sdk',
    defaultBaseUrl: '',
    supportsCompact: true,
    compactUnsupportedReason: null,
  });
  assert.equal(engine.supportsCompact, true);
  assert.equal(engine.compactUnsupportedReason, null);

  const def = HarnessEngineSchema.parse({
    id: 'x',
    name: 'x',
    description: 'd',
    defaultMode: 'sdk',
    defaultBaseUrl: '',
  });
  assert.equal(def.supportsCompact, false);
});

test('compact_session harness command parses', () => {
  const cmd = HarnessCommandSchema.parse({
    type: 'compact_session',
    reqId: 'r1',
    sessionId: 's1',
    providerSessionId: 'p1',
    model: 'claude-opus-4-6',
    cwd: '/tmp',
    permissionLevel: 'workspace-auto',
  });
  assert.equal(cmd.type, 'compact_session');
});

test('compacted harness event parses with metadata', () => {
  const ev = HarnessEventSchema.parse({
    type: 'compacted',
    sessionId: 's1',
    reqId: 'r1',
    trigger: 'manual',
    preTokens: 100,
    postTokens: 20,
    summary: 'sum',
    providerSessionId: 'p2',
  });
  assert.equal(ev.type, 'compacted');
});

test('engineCompactCapability reflects native support per adapter and mode', () => {
  assert.equal(engineCompactCapability('claude-code').supportsCompact, true);
  assert.equal(engineCompactCapability('antigravity', 'cli').supportsCompact, false);
  assert.match(
    engineCompactCapability('antigravity', 'cli').compactUnsupportedReason ?? '',
    /Antigravity CLI/,
  );
  assert.equal(engineCompactCapability('codex').supportsCompact, false);
  assert.equal(engineCompactCapability('grok-build').supportsCompact, false);
  assert.equal(engineCompactCapability('grok-build', 'cli').supportsCompact, false);
  assert.match(
    engineCompactCapability('grok-build', 'cli').compactUnsupportedReason ?? '',
    /Grok Build CLI/,
  );
  assert.equal(engineCompactCapability('pi').supportsCompact, true);
  assert.equal(engineCompactCapability('pi').compactUnsupportedReason, null);
});

test('pi engine declares SDK-only mode support', () => {
  const engine = HarnessEngineSchema.parse({
    id: 'pi',
    name: 'Pi Harness',
    description: 'd',
    defaultMode: 'sdk',
    supportedModes: ['sdk'],
    defaultBaseUrl: '',
    cliBinaryHint: '',
  });
  assert.deepEqual(engine.supportedModes, ['sdk']);
  assert.equal(engineCompactCapability('pi', 'sdk').supportsCompact, true);
});

test('HarnessCommandSchema preserves provider.protocol across supported styles', () => {
  for (const protocol of ['anthropic', 'openai-chat', 'openai-responses'] as const) {
    const runTurn = HarnessCommandSchema.parse({
      type: 'run_turn',
      reqId: 'r1',
      sessionId: 's1',
      model: 'test-model',
      cwd: '/tmp',
      permissionLevel: 'workspace-auto',
      provider: {
        protocol,
        baseUrl: 'https://relay.example.com',
        apiKey: 'sk-test',
      },
      prompt: 'hi',
    });
    assert.equal(runTurn.type, 'run_turn');
    assert.equal(runTurn.provider?.protocol, protocol);

    const probe = HarnessCommandSchema.parse({
      type: 'probe',
      reqId: 'r2',
      provider: { protocol },
    });
    assert.equal(probe.type, 'probe');
    assert.equal(probe.provider?.protocol, protocol);
  }
});

test('CommanderCompactLevelSchema accepts standard, large, xlarge, max', () => {
  assert.deepEqual(CommanderCompactLevelSchema.options, [
    'standard',
    'large',
    'xlarge',
    'max',
  ]);
  assert.equal(CommanderCompactLevelSchema.parse('xlarge'), 'xlarge');
  assert.equal(DEFAULT_COMMANDER_COMPACT_LEVEL, 'large');
  assert.equal(
    CommanderContextCompactSettingsSchema.parse({ defaultLevel: 'xlarge' }).defaultLevel,
    'xlarge',
  );
});

test('CommanderCompactLevelSchema rejects unknown levels', () => {
  for (const invalid of ['', 'XLARGE', '512k', 'medium', 'huge']) {
    assert.equal(CommanderCompactLevelSchema.safeParse(invalid).success, false, invalid);
  }
});
