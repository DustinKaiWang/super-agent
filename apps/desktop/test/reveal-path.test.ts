import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { resolveRevealPath } from '../src/reveal-path.js';

// Pure string math only — Windows/POSIX paths are normalized with their own
// flavour and existence is injected, so nothing here touches the host fs.
const WIN_FILE = path.win32.normalize('D:/a/b.ts');
const WIN_DIR = path.win32.dirname(WIN_FILE);
const POSIX_FILE = path.posix.normalize('/Users/dev/notes.md');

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
  });
  assert.equal(result, WIN_FILE);
  assert.deepEqual(seen, [WIN_FILE]);
});

test('accepts an existing POSIX absolute path (normalized)', () => {
  const result = resolveRevealPath('/Users/dev/notes.md', {
    exists: (candidate) => candidate === POSIX_FILE,
  });
  assert.equal(result, POSIX_FILE);
});

test('falls back to the parent directory when only it exists', () => {
  const missingFile = path.win32.normalize('D:/a/missing.ts');
  const result = resolveRevealPath('D:/a/missing.ts', { exists: (candidate) => candidate === WIN_DIR });
  assert.equal(result, WIN_DIR);
  assert.notEqual(result, missingFile);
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
  }
});
