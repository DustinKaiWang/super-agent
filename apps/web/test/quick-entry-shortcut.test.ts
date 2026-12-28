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

const {
  describeQuickEntryShortcutNotice,
  formatAcceleratorForDisplay,
  formatHeldModifiersForDisplay,
  getDefaultQuickEntryAccelerator,
  getQuickEntryShortcutPresets,
  isImeEvent,
  isImeInterceptedShortcut,
  isPureModifierEvent,
  isSameAccelerator,
  keyboardEventToAccelerator,
} = await import('../src/components/QuickEntryShortcutCard.tsx');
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

  it('maps F13-F24 and named navigation keys supported by the backend', () => {
    assert.equal(
      keyboardEventToAccelerator({ key: 'F13', code: 'F13', altKey: true }, 'win32'),
      'Alt+F13',
    );
    assert.equal(
      keyboardEventToAccelerator({ key: 'F24', code: 'F24', ctrlKey: true }, 'linux'),
      'Control+F24',
    );
    assert.equal(
      keyboardEventToAccelerator({ key: 'Insert', code: 'Insert', ctrlKey: true }, 'win32'),
      'Control+Insert',
    );
    assert.equal(
      keyboardEventToAccelerator({ key: 'Delete', code: 'Delete', ctrlKey: true }, 'win32'),
      'Control+Delete',
    );
    assert.equal(
      keyboardEventToAccelerator({ key: 'Home', code: 'Home', altKey: true }, 'win32'),
      'Alt+Home',
    );
    assert.equal(
      keyboardEventToAccelerator({ key: 'End', code: 'End', altKey: true }, 'win32'),
      'Alt+End',
    );
    assert.equal(
      keyboardEventToAccelerator({ key: 'PageUp', code: 'PageUp', altKey: true }, 'win32'),
      'Alt+PageUp',
    );
    assert.equal(
      keyboardEventToAccelerator({ key: 'PageDown', code: 'PageDown', altKey: true }, 'win32'),
      'Alt+PageDown',
    );
    assert.equal(
      keyboardEventToAccelerator(
        { key: 'Backspace', code: 'Backspace', ctrlKey: true },
        'win32',
      ),
      'Control+Backspace',
    );
    assert.equal(
      keyboardEventToAccelerator({ key: 'ArrowUp', code: 'ArrowUp', altKey: true }, 'win32'),
      'Alt+Up',
    );
    assert.equal(
      keyboardEventToAccelerator({ key: 'ArrowDown', code: 'ArrowDown', altKey: true }, 'win32'),
      'Alt+Down',
    );
    assert.equal(
      keyboardEventToAccelerator({ key: 'ArrowLeft', code: 'ArrowLeft', altKey: true }, 'win32'),
      'Alt+Left',
    );
    assert.equal(
      keyboardEventToAccelerator(
        { key: 'ArrowRight', code: 'ArrowRight', altKey: true },
        'win32',
      ),
      'Alt+Right',
    );
  });

  it('derives the main key from code when an IME owns the keydown', () => {
    assert.equal(
      keyboardEventToAccelerator(
        { key: 'Process', code: 'Space', ctrlKey: true, keyCode: 229 },
        'win32',
      ),
      'Control+Space',
    );
    assert.equal(
      keyboardEventToAccelerator(
        { key: '', code: 'KeyA', altKey: true, isComposing: true },
        'win32',
      ),
      'Alt+A',
    );
    assert.equal(
      keyboardEventToAccelerator({ key: '', code: 'ArrowUp', altKey: true }, 'win32'),
      'Alt+Up',
    );
  });
});

