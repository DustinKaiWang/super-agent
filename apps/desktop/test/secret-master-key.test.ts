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

test('resolveDesktopMasterKey: migrates legacy .master.key into sealed file and removes plaintext', () => {
  const dataDir = makeTempDir();
  const legacyKey = 'a'.repeat(64);
  const legacyPath = path.join(dataDir, LEGACY_MASTER_KEY_FILE);
  fs.writeFileSync(legacyPath, `${legacyKey}\n`);
  const safeStorage = makeFakeSafeStorage();
  const warnings: string[] = [];

  const resolved = resolveDesktopMasterKey({
    dataDir,
    safeStorage,
    warn: (message) => warnings.push(message),
  });
  assert.equal(resolved, legacyKey);
  assert.equal(safeStorage.encryptCalls, 1);
  assert.deepEqual(warnings, []);
  assert.ok(!fs.existsSync(legacyPath), 'legacy plaintext key must be removed after verified migration');

  const safePath = path.join(dataDir, SAFE_MASTER_KEY_FILE);
  assert.ok(fs.existsSync(safePath));
  assert.equal(safeStorage.decryptString(fs.readFileSync(safePath)), legacyKey);
  assert.equal(resolveDesktopMasterKey({ dataDir, safeStorage }), legacyKey);
});

test('resolveDesktopMasterKey: keeps legacy .master.key when round-trip verification mismatches', () => {
  const dataDir = makeTempDir();
  const legacyKey = 'b'.repeat(64);
  const legacyPath = path.join(dataDir, LEGACY_MASTER_KEY_FILE);
  fs.writeFileSync(legacyPath, legacyKey);
  const base = makeFakeSafeStorage();
  const warnings: string[] = [];
  const mismatching: SafeStorageLike = {
    isEncryptionAvailable: () => true,
    encryptString: (plaintext) => base.encryptString(plaintext),
    decryptString: () => 'c'.repeat(64),
  };

  const resolved = resolveDesktopMasterKey({
    dataDir,
    safeStorage: mismatching,
    warn: (message) => warnings.push(message),
  });
  assert.equal(resolved, legacyKey);
  assert.ok(fs.existsSync(legacyPath), 'legacy key must not be deleted on verification mismatch');
  assert.ok(!fs.existsSync(path.join(dataDir, SAFE_MASTER_KEY_FILE)), 'unverified sealed file must be removed');
  assert.ok(warnings.some((message) => message.includes('round-trip')));
});

test('resolveDesktopMasterKey: keeps legacy .master.key when round-trip verification throws', () => {
  const dataDir = makeTempDir();
  const legacyKey = 'd'.repeat(64);
  const legacyPath = path.join(dataDir, LEGACY_MASTER_KEY_FILE);
  fs.writeFileSync(legacyPath, legacyKey);
  const base = makeFakeSafeStorage();
  const warnings: string[] = [];
  const throwing: SafeStorageLike = {
    isEncryptionAvailable: () => true,
    encryptString: (plaintext) => base.encryptString(plaintext),
    decryptString: () => {
      throw new Error('decrypt failed');
    },
  };

  const resolved = resolveDesktopMasterKey({
    dataDir,
    safeStorage: throwing,
    warn: (message) => warnings.push(message),
  });
  assert.equal(resolved, legacyKey);
  assert.ok(fs.existsSync(legacyPath), 'legacy key must not be deleted when verification throws');
  assert.ok(!fs.existsSync(path.join(dataDir, SAFE_MASTER_KEY_FILE)), 'unverified sealed file must be removed');
  assert.ok(warnings.some((message) => message.includes('round-trip')));
});

test('resolveDesktopMasterKey: removes redundant legacy .master.key when keys match', () => {
  const dataDir = makeTempDir();
  const key = 'e'.repeat(64);
  const safeStorage = makeFakeSafeStorage();
  const safePath = path.join(dataDir, SAFE_MASTER_KEY_FILE);
  const legacyPath = path.join(dataDir, LEGACY_MASTER_KEY_FILE);
  fs.writeFileSync(safePath, safeStorage.encryptString(key));
  fs.writeFileSync(legacyPath, `${key}\n`);
  const warnings: string[] = [];

  const resolved = resolveDesktopMasterKey({
    dataDir,
    safeStorage,
    warn: (message) => warnings.push(message),
  });
  assert.equal(resolved, key);
  assert.equal(safeStorage.encryptCalls, 1, 'existing sealed key must not be re-encrypted');
  assert.ok(!fs.existsSync(legacyPath), 'matching legacy key should be cleaned up');
  assert.deepEqual(warnings, []);
});

test('resolveDesktopMasterKey: preserves legacy .master.key and warns when keys differ', () => {
  const dataDir = makeTempDir();
  const safeKey = 'f'.repeat(64);
  const legacyKey = '1'.repeat(64);
  const safeStorage = makeFakeSafeStorage();
  const safePath = path.join(dataDir, SAFE_MASTER_KEY_FILE);
  const legacyPath = path.join(dataDir, LEGACY_MASTER_KEY_FILE);
  fs.writeFileSync(safePath, safeStorage.encryptString(safeKey));
  fs.writeFileSync(legacyPath, legacyKey);
  const warnings: string[] = [];

  const resolved = resolveDesktopMasterKey({
    dataDir,
    safeStorage,
    warn: (message) => warnings.push(message),
  });
  assert.equal(resolved, safeKey);
  assert.ok(fs.existsSync(legacyPath), 'differing legacy key must never be deleted');
  assert.equal(fs.readFileSync(legacyPath, 'utf8'), legacyKey);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? '', /differs/i);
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

test('resolveDesktopMasterKey: safeStorage unavailable keeps legacy .master.key untouched', () => {
  const dataDir = makeTempDir();
  const legacyKey = '2'.repeat(64);
  const legacyPath = path.join(dataDir, LEGACY_MASTER_KEY_FILE);
  fs.writeFileSync(legacyPath, legacyKey);
  const warnings: string[] = [];

  const result = resolveDesktopMasterKey({
    dataDir,
    safeStorage: makeFakeSafeStorage(false),
    warn: (message) => warnings.push(message),
  });
  assert.equal(result, undefined);
  assert.ok(fs.existsSync(legacyPath));
  assert.equal(fs.readFileSync(legacyPath, 'utf8'), legacyKey);
  assert.ok(!fs.existsSync(path.join(dataDir, SAFE_MASTER_KEY_FILE)));
  assert.equal(warnings.length, 1);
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
