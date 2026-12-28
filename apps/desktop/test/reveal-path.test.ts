import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { resolveRevealAction, resolveRevealPath } from '../src/reveal-path.js';

// Pure string math only — Windows/POSIX paths are normalized with their own
// flavour and existence is injected, so nothing here touches the host fs.
const WIN_FILE = path.win32.normalize('D:/a/b.ts');
const WIN_DIR = path.win32.dirname(WIN_FILE);
const WIN_TRAILING_DIR = path.win32.normalize('C:/Users/dev/AppData/Local/Temp/sa-e2e-screenshots');
const POSIX_FILE = path.posix.normalize('/Users/dev/notes.md');
const POSIX_DIR = path.posix.normalize('/Users/dev/shots');

/** An `exists` probe that must never be called for rejected inputs. */
const neverExists = (): boolean => {
  throw new Error('exists must not be called for rejected input');
};

test('accepts an existing Windows absolute path (normalized)', () => {
  const seen: string[] = [];
  const result = resolveRevealPath('D:/a/b.ts', {
    exists: (candidate) => {
      seen.push(candidate);
      return candidate === WIN_FILE;
    },
    isDirectory: () => false,
  });
  assert.equal(result, WIN_FILE);
  assert.deepEqual(seen, [WIN_FILE]);
});

test('returns open-dir for an existing directory including trailing separators', () => {
  const winResult = resolveRevealAction('C:\\Users\\dev\\AppData\\Local\\Temp\\sa-e2e-screenshots\\', {
    exists: (candidate) => candidate === WIN_TRAILING_DIR,
    isDirectory: (candidate) => candidate === WIN_TRAILING_DIR,
  });
  assert.deepEqual(winResult, { action: 'open-dir', target: WIN_TRAILING_DIR });

  const posixResult = resolveRevealAction('/Users/dev/shots/', {
    exists: (candidate) => candidate === POSIX_DIR,
    isDirectory: (candidate) => candidate === POSIX_DIR,
  });
  assert.deepEqual(posixResult, { action: 'open-dir', target: POSIX_DIR });
});

test('returns reveal-file for an existing file (never open-dir)', () => {
  const winResult = resolveRevealAction('D:/a/b.ts', {
    exists: (candidate) => candidate === WIN_FILE,
    isDirectory: () => false,
  });
  assert.deepEqual(winResult, { action: 'reveal-file', target: WIN_FILE });

  const posixResult = resolveRevealAction('/Users/dev/notes.md', {
    exists: (candidate) => candidate === POSIX_FILE,
    isDirectory: () => false,
  });
  assert.deepEqual(posixResult, { action: 'reveal-file', target: POSIX_FILE });
});

test('falls back to the parent directory with reveal-file when only the parent exists', () => {
  const missingFile = path.win32.normalize('D:/a/missing.ts');
  const result = resolveRevealAction('D:/a/missing.ts', {
    exists: (candidate) => candidate === WIN_DIR,
    isDirectory: (candidate) => candidate === WIN_DIR,
  });
  assert.deepEqual(result, { action: 'reveal-file', target: WIN_DIR });
  assert.notEqual(result?.target, missingFile);
});

test('returns null when neither the target nor its parent exists', () => {
  assert.equal(resolveRevealPath('D:/a/missing.ts', { exists: () => false }), null);
  assert.equal(resolveRevealPath('/nope/missing.ts', { exists: () => false }), null);
});

test('rejects relative, UNC, NUL, empty and non-string inputs without probing fs', () => {
  const badInputs: unknown[] = [
    'relative/path.txt',
    '..\\escape.txt',
    '\\\\server\\share\\a.exe',
    '//server/share/a.exe',
    'D:/a\0b',
    '',
    undefined,
    null,
    123,
  ];
  for (const bad of badInputs) {
    assert.equal(resolveRevealPath(bad, { exists: neverExists }), null, String(bad));
    assert.equal(resolveRevealAction(bad, { exists: neverExists }), null, String(bad));
  }
});
