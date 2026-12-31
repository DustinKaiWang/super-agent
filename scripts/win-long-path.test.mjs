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

test('desktop bootstrap uses Application.Run, Shown worker start, Timer close fallback, deferred oldDir cleanup, custom progress bar, and bootstrap.log', () => {
  const src = fs.readFileSync(
    path.join(__dirname, 'win-desktop/SuperAgentDesktopBootstrap.cs'),
    'utf8',
  );

  // Standard message loop + Shown-triggered worker + no ShowDialog race.
  assert.match(src, /Application\.Run\(form\)/);
  assert.match(src, /form\.Shown\s*\+=/);
  assert.doesNotMatch(src, /\.ShowDialog\(/);

  // 100ms WinForms Timer fallback checking _workDone.
  assert.match(src, /new System\.Windows\.Forms\.Timer\(\)/);
  assert.match(src, /_timer\.Interval\s*=\s*100;/);
  assert.match(src, /private volatile bool _workDone;/);
  assert.match(src, /if \(_workDone\)/);
  assert.match(src, /FinishAndClose\(\);/);
  assert.match(src, /OnFormClosed\(/);
  assert.match(src, /protected override void Dispose\(bool disposing\)/);

  // Deferred oldDir cleanup after Launch().
  const launchIdx = src.indexOf('Launch(appExe, appDir, args);', src.indexOf('Application.Run(form)'));
  const cleanupIdx = src.indexOf('if (movedOld)', launchIdx);
  assert.ok(launchIdx > 0 && cleanupIdx > launchIdx, 'oldDir cleanup must run after Launch()');
  const prepareMatch = src.match(/private static bool PrepareAndSwap\([\s\S]*?\n    \}/);
  assert.ok(prepareMatch, 'expected PrepareAndSwap returning bool movedOld');
  const swapIdx = prepareMatch[0].indexOf('Directory.Move(stageDir, appDir);');
  assert.ok(swapIdx > 0);
  const afterSwap = prepareMatch[0].slice(swapIdx);
  assert.doesNotMatch(afterSwap, /DeleteDirectoryBestEffort\(oldDir\)/);

  // Custom-painted progress bar instead of ProgressBarStyle.Marquee.
  assert.doesNotMatch(src, /ProgressBarStyle\.Marquee/);
  assert.doesNotMatch(src, /new ProgressBar\(/);
  assert.match(src, /Color\.FromArgb\(0x24,\s*0x26,\s*0x2C\)/);
  assert.match(src, /Color\.FromArgb\(0x38,\s*0xBD,\s*0xF8\)/);
  assert.match(src, /"Launching Super Agent\.\.\."/);

  // Best-effort bootstrap.log with 128KB cap and lifecycle markers.
  assert.match(src, /bootstrap\.log/);
  assert.match(src, /MaxLogBytes\s*=\s*128\s*\*\s*1024/);
  for (const eventName of [
    'start',
    'fast-path',
    'splash-shown',
    'extract-start',
    'extract-done',
    'swap-done',
    'splash-closed',
    'launched',
    'old-cleanup-done',
  ]) {
    assert.match(src, new RegExp(`LogEvent\\("${eventName}"\\)`));
  }

  // KillRunningFromDir kills entire process tree via taskkill /PID <pid> /T /F
  // and keeps the Local\ mutex unchanged.
  assert.match(src, /MutexName\s*=\s*@"Local\\SuperAgentDesktop_Bootstrap"/);
  assert.match(src, /psi\.FileName\s*=\s*"taskkill"/);
  assert.match(src, /"\/PID "\s*\+\s*pid\s*\+\s*" \/T \/F"/);
  assert.match(src, /psi\.CreateNoWindow\s*=\s*true;/);
  assert.match(src, /psi\.UseShellExecute\s*=\s*false;/);
  assert.match(src, /KillProcessTree\(p\.Id\)/);

  // PrepareAndSwap retries moving appDir -> oldDir and never falls back to
  // deleting appDir in place when the move keeps failing.
  assert.doesNotMatch(prepareMatch[0], /DeleteDirectoryWithRetry\(appDir\)/);
  assert.match(prepareMatch[0], /KillRunningFromDir\(appDir\)/);
  assert.match(prepareMatch[0], /if \(!movedOld\)/);
  assert.match(prepareMatch[0], /DeleteDirectoryBestEffort\(stageDir\)/);
  assert.match(prepareMatch[0], /旧版本已保留完好/);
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
