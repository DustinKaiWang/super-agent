import { execSync, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { escapePowerShellSingleQuoted, toExtendedWindowsPath } from './win-long-path.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
// Packaging must never fetch Playwright browser kernels; only the app asks explicitly.
process.env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD = '1';

function run(cmd) {
  console.log(`> ${cmd}`);
  execSync(cmd, { cwd: ROOT, stdio: 'inherit' });
}

function runExe(file, args) {
  console.log(`> ${file} ${args.join(' ')}`);
  execFileSync(file, args, { cwd: ROOT, stdio: 'inherit' });
}

function compressDir(srcDir, destZip) {
  console.log(`> ZipFile.CreateFromDirectory ${srcDir} -> ${destZip} (Fastest)`);
  // Same long-path handling as bundle-desktop-win.mjs: Compress-Archive in
  // PowerShell 5.1 hits MAX_PATH on deep trees when LongPathsEnabled=0, so use
  // .NET ZipFile with absolute \\?\ extended-length paths instead.
  const psSrc = escapePowerShellSingleQuoted(toExtendedWindowsPath(path.resolve(srcDir)));
  const psDest = escapePowerShellSingleQuoted(toExtendedWindowsPath(path.resolve(destZip)));
  fs.rmSync(destZip, { force: true }); // preserve Compress-Archive -Force semantics
  const script =
    'Add-Type -AssemblyName System.IO.Compression.FileSystem; ' +
    `[System.IO.Compression.ZipFile]::CreateFromDirectory('${psSrc}','${psDest}',` +
    '[System.IO.Compression.CompressionLevel]::Fastest,$false)';
  execFileSync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script],
    { cwd: ROOT, stdio: 'inherit' },
  );
}

// ---------------------------------------------------------------------------
// NTFS junction/symlink materialization.
//
// `pnpm deploy --legacy --prod` leaves node_modules full of junctions/symlinks
// (top-level packages -> .pnpm store). `Compress-Archive` and the bootstrap's
// ZipArchive extraction drop them, so the extracted app tree cannot resolve
// packages (`ERR_MODULE_NOT_FOUND: Cannot find package '@hono/node-server'`).
// We therefore rewrite every deployed node_modules into a plain real-file tree
// (fs.cpSync dereference) before it is zipped into the payload, and fail the
// build if any reparse point still remains.
// ---------------------------------------------------------------------------
function isReparsePoint(fullPath) {
  try {
    // lstat reports NTFS junctions as symbolic links on Windows; more reliable
    // than Dirent.isSymbolicLink() across Node versions.
    return fs.lstatSync(fullPath).isSymbolicLink();
  } catch {
    return false;
  }
}

function containsReparsePoint(dir) {
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isSymbolicLink() || isReparsePoint(full)) return true;
      if (entry.isDirectory()) stack.push(full);
    }
  }
  return false;
}

function dereferenceDir(dir, label) {
  if (!fs.existsSync(dir)) return;
  if (!containsReparsePoint(dir)) {
    console.log(`> no junctions/symlinks in ${label}: ${dir}`);
    return;
  }
  console.log(`> materializing junctions/symlinks in ${label}: ${dir}`);
  const real = dir + '.real';
  fs.rmSync(real, { recursive: true, force: true });
  try {
    fs.cpSync(dir, real, { recursive: true, dereference: true });
  } catch (err) {
    fs.rmSync(real, { recursive: true, force: true });
    throw new Error(`failed to dereference ${label} (${dir}): ${err.message}`);
  }
  fs.rmSync(dir, { recursive: true, force: true });
  fs.renameSync(real, dir);
  if (containsReparsePoint(dir)) {
    throw new Error(`junctions/symlinks still present after dereference in ${label}: ${dir}`);
  }
}

