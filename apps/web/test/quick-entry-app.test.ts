import { strict as assert } from 'node:assert';
import { register } from 'node:module';
import { describe, it } from 'node:test';

register(
  'data:text/javascript,' +
    encodeURIComponent(`
export async function resolve(specifier, context, nextResolve) {
  if (specifier.endsWith('.css')) {
    return { url: 'data:text/javascript,export default {}', shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
`),
);

const { normalizeHandoffText, resolveQuickEntryKeyAction } =
  await import('../src/components/QuickEntryApp.tsx');

describe('resolveQuickEntryKeyAction', () => {
  it('sends on plain Enter', () => {
    assert.equal(resolveQuickEntryKeyAction({ key: 'Enter', shiftKey: false }), 'send');
  });

  it('keeps the newline on Shift+Enter', () => {
    assert.equal(resolveQuickEntryKeyAction({ key: 'Enter', shiftKey: true }), 'newline');
  });

  it('ignores IME composition Enter', () => {
    assert.equal(
      resolveQuickEntryKeyAction({ key: 'Enter', shiftKey: false, isComposing: true }),
      'ignore',
    );
    assert.equal(
      resolveQuickEntryKeyAction({ key: 'Enter', shiftKey: false, keyCode: 229 }),
      'ignore',
    );
  });

  it('ignores every other key', () => {
    assert.equal(resolveQuickEntryKeyAction({ key: 'Escape', shiftKey: false }), 'ignore');
    assert.equal(resolveQuickEntryKeyAction({ key: 'a', shiftKey: false }), 'ignore');
  });
});

describe('normalizeHandoffText', () => {
  it('trims the draft handed to the main window', () => {
    assert.equal(normalizeHandoffText('  帮我看看构建  '), '帮我看看构建');
    assert.equal(normalizeHandoffText('多行\n草稿'), '多行\n草稿');
  });

  it('never sends empty or whitespace-only input', () => {
    assert.equal(normalizeHandoffText(''), null);
    assert.equal(normalizeHandoffText('   \n\t '), null);
  });
});
