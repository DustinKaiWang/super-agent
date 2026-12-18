import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import {
  QUICK_ENTRY_HANDOFF_DEDUPE_MS,
  isDuplicateQuickEntryHandoff,
  planQuickEntryHandoff,
} from '../src/lib/quick-entry-handoff.ts';

describe('planQuickEntryHandoff', () => {
  it('sends when text is present', () => {
    const plan = planQuickEntryHandoff({ text: '  帮我看看 CI  ' });
    assert.deepEqual(plan, { kind: 'send', text: '帮我看看 CI', signature: 'send:帮我看看 CI' });
  });

  it('prefills the draft without sending when only draft is present', () => {
    const plan = planQuickEntryHandoff({ draft: ' 还有两句没写完 ' });
    assert.deepEqual(plan, {
      kind: 'draft',
      draft: ' 还有两句没写完 ',
      signature: 'draft: 还有两句没写完 ',
    });
  });

  it('lets text win over an accompanying draft', () => {
    const plan = planQuickEntryHandoff({ text: '继续', draft: '草稿残留' });
    assert.equal(plan.kind, 'send');
    assert.equal(plan.kind === 'send' && plan.text, '继续');
  });

  it('falls back to the draft when text is blank', () => {
    const plan = planQuickEntryHandoff({ text: '   ', draft: '写一半' });
    assert.equal(plan.kind, 'draft');
    assert.equal(plan.kind === 'draft' && plan.draft, '写一半');
  });

  it('ignores empty, blank and malformed payloads', () => {
    assert.deepEqual(planQuickEntryHandoff(undefined), { kind: 'none', signature: null });
    assert.deepEqual(planQuickEntryHandoff(null), { kind: 'none', signature: null });
    assert.deepEqual(planQuickEntryHandoff({}), { kind: 'none', signature: null });
    assert.deepEqual(planQuickEntryHandoff({ text: '  ', draft: '\n' }), {
      kind: 'none',
      signature: null,
    });
    assert.deepEqual(
      planQuickEntryHandoff({ text: 42 as unknown, draft: { x: 1 } as unknown }),
      { kind: 'none', signature: null },
    );
  });
});

describe('isDuplicateQuickEntryHandoff', () => {
  const mark = { signature: 'send:hi', at: 10_000 };

  it('drops a repeat of the same signature inside the window', () => {
    assert.equal(isDuplicateQuickEntryHandoff(mark, 'send:hi', 10_000), true);
    assert.equal(
      isDuplicateQuickEntryHandoff(mark, 'send:hi', 10_000 + QUICK_ENTRY_HANDOFF_DEDUPE_MS - 1),
      true,
    );
  });

  it('accepts a repeat once the window has elapsed', () => {
    assert.equal(
      isDuplicateQuickEntryHandoff(mark, 'send:hi', 10_000 + QUICK_ENTRY_HANDOFF_DEDUPE_MS),
      false,
    );
  });

  it('never drops a different signature, a first event or an empty signature', () => {
    assert.equal(isDuplicateQuickEntryHandoff(mark, 'send:bye', 10_001), false);
    assert.equal(isDuplicateQuickEntryHandoff(mark, 'draft:hi', 10_001), false);
    assert.equal(isDuplicateQuickEntryHandoff(null, 'send:hi', 10_001), false);
    assert.equal(isDuplicateQuickEntryHandoff(mark, null, 10_001), false);
  });
});
