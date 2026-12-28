import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  getDefaultQuickEntryAccelerator,
  saveQuickEntryPrefs,
} from '../src/shortcut-prefs.js';
import type { QuickEntryController, QuickEntryControllerDeps } from '../src/quick-entry.js';

interface FakeGlobalShortcutState {
  registered: Map<string, () => void>;
  registerCalls: string[];
  unregisterCalls: string[];
  failingAccelerators: Set<string>;
}

interface FakeWindowOptions {
  width: number;
  height: number;
  frame: boolean;
  transparent: boolean;
  backgroundColor: string;
  hasShadow: boolean;
  roundedCorners: boolean;
}

interface FakeBrowserWindow {
  options: FakeWindowOptions;
  bounds: { x: number; y: number; width: number; height: number };
  destroyed: boolean;
}

interface FakeElectronState {
  globalShortcut: FakeGlobalShortcutState;
  windows: FakeBrowserWindow[];
}

const fakeState: FakeElectronState = {
  globalShortcut: {
    registered: new Map(),
    registerCalls: [],
    unregisterCalls: [],
    failingAccelerators: new Set(),
  },
  windows: [],
};
(globalThis as Record<string, unknown>).__fakeElectronState = fakeState;

const fakeElectronSource = `
const state = globalThis.__fakeElectronState;
export const globalShortcut = {
  register(accelerator, callback) {
    state.globalShortcut.registerCalls.push(accelerator);
    if (state.globalShortcut.failingAccelerators.has(accelerator)) return false;
    state.globalShortcut.registered.set(accelerator, callback);
    return true;
  },
  unregister(accelerator) {
    state.globalShortcut.unregisterCalls.push(accelerator);
    state.globalShortcut.registered.delete(accelerator);
  },
  isRegistered(accelerator) {
    return state.globalShortcut.registered.has(accelerator);
  },
};
export const screen = {
  getCursorScreenPoint: () => ({ x: 100, y: 100 }),
  getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
  getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
};
export const shell = { openExternal: async () => {} };
export class BrowserWindow {
  constructor(options) {
    this.options = options;
    this.bounds = { x: 0, y: 0, width: options.width, height: options.height };
    this.destroyed = false;
    this.visible = false;
    this.focused = false;
    const noop = () => {};
    this.webContents = {
      setWindowOpenHandler: noop,
      on: noop,
      once: noop,
      isLoading: () => false,
      send: noop,
    };
    state.windows.push(this);
  }
  isDestroyed() { return this.destroyed; }
  on() {}
  loadURL() { return Promise.resolve(); }
  getBounds() { return { ...this.bounds }; }
  setBounds(next) { this.bounds = { ...this.bounds, ...next }; }
  setAlwaysOnTop() {}
  show() { this.visible = true; this.focused = true; }
  focus() { this.focused = true; }
  hide() { this.visible = false; this.focused = false; }
  isVisible() { return this.visible; }
  isFocused() { return this.focused; }
  destroy() { this.destroyed = true; }
}
`;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') {
      return { url: 'fake-electron:module', shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'fake-electron:module') {
      return { format: 'module', source: fakeElectronSource, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const { createQuickEntryController } = await import('../src/quick-entry.js');

const DEFAULT_ACCELERATOR = getDefaultQuickEntryAccelerator();

function resetFakeState(): void {
  fakeState.globalShortcut.registered.clear();
  fakeState.globalShortcut.registerCalls = [];
  fakeState.globalShortcut.unregisterCalls = [];
  fakeState.globalShortcut.failingAccelerators.clear();
  fakeState.windows = [];
}

function withController<T>(
  run: (controller: QuickEntryController, context: { dir: string; configPath: string }) => T,
  overrides: Partial<QuickEntryControllerDeps> = {},
): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-quick-entry-controller-'));
  const configPath = path.join(dir, 'quick-entry.json');
  try {
    const controller = createQuickEntryController({
      getServerUrl: () => '',
      getUserDataDir: () => dir,
      preloadPath: '/tmp/preload.mjs',
      isQuitting: () => false,
      isSameOrigin: () => false,
      onOpenPelicanInMain: () => {},
      ...overrides,
    });
    return run(controller, { dir, configPath });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('setShortcutSuspended(true) unregisters the global shortcut while preserving prefs', () => {
  resetFakeState();
  withController((controller, { configPath }) => {
    controller.init();
    controller.updateShortcut({ accelerator: 'Control+Alt+K' });
    assert.equal(fakeState.globalShortcut.registered.has('Control+Alt+K'), true);

    const savedBefore = fs.readFileSync(configPath, 'utf8');
    fakeState.globalShortcut.unregisterCalls = [];
    controller.setShortcutSuspended(true);

    assert.deepEqual(fakeState.globalShortcut.unregisterCalls, ['Control+Alt+K']);
    assert.equal(fakeState.globalShortcut.registered.size, 0);
    assert.deepEqual(controller.getStatus(), {
      enabled: true,
      accelerator: 'Control+Alt+K',
      registered: false,
      error: null,
    });
    assert.equal(fs.readFileSync(configPath, 'utf8'), savedBefore);
  });
});

test('setShortcutSuspended(false) re-registers the persisted shortcut', () => {
  resetFakeState();
  withController((controller) => {
    controller.init();
    controller.updateShortcut({ accelerator: 'Control+Alt+K' });
    controller.setShortcutSuspended(true);
    assert.equal(fakeState.globalShortcut.registered.size, 0);

    controller.setShortcutSuspended(false);

    assert.equal(fakeState.globalShortcut.registered.has('Control+Alt+K'), true);
    assert.deepEqual(controller.getStatus(), {
      enabled: true,
      accelerator: 'Control+Alt+K',
      registered: true,
      error: null,
    });
  });
});

test('setShortcutSuspended(false) does not register when the shortcut is disabled', () => {
  resetFakeState();
  withController((controller) => {
    controller.init();
    controller.updateShortcut({ enabled: false, accelerator: 'Control+Alt+K' });
    controller.setShortcutSuspended(true);
    const callsBefore = fakeState.globalShortcut.registerCalls.length;

    controller.setShortcutSuspended(false);

    assert.equal(fakeState.globalShortcut.registerCalls.length, callsBefore);
    assert.equal(fakeState.globalShortcut.registered.size, 0);
    assert.equal(controller.getStatus().registered, false);
  });
});

test('updateShortcut clears suspension and registers the new accelerator', () => {
  resetFakeState();
  withController((controller) => {
    controller.init();
    controller.updateShortcut({ accelerator: 'Control+Alt+K' });
    controller.setShortcutSuspended(true);
    assert.equal(fakeState.globalShortcut.registered.size, 0);

    const status = controller.updateShortcut({ accelerator: 'Control+Alt+J' });

    assert.equal(fakeState.globalShortcut.registered.has('Control+Alt+J'), true);
    assert.equal(status.registered, true);
    assert.equal(status.accelerator, 'Control+Alt+J');
    assert.equal(status.error, null);

    const callsBefore = fakeState.globalShortcut.registerCalls.length;
    controller.setShortcutSuspended(false);
    assert.equal(fakeState.globalShortcut.registerCalls.length, callsBefore);
  });
});

test('updateShortcut rollback returns the previous accelerator when registration fails', () => {
  resetFakeState();
  withController((controller, { configPath }) => {
    controller.init();
    controller.updateShortcut({ accelerator: 'Control+Alt+K' });
    fakeState.globalShortcut.failingAccelerators.add('Control+Alt+L');

    const status = controller.updateShortcut({ accelerator: 'Control+Alt+L' });

    assert.equal(status.enabled, true);
    assert.equal(status.accelerator, 'Control+Alt+K');
    assert.equal(status.registered, true);
    assert.match(status.error ?? '', /系统保留|占用/);
    assert.equal(fakeState.globalShortcut.registered.has('Control+Alt+K'), true);
    assert.equal(fakeState.globalShortcut.registered.has('Control+Alt+L'), false);
    assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).accelerator, 'Control+Alt+K');
  });
});

test('updateShortcut rollback returns previous prefs when no prior shortcut could be restored', () => {
  resetFakeState();
  withController((controller) => {
    fakeState.globalShortcut.failingAccelerators.add(DEFAULT_ACCELERATOR);
    fakeState.globalShortcut.failingAccelerators.add('Control+Alt+L');
    controller.init();

    const status = controller.updateShortcut({ accelerator: 'Control+Alt+L' });

    assert.equal(status.enabled, true);
    assert.equal(status.accelerator, DEFAULT_ACCELERATOR);
    assert.equal(status.registered, false);
    assert.match(status.error ?? '', /系统保留|占用/);
  });
});

test('updateShortcut keeps format validation errors distinct from registration conflicts', () => {
  resetFakeState();
  withController((controller) => {
    controller.init();
    controller.updateShortcut({ accelerator: 'Control+Alt+K' });

    const status = controller.updateShortcut({ accelerator: 'K' });

    assert.equal(status.accelerator, 'Control+Alt+K');
    assert.equal(status.registered, true);
    assert.match(status.error ?? '', /修饰键/);
    assert.doesNotMatch(status.error ?? '', /系统保留|占用/);
    assert.equal(fakeState.globalShortcut.registered.has('Control+Alt+K'), true);
  });
});

test('updateShortcut restores the previous shortcut after a failed update while suspended', () => {
  resetFakeState();
  withController((controller) => {
    controller.init();
    controller.updateShortcut({ accelerator: 'Control+Alt+K' });
    controller.setShortcutSuspended(true);
    assert.equal(fakeState.globalShortcut.registered.size, 0);

    const status = controller.updateShortcut({ accelerator: 'K' });

    assert.equal(status.accelerator, 'Control+Alt+K');
    assert.equal(status.registered, true);
    assert.match(status.error ?? '', /修饰键/);
    assert.equal(fakeState.globalShortcut.registered.has('Control+Alt+K'), true);
  });
});

test('Quick Entry window is frameless, transparent and uses the compact height budget', () => {
  resetFakeState();
  withController((controller) => {
    controller.init();
    assert.equal(fakeState.windows.length, 1);
    const win = fakeState.windows[0];

    assert.equal(win.options.frame, false);
    assert.equal(win.options.transparent, true);
    assert.equal(win.options.backgroundColor, '#00000000');
    assert.equal(win.options.hasShadow, false);
    assert.equal(win.options.roundedCorners, false);
    assert.equal(win.options.height, 76);

    controller.resize(40);
    assert.equal(win.bounds.height, 64);

    win.bounds.height = 30;
    controller.show();
    assert.equal(win.bounds.height, 64);
  }, { getServerUrl: () => 'http://127.0.0.1:4310' });
});

test('loads saved prefs and keeps them during suspension', () => {
  resetFakeState();
  withController((controller, { configPath }) => {
    saveQuickEntryPrefs(configPath, { enabled: true, accelerator: 'Control+Alt+P' });
    controller.init();
    assert.equal(fakeState.globalShortcut.registered.has('Control+Alt+P'), true);

    controller.setShortcutSuspended(true);
    assert.equal(controller.isShortcutSuspended(), true);
    controller.setShortcutSuspended(false);
    assert.equal(controller.isShortcutSuspended(), false);

    assert.equal(fakeState.globalShortcut.registered.has('Control+Alt+P'), true);
    assert.equal(controller.getStatus().accelerator, 'Control+Alt+P');
  });
});

test('resetShortcut clears suspension and re-registers the default shortcut', () => {
  resetFakeState();
  withController((controller) => {
    controller.init();
    controller.updateShortcut({ accelerator: 'Control+Alt+K' });
    controller.setShortcutSuspended(true);
    assert.equal(controller.isShortcutSuspended(), true);

    const status = controller.resetShortcut();
    assert.equal(controller.isShortcutSuspended(), false);
    assert.equal(status.enabled, true);
    assert.equal(status.accelerator, DEFAULT_ACCELERATOR);
    assert.equal(status.registered, true);
    assert.equal(status.error, null);
    assert.equal(fakeState.globalShortcut.registered.has(DEFAULT_ACCELERATOR), true);
  });
});

test('toggling enabled off and back on handles both success and conflict', () => {
  resetFakeState();
  withController((controller, { configPath }) => {
    controller.init();
    const offStatus = controller.updateShortcut({ enabled: false });
    assert.deepEqual(offStatus, {
      enabled: false,
      accelerator: DEFAULT_ACCELERATOR,
      registered: false,
      error: null,
    });
    assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).enabled, false);

    fakeState.globalShortcut.failingAccelerators.add(DEFAULT_ACCELERATOR);
    const conflictStatus = controller.updateShortcut({ enabled: true });
    assert.equal(conflictStatus.enabled, false);
    assert.equal(conflictStatus.registered, false);
    assert.match(conflictStatus.error ?? '', /系统保留|占用/);

    fakeState.globalShortcut.failingAccelerators.delete(DEFAULT_ACCELERATOR);
    const onStatus = controller.updateShortcut({ enabled: true });
    assert.equal(onStatus.enabled, true);
    assert.equal(onStatus.registered, true);
    assert.equal(onStatus.error, null);
    assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).enabled, true);
  });
});
