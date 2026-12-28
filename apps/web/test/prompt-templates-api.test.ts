import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import {
  countPromptTemplateChars,
  draftFromEntry,
  estimatePromptTokens,
  getPromptTemplateMeta,
  hasPromptTemplateUnsavedChanges,
  parsePromptTemplateEntry,
  parsePromptTemplateList,
  parsePromptTemplatePreview,
  parsePromptTemplateSingle,
  PROMPT_TEMPLATE_KEYS,
  PROMPT_TEMPLATE_META,
  promptTemplateStats,
  sortPromptTemplates,
} from '../src/lib/prompt-templates-api.ts';

const entry = (key: string, extra: Record<string, unknown> = {}) => ({
  key,
  title: 'T',
  description: 'D',
  mode: 'append',
  customContent: 'c',
  defaultContent: 'd',
  updatedAt: null,
  isCustomized: false,
  ...extra,
});

describe('prompt-templates-api', () => {
  it('exposes metadata for exactly the 5 protocol slots', () => {
    assert.equal(PROMPT_TEMPLATE_META.length, 5);
    assert.deepEqual(
      PROMPT_TEMPLATE_META.map((m) => m.key),
      [...PROMPT_TEMPLATE_KEYS],
    );
    for (const key of PROMPT_TEMPLATE_KEYS) {
      const meta = getPromptTemplateMeta(key);
      assert.equal(meta.key, key);
      assert.ok(meta.title.length > 0);
      assert.ok(meta.desc.length > 0);
      assert.ok(meta.placeholder.length > 0);
    }
    // Unknown keys fall back to the first slot instead of throwing.
    assert.equal(
      getPromptTemplateMeta('nope' as never).key,
      PROMPT_TEMPLATE_KEYS[0],
    );
  });

  it('sorts entries into canonical meta order', () => {
    const sorted = sortPromptTemplates([
      parsePromptTemplateEntry(entry('operator.goal_guardrails'))!,
      parsePromptTemplateEntry(entry('commander.interactive'))!,
      parsePromptTemplateEntry(entry('goal.draft_blueprint'))!,
    ]);
    assert.deepEqual(
      sorted.map((e) => e.key),
      ['commander.interactive', 'goal.draft_blueprint', 'operator.goal_guardrails'],
    );
  });

  it('parses entries tolerantly and drops invalid ones', () => {
    assert.equal(parsePromptTemplateEntry({ key: 'bad.key' }), null);
    assert.equal(parsePromptTemplateEntry(null), null);

    const parsed = parsePromptTemplateEntry({ key: 'commander.goal_runner' });
    assert.ok(parsed);
    assert.equal(parsed.mode, 'append');
    assert.equal(parsed.customContent, '');
    assert.equal(parsed.defaultContent, '');
    assert.equal(parsed.isCustomized, false);
    assert.equal(parsed.title, getPromptTemplateMeta('commander.goal_runner').title);

    const withUpdatedAt = parsePromptTemplateEntry(
      entry('goal.draft_blueprint', { mode: 'override', updatedAt: '2026-01-01T00:00:00Z' }),
    );
    assert.equal(withUpdatedAt?.mode, 'override');
    assert.equal(withUpdatedAt?.updatedAt, '2026-01-01T00:00:00Z');
  });

  it('parses list responses across envelope shapes', () => {
    const templates = [
      entry('commander.goal_handover'),
      entry('commander.interactive'),
      entry('bogus.key'),
    ];
    for (const raw of [
      { templates },
      { prompts: templates },
      { data: templates },
      templates,
    ]) {
      const list = parsePromptTemplateList(raw);
      assert.equal(list.length, 2);
      assert.equal(list[0]?.key, 'commander.interactive');
      assert.equal(list[1]?.key, 'commander.goal_handover');
    }
    // Single-entry envelope still yields a one-item list.
    const single = parsePromptTemplateList({ template: templates[0] });
    assert.equal(single.length, 1);
    assert.equal(single[0]?.key, 'commander.goal_handover');
    assert.deepEqual(parsePromptTemplateList(null), []);
    assert.deepEqual(parsePromptTemplateList({ templates: 'nope' }), []);
  });

  it('parses single-entry responses wrapped or bare', () => {
    const wrapped = parsePromptTemplateSingle({ template: entry('commander.interactive') });
    assert.equal(wrapped?.key, 'commander.interactive');
    const bare = parsePromptTemplateSingle(entry('commander.interactive'));
    assert.equal(bare?.key, 'commander.interactive');
    assert.equal(parsePromptTemplateSingle({ template: { key: 'bad' } }), null);
  });

  it('parses preview payloads and fills in missing counters', () => {
    const wrapped = parsePromptTemplatePreview({
      preview: {
        key: 'commander.goal_runner',
        mode: 'override',
        effectivePrompt: 'abc',
        estimatedTokens: 1,
        charCount: 3,
      },
    });
    assert.deepEqual(wrapped, {
      key: 'commander.goal_runner',
      mode: 'override',
      effectivePrompt: 'abc',
      estimatedTokens: 1,
      charCount: 3,
    });

    // Missing / negative counters fall back to local stats.
    const bare = parsePromptTemplatePreview({
      key: 'operator.goal_guardrails',
      effectivePrompt: 'abcd',
      estimatedTokens: -5,
    });
    assert.equal(bare?.estimatedTokens, 1);
    assert.equal(bare?.charCount, 4);
    assert.equal(bare?.mode, 'append');

    assert.equal(parsePromptTemplatePreview({ key: 'bad', effectivePrompt: 'x' }), null);
    assert.equal(parsePromptTemplatePreview({ key: 'commander.interactive' }), null);
  });

  it('detects unsaved changes against the persisted entry', () => {
    const persisted = parsePromptTemplateEntry(
      entry('commander.interactive', { mode: 'append', customContent: 'keep' }),
    )!;
    const draft = draftFromEntry(persisted);
    assert.equal(hasPromptTemplateUnsavedChanges(draft, persisted), false);
    assert.equal(
      hasPromptTemplateUnsavedChanges({ ...draft, mode: 'override' }, persisted),
      true,
    );
    assert.equal(
      hasPromptTemplateUnsavedChanges({ ...draft, customContent: 'keep ' }, persisted),
      true,
    );
  });

  it('counts characters and estimates tokens', () => {
    assert.equal(countPromptTemplateChars(''), 0);
    assert.equal(countPromptTemplateChars('abc'), 3);
    // Surrogate pairs count as one visible character.
    assert.equal(countPromptTemplateChars('😀a'), 2);

    assert.equal(estimatePromptTokens(''), 0);
    assert.equal(estimatePromptTokens('调度策略'), 4);
    assert.equal(estimatePromptTokens('abcd'), 1);
    assert.equal(estimatePromptTokens('abcde'), 2);
    assert.equal(estimatePromptTokens('中文abcd'), 3);
    assert.deepEqual(promptTemplateStats('abcd'), { charCount: 4, estimatedTokens: 1 });
    assert.deepEqual(promptTemplateStats(''), { charCount: 0, estimatedTokens: 0 });
  });
});