// ---------------------------------------------------------------------------
// Bundled platform skills (apps/server/bundled-skills).
//
// The server locates them via `resolveBundledSkillsDir()`, i.e.
// `<dist>/../bundled-skills`, so they must sit next to apps/server/dist in the
// packaged tree — otherwise the app boots fine but ships without its builtin
// skills and fails only at runtime, on a user's machine.
// ---------------------------------------------------------------------------
const BUNDLED_SKILLS_SRC = path.join(ROOT, 'apps', 'server', 'bundled-skills');
// Ship runtime files only: drop unit-test suites and OS metadata.
const BUNDLED_SKILLS_EXCLUDE = /(?:\.test\.mjs|^\.DS_Store)$/i;
const BUNDLED_SKILLS_REQUIRED = [
  'bundled-skills/harness-model-benchmark/SKILL.md',
  'bundled-skills/goal-planning/SKILL.md',
  'bundled-skills/file-inspector/SKILL.md',
  'bundled-skills/file-inspector/scripts/_zip.mjs',
  'bundled-skills/file-inspector/scripts/inspect-office.mjs',
  'bundled-skills/file-inspector/scripts/_dxf-parser.mjs',
  'bundled-skills/file-inspector/scripts/inspect-dwg.mjs',
  'bundled-skills/file-inspector/scripts/inspect-pdf.mjs',
  'bundled-skills/file-inspector/scripts/sdk.mjs',
];
// Optional decoders the file-inspector scripts probe at runtime: they must come
// along through `pnpm deploy --legacy --prod`, not be assumed from the host.
const BUNDLED_SKILLS_REQUIRED_DEPS = [
  'pdfjs-dist/package.json',
  '@mlightcad/libredwg-web/package.json',
];

function copyBundledSkills(srcDir, destDir) {
  if (!fs.existsSync(srcDir)) {
    throw new Error(`bundled-skills source missing: ${srcDir}`);
  }
  fs.rmSync(destDir, { recursive: true, force: true });
  fs.cpSync(srcDir, destDir, {
    recursive: true,
    dereference: true, // keep the tree link-free, like the deployed node_modules
    filter: (src) => !BUNDLED_SKILLS_EXCLUDE.test(path.basename(src)),
  });
  console.log(`> bundled skills copied: ${destDir}`);
}

// Collect files whose basename matches `pattern` (dirs walked, links not followed).
function findFilesByPattern(dir, pattern) {
  const hits = [];
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (pattern.test(entry.name)) hits.push(full);
    }
  }
  return hits;
}

// ---------------------------------------------------------------------------
// Native package pruning and harness assertions.
//
// @anthropic-ai/claude-agent-sdk ships ~313 MB platform-native binaries
// (`claude-agent-sdk-{win32,darwin,linux}-*`) even though the adapter now
// shells out to the external `claude` CLI; pi's optional
// `@mariozechner/clipboard*` is unnecessary in headless runs. Drop them so
// every bundle stays pure JS/WASM and a Windows cross-build for Linux cannot
// leak `claude.exe`.
// ---------------------------------------------------------------------------
const CLAUDE_NATIVE_BIN_RE = /^(?:@anthropic-ai\+)?claude-agent-sdk-(?:win32|darwin|linux)-/;
const CLIPBOARD_NATIVE_RE = /^(?:@mariozechner\+)?clipboard(?:$|[-@])/;
const NATIVE_PACKAGE_SCOPES = new Set(['@anthropic-ai', '@mariozechner', '.pnpm']);

function findNativePackageDirs(nodeModulesDir, patterns) {
  const hits = [];
  if (!fs.existsSync(nodeModulesDir)) return hits;
  const stack = [nodeModulesDir];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    const inScope = NATIVE_PACKAGE_SCOPES.has(path.basename(current));
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const full = path.join(current, entry.name);
      if (inScope && patterns.some((re) => re.test(entry.name))) {
        hits.push(full);
        continue;
      }
      stack.push(full);
    }
  }
  return hits;
}

