import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { escapePowerShellSingleQuoted, toExtendedWindowsPath } from './win-long-path.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

test('prefixes ordinary drive-absolute Windows paths', () => {
  assert.equal(
    toExtendedWindowsPath('C:\\Users\\dev\\repo\\apps\\desktop\\dist\\win-unpacked'),
    '\\\\?\\C:\\Users\\dev\\repo\\apps\\desktop\\dist\\win-unpacked',
  );
  assert.equal(toExtendedWindowsPath('d:/work/app'), '\\\\?\\d:\\work\\app');
});

test('leaves already-prefixed extended and device paths unchanged', () => {
  assert.equal(
    toExtendedWindowsPath('\\\\?\\C:\\very\\long\\path'),
    '\\\\?\\C:\\very\\long\\path',
  );
  assert.equal(
    toExtendedWindowsPath('\\\\?\\UNC\\server\\share\\path'),
    '\\\\?\\UNC\\server\\share\\path',
  );
  assert.equal(toExtendedWindowsPath('\\\\.\\PhysicalDrive0'), '\\\\.\\PhysicalDrive0');
});

test('converts UNC paths to \\\\?\\UNC\\ form', () => {
  assert.equal(
    toExtendedWindowsPath('\\\\server\\share\\dir\\file.txt'),
    '\\\\?\\UNC\\server\\share\\dir\\file.txt',
  );
  assert.equal(
    toExtendedWindowsPath('//server/share/dir'),
    '\\\\?\\UNC\\server\\share\\dir',
  );
});

test('preserves spaces and single quotes in paths', () => {
  assert.equal(
    toExtendedWindowsPath("C:\\Program Files\\O'Brien\\Super Agent\\app"),
    "\\\\?\\C:\\Program Files\\O'Brien\\Super Agent\\app",
  );
  assert.equal(
    toExtendedWindowsPath("\\\\server\\share\\O'Brien\\dir with space"),
    "\\\\?\\UNC\\server\\share\\O'Brien\\dir with space",
  );
});

test('does not prefix relative or empty paths', () => {
  assert.equal(toExtendedWindowsPath('relative\\dir'), 'relative\\dir');
  assert.equal(toExtendedWindowsPath('.\\win-unpacked'), '.\\win-unpacked');
  assert.equal(toExtendedWindowsPath('C:relative'), 'C:relative');
  assert.equal(toExtendedWindowsPath(''), '');
});

test('escapes single quotes for PowerShell single-quoted literals', () => {
  assert.equal(escapePowerShellSingleQuoted("C:\\O'Brien\\app"), "C:\\O''Brien\\app");
  assert.equal(escapePowerShellSingleQuoted("a''b"), "a''''b");
  assert.equal(
    escapePowerShellSingleQuoted(toExtendedWindowsPath("C:\\O'Brien\\dir with space")),
    "\\\\?\\C:\\O''Brien\\dir with space",
  );
  assert.equal(escapePowerShellSingleQuoted('plain'), 'plain');
});

for (const [label, relPath] of [
  ['desktop bootstrap', 'win-desktop/SuperAgentDesktopBootstrap.cs'],
  ['node bootstrap', 'win-tray/SuperAgentNodeBootstrap.cs'],
]) {
  test(`${label} uses TargetFramework, AppContext switches, and kernel32 long-path IO`, () => {
    const src = fs.readFileSync(path.join(__dirname, relPath), 'utf8');
    assert.match(src, /TargetFramework\("\.NETFramework,Version=v4\.7\.2"\)/);
    assert.match(src, /ConfigureLongPathSwitches\(\);/);
    assert.match(src, /Switch\.System\.IO\.UseLegacyPathHandling/);
    assert.match(src, /Switch\.System\.IO\.BlockLongPaths/);
    assert.match(src, /LongPathThreshold\s*=\s*248/);
    assert.match(src, /NormalizeZipEntryPath\(/);
    assert.match(src, /CreateDirectoryW\(/);
    assert.match(src, /CreateFileW\(/);
    assert.match(src, /DeleteTree\(/);
    assert.doesNotMatch(src, /ForIo\(/);
    assert.doesNotMatch(src, /Directory\.Delete\(dir,\s*true\)/);
  });
}

test('desktop bootstrap reads splash version from BuildInfo.Version', () => {
  const src = fs.readFileSync(
    path.join(__dirname, 'win-desktop/SuperAgentDesktopBootstrap.cs'),
    'utf8',
  );
  assert.match(src, /"Updating to v"\s*\+\s*BuildInfo\.Version/);
  assert.match(src, /"Super Agent v"\s*\+\s*BuildInfo\.Version/);
});

test('bundle-node-linux prunes only declaration and sourcemap files inside node_modules', () => {
  const src = fs.readFileSync(path.join(__dirname, 'bundle-node-linux.mjs'), 'utf8');
  const match = src.match(/const NODE_MODULES_NOISE_RE = (\/.*\/[a-z]*);/);
  assert.ok(match, 'expected NODE_MODULES_NOISE_RE definition');
  const patternMatch = match[1].match(/^\/(.*)\/([a-z]*)$/);
  assert.ok(patternMatch);
  const re = new RegExp(patternMatch[1], patternMatch[2]);

  for (const name of ['index.d.ts', 'foo.d.ts.map', 'index.js.map', 'mod.cjs.map', 'mod.mjs.map']) {
    assert.equal(re.test(name), true, `should prune ${name}`);
  }
  for (const name of ['index.js', 'index.mjs', 'index.cjs', 'package.json', 'addon.node', 'run.sh', 'lib.wasm', 'notes.md']) {
    assert.equal(re.test(name), false, `must keep runtime file ${name}`);
  }
});
