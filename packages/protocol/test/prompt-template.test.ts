import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  PromptTemplateEffectivePreviewSchema,
  PromptTemplateEntrySchema,
  PromptTemplateKeySchema,
  PromptTemplateModeSchema,
  UpdatePromptTemplateInputSchema,
  WsServerMessageSchema,
} from '../src/index.ts';

test('PromptTemplateKeySchema enumerates the 5 slots', () => {
  assert.deepEqual([...PromptTemplateKeySchema.options], [
    'commander.interactive',
    'commander.goal_runner',
    'commander.goal_handover',
    'goal.draft_blueprint',
    'operator.goal_guardrails',
  ]);
  assert.equal(PromptTemplateKeySchema.safeParse('goal.draft_blueprint').success, true);
  assert.equal(PromptTemplateKeySchema.safeParse('unknown.key').success, false);
});

test('PromptTemplateModeSchema accepts append and override', () => {
  assert.deepEqual([...PromptTemplateModeSchema.options], ['append', 'override']);
  assert.equal(PromptTemplateModeSchema.safeParse('replace').success, false);
});

test('PromptTemplateEntrySchema parses with optional updatedAt', () => {
  const entry = PromptTemplateEntrySchema.parse({
    key: 'commander.interactive',
    title: 'Interactive',
    description: 'desc',
    mode: 'append',
    customContent: 'extra',
    defaultContent: 'base',
    isCustomized: true,
  });
  assert.equal(entry.updatedAt, undefined);
  assert.equal(entry.isCustomized, true);

  const withUpdated = PromptTemplateEntrySchema.parse({
    ...entry,
    updatedAt: null,
  });
  assert.equal(withUpdated.updatedAt, null);
  assert.equal(
    PromptTemplateEntrySchema.safeParse({ ...entry, key: 'bad' }).success,
    false,
  );
});

test('UpdatePromptTemplateInputSchema validates key, mode and customContent', () => {
  const input = UpdatePromptTemplateInputSchema.parse({
    key: 'operator.goal_guardrails',
    mode: 'override',
    customContent: '',
  });
  assert.equal(input.mode, 'override');
  assert.equal(
    UpdatePromptTemplateInputSchema.safeParse({
      key: 'operator.goal_guardrails',
      mode: 'bogus',
      customContent: '',
    }).success,
    false,
  );
});

test('PromptTemplateEffectivePreviewSchema parses preview payload', () => {
  const preview = PromptTemplateEffectivePreviewSchema.parse({
    key: 'goal.draft_blueprint',
    mode: 'append',
    effectivePrompt: 'hello',
    estimatedTokens: 2,
    charCount: 5,
  });
  assert.equal(preview.estimatedTokens, 2);
  assert.equal(
    PromptTemplateEffectivePreviewSchema.safeParse({
      ...preview,
      estimatedTokens: -1,
    }).success,
    false,
  );
});

test('WS settings.promptTemplates.updated carries template entries', () => {
  const msg = WsServerMessageSchema.parse({
    type: 'settings.promptTemplates.updated',
    templates: [
      {
        key: 'commander.goal_handover',
        title: 'Handover',
        description: 'd',
        mode: 'override',
        customContent: 'c',
        defaultContent: 'd',
        updatedAt: '2026-01-01T00:00:00Z',
        isCustomized: true,
      },
    ],
  });
  assert.equal(msg.type, 'settings.promptTemplates.updated');
  if (msg.type === 'settings.promptTemplates.updated') {
    assert.equal(msg.templates.length, 1);
    assert.equal(msg.templates[0]?.key, 'commander.goal_handover');
  }
});
