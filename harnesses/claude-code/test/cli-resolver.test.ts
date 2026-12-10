import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  CLI_SETTING_SOURCES,
  isSdkScriptPath,
  isWindowsCmdShim,
  parseCmdShimTarget,
  resolveClaudeExecutable,
  settingSourcesForMode,
} from '../src/cli-resolver.ts';

const PATHEXT = '.COM;.EXE;.BAT;.CMD';

/** npm-style Windows `.cmd` shim content (same shape `npm` generates). */
function npmCmdShim(targetRelativeToDp0: string): string {
  return [
    '@ECHO off',
    'GOTO start',
    ':find_dp0',
    'SET dp0=%~dp0',
    'EXIT /b',
    ':start',
    'SETLOCAL',
    'CALL :find_dp0',
    '',
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ') ELSE (',
    '  SET "_prog=node"',
    '  SET PATHEXT=%PATHEXT:;.JS;=;%',
    ')',
    '',
    `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "${targetRelativeToDp0}" %*`,
    '',
  ].join('\r\n');
}

function makeTempDir(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-claude-resolver-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Identity realpath keeps the unit test hermetic (no OS symlink resolution). */
const identityRealpath = (p: string): string => p;
const missingHome = (): string => path.join(os.tmpdir(), '__sa_no_such_home__');

test('原生 .exe 直通：显式 cliPath 原样返回，kind=native', (t) => {
  const dir = makeTempDir(t);
  const exe = path.join(dir, 'claude.exe');
  fs.writeFileSync(exe, '');

  const resolved = resolveClaudeExecutable({
    cliPath: exe,
    platform: 'win32',
    env: { PATH: '', PATHEXT },
    realpath: identityRealpath,
    homedir: missingHome,
  });

  assert.ok(resolved);
  assert.equal(path.win32.normalize(resolved.path), path.win32.normalize(exe));
  assert.equal(resolved.kind, 'native');
  assert.equal(resolved.source, 'explicit');
});

test('npm claude.cmd 解包为真实 cli.js（kind=script，避免 spawn EINVAL）', (t) => {
  const dir = makeTempDir(t);
  const cliJs = path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js');
  fs.mkdirSync(path.dirname(cliJs), { recursive: true });
  fs.writeFileSync(cliJs, '// fake cli');
  const cmd = path.join(dir, 'claude.cmd');
  fs.writeFileSync(cmd, npmCmdShim('%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js'));

  const resolved = resolveClaudeExecutable({
    cliPath: cmd,
    platform: 'win32',
    env: { PATH: '', PATHEXT },
    realpath: identityRealpath,
    homedir: missingHome,
  });

  assert.ok(resolved);
  assert.equal(path.win32.normalize(resolved.path), path.win32.normalize(cliJs));
  assert.equal(resolved.kind, 'script');
  assert.equal(resolved.source, 'cmd-unwrap');
  assert.equal(path.win32.normalize(resolved.shim ?? ''), path.win32.normalize(cmd));
});

test('.cmd 包装原生 claude.exe 时解包为 .exe（kind=native）', (t) => {
  const dir = makeTempDir(t);
  const exe = path.join(dir, 'claude.exe');
  fs.writeFileSync(exe, '');
  const cmd = path.join(dir, 'claude.cmd');
  fs.writeFileSync(cmd, '@echo off\r\n"%~dp0\\claude.exe" %*\r\n');

  const resolved = resolveClaudeExecutable({
    cliPath: cmd,
    platform: 'win32',
    env: { PATH: '', PATHEXT },
    realpath: identityRealpath,
    homedir: missingHome,
  });

  assert.ok(resolved);
  assert.equal(path.win32.normalize(resolved.path), path.win32.normalize(exe));
  assert.equal(resolved.kind, 'native');
  assert.equal(resolved.source, 'cmd-unwrap');
});

test('cliPath 留空时通过 PATH 自动探测本机 claude.exe', (t) => {
  const dir = makeTempDir(t);
  const exe = path.join(dir, 'claude.exe');
  fs.writeFileSync(exe, '');

  const resolved = resolveClaudeExecutable({
    cliPath: '',
    platform: 'win32',
    env: { PATH: dir, PATHEXT },
    realpath: identityRealpath,
    homedir: missingHome,
  });

  assert.ok(resolved);
  assert.equal(path.win32.normalize(resolved.path), path.win32.normalize(exe));
  assert.equal(resolved.kind, 'native');
  assert.equal(resolved.source, 'path');
});

test('cliPath 留空时自动探测 PATH 中的 claude.cmd 并解包', (t) => {
  const dir = makeTempDir(t);
  const cliJs = path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js');
  fs.mkdirSync(path.dirname(cliJs), { recursive: true });
  fs.writeFileSync(cliJs, '// fake');
  fs.writeFileSync(
    path.join(dir, 'claude.cmd'),
    npmCmdShim('%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js'),
  );

  const resolved = resolveClaudeExecutable({
    cliPath: undefined,
    platform: 'win32',
    env: { PATH: dir, PATHEXT },
    realpath: identityRealpath,
    homedir: missingHome,
  });

  assert.ok(resolved);
  assert.equal(path.win32.normalize(resolved.path), path.win32.normalize(cliJs));
  assert.equal(resolved.kind, 'script');
  assert.equal(resolved.source, 'cmd-unwrap');
});

test('显式 cliPath 优先于 PATH 自动探测', (t) => {
  const explicitDir = makeTempDir(t);
  const pathDir = makeTempDir(t);
  const explicitExe = path.join(explicitDir, 'claude.exe');
  const pathExe = path.join(pathDir, 'claude.exe');
  fs.writeFileSync(explicitExe, '');
  fs.writeFileSync(pathExe, '');

  const resolved = resolveClaudeExecutable({
    cliPath: explicitExe,
    platform: 'win32',
    env: { PATH: pathDir, PATHEXT },
    realpath: identityRealpath,
    homedir: missingHome,
  });

  assert.ok(resolved);
  assert.equal(path.win32.normalize(resolved.path), path.win32.normalize(explicitExe));
  assert.equal(resolved.source, 'explicit');
});

test('裸命令名 cliPath 通过 PATH 解析', (t) => {
  const dir = makeTempDir(t);
  const exe = path.join(dir, 'claude.exe');
  fs.writeFileSync(exe, '');

  const resolved = resolveClaudeExecutable({
    cliPath: 'claude',
    platform: 'win32',
    env: { PATH: dir, PATHEXT },
    realpath: identityRealpath,
    homedir: missingHome,
  });

  assert.ok(resolved);
  assert.equal(path.win32.normalize(resolved.path), path.win32.normalize(exe));
  assert.equal(resolved.source, 'path');
});

test('未安装任何本机 claude 时返回 null（交由调用方回退）', (t) => {
  const dir = makeTempDir(t);
  const resolved = resolveClaudeExecutable({
    cliPath: '',
    platform: 'win32',
    env: { PATH: dir, PATHEXT },
    realpath: identityRealpath,
    homedir: missingHome,
  });
  assert.equal(resolved, null);
});

test('POSIX 下探测 PATH 中的 claude 脚本', () => {
  // Simulate POSIX with a `:`-separated PATH. The host is Windows, so avoid real
  // temp paths (a drive letter `C:` would break the colon split) and inject
  // `exists` instead.
  const claudePath = '/usr/local/bin/claude';

  const resolved = resolveClaudeExecutable({
    cliPath: '',
    platform: 'linux',
    env: { PATH: '/usr/local/bin:/usr/bin' },
    exists: (p: string) => p === claudePath,
    realpath: identityRealpath,
    homedir: missingHome,
  });

  assert.ok(resolved);
  assert.equal(resolved.path, claudePath);
  assert.equal(resolved.kind, 'native');
});

test('POSIX 下 npm 符号链接 claude -> cli.js 解析为 script', (t) => {
  const dir = makeTempDir(t);
  const cliJs = path.join(dir, 'cli.js');
  fs.writeFileSync(cliJs, '#!/usr/bin/env node\n');
  const link = path.join(dir, 'claude');
  fs.writeFileSync(link, '');

  const resolved = resolveClaudeExecutable({
    cliPath: link,
    platform: 'linux',
    env: { PATH: '' },
    // Simulate a symlink: `claude` resolves to the real cli.js.
    realpath: (p: string) => (p === link ? cliJs : p),
    homedir: missingHome,
  });

  assert.ok(resolved);
  assert.equal(path.posix.normalize(resolved.path), path.posix.normalize(cliJs));
  assert.equal(resolved.kind, 'script');
});

test('拆包工具函数：parseCmdShimTarget / isWindowsCmdShim / isSdkScriptPath', () => {
  assert.equal(isWindowsCmdShim('C:\\x\\claude.cmd'), true);
  assert.equal(isWindowsCmdShim('C:\\x\\claude.bat'), true);
  assert.equal(isWindowsCmdShim('C:\\x\\claude.exe'), false);
  assert.equal(isSdkScriptPath('cli.js'), true);
  assert.equal(isSdkScriptPath('cli.mjs'), true);
  assert.equal(isSdkScriptPath('claude.exe'), false);

  const dir = 'C:\\npm';
  const target = parseCmdShimTarget(
    path.win32.join(dir, 'claude.cmd'),
    npmCmdShim('%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js'),
    {
      env: {},
      exists: (p: string) => p.toLowerCase().endsWith('cli.js'),
    },
  );
  assert.equal(path.win32.normalize(target ?? ''), path.win32.normalize(path.win32.join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js')));
});

test('settingSources：CLI 模式包含 local，完整继承 cc-switch 设置', () => {
  assert.deepEqual([...CLI_SETTING_SOURCES], ['user', 'project', 'local']);
  assert.ok(settingSourcesForMode(true).includes('local'));
  assert.deepEqual(settingSourcesForMode(true), ['user', 'project', 'local']);
  assert.deepEqual(settingSourcesForMode(false), ['project']);
  // Must return a fresh array so callers cannot mutate the shared constant.
  assert.notEqual(settingSourcesForMode(true), settingSourcesForMode(true));
});
