import test from 'node:test';
import assert from 'node:assert/strict';
import { escapePowerShellSingleQuoted, toExtendedWindowsPath } from './win-long-path.mjs';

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
