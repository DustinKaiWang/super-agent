// bundle-desktop-win.mjs — Windows packaging for the Super Agent desktop app.
//
// Produces a single-file SuperAgent-v<version>.exe that is a SHA-256 cached
// self-extracting shell (NOT electron-builder's `portable` target, which would
// re-extract the whole app to a random %TEMP% dir on every double-click).
//
// The app tree is laid out by electron-builder as a plain directory
// (apps/desktop/dist/win-unpacked/) and contains:
//   - the Electron shell (apps/desktop, compiled to dist-electron)
//   - resources/backend/  → repo-shaped backend tree, so apps/server keeps
//     resolving apps/web/dist and harnesses/ with zero code changes:
//       backend/apps/server/dist/index.js  (pnpm deploy --legacy --prod, hoisted)
//       backend/apps/web/dist/             (vite build output)
//       backend/harnesses/...              (claude-code deploy + py adapters)
//   - resources/runtime/node.exe → portable Node (process.execPath), because
//     the backend requires node:sqlite (Node >= 22) and must not depend on
//     Electron's bundled Node version/ABI.
//
// We then zip that whole tree into payload.zip and embed it as a managed ZIP
// resource inside scripts/win-desktop/SuperAgentDesktopBootstrap.cs, together
// with the payload SHA-256 (in the generated VersionInfo.cs). On first launch
// or upgrade the shell extracts once to %LOCALAPPDATA%\SuperAgent\app; on every
// subsequent launch it skips extraction and starts the app in well under a second.
//
// Usage:
//   node scripts/bundle-desktop-win.mjs [--version=x.y.z] [--skip-linux-node] [--dev]
//   --skip-linux-node skips the automatic `bundle:node-linux` refresh and embeds
//   whatever already exists under deploy/super-agent-linux-node/app.
//   --dev (or SA_BUNDLE_CHANNEL=dev) builds the unversioned dev channel artifact
//   SuperAgent-dev.exe and only cleans other dev builds (SuperAgent-dev.exe,
//   legacy SuperAgent-v*-dev.exe), so the stable release exe in dist/ is never
//   overwritten or deleted.
// Output:
//   apps/desktop/dist/SuperAgent-dev.exe            (dev channel)
//   apps/desktop/dist/SuperAgent-v<version>.exe     (stable channel)
//   dist/SuperAgent-dev.exe | dist/SuperAgent-v<version>.exe (copy alongside the node exe)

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
const DESKTOP_DIR = path.join(ROOT, 'apps', 'desktop');
const RESOURCES_DIR = path.join(DESKTOP_DIR, 'resources');
const BUILD_DIR = path.join(DESKTOP_DIR, 'build');
const WIN_TRAY_DIR = path.join(ROOT, 'scripts', 'win-tray');
const ICON_SOURCE = path.join(WIN_TRAY_DIR, 'gen-icon.cs');
const WIN_DESKTOP_DIR = path.join(ROOT, 'scripts', 'win-desktop');
const BOOTSTRAP_SOURCE = path.join(WIN_DESKTOP_DIR, 'SuperAgentDesktopBootstrap.cs');
const WIN_UNPACKED_DIR = path.join(DESKTOP_DIR, 'dist', 'win-unpacked');
// Managed resource name of the embedded payload inside the compiled shell.
const PAYLOAD_RESOURCE_NAME = 'SuperAgentDesktop.payload.zip';

function run(cmd) {
  console.log(`> ${cmd}`);
  execSync(cmd, { cwd: ROOT, stdio: 'inherit' });
}

function runExe(file, args) {
  console.log(`> ${file} ${args.join(' ')}`);
  execFileSync(file, args, { cwd: ROOT, stdio: 'inherit' });
}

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
  return null;
}

function argSkipLinuxNode() {
  return process.argv.includes('--skip-linux-node');
}

// Drop a possible leading "v" so the version matches package.json semantics
// and keeps electron-builder's artifactName template well-formed.
function normalizeVersion(v) {
  return v ? v.replace(/^v/i, '') : v;
}