function pruneNativePackages(nodeModulesDir, label, patterns) {
  if (!fs.existsSync(nodeModulesDir)) return;
  const hits = findNativePackageDirs(nodeModulesDir, patterns);
  if (hits.length === 0) {
    console.log(`> no native packages to prune in ${label}`);
    return;
  }
  for (const dir of hits) {
    console.log(`> pruned native package in ${label}: ${path.relative(nodeModulesDir, dir)}`);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function assertNoNativePackages(nodeModulesDir, label, patterns, what) {
  const leftover = findNativePackageDirs(nodeModulesDir, patterns);
  if (leftover.length > 0) {
    throw new Error(
      `${what} still present in ${label}: ${leftover
        .map((d) => path.relative(nodeModulesDir, d))
        .join(', ')}`,
    );
  }
}

function assertClaudeCodeHarness(harnessDir, label) {
  const nodeModulesDir = path.join(harnessDir, 'node_modules');
  assertNoNativePackages(
    nodeModulesDir,
    label,
    [CLAUDE_NATIVE_BIN_RE],
    'claude-agent-sdk native binary package',
  );
  if (!fs.existsSync(path.join(nodeModulesDir, '@anthropic-ai', 'claude-agent-sdk'))) {
    throw new Error(`@anthropic-ai/claude-agent-sdk main package missing from ${label}`);
  }
  console.log(`> claude-code harness verified in ${label}: pure JS SDK, no native binaries`);
}

function assertPiHarness(harnessDir, label) {
  for (const rel of ['manifest.json', 'dist/index.js']) {
    if (!fs.existsSync(path.join(harnessDir, rel))) {
      throw new Error(`pi harness missing ${rel} in ${label}`);
    }
  }
  assertNoNativePackages(
    path.join(harnessDir, 'node_modules'),
    label,
    [CLIPBOARD_NATIVE_RE],
    '@mariozechner/clipboard native package',
  );
  console.log(`> pi harness verified in ${label}: manifest/dist present, no native clipboard`);
}

/**
 * Fail the build when a required bundled skill file or decoder dependency is
 * absent from the staged bundle; a silently incomplete payload only shows up at
 * runtime as "skill not found".
 */
function assertBundledSkills(bundleRoot, nodeModulesDir, label) {
  for (const rel of BUNDLED_SKILLS_REQUIRED) {
    if (!fs.existsSync(path.join(bundleRoot, rel))) {
      throw new Error(`bundled skill file missing from ${label}: ${rel}`);
    }
  }
  // Decoder deps are probed at runtime and degrade to the builtin engine, so a
  // missing one is only fatal when the deployed package actually declares it
  // (declared-but-not-shipped means a real packaging defect).
  let declaredDeps = {};
  try {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(nodeModulesDir, '..', 'package.json'), 'utf8'),
    );
    declaredDeps = { ...(manifest.dependencies ?? {}), ...(manifest.optionalDependencies ?? {}) };
  } catch {
    declaredDeps = {};
  }
  for (const rel of BUNDLED_SKILLS_REQUIRED_DEPS) {
    const pkgName = rel.split('/').slice(0, rel.startsWith('@') ? 2 : 1).join('/');
    if (fs.existsSync(path.join(nodeModulesDir, rel))) continue;
    if (declaredDeps[pkgName]) {
      throw new Error(`bundled skill dependency declared but not shipped (${label}): ${rel}`);
    }
    console.warn(`! optional skill decoder absent in ${label}: ${pkgName} (builtin fallback)`);
  }
  const libredwgDir = path.join(nodeModulesDir, '@mlightcad', 'libredwg-web');
  if (fs.existsSync(libredwgDir) && findFilesByPattern(libredwgDir, /\.wasm$/i).length === 0) {
    console.warn(`! no .wasm payload under ${libredwgDir} — DWG WASM decoding would degrade`);
  }
  const leaked = findFilesByPattern(path.join(bundleRoot, 'bundled-skills'), /\.test\.mjs$/i);
  if (leaked.length > 0) {
    throw new Error(`*.test.mjs leaked into the bundle: ${leaked.join(', ')}`);
  }
  console.log(
    `> bundled skills verified in ${label}: ${BUNDLED_SKILLS_REQUIRED.length} files, ` +
      `${BUNDLED_SKILLS_REQUIRED_DEPS.length} decoder deps`,
  );
}

// ---------------------------------------------------------------------------
// Version resolution: --version=x.y.z > root package.json > node-daemon package.json
// ---------------------------------------------------------------------------
function readPkgVersion(relPath) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, relPath), 'utf8'));
    return typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : null;
  } catch {
    return null;
  }
}

function argVersion() {
  const eq = process.argv.find((a) => a.startsWith('--version='));
  if (eq) return eq.slice('--version='.length).trim() || null;
  const idx = process.argv.indexOf('--version');
  if (idx >= 0 && process.argv[idx + 1] && !process.argv[idx + 1].startsWith('--')) {
    return process.argv[idx + 1].trim() || null;
  }
  return null;
}