describe('quick-entry defaults, presets, and recorder helpers', () => {
  it('defaults non-macOS platforms to Alt+Space and macOS to Option+Space', () => {
    assert.equal(getDefaultQuickEntryAccelerator('win32'), 'Alt+Space');
    assert.equal(getDefaultQuickEntryAccelerator('linux'), 'Alt+Space');
    assert.equal(getDefaultQuickEntryAccelerator(null), 'Alt+Space');
    assert.equal(getDefaultQuickEntryAccelerator('darwin'), 'Option+Space');
  });

  it('maps Alt+Space, Alt+Q, Control+Shift+Space, and Control+Space', () => {
    assert.equal(
      keyboardEventToAccelerator({ key: ' ', code: 'Space', altKey: true }, 'win32'),
      'Alt+Space',
    );
    assert.equal(
      keyboardEventToAccelerator({ key: 'q', code: 'KeyQ', altKey: true }, 'win32'),
      'Alt+Q',
    );
    assert.equal(
      keyboardEventToAccelerator(
        { key: ' ', code: 'Space', ctrlKey: true, shiftKey: true },
        'win32',
      ),
      'Control+Shift+Space',
    );
    assert.equal(
      keyboardEventToAccelerator({ key: ' ', code: 'Space', ctrlKey: true }, 'win32'),
      'Control+Space',
    );
  });

  it('offers only a single recommended preset per platform', () => {
    const windows = getQuickEntryShortcutPresets('win32');
    assert.deepEqual(windows, [{ accelerator: 'Alt+Space', recommended: true }]);

    const linux = getQuickEntryShortcutPresets('linux');
    assert.deepEqual(linux, [{ accelerator: 'Alt+Space', recommended: true }]);

    const mac = getQuickEntryShortcutPresets('darwin');
    assert.deepEqual(mac, [{ accelerator: 'Option+Space', recommended: true }]);
  });

  it('formats conflict and registration errors cleanly', () => {
    assert.equal(
      describeQuickEntryShortcutNotice({
        enabled: true,
        accelerator: 'Alt+Space',
        registered: true,
        error: null,
      }),
      null,
    );
    assert.match(
      describeQuickEntryShortcutNotice({
        enabled: true,
        accelerator: 'Alt+Space',
        registered: false,
        error: '快捷键已被系统保留或被其他应用占用，请更换组合键',
      }) ?? '',
      /系统保留|占用/,
    );
    assert.match(
      describeQuickEntryShortcutNotice({
        enabled: false,
        accelerator: 'Alt+Space',
        registered: false,
        error: '快捷键已被系统保留或被其他应用占用，请更换组合键',
      }) ?? '',
      /系统保留|占用/,
    );
  });

  it('matches active presets by their platform-visible form', () => {
    assert.equal(isSameAccelerator('Alt+Space', 'Option+Space', 'darwin'), true);
    assert.equal(isSameAccelerator('Alt+Space', 'Alt+Space', 'win32'), true);
    assert.equal(isSameAccelerator('Control+Shift+Space', 'Control+Space', 'linux'), false);
  });

  it('does not swallow empty-key events with a real physical code as modifiers', () => {
    assert.equal(isPureModifierEvent({ key: '', code: 'Space' }), false);
    assert.equal(isPureModifierEvent({ key: '', code: 'KeyA' }), false);
    assert.equal(isPureModifierEvent({ key: '', code: 'ControlLeft' }), true);
    assert.equal(isPureModifierEvent({ key: '', code: '' }), true);
    assert.equal(isPureModifierEvent({ key: 'Control', code: 'ControlLeft' }), true);
    assert.equal(isPureModifierEvent({ key: 'Space', code: 'Space' }), false);
  });

  it('detects IME-owned events and intercepted Ctrl+Space', () => {
    assert.equal(isImeEvent({ key: 'Process', code: 'KeyA', keyCode: 229 }), true);
    assert.equal(isImeEvent({ key: 'a', code: 'KeyA', isComposing: true }), true);
    assert.equal(isImeEvent({ key: 'a', code: 'KeyA' }), false);

    assert.equal(
      isImeInterceptedShortcut({ key: 'Process', code: 'Space', ctrlKey: true }),
      true,
    );
    assert.equal(isImeInterceptedShortcut({ key: 'Process', code: 'Space' }), true);
    assert.equal(isImeInterceptedShortcut({ key: 'Process', code: 'KeyA' }), false);
    assert.equal(isImeInterceptedShortcut({ key: 'Space', code: 'Space', ctrlKey: true }), false);
  });

  it('formats held modifiers as a live recording preview', () => {
    assert.equal(formatHeldModifiersForDisplay({ ctrlKey: true }, 'win32'), 'Ctrl + …');
    assert.equal(
      formatHeldModifiersForDisplay({ ctrlKey: true, shiftKey: true }, 'win32'),
      'Ctrl + Shift + …',
    );
    assert.equal(formatHeldModifiersForDisplay({ altKey: true }, 'linux'), 'Alt + …');
    assert.equal(formatHeldModifiersForDisplay({}, 'win32'), '');
    assert.equal(
      formatHeldModifiersForDisplay({ metaKey: true, shiftKey: true }, 'darwin'),
      '⌘ + Shift + …',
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
