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

const { formatAcceleratorForDisplay, keyboardEventToAccelerator } =
  await import('../src/components/QuickEntryShortcutCard.tsx');
const { platform } = await import('../src/platform.ts');

describe('keyboardEventToAccelerator', () => {
  it('maps Alt+Space from either the key or code value', () => {
    assert.equal(keyboardEventToAccelerator({ key: ' ', altKey: true }, 'win32'), 'Alt+Space');
    assert.equal(
      keyboardEventToAccelerator({ key: 'Space', code: 'Space', altKey: true }, 'linux'),
      'Alt+Space',
    );
  });

  it('maps Ctrl+Shift+K to a canonical accelerator', () => {
    assert.equal(
      keyboardEventToAccelerator({ key: 'k', ctrlKey: true, shiftKey: true }, 'win32'),
      'Control+Shift+K',
    );
  });

  it('maps Meta+Shift+P on macOS', () => {
    assert.equal(
      keyboardEventToAccelerator({ key: 'p', metaKey: true, shiftKey: true }, 'darwin'),
      'Command+Shift+P',
    );
  });

  it('rejects pure modifier keys', () => {
    assert.equal(keyboardEventToAccelerator({ key: 'Control', ctrlKey: true }), null);
    assert.equal(keyboardEventToAccelerator({ key: 'Alt', altKey: true }, 'win32'), null);
    assert.equal(keyboardEventToAccelerator({ key: 'Shift', shiftKey: true }, 'win32'), null);
    assert.equal(keyboardEventToAccelerator({ key: 'Meta', metaKey: true }, 'darwin'), null);
  });

  it('rejects key combos without a primary modifier', () => {
    assert.equal(keyboardEventToAccelerator({ key: 'K' }, 'win32'), null);
    assert.equal(
      keyboardEventToAccelerator({ key: 'K', shiftKey: true }, 'win32'),
      null,
    );
  });

  it('rejects Escape, Enter, and Tab', () => {
    assert.equal(
      keyboardEventToAccelerator({ key: 'Escape', ctrlKey: true }, 'win32'),
      null,
    );
    assert.equal(
      keyboardEventToAccelerator({ key: 'Enter', altKey: true }, 'win32'),
      null,
    );
    assert.equal(keyboardEventToAccelerator({ key: 'Tab', altKey: true }, 'win32'), null);
  });

  it('maps digits and function keys F1-F12', () => {
    assert.equal(
      keyboardEventToAccelerator({ key: '1', ctrlKey: true }, 'win32'),
      'Control+1',
    );
    assert.equal(
      keyboardEventToAccelerator({ key: 'F12', altKey: true }, 'win32'),
      'Alt+F12',
    );
  });
});

describe('formatAcceleratorForDisplay', () => {
  it('formats Windows/Linux accelerators with Ctrl and Alt', () => {
    assert.equal(formatAcceleratorForDisplay('Alt+Space', 'win32'), 'Alt+Space');
    assert.equal(
      formatAcceleratorForDisplay('Control+Shift+Space', 'linux'),
      'Ctrl+Shift+Space',
    );
  });

  it('formats macOS accelerators with Command and Option', () => {
    assert.equal(formatAcceleratorForDisplay('Alt+Space', 'darwin'), 'Option+Space');
    assert.equal(
      formatAcceleratorForDisplay('CommandOrControl+Shift+K', 'darwin'),
      '⌘+Shift+K',
    );
  });
});

describe('platform quick-entry fallbacks outside desktop', () => {
  it('returns safe no-op values in a plain browser environment', async () => {
    assert.equal(platform.isDesktop, false);
    assert.equal(await platform.getQuickEntryShortcut(), null);
    assert.equal(await platform.setQuickEntryShortcut({ enabled: true }), null);
    assert.equal(await platform.resetQuickEntryShortcut(), null);
    await platform.toggleQuickEntry();
    await platform.openPelicanInMain({ draft: 'hello' });
    platform.hideQuickEntry();
    platform.resizeQuickEntry(240);

    const unsubShow = platform.onQuickEntryShow(() => {});
    const unsubOpen = platform.onOpenPelicanFromQuickEntry(() => {});
    assert.equal(typeof unsubShow, 'function');
    assert.equal(typeof unsubOpen, 'function');
    unsubShow();
    unsubOpen();
  });
});
