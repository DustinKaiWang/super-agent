import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  LEGACY_MASTER_KEY_FILE,
  resolveDesktopDataDir,
  resolveDesktopMasterKey,
  SAFE_MASTER_KEY_FILE,
  type SafeStorageLike,
} from '../src/secret-master-key.js';

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sa-master-key-'));
}

/** Reversible fake seal so tests can assert plaintext never lands on disk. */
function makeFakeSafeStorage(available = true): SafeStorageLike & { encryptCalls: number } {
  const state = { encryptCalls: 0 };
  const prefix = 'sealed:';
  return {
    get encryptCalls() {
      return state.encryptCalls;
    },
    isEncryptionAvailable: () => available,
    encryptString: (plaintext: string) => {
      state.encryptCalls += 1;
      return Buffer.from(prefix + Buffer.from(plaintext, 'utf8').toString('base64'), 'utf8');
    },
    decryptString: (encrypted: Buffer) => {
      const text = encrypted.toString('utf8');
      if (!text.startsWith(prefix)) throw new Error('bad ciphertext');
      return Buffer.from(text.slice(prefix.length), 'base64').toString('utf8');
    },
  };
}

test('resolveDesktopMasterKey: generates and seals a new key, then reloads it', () => {
  const dataDir = makeTempDir();
  const safeStorage = makeFakeSafeStorage();

  const generated = resolveDesktopMasterKey({ dataDir, safeStorage });
  assert.ok(generated);
  assert.match(generated, /^[0-9a-f]{64}$/);

  const safePath = path.join(dataDir, SAFE_MASTER_KEY_FILE);
  assert.ok(fs.existsSync(safePath));
  assert.ok(!fs.existsSync(path.join(dataDir, LEGACY_MASTER_KEY_FILE)));
  // Plaintext key must never be written to disk.
  assert.ok(!fs.readFileSync(safePath, 'utf8').includes(generated));
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(safePath).mode & 0o777, 0o600);
  }

  const reloaded = resolveDesktopMasterKey({ dataDir, safeStorage });
  assert.equal(reloaded, generated);
  assert.equal(safeStorage.encryptCalls, 1, 'existing sealed key must not be re-encrypted');
});

test('resolveDesktopMasterKey: migrates legacy .master.key into sealed file', () => {
  const dataDir = makeTempDir();
  const legacyKey = 'a'.repeat(64);
  fs.writeFileSync(path.join(dataDir, LEGACY_MASTER_KEY_FILE), `${legacyKey}\n`);
  const safeStorage = makeFakeSafeStorage();

  const resolved = resolveDesktopMasterKey({ dataDir, safeStorage });
  assert.equal(resolved, legacyKey);
  assert.equal(safeStorage.encryptCalls, 1);

  const safePath = path.join(dataDir, SAFE_MASTER_KEY_FILE);
  assert.ok(fs.existsSync(safePath));
  assert.equal(safeStorage.decryptString(fs.readFileSync(safePath)), legacyKey);
  assert.equal(resolveDesktopMasterKey({ dataDir, safeStorage }), legacyKey);
});

test('resolveDesktopMasterKey: returns undefined when safeStorage unavailable', () => {
  const dataDir = makeTempDir();
  const warnings: string[] = [];
  const unavailable = makeFakeSafeStorage(false);

  const result = resolveDesktopMasterKey({
    dataDir,
    safeStorage: unavailable,
    warn: (message) => warnings.push(message),
  });
  assert.equal(result, undefined);
  assert.equal(unavailable.encryptCalls, 0);
  assert.equal(warnings.length, 1);
  assert.ok(!fs.existsSync(path.join(dataDir, SAFE_MASTER_KEY_FILE)));

  const missing = resolveDesktopMasterKey({
    dataDir,
    warn: (message) => warnings.push(message),
  });
  assert.equal(missing, undefined);
});

test('resolveDesktopMasterKey: returns undefined when decryption fails', () => {
  const dataDir = makeTempDir();
  fs.writeFileSync(path.join(dataDir, SAFE_MASTER_KEY_FILE), Buffer.from('corrupt'));
  const warnings: string[] = [];
  const result = resolveDesktopMasterKey({
    dataDir,
    safeStorage: makeFakeSafeStorage(),
    warn: (message) => warnings.push(message),
  });
  assert.equal(result, undefined);
  assert.equal(warnings.length, 1);
});

test('resolveDesktopDataDir: platform layouts use path joins, no hardcoded separators', () => {
  assert.equal(
    resolveDesktopDataDir({ env: { SUPER_AGENT_DATA_DIR: '/custom' }, platform: 'linux', homedir: '/home/u' }),
    path.join(path.resolve('/custom'), 'data'),
  );
  assert.equal(
    resolveDesktopDataDir({
      env: { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' },
      platform: 'win32',
      homedir: 'C:\\Users\\u',
    }),
    path.join('C:\\Users\\u\\AppData\\Local', 'SuperAgent', 'data'),
  );
  assert.equal(
    resolveDesktopDataDir({ env: {}, platform: 'darwin', homedir: '/Users/u' }),
    path.join('/Users/u', 'Library', 'Application Support', 'SuperAgent', 'data'),
  );
  assert.equal(
    resolveDesktopDataDir({ env: { XDG_DATA_HOME: '/xdg' }, platform: 'linux', homedir: '/home/u' }),
    path.join('/xdg', 'super-agent', 'data'),
  );
  assert.equal(
    resolveDesktopDataDir({
      env: { XDG_DATA_HOME: '/xdg', SUPER_AGENT_ENV: 'dev' },
      platform: 'linux',
      homedir: '/home/u',
    }),
    path.join('/xdg', 'super-agent-dev', 'data'),
  );
});