// Drop a possible leading "v" so the version matches package.json semantics
// and the versioned artifact name stays well-formed.
function normalizeVersion(v) {
  return v ? v.replace(/^v/i, '') : v;
}

const VERSION =
  normalizeVersion(argVersion()) ||
  normalizeVersion(readPkgVersion('package.json')) ||
  normalizeVersion(readPkgVersion('apps/node-daemon/package.json')) ||
  '0.0.0';

function assemblyVersion(v) {
  const nums = (String(v).match(/\d+/g) || []).slice(0, 4).map((n) => Number.parseInt(n, 10));
  while (nums.length < 4) nums.push(0);
  return nums.join('.');
}

function csString(s) {
  return '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

// Locate the in-box .NET Framework C# compiler (no SDK / no external deps).
function findCsc() {
  const candidates = [
    'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
    'C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe',
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error(
    'csc.exe not found. Windows .NET Framework 4.x is required to build super-agent-node-v<version>.exe.',
  );
}

const DIST_DIR = path.join(ROOT, 'dist');
const FINAL_EXE = path.join(DIST_DIR, `super-agent-node-v${VERSION}.exe`);
const CSC = findCsc();
const WIN_TRAY_DIR = path.join(ROOT, 'scripts', 'win-tray');
const TRAY_SOURCE = path.join(WIN_TRAY_DIR, 'SuperAgentNodeTray.cs');
const BOOTSTRAP_SOURCE = path.join(WIN_TRAY_DIR, 'SuperAgentNodeBootstrap.cs');
const ICON_SOURCE = path.join(WIN_TRAY_DIR, 'gen-icon.cs');

const CS_REFS = [
  '/r:System.dll',
  '/r:System.Drawing.dll',
  '/r:System.Windows.Forms.dll',
];

console.log(`=== Packaging single-file Windows Node Daemon v${VERSION} ===`);

// 1. Build ONLY protocol, node-runtime, node-daemon, and harness adapters
run('pnpm --filter @super-agent/protocol run build');
run('pnpm --filter @super-agent/node-runtime run build');
run('pnpm --filter @super-agent/node-daemon run build');
run('pnpm --filter @super-agent/harness-claude-code run build');
run('pnpm --filter @super-agent/harness-pi run build');

// 2. Assemble a staging tree in a temp dir, then append it (zipped) to the bootstrap.
fs.mkdirSync(DIST_DIR, { recursive: true });
// Stage inside the repo root (same drive as the workspace). pnpm 10's
// `deploy --legacy` mangles cross-drive absolute paths on Windows (it
// concatenates e.g. C:\... onto D:\a\... and fails with ENOENT mkdir), so the
// staging dir must live on the same drive and pnpm receives a relative path.
const tmpRoot = fs.mkdtempSync(path.join(ROOT, '.sa-bundle-tmp-'));
const staging = path.join(tmpRoot, 'staging');
const work = path.join(tmpRoot, 'work');
fs.mkdirSync(staging, { recursive: true });
fs.mkdirSync(work, { recursive: true });

try {
  const daemonOut = path.join(staging, 'daemon');
  const harnessesOut = path.join(staging, 'harnesses');
  fs.mkdirSync(harnessesOut, { recursive: true });

  // 3. Deploy minimal prod dependencies ONLY (no apps/server, no apps/web).
  //    node-linker=hoisted copies plain real files (npm-style flat layout);
  //    the default pnpm layout leaves NTFS junctions/symlinks that are lost
  //    when the payload zip is extracted by the bootstrap (ZipArchive drops
  //    reparse points -> ERR_MODULE_NOT_FOUND at runtime).
  run(
    `pnpm --filter @super-agent/node-daemon deploy --legacy --prod --config.node-linker=hoisted "${path.relative(ROOT, daemonOut)}"`,
  );
  run(
    `pnpm --filter @super-agent/harness-claude-code deploy --legacy --prod --config.node-linker=hoisted "${path.relative(ROOT, path.join(harnessesOut, 'claude-code'))}"`,
  );
  run(
    `pnpm --filter @super-agent/harness-pi deploy --legacy --prod --config.node-linker=hoisted "${path.relative(ROOT, path.join(harnessesOut, 'pi'))}"`,
  );

  // 3b. Materialize any junctions/symlinks the deploys may still have created
  //     (safety net; hoisted deploy normally produces none), prune optional
  //     native binaries, and prune the vestigial .pnpm virtual store so the
  //     zip holds a flat real-file tree.
  for (const label of ['daemon', 'harnesses/claude-code', 'harnesses/pi']) {
    const nm = path.join(staging, ...label.split('/'), 'node_modules');
    dereferenceDir(nm, `${label}/node_modules`);
    if (label === 'harnesses/claude-code') {
      pruneNativePackages(nm, label, [CLAUDE_NATIVE_BIN_RE]);
    } else if (label === 'harnesses/pi') {
      pruneNativePackages(nm, label, [CLIPBOARD_NATIVE_RE]);
    }
    fs.rmSync(path.join(nm, '.pnpm'), { recursive: true, force: true });
  }
  assertClaudeCodeHarness(path.join(harnessesOut, 'claude-code'), 'harnesses/claude-code');
  assertPiHarness(path.join(harnessesOut, 'pi'), 'harnesses/pi');
  // Sanity check: the package that broke extraction must be a real directory.
  if (!fs.existsSync(path.join(daemonOut, 'node_modules', '@hono', 'node-server'))) {
    throw new Error('daemon/node_modules/@hono/node-server missing after deploy');
  }

  // 4. Copy lightweight harness adapters
  //    (antigravity/codex/grok-build are pure Node 22 ESM adapters run via
  //    process.execPath — no Python needed; pi is deployed above).
  for (const name of ['antigravity', 'codex', 'grok-build']) {
    fs.cpSync(path.join(ROOT, 'harnesses', name), path.join(harnessesOut, name), {
      recursive: true,
      dereference: true,
      filter: (src) => !/\.test\.[^/\\]+$/i.test(path.basename(src)),
    });
  }

  // 4c. Bundled platform skills, mirrored next to daemon/ and harnesses/.
  //     Runtime files only: drop unit-test suites and OS metadata.
  copyBundledSkills(BUNDLED_SKILLS_SRC, path.join(staging, 'bundled-skills'));
  assertBundledSkills(staging, path.join(daemonOut, 'node_modules'), 'staging');

  // 5. Bundle the running Node.js as a portable runtime (no host Node install required)
  const runtimeDir = path.join(staging, 'runtime');
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.copyFileSync(process.execPath, path.join(runtimeDir, 'node.exe'));
  console.log(`> bundled runtime node: ${process.execPath} (${process.version})`);

  // 6. Write Windows launcher scripts (fixed obscure port 28731)
  const configBat = `@echo off
REM 固定端口（建议保持 28731 不变）
set NODE_PORT=28731
REM 可选：自定义节点名称与接入 Token
REM 工作区由节点自动托管在 %TEMP%\\super-agent-node，无需设置 NODE_WORKDIR
set NODE_NAME=
set NODE_TOKEN=
`;
  fs.writeFileSync(path.join(staging, 'config.env.bat'), configBat, 'utf8');

  const startBat = `@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
if exist "config.env.bat" call "config.env.bat"
if "%NODE_PORT%"=="" set NODE_PORT=28731
set SUPER_AGENT_HARNESSES=%~dp0harnesses
if "%ELECTRON_SKIP_BINARY_DOWNLOAD%"=="" set ELECTRON_SKIP_BINARY_DOWNLOAD=1
if "%PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD%"=="" set PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
set NODE_OPEN_BROWSER=1
set PYTHONUTF8=1

REM 优先使用包内便携 Node，缺失时回退到系统 PATH
set "NODE_EXE=%~dp0runtime\\node.exe"
if not exist "%NODE_EXE%" set "NODE_EXE=node.exe"

echo =====================================================
echo   Super Agent Node Daemon (Windows)
echo   Port:      %NODE_PORT%
echo   Status UI: http://127.0.0.1:%NODE_PORT%
echo =====================================================
"%NODE_EXE%" "%~dp0daemon\\dist\\index.js"
pause
`;
  fs.writeFileSync(path.join(staging, 'start-node.bat'), startBat, 'utf8');

  // 7. Build icon, then compile the tray launcher into the staging tree
  const iconGenExe = path.join(work, 'gen-icon.exe');
  runExe(CSC, [
    '/nologo',
    '/target:exe',
    '/codepage:65001',
    `/out:${iconGenExe}`,
    ICON_SOURCE,
    '/r:System.dll',
    '/r:System.Drawing.dll',
  ]);
  const iconPath = path.join(work, 'super-agent-node.ico');
  runExe(iconGenExe, [iconPath]);

  const av = assemblyVersion(VERSION);
  const versionInfoPath = path.join(work, 'VersionInfo.cs');
  const versionInfoCs = `using System.Reflection;

[assembly: AssemblyTitle("Super Agent Node")]
[assembly: AssemblyProduct("Super Agent Node")]
[assembly: AssemblyCompany("Super Agent")]
[assembly: AssemblyDescription("Super Agent Node tray launcher")]
[assembly: AssemblyVersion(${csString(av)})]
[assembly: AssemblyFileVersion(${csString(av)})]

internal static partial class BuildInfo
{
    public const string Version = ${csString(VERSION)};
}
`;
  fs.writeFileSync(versionInfoPath, versionInfoCs, 'utf8');

  const trayExe = path.join(staging, 'SuperAgentNodeTray.exe');
  runExe(CSC, [
    '/nologo',
    '/target:winexe',
    '/platform:anycpu',
    '/codepage:65001',
    `/win32icon:${iconPath}`,
    `/out:${trayExe}`,
    TRAY_SOURCE,
    versionInfoPath,
    ...CS_REFS,
  ]);
  console.log(`> built tray exe: ${trayExe}`);

  // 8. README (single-file delivery)
  const readmeTxt = `Super Agent · Windows 局域网远程节点（单文件绿色版）v${VERSION}
==================================================

只有一个文件：super-agent-node-v${VERSION}.exe。双击即可运行，无需安装，也无需另行安装 Node.js。

首次运行
--------------------------------------------------
- 自动把内置运行时静默解压到 %LOCALAPPDATA%\\SuperAgentNode\\app，随后启动系统托盘程序（无黑框）。
- 你的数据（配置/日志/工作目录）始终保存在 %USERPROFILE%\\super-agent-node\\，覆盖升级 exe 不会丢失。
- 首次启动默认开启「开机自动启动」（写入当前用户 HKCU Run，无需管理员）。
- 启动后自动检测 Windows 防火墙入站规则；若未放行会弹一次 UAC 请求放行，取消也不影响启动。
- 防火墙规则仅限局域网/内网段放行（localsubnet、10.0.0.0/8、172.16.0.0/12、
  192.168.0.0/16、100.64.0.0/10），从防火墙层拦截所有公网 IP 入站，不暴露公网。
- 节点日志：%USERPROFILE%\\super-agent-node\\logs\\node-daemon.log（超过 5MB 自动截断轮转）。
- 默认端口：28731，状态页 http://127.0.0.1:28731

托盘右键菜单
--------------------------------------------------
- 状态行：● Super Agent Node · 运行中 (:<端口>)（异常时红点显示「已停止 · 点击查看日志」）
- 打开状态页 —— 双击托盘图标同效
- 重启节点
- ✓ 防火墙已放行 / 开放局域网端口 (:<端口>)（仅限局域网/内网段，不暴露公网）
- ✓ 开机自动启动（点击切换）
- 打开日志目录
- 退出（先请求 /local/shutdown，再清理子进程树）

覆盖升级（热替换）
--------------------------------------------------
- 新版本直接用新的 super-agent-node-v${VERSION}.exe 覆盖旧文件后双击：检测到内置 payload 变化会自动
  优雅结束旧托盘/旧 node.exe（/local/shutdown + 退出事件 + 必要时 taskkill），
  清空并重新解压到 %LOCALAPPDATA%\\SuperAgentNode\\app，再启动新版本，用户数据不丢。
- 若 payload 未变化（同一版本重复双击），秒启并直接复用已解压目录。
- 若开机自启已开启，接管后自动把 HKCU Run 指向当前 exe 的完整路径。

命令行 / 调试（可选）
--------------------------------------------------
解压目录内的 start-node.bat 以前台控制台方式运行节点，便于查看实时日志（与托盘二选一）。
`;
  fs.writeFileSync(path.join(staging, 'README.txt'), readmeTxt, 'utf8');

  // 8b. Validate required entry points and ensure no symlinks/junctions remain
  //     before packaging.
  const required = [
    'daemon/dist/index.js',
    'harnesses/claude-code/dist/index.js',
    'harnesses/pi/manifest.json',
    'harnesses/pi/dist/index.js',
    'harnesses/antigravity/adapter.mjs',
    'harnesses/codex/adapter.mjs',
    'harnesses/grok-build/adapter.mjs',
  ];
  for (const rel of required) {
    if (!fs.existsSync(path.join(staging, rel))) {
      throw new Error(`missing required entry point: ${rel}`);
    }
  }
  if (!fs.existsSync(path.join(staging, 'bundled-skills', 'file-inspector', 'scripts', 'inspect-dwg.mjs'))) {
    throw new Error('staging/bundled-skills/file-inspector/scripts/inspect-dwg.mjs missing before packaging');
  }
  if (containsReparsePoint(staging)) {
    throw new Error(`symlinks/junctions remain in ${staging}`);
  }

  // 9. Zip the staging tree into the payload
  const payloadZip = path.join(work, 'payload.zip');
  compressDir(staging, payloadZip);

  // 10. Compile the bootstrap (self-extractor) and append payload + 24-byte trailer
  const bootstrapExe = path.join(work, 'bootstrap.exe');
  runExe(CSC, [
    '/nologo',
    '/target:winexe',
    '/platform:anycpu',
    '/codepage:65001',
    `/win32icon:${iconPath}`,
    `/out:${bootstrapExe}`,
    BOOTSTRAP_SOURCE,
    '/r:System.dll',
    '/r:System.Drawing.dll',
    '/r:System.Windows.Forms.dll',
    '/r:System.IO.Compression.dll',
    '/r:System.IO.Compression.FileSystem.dll',
    '/r:System.Core.dll',
  ]);
  console.log(`> built bootstrap: ${bootstrapExe}`);

  const bootstrapBytes = fs.readFileSync(bootstrapExe);
  const payloadBytes = fs.readFileSync(payloadZip);
  const payloadHash = crypto.createHash('md5').update(payloadBytes).digest().readUInt32LE(0);
  const payloadOffset = bootstrapBytes.length;

  const magic = Buffer.from('SANODE_SFX01', 'ascii'); // 12 bytes
  const offsetBuf = Buffer.alloc(8);
  offsetBuf.writeBigInt64LE(BigInt(payloadOffset), 0);
  const hashBuf = Buffer.alloc(4);
  hashBuf.writeUInt32LE(payloadHash >>> 0, 0);
  const trailer = Buffer.concat([magic, offsetBuf, hashBuf]); // 24 bytes

  fs.writeFileSync(FINAL_EXE, Buffer.concat([bootstrapBytes, payloadBytes, trailer]));
  const finalMb = (fs.statSync(FINAL_EXE).size / (1024 * 1024)).toFixed(1);
  console.log(`> final single-file exe: ${FINAL_EXE} (${finalMb} MB, hash=0x${(payloadHash >>> 0).toString(16).toUpperCase().padStart(8, '0')})`);
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

// 11. Ensure dist/ only contains the clean single Windows exe (keep linux artifacts).
//     Stale = legacy unversioned name or a super-agent-node-v*.exe of another version.
function cleanupStaleWindowsArtifacts() {
  if (!fs.existsSync(DIST_DIR)) return;
  const current = path.basename(FINAL_EXE);
  for (const name of fs.readdirSync(DIST_DIR)) {
    if (name === 'super-agent-node-linux' || name === current) continue;
    if (name === 'super-agent-node.exe' || name.startsWith('super-agent-node-win') ||
        /^super-agent-node-v.+\.exe$/.test(name)) {
      const stale = path.join(DIST_DIR, name);
      console.log(`> removing stale: ${stale}`);
      fs.rmSync(stale, { recursive: true, force: true });
    }
  }
}
cleanupStaleWindowsArtifacts();

console.log(`\nDone! Single-file Windows node ready at:\n  ${FINAL_EXE}`);

// Ensure root workspace devDependencies remain intact after pnpm --prod deploy
execSync('pnpm install --frozen-lockfile', {
  cwd: ROOT,
  stdio: 'inherit',
  env: { ...process.env, CI: 'true', NODE_ENV: 'development' },
});
