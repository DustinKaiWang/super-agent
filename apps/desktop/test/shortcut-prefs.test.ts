import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  clearQuickEntryPrefs,
  computeQuickEntryBounds,
  getDefaultQuickEntryAccelerator,
  loadQuickEntryPrefs,
  normalizeQuickEntryAccelerator,
  saveQuickEntryPrefs,
} from '../src/shortcut-prefs.js';

function withTempDir<T>(run: (dir: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-quick-entry-'));
  try {
    return run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('default quick-entry accelerator follows platform conventions', () => {
  assert.equal(getDefaultQuickEntryAccelerator('darwin'), 'Option+Space');
  assert.equal(getDefaultQuickEntryAccelerator('win32'), 'Alt+Space');
  assert.equal(getDefaultQuickEntryAccelerator('linux'), 'Alt+Space');
});

test('normalizeQuickEntryAccelerator canonicalizes aliases and modifier order', () => {
  assert.deepEqual(normalizeQuickEntryAccelerator('ctrl + space'), {
    ok: true,
    value: 'Control+Space',
  });
  assert.deepEqual(normalizeQuickEntryAccelerator('Control+Space'), {
    ok: true,
    value: 'Control+Space',
  });
  assert.deepEqual(normalizeQuickEntryAccelerator('alt+space'), {
    ok: true,
    value: 'Alt+Space',
  });
  assert.deepEqual(normalizeQuickEntryAccelerator('Alt+Space'), {
    ok: true,
    value: 'Alt+Space',
  });
  assert.deepEqual(normalizeQuickEntryAccelerator('option+space'), {
    ok: true,
    value: 'Option+Space',
  });
  assert.deepEqual(normalizeQuickEntryAccelerator('Control+Shift+Space'), {
    ok: true,
    value: 'Control+Shift+Space',
  });
  assert.deepEqual(normalizeQuickEntryAccelerator('alt+q'), {
    ok: true,
    value: 'Alt+Q',
  });
  assert.deepEqual(normalizeQuickEntryAccelerator('shift+control+alt+space'), {
    ok: true,
    value: 'Control+Alt+Shift+Space',
  });
  assert.deepEqual(normalizeQuickEntryAccelerator('alt+ctrl+space'), {
    ok: true,
    value: 'Control+Alt+Space',
  });
  assert.deepEqual(normalizeQuickEntryAccelerator('cmd+shift+space'), {
    ok: true,
    value: 'Command+Shift+Space',
  });
  assert.deepEqual(normalizeQuickEntryAccelerator('CmdOrCtrl+Space'), {
    ok: true,
    value: 'CommandOrControl+Space',
  });
  assert.deepEqual(normalizeQuickEntryAccelerator('control+commandorcontrol+space'), {
    ok: true,
    value: 'CommandOrControl+Control+Space',
  });
  assert.deepEqual(normalizeQuickEntryAccelerator('meta+option+a'), {
    ok: true,
    value: 'Option+Super+A',
  });
  assert.deepEqual(normalizeQuickEntryAccelerator('super+cmd+f24'), {
    ok: true,
    value: 'Command+Super+F24',
  });
  assert.deepEqual(normalizeQuickEntryAccelerator('ctrl+return'), {
    ok: true,
    value: 'Control+Return',
  });
  assert.deepEqual(normalizeQuickEntryAccelerator('ctrl+enter'), {
    ok: true,
    value: 'Control+Return',
  });
  assert.deepEqual(normalizeQuickEntryAccelerator('shift+esc'), {
    ok: true,
    value: 'Shift+Escape',
  });
  assert.deepEqual(normalizeQuickEntryAccelerator('cmd+1'), {
    ok: true,
    value: 'Command+1',
  });
  assert.deepEqual(normalizeQuickEntryAccelerator('cmd+, '), {
    ok: true,
    value: 'Command+,',
  });
});

test('normalizeQuickEntryAccelerator deduplicates repeated modifiers', () => {
  assert.deepEqual(normalizeQuickEntryAccelerator('cmd+command+shift+shift+space'), {
    ok: true,
    value: 'Command+Shift+Space',
  });
  assert.deepEqual(normalizeQuickEntryAccelerator('opt+option+alt+meta+super+space'), {
    ok: true,
    value: 'Option+Alt+Super+Space',
  });
});

test('normalizeQuickEntryAccelerator rejects empty, pure-modifier, bare and malformed combos', () => {
  const invalidInputs = [
    '',
    '   ',
    'space',
    'a',
    'f5',
    'Control',
    'ctrl+shift',
    'ctrl+alt',
    'ctrl+',
    '+space',
    'ctrl++space',
    'ctrl+space+enter',
    'ctrl+@',
    'ctrl+spacebar',
    'ctrl+f0',
    'ctrl+f25',
  ];
  for (const input of invalidInputs) {
    const result = normalizeQuickEntryAccelerator(input);
    assert.equal(result.ok, false, `expected rejection for ${JSON.stringify(input)}`);
    if (!result.ok) {
      assert.ok(result.error.length > 0, 'error message must be readable');
    }
  }
});

test('loadQuickEntryPrefs falls back safely when file is missing or corrupt', () => {
  withTempDir((dir) => {
    const missing = path.join(dir, 'quick-entry.json');
    assert.deepEqual(loadQuickEntryPrefs(missing, 'win32'), {
      enabled: true,
      accelerator: 'Alt+Space',
    });
    assert.deepEqual(loadQuickEntryPrefs(missing, 'darwin'), {
      enabled: true,
      accelerator: 'Option+Space',
    });

    fs.writeFileSync(missing, '{not json', 'utf8');
    assert.deepEqual(loadQuickEntryPrefs(missing, 'linux'), {
      enabled: true,
      accelerator: 'Alt+Space',
    });

    fs.writeFileSync(missing, JSON.stringify({ enabled: 'yes', accelerator: 'Ctrl+Space' }));
    assert.deepEqual(loadQuickEntryPrefs(missing, 'win32'), {
      enabled: true,
      accelerator: 'Alt+Space',
    });

    fs.writeFileSync(missing, JSON.stringify({ enabled: false, accelerator: 'Space' }));
    assert.deepEqual(loadQuickEntryPrefs(missing, 'darwin'), {
      enabled: true,
      accelerator: 'Option+Space',
    });

    fs.writeFileSync(missing, JSON.stringify(['Control+Space']));
    assert.deepEqual(loadQuickEntryPrefs(missing, 'win32'), {
      enabled: true,
      accelerator: 'Alt+Space',
    });
  });
});

test('saveQuickEntryPrefs creates parent dirs, writes atomically, and round-trips', () => {
  withTempDir((dir) => {
    const file = path.join(dir, 'nested', 'desktop', 'quick-entry.json');
    saveQuickEntryPrefs(file, { enabled: false, accelerator: 'Control+Shift+Space' });
    assert.deepEqual(loadQuickEntryPrefs(file, 'win32'), {
      enabled: false,
      accelerator: 'Control+Shift+Space',
    });
    const leftovers = fs.readdirSync(path.dirname(file));
    assert.deepEqual(leftovers, ['quick-entry.json']);

    saveQuickEntryPrefs(file, { enabled: true, accelerator: 'Option+Space' });
    assert.deepEqual(loadQuickEntryPrefs(file, 'darwin'), {
      enabled: true,
      accelerator: 'Option+Space',
    });
  });
});

test('clearQuickEntryPrefs removes persisted overrides so defaults load again', () => {
  withTempDir((dir) => {
    const file = path.join(dir, 'quick-entry.json');
    saveQuickEntryPrefs(file, { enabled: false, accelerator: 'Control+Alt+S' });
    assert.equal(fs.existsSync(file), true);
    clearQuickEntryPrefs(file);
    assert.equal(fs.existsSync(file), false);
    assert.deepEqual(loadQuickEntryPrefs(file, 'win32'), {
      enabled: true,
      accelerator: 'Alt+Space',
    });
    // Clearing a missing file is a safe no-op.
    clearQuickEntryPrefs(file);
  });
});

test('computeQuickEntryBounds centers horizontally and offsets from top of work area', () => {
  const bounds = computeQuickEntryBounds(
    { x: 0, y: 0, width: 1920, height: 1040 },
    112,
  );
  assert.deepEqual(bounds, { x: 640, y: 160, width: 640, height: 112 });

  const secondary = computeQuickEntryBounds(
    { x: -1920, y: -200, width: 1920, height: 1080 },
    112,
  );
  assert.deepEqual(secondary, { x: -1280, y: -40, width: 640, height: 112 });
  assert.ok(secondary.y >= -200 + 16);
  assert.ok(secondary.y + secondary.height <= -200 + 1080 - 24);

  const offset = computeQuickEntryBounds(
    { x: 1920, y: 100, width: 2560, height: 1400 },
    112,
  );
  assert.deepEqual(offset, { x: 2880, y: 260, width: 640, height: 112 });
});

test('computeQuickEntryBounds clamps height to the configured range', () => {
  const workArea = { x: 0, y: 0, width: 1920, height: 1200 };
  assert.equal(computeQuickEntryBounds(workArea, 40).height, 96);
  assert.equal(computeQuickEntryBounds(workArea, 900).height, 560);
  assert.equal(
    computeQuickEntryBounds(workArea, 320, { minHeight: 120, maxHeight: 400 }).height,
    320,
  );
  assert.equal(
    computeQuickEntryBounds(workArea, 900, { minHeight: 120, maxHeight: 400 }).height,
    400,
  );
});

test('computeQuickEntryBounds prevents overflow on small or short work areas', () => {
  const small = computeQuickEntryBounds(
    { x: 40, y: 30, width: 500, height: 300 },
    900,
  );
  assert.equal(small.width, 468);
  assert.equal(small.x, 56);
  assert.equal(small.height, 220);
  assert.equal(small.y, 84);
  assert.ok(small.y >= 30 + 16);
  assert.ok(small.y + small.height <= 30 + 300 - 24);

  const short = computeQuickEntryBounds(
    { x: 0, y: 0, width: 1280, height: 400 },
    560,
  );
  assert.equal(short.height, 320);
  assert.equal(short.y, 56);
  assert.ok(short.y + short.height <= 400 - 24);

  const tinyWidth = computeQuickEntryBounds(
    { x: 10, y: 10, width: 300, height: 800 },
    112,
  );
  assert.equal(tinyWidth.width, 320);
  assert.ok(tinyWidth.x >= 0);
});