const VERSION =
  normalizeVersion(argVersion()) || normalizeVersion(readPkgVersion('package.json')) || '0.0.0';

// Dev channel: `--dev` flag or SA_BUNDLE_CHANNEL=dev. Produces the unversioned
// `SuperAgent-dev.exe` (stable shortcuts survive version bumps) and restricts
// stale-artifact cleanup to other dev builds, keeping any stable
// `SuperAgent-v<version>.exe` in dist/ intact.
const DEV_CHANNEL =
  process.argv.includes('--dev') || process.env.SA_BUNDLE_CHANNEL === 'dev';
const ARTIFACT_BASE = DEV_CHANNEL ? 'SuperAgent-dev.exe' : `SuperAgent-v${VERSION}.exe`;

// x.y.z -> x.y.z.0 (four-part assembly version).
function assemblyVersion(v) {
  const nums = (String(v).match(/\d+/g) || []).slice(0, 4).map((n) => Number.parseInt(n, 10));
  while (nums.length < 4) nums.push(0);
  return nums.join('.');
}

// Escape a value as a C# string literal.
function csString(s) {
  return '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

/**
 * Zip a directory's contents into destZip with .NET ZipFile.CreateFromDirectory
 * at CompressionLevel.Fastest — small enough for a fast (~2s) first extraction
 * while avoiding the much slower Optimal pass over the whole Electron tree.
 * The directory itself is not nested inside the archive (includeBaseDirectory=false).
 */
function zipDir(srcDir, destZip) {
  console.log(`> ZipFile.CreateFromDirectory ${srcDir} -> ${destZip} (Fastest)`);
  // Resolve to absolute paths before adding the \\?\ extended-length prefix,
  // otherwise MAX_PATH (~260 chars) fails on deep trees like @mistralai/*.d.ts.map
  // when the host has LongPathsEnabled=0.
  const psSrc = escapePowerShellSingleQuoted(toExtendedWindowsPath(path.resolve(srcDir)));
  const psDest = escapePowerShellSingleQuoted(toExtendedWindowsPath(path.resolve(destZip)));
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
// NTFS junction/symlink materialization — identical strategy to
// scripts/bundle-node-win.mjs: `pnpm deploy --legacy --prod
// --config.node-linker=hoisted` is used, and any reparse point that still
// survives is rewritten into a plain real-file tree, failing the build
// otherwise (electron-builder drops junctions in portable archives).
// ---------------------------------------------------------------------------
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
      if (entry.isSymbolicLink()) return true;
      try {
        if (fs.lstatSync(full).isSymbolicLink()) return true;
      } catch {
        return true;
      }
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

/**
 * Move a freshly-deployed directory. pnpm may still hold handles on the
 * target for a moment after exiting, so retry the rename a few times and
 * fall back to a dereferencing copy when Windows keeps reporting EPERM.
 */
function moveDeployedDir(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const attempts = 10;
  for (let i = 0; i < attempts; i += 1) {
    try {
      fs.renameSync(src, dest);
      return;
    } catch (err) {
      const retriable =
        err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'EBUSY';
      if (!retriable || i === attempts - 1) {
        if (!retriable) throw err;
        console.log(`> rename kept failing (${err.code}); falling back to dereferencing copy`);
        break;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    }
  }
  fs.cpSync(src, dest, { recursive: true, dereference: true });
  fs.rmSync(src, { recursive: true, force: true });
}

function findCsc() {
  const candidates = [
    'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
    'C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe',
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error('csc.exe not found. Windows .NET Framework 4.x is required to build the pelican icon.');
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

/**
 * Extract the largest PNG entry (256x256) from a multi-size .ico and write it
 * as icon.png — no extra dependencies, the ICO stores the 256px image as a
 * plain embedded PNG.
 */
function extractLargestPngFromIco(icoPath, pngPath) {
  const buf = fs.readFileSync(icoPath);
  const count = buf.readUInt16LE(4);
  let best = null;
  for (let i = 0; i < count; i += 1) {
    const entry = 6 + i * 16;
    const width = buf.readUInt8(entry) || 256;
    const size = buf.readUInt32LE(entry + 8);
    const offset = buf.readUInt32LE(entry + 12);
    if (!best || width > best.width) {
      best = { width, size, offset };
    }
  }
  if (!best) throw new Error(`no icon entries found in ${icoPath}`);
  fs.writeFileSync(pngPath, buf.subarray(best.offset, best.offset + best.size));
  console.log(`> wrote ${pngPath} (${best.width}px, ${best.size} bytes)`);
}

// ---------------------------------------------------------------------------
// 1. Build everything the desktop shell and its backend need.
// ---------------------------------------------------------------------------
console.log(`=== Packaging Super Agent Desktop v${VERSION} (Windows) ===`);
run('pnpm --filter @super-agent/protocol run build');
run('pnpm --filter @super-agent/node-runtime run build');
run('pnpm --filter @super-agent/server run build');
run('pnpm --filter @super-agent/web run build');
run('pnpm --filter @super-agent/harness-claude-code run build');
run('pnpm --filter @super-agent/harness-pi run build');
run('pnpm --filter @super-agent/desktop run build');

// ---------------------------------------------------------------------------
// 2. Render the new pelican icon (transparent, multi-size .ico + .png).
// ---------------------------------------------------------------------------
fs.mkdirSync(BUILD_DIR, { recursive: true });
const csc = findCsc();
// Stage inside the repo root (same drive as the workspace). pnpm 10's
// `deploy --legacy` mangles cross-drive absolute paths on Windows (it
// concatenates e.g. C:\... onto D:\a\... and fails with ENOENT mkdir), so the
// staging dir must live on the same drive and pnpm receives a relative path.
const tmpRoot = fs.mkdtempSync(path.join(ROOT, '.sa-bundle-tmp-'));
const work = path.join(tmpRoot, 'work');
fs.mkdirSync(work, { recursive: true });
const iconGenExe = path.join(work, 'gen-icon.exe');
runExe(csc, [
  '/nologo',
  '/target:exe',
  '/codepage:65001',
  `/out:${iconGenExe}`,
  ICON_SOURCE,
  '/r:System.dll',
  '/r:System.Drawing.dll',
]);
const iconPath = path.join(BUILD_DIR, 'icon.ico');
runExe(iconGenExe, [iconPath]);
extractLargestPngFromIco(iconPath, path.join(BUILD_DIR, 'icon.png'));

// ---------------------------------------------------------------------------
// 3. Assemble the backend tree into apps/desktop/resources/backend with the
//    repository's relative layout preserved.
// ---------------------------------------------------------------------------
try {
  const staging = path.join(tmpRoot, 'backend');
  fs.mkdirSync(staging, { recursive: true });

  const serverDeploy = path.join(work, 'deploy-server');
  run(
    `pnpm --filter @super-agent/server deploy --legacy --prod --config.node-linker=hoisted "${path.relative(ROOT, serverDeploy)}"`,
  );
  const appsServerDir = path.join(staging, 'apps', 'server');
  fs.mkdirSync(path.dirname(appsServerDir), { recursive: true });
  moveDeployedDir(serverDeploy, appsServerDir);
  dereferenceDir(path.join(appsServerDir, 'node_modules'), 'apps/server/node_modules');
  fs.rmSync(path.join(appsServerDir, 'node_modules', '.pnpm'), { recursive: true, force: true });
  if (!fs.existsSync(path.join(appsServerDir, 'dist', 'index.js'))) {
    throw new Error('apps/server/dist/index.js missing after deploy');
  }

  // Bundled platform skills: the server resolves them via
  // `resolveBundledSkillsDir()` = `<dist>/../bundled-skills`, so they sit beside
  // apps/server/dist in the staged tree (repo layout preserved, zero code change).
  copyBundledSkills(BUNDLED_SKILLS_SRC, path.join(appsServerDir, 'bundled-skills'));
  assertBundledSkills(appsServerDir, path.join(appsServerDir, 'node_modules'), 'apps/server');

  const hccDeploy = path.join(work, 'deploy-harness-claude-code');
  run(
    `pnpm --filter @super-agent/harness-claude-code deploy --legacy --prod --config.node-linker=hoisted "${path.relative(ROOT, hccDeploy)}"`,
  );
  const hccDir = path.join(staging, 'harnesses', 'claude-code');
  fs.mkdirSync(path.dirname(hccDir), { recursive: true });
  moveDeployedDir(hccDeploy, hccDir);
  dereferenceDir(path.join(hccDir, 'node_modules'), 'harnesses/claude-code/node_modules');
  pruneNativePackages(
    path.join(hccDir, 'node_modules'),
    'harnesses/claude-code',
    [CLAUDE_NATIVE_BIN_RE],
  );
  fs.rmSync(path.join(hccDir, 'node_modules', '.pnpm'), { recursive: true, force: true });
  assertClaudeCodeHarness(hccDir, 'harnesses/claude-code');

  const piDeploy = path.join(work, 'deploy-harness-pi');
  run(
    `pnpm --filter @super-agent/harness-pi deploy --legacy --prod --config.node-linker=hoisted "${path.relative(ROOT, piDeploy)}"`,
  );
  const piDir = path.join(staging, 'harnesses', 'pi');
  fs.mkdirSync(path.dirname(piDir), { recursive: true });
  moveDeployedDir(piDeploy, piDir);
  dereferenceDir(path.join(piDir, 'node_modules'), 'harnesses/pi/node_modules');
  pruneNativePackages(
    path.join(piDir, 'node_modules'),
    'harnesses/pi',
    [CLIPBOARD_NATIVE_RE],
  );
  fs.rmSync(path.join(piDir, 'node_modules', '.pnpm'), { recursive: true, force: true });
  assertPiHarness(piDir, 'harnesses/pi');

  // Web UI served by the backend's static middleware (apps/web/dist).
  const webDistDir = path.join(staging, 'apps', 'web', 'dist');
  fs.mkdirSync(path.dirname(webDistDir), { recursive: true });
  fs.cpSync(path.join(ROOT, 'apps', 'web', 'dist'), webDistDir, { recursive: true });

  // Lightweight harness adapters
  // (antigravity/codex/grok-build are pure Node 22 adapters; pi is packaged via pnpm deploy above).
  for (const name of ['antigravity', 'codex', 'grok-build']) {
    fs.cpSync(path.join(ROOT, 'harnesses', name), path.join(staging, 'harnesses', name), {
      recursive: true,
    });
  }

  // 4. Portable backend Node runtime (must support node:sqlite, Node >= 22).
  const resourcesRuntime = path.join(RESOURCES_DIR, 'runtime');
  fs.mkdirSync(resourcesRuntime, { recursive: true });
  fs.copyFileSync(process.execPath, path.join(resourcesRuntime, 'node.exe'));
  console.log(`> bundled portable node: ${process.execPath} (${process.version})`);

  // 5. Refresh apps/desktop/resources/backend used by electron-builder extraResources.
  const backendDest = path.join(RESOURCES_DIR, 'backend');
  fs.rmSync(backendDest, { recursive: true, force: true });
  fs.cpSync(staging, backendDest, { recursive: true });
  console.log(`> backend tree assembled: ${backendDest}`);

  // 5b. Embed the Linux node runtime for WSL2 stateless container workers.
  //     By default always refresh it from current sources via
  //     `bundle:node-linux` so stale deploy/super-agent-linux-node/app trees
  //     (e.g. missing new harnesses) are never silently embedded. Pass
  //     `--skip-linux-node` to reuse the existing directory instead.
  const skipLinuxNode = argSkipLinuxNode();
  const linuxNodeAppSrc = path.join(ROOT, 'deploy', 'super-agent-linux-node', 'app');
  const linuxNodeAppEntry = path.join(linuxNodeAppSrc, 'daemon', 'dist', 'index.js');
  const linuxNodeAppDest = path.join(backendDest, 'linux-node-app');
  if (skipLinuxNode) {
    console.log('> --skip-linux-node set: skipping bundle:node-linux refresh');
  } else {
    try {
      runExe(process.execPath, [path.join('scripts', 'bundle-node-linux.mjs')]);
    } catch (err) {
      throw new Error(
        `failed to refresh Linux node bundle (bundle-node-linux.mjs): ${err?.message ?? err}`,
        { cause: err },
      );
    }
  }
  if (fs.existsSync(linuxNodeAppEntry)) {
    fs.rmSync(linuxNodeAppDest, { recursive: true, force: true });
    fs.cpSync(linuxNodeAppSrc, linuxNodeAppDest, { recursive: true, dereference: true });
    if (containsReparsePoint(linuxNodeAppDest)) {
      throw new Error(
        `junctions/symlinks still present after dereference in linux-node-app: ${linuxNodeAppDest}`,
      );
    }
    for (const rel of ['daemon/dist/index.js', 'harnesses/grok-build/adapter.mjs']) {
      if (!fs.existsSync(path.join(linuxNodeAppDest, rel))) {
        throw new Error(`embedded linux-node-app is missing required entry point: ${rel}`);
      }
    }
    console.log(`> embedded WSL2 linux-node-app runtime: ${linuxNodeAppDest}`);
  } else {
    console.log(
      `> linux-node-app not found at ${linuxNodeAppEntry}; skipping WSL2 container runtime embed (run "pnpm bundle:node-linux" first to embed it).`,
    );
  }

  // 6. Lay out the app as a plain directory via electron-builder `dir` target.
  //    (No `portable` — that re-extracts to a random %TEMP% dir on every launch,
  //    which our cached self-extracting shell replaces.)
  run(
    `pnpm --filter @super-agent/desktop exec electron-builder --win dir -c.extraMetadata.version=${VERSION}`,
  );

  const unpackedExe = path.join(WIN_UNPACKED_DIR, 'Super Agent.exe');
  const unpackedNode = path.join(WIN_UNPACKED_DIR, 'resources', 'runtime', 'node.exe');
  if (!fs.existsSync(unpackedExe)) {
    throw new Error(`electron-builder dir output missing: ${unpackedExe}`);
  }
  if (!fs.existsSync(unpackedNode)) {
    throw new Error(`bundled runtime missing in unpacked app: ${unpackedNode}`);
  }

  // 7. Zip the unpacked tree -> payload.zip, then hash it (64-char lowercase hex).
  const payloadZip = path.join(work, 'payload.zip');
  zipDir(WIN_UNPACKED_DIR, payloadZip);
  const payloadBytes = fs.readFileSync(payloadZip);
  const payloadSha256 = crypto.createHash('sha256').update(payloadBytes).digest('hex');
  const payloadMb = (payloadBytes.length / (1024 * 1024)).toFixed(1);
  console.log(`> payload.zip ${payloadMb} MB, sha256=${payloadSha256}`);

  // 8. Emit VersionInfo.cs (BuildInfo.Version / BuildInfo.PayloadSha256 + assembly attrs).
  //    The shell compares app\.payload-sha256 against BuildInfo.PayloadSha256 even when
  //    the version string is unchanged (e.g. two v0.1.0 builds), so upgrades still refresh.
  const av = assemblyVersion(VERSION);
  const versionInfoPath = path.join(work, 'VersionInfo.cs');
  const versionInfoCs = `using System.Reflection;

[assembly: AssemblyTitle("Super Agent")]
[assembly: AssemblyProduct("Super Agent")]
[assembly: AssemblyCompany("Super Agent")]
[assembly: AssemblyDescription("Super Agent desktop launcher")]
[assembly: AssemblyVersion(${csString(av)})]
[assembly: AssemblyFileVersion(${csString(av)})]

internal static partial class BuildInfo
{
    public const string Version = ${csString(VERSION)};
    public const string PayloadSha256 = ${csString(payloadSha256)};
}
`;
  fs.writeFileSync(versionInfoPath, versionInfoCs, 'utf8');

  // 9. Compile the self-extracting shell with the payload embedded as a managed zip
  //    resource, straight to the versioned single-file exe in apps/desktop/dist.
  fs.mkdirSync(path.join(DESKTOP_DIR, 'dist'), { recursive: true });
  const finalExe = path.join(DESKTOP_DIR, 'dist', ARTIFACT_BASE);
  runExe(csc, [
    '/nologo',
    '/target:winexe',
    '/platform:anycpu',
    '/codepage:65001',
    `/win32icon:${iconPath}`,
    `/resource:${payloadZip},${PAYLOAD_RESOURCE_NAME}`,
    `/out:${finalExe}`,
    BOOTSTRAP_SOURCE,
    versionInfoPath,
    '/r:System.dll',
    '/r:System.Drawing.dll',
    '/r:System.Windows.Forms.dll',
    '/r:System.IO.Compression.dll',
    '/r:System.IO.Compression.FileSystem.dll',
    '/r:System.Core.dll',
  ]);
  console.log(`> built self-extracting shell: ${finalExe}`);
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

// 10. Mirror the single-file shell into the root dist/ next to the node exe and
//     drop stale artifacts (legacy unversioned SuperAgent.exe or other versions).
const finalExe = path.join(DESKTOP_DIR, 'dist', ARTIFACT_BASE);
if (!fs.existsSync(finalExe)) {
  throw new Error(`expected shell exe missing: ${finalExe}`);
}
const rootDistDir = path.join(ROOT, 'dist');
fs.mkdirSync(rootDistDir, { recursive: true });
const rootExe = path.join(rootDistDir, ARTIFACT_BASE);
fs.copyFileSync(finalExe, rootExe);

function cleanupStaleWindowsArtifacts(dir, keepBase, devChannel) {
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir)) {
    if (name === keepBase) continue;
    // Only desktop shells: SuperAgent.exe, SuperAgent-dev.exe or
    // SuperAgent-v<any>.exe. The node daemon artifact (super-agent-node-v*.exe)
    // never matches this pattern.
    if (
      name !== 'SuperAgent.exe' &&
      name !== 'SuperAgent-dev.exe' &&
      !/^SuperAgent-v.+\.exe$/i.test(name)
    ) {
      continue;
    }
    const isDevArtifact = name === 'SuperAgent-dev.exe' || /-dev\.exe$/i.test(name);
    // Channel isolation: dev builds only replace old dev builds; stable builds
    // only replace stable/legacy shells. A dev iteration must never remove the
    // verified stable release exe sitting in dist/.
    if (devChannel ? !isDevArtifact : isDevArtifact) continue;
    const stale = path.join(dir, name);
    console.log(`> removing stale: ${stale}`);
    fs.rmSync(stale, { recursive: true, force: true });
  }
}
cleanupStaleWindowsArtifacts(path.join(DESKTOP_DIR, 'dist'), path.basename(finalExe), DEV_CHANNEL);
cleanupStaleWindowsArtifacts(rootDistDir, path.basename(rootExe), DEV_CHANNEL);

const mb = (fs.statSync(rootExe).size / (1024 * 1024)).toFixed(1);
console.log(`\nDone! Windows desktop build ready at:\n  ${rootExe} (${mb} MB)`);

// Restore root workspace devDependencies after the --prod deploys.
execSync('pnpm install --frozen-lockfile', {
  cwd: ROOT,
  stdio: 'inherit',
  env: { ...process.env, CI: 'true', NODE_ENV: 'development' },
});
