// bundle-desktop-mac.mjs — macOS (Apple Silicon) packaging for Super Agent desktop.
//
// Mirrors scripts/bundle-desktop-win.mjs, but produces a real .dmg via
// electron-builder's `dmg` target (arm64) instead of a self-extracting shell:
//
//   - the backend tree is laid out repository-shaped under
//     apps/desktop/resources/backend so apps/server keeps resolving
//     apps/web/dist and harnesses/ with zero code changes;
//   - resources/runtime/node is a portable, statically linked, Apple-signed
//     darwin-arm64 Node 22+ downloaded from nodejs.org/dist. We deliberately
//     do NOT copy the local/Homebrew node binary: Homebrew builds link against
//     /opt/homebrew dynamic libs (libintl/icu/etc.) and break inside a .app.
//   - electron-builder then emits
//       apps/desktop/dist/SuperAgent-v<version>-mac-arm64.dmg and
//       apps/desktop/dist/mac-arm64/Super Agent.app
//
// After the build we run a real health smoke against the embedded backend: the
// app's bundled runtime node starts apps/server/dist/index.js on a free port
// with a throwaway SUPER_AGENT_DATA_DIR, and we require HTTP 200 from
// /api/bootstrap before shutting it down gracefully.
//
// Usage:
//   node scripts/bundle-desktop-mac.mjs [--version=x.y.z] [--skip-smoke]
// Output:
//   apps/desktop/dist/SuperAgent-v<version>-mac-arm64.dmg
//   dist/SuperAgent-v<version>-mac-arm64.dmg (copy)
//   dist/SHA256SUMS-mac.txt

import { execSync, spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
// Packaging must never fetch Playwright browser kernels; only the app asks explicitly.
process.env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD = '1';
const DESKTOP_DIR = path.join(ROOT, 'apps', 'desktop');
const RESOURCES_DIR = path.join(DESKTOP_DIR, 'resources');
const DESKTOP_BUILD_DIR = path.join(DESKTOP_DIR, 'build');
const BUILD_ICON_PNG = path.join(DESKTOP_BUILD_DIR, 'icon.png');
const BUILD_ICON_1024 = path.join(DESKTOP_BUILD_DIR, 'icon-1024.png');
// electron-builder emits dist/mac-arm64 for arm64 builds, but some hosts/targets
// fall back to dist/mac. Prefer mac-arm64 and only fall back when it is absent.
const MAC_ARM64_APP = path.join(DESKTOP_DIR, 'dist', 'mac-arm64', 'Super Agent.app');
const MAC_DEFAULT_APP = path.join(DESKTOP_DIR, 'dist', 'mac', 'Super Agent.app');
const NODE_DIST_BASE = 'https://nodejs.org/dist';

// Whether we synthesized a temporary build/icon.png. Cleanup only ever removes
// the file we created ourselves, never a git-tracked icon.
let createdTempBuildIcon = false;

function resolveAppPath() {
  if (fs.existsSync(MAC_ARM64_APP)) return MAC_ARM64_APP;
  if (fs.existsSync(MAC_DEFAULT_APP)) return MAC_DEFAULT_APP;
  return MAC_ARM64_APP; // expected default; surfaces a clear path in errors
}

if (process.platform !== 'darwin') {
  console.error(
    'bundle:desktop-mac only supports macOS (Apple Silicon). ' +
      'Run it on a macos-latest (arm64) machine, e.g. via .github/workflows/release.yml, ' +
      'or use "pnpm bundle:desktop-win" on Windows.',
  );
  process.exit(1);
}

function run(cmd) {
  console.log(`> ${cmd}`);
  execSync(cmd, { cwd: ROOT, stdio: 'inherit' });
}

function readPkgVersion(relPath) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, relPath), 'utf8'));
    return typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : null;
  } catch {
    return null;
  }
}

function argValue(flag) {
  const eq = process.argv.find((a) => a.startsWith(`${flag}=`));
  if (eq) return eq.slice(flag.length + 1).trim() || null;
  return null;
}

function hasFlag(flag) {
  return process.argv.includes(flag);
}

// Drop a possible leading "v" so the version matches package.json semantics
// and keeps electron-builder's artifactName template well-formed.
function normalizeVersion(v) {
  return v ? v.replace(/^v/i, '') : v;
}

const VERSION =
  normalizeVersion(argValue('--version')) || normalizeVersion(readPkgVersion('package.json')) || '0.0.0';
const SKIP_SMOKE = hasFlag('--skip-smoke');

// ---------------------------------------------------------------------------
// Symlink materialization — same strategy as bundle-desktop-win.mjs: `pnpm
// deploy --legacy --prod --config.node-linker=hoisted` plus a recursive
// dereference so no dangling or workspace-relative symlinks survive inside
// the .app/.dmg (macOS copy helpers and code signing choke on them).
// ---------------------------------------------------------------------------
// Return the full path of the first symlink found under `dir`, or null. Unlike
// a boolean probe this reports WHERE a residual link lives, so failures after
// materialization are actionable.
function findFirstSymlink(dir) {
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
      let st;
      try {
        // lstat never follows links, so this detects the link itself.
        st = fs.lstatSync(full);
      } catch {
        // Vanished mid-scan; surface it rather than silently ignoring.
        return full;
      }
      if (st.isSymbolicLink()) return full;
      if (st.isDirectory()) stack.push(full);
    }
  }
  return null;
}

// Recursively copy `src` into `dest` following (dereferencing) every symlink,
// emitting ONLY real directories (`fs.mkdirSync`) and regular files
// (`fs.copyFileSync`). Never calls `fs.symlinkSync`, so the output is guaranteed
// link-free. `ancestors` tracks realpaths on the current recursion stack to cut
// symlink cycles. `isRootNodeModules` makes the top level of a node_modules tree
// skip pnpm's `.pnpm` virtual store (hoisted linking already flattened deps and
// the caller removes `.pnpm` anyway); symlinks that POINT into `.pnpm` are still
// dereferenced because `fs.statSync` follows them.
function copyDereferenced(src, dest, ancestors = new Set(), isRootNodeModules = false) {
  let entries;
  try {
    entries = fs.readdirSync(src, { withFileTypes: true });
  } catch (err) {
    console.warn(`! skip unreadable dir ${src}: ${err.message}`);
    return;
  }
  fs.mkdirSync(dest, { recursive: true });

  for (const entry of entries) {
    const full = path.join(src, entry.name);
    if (isRootNodeModules && entry.name === '.pnpm') continue;

    // Follow the full symlink chain to the final target.
    let st;
    try {
      st = fs.statSync(full);
    } catch (err) {
      if (err.code === 'ENOENT') {
        console.warn(`! skip broken symlink/missing entry: ${full}`);
      } else {
        console.warn(`! skip entry ${full}: ${err.message}`);
      }
      continue;
    }

    const out = path.join(dest, entry.name);
    if (st.isDirectory()) {
      let realTarget;
      try {
        realTarget = fs.realpathSync(full);
      } catch (err) {
        console.warn(`! skip dir with unresolvable realpath ${full}: ${err.message}`);
        continue;
      }
      if (ancestors.has(realTarget)) {
        console.warn(`! skip cyclic dir reference: ${full} -> ${realTarget}`);
        continue;
      }
      copyDereferenced(full, out, new Set([...ancestors, realTarget]), false);
    } else if (st.isFile()) {
      try {
        fs.copyFileSync(full, out); // follows symlinks, copies target bytes
        fs.chmodSync(out, st.mode & 0o777); // keep POSIX exec bits
      } catch (err) {
        console.warn(`! skip file ${full}: ${err.message}`);
      }
    } else {
      console.warn(`! skip non-regular entry (socket/fifo/device): ${full}`);
    }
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

function dereferenceDir(dir, label) {
  if (!fs.existsSync(dir)) return;
  const first = findFirstSymlink(dir);
  if (!first) {
    console.log(`> no symlinks in ${label}: ${dir}`);
    return;
  }
  console.log(`> materializing symlinks in ${label}: ${dir} (first: ${first})`);
  const real = dir + '.real';
  fs.rmSync(real, { recursive: true, force: true });
  try {
    const isRootNodeModules = path.basename(dir) === 'node_modules';
    let rootReal = null;
    try {
      rootReal = fs.realpathSync(dir);
    } catch {
      // dir is a real path here; ignore and seed with an empty ancestry.
    }
    const ancestors = rootReal ? new Set([rootReal]) : new Set();
    copyDereferenced(dir, real, ancestors, isRootNodeModules);
  } catch (err) {
    fs.rmSync(real, { recursive: true, force: true });
    throw new Error(`failed to dereference ${label} (${dir}): ${err.message}`);
  }
  fs.rmSync(dir, { recursive: true, force: true });
  fs.renameSync(real, dir);
  const leftover = findFirstSymlink(dir);
  if (leftover) {
    throw new Error(`symlinks still present after dereference in ${label}: ${leftover}`);
  }
}

// electron-builder's extraResources references build/icon.png. If it is absent
// (e.g. an untracked/cleaned checkout) synthesize a temporary one from the
// 1024px source right before packaging, downscaling with `sips` when available
// and falling back to a plain copy. Only a file WE created is cleaned up.
function ensureBuildIcon() {
  if (fs.existsSync(BUILD_ICON_PNG)) return;
  if (!fs.existsSync(BUILD_ICON_1024)) {
    console.warn(
      `! build/icon.png missing and source icon-1024.png unavailable; electron-builder may fail`,
    );
    return;
  }
  fs.mkdirSync(DESKTOP_BUILD_DIR, { recursive: true });
  const sips = spawnSync('sips', ['-z', '256', '256', BUILD_ICON_1024, '--out', BUILD_ICON_PNG], {
    encoding: 'utf8',
  });
  if (sips.status === 0 && fs.existsSync(BUILD_ICON_PNG)) {
    console.log('> generated temp build/icon.png via sips (256x256) from icon-1024.png');
  } else {
    fs.copyFileSync(BUILD_ICON_1024, BUILD_ICON_PNG);
    console.log(
      `> generated temp build/icon.png by copying icon-1024.png (sips unavailable: ${
        (sips.stderr || '').trim() || sips.status
      })`,
    );
  }
  createdTempBuildIcon = true;
}

// ---------------------------------------------------------------------------
// Portable darwin-arm64 Node runtime from nodejs.org/dist (statically linked
// and Apple-signed). Never copy the local/Homebrew node — its dylibs bind to
// /opt/homebrew and the binary dies inside a .app on clean machines.
// ---------------------------------------------------------------------------
function nodeMajor(v) {
  const m = String(v).match(/(\d+)\./);
  return m ? Number.parseInt(m[1], 10) : 0;
}

function downloadPortableNode(runtimeDir) {
  const requested = process.env.SUPER_AGENT_NODE_VERSION || process.version;
  const ver = normalizeVersion(requested); // e.g. 24.14.1 or 22.11.0
  if (!/^\d+\.\d+\.\d+$/.test(ver)) {
    throw new Error(`invalid Node version "${requested}" (expected x.y.z)`);
  }
  if (nodeMajor(ver) < 22) {
    throw new Error(
      `Super Agent backend requires Node >= 22 (node:sqlite); got ${ver}. ` +
        'Set SUPER_AGENT_NODE_VERSION=v22.x or newer and retry.',
    );
  }

  const tarball = `node-v${ver}-darwin-arm64.tar.gz`;
  const url = `${NODE_DIST_BASE}/v${ver}/${tarball}`;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-node-'));
  const tarPath = path.join(tmp, tarball);
  console.log(`> downloading portable darwin-arm64 node v${ver} from ${url}`);
  run(`curl -fSL --retry 3 -o "${tarPath}" "${url}"`);

  // Verify against the official SHASUMS256.txt before trusting the binary.
  const shasumsPath = path.join(tmp, 'SHASUMS256.txt');
  run(`curl -fSL --retry 3 -o "${shasumsPath}" "${NODE_DIST_BASE}/v${ver}/SHASUMS256.txt"`);
  const expected = fs
    .readFileSync(shasumsPath, 'utf8')
    .split('\n')
    .find((line) => line.trimEnd().endsWith(`  ${tarball}`));
  if (!expected) throw new Error(`SHASUMS256.txt has no entry for ${tarball}`);
  const want = expected.trim().split(/\s+/)[0].toLowerCase();
  const got = crypto.createHash('sha256').update(fs.readFileSync(tarPath)).digest('hex');
  if (want !== got) {
    throw new Error(`node tarball sha256 mismatch: want ${want}, got ${got}`);
  }
  console.log(`> node tarball sha256 verified (${want})`);

  const extractDir = path.join(tmp, 'x');
  fs.mkdirSync(extractDir, { recursive: true });
  execSync(`tar -xzf "${tarPath}" -C "${extractDir}" node-v${ver}-darwin-arm64/bin/node`, {
    cwd: ROOT,
    stdio: 'inherit',
  });
  fs.mkdirSync(runtimeDir, { recursive: true });
  const dest = path.join(runtimeDir, 'node');
  fs.copyFileSync(path.join(extractDir, `node-v${ver}-darwin-arm64`, 'bin', 'node'), dest);
  fs.chmodSync(dest, 0o755);
  fs.rmSync(tmp, { recursive: true, force: true });

  // Smoke: the bundled node must load node:sqlite and report arm64.
  const smoke = spawnSync(dest, ['-e', "require('node:sqlite'); console.log(process.version, process.arch)"], {
    encoding: 'utf8',
  });
  if (smoke.status !== 0) {
    throw new Error(`bundled runtime node smoke failed: ${smoke.stderr}`);
  }
  console.log(`> bundled portable node OK: ${smoke.stdout.trim()} at ${dest}`);
  return dest;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Launch the .app's bundled runtime node against the packaged backend and
// require a real HTTP 200 from /api/bootstrap. SIGTERM, then SIGKILL fallback.
async function smokeTestBackend() {
  const appPath = resolveAppPath();
  const runtimeNode = path.join(appPath, 'Contents', 'Resources', 'runtime', 'node');
  const backendIndex = path.join(appPath, 'Contents', 'Resources', 'backend', 'apps', 'server', 'dist', 'index.js');
  for (const f of [runtimeNode, backendIndex]) {
    if (!fs.existsSync(f)) throw new Error(`smoke: packaged file missing: ${f}`);
  }
  const port = await getFreePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-smoke-'));
  console.log(`> smoke: starting packaged backend on http://127.0.0.1:${port}/api/bootstrap`);
  const child = spawn(runtimeNode, [backendIndex], {
    stdio: ['ignore', 'inherit', 'inherit'],
    env: {
      ...process.env,
      PORT: String(port),
      SUPER_AGENT_DATA_DIR: dataDir,
    },
  });
  let ok = false;
  try {
    for (let i = 0; i < 60; i += 1) {
      if (child.exitCode !== null) {
        throw new Error(`smoke: backend exited early with code ${child.exitCode}`);
      }
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/bootstrap`);
        if (res.status === 200) {
          ok = true;
          const body = await res.json();
          console.log(`> smoke: /api/bootstrap -> 200 (port ${body.port ?? port})`);
          break;
        }
      } catch {
        // not listening yet
      }
      await sleep(500);
    }
    if (!ok) throw new Error('smoke: /api/bootstrap did not return HTTP 200 within 30s');
  } finally {
    child.kill('SIGTERM');
    const exited = await Promise.race([
      new Promise((resolve) => child.once('exit', resolve)),
      sleep(5000).then(() => false),
    ]);
    if (!exited) {
      child.kill('SIGKILL');
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
    if (!ok) process.exitCode = 1;
  }
}

function removeStaleMacArtifacts(dir, keepBase) {
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir)) {
    if (name === keepBase) continue;
    if (/^SuperAgent-v.+\.dmg$/i.test(name)) {
      const stale = path.join(dir, name);
      console.log(`> removing stale: ${stale}`);
      fs.rmSync(stale, { recursive: true, force: true });
    }
  }
}

// ---------------------------------------------------------------------------
// 1. Build everything the desktop shell and its backend need.
// ---------------------------------------------------------------------------
console.log(`=== Packaging Super Agent Desktop v${VERSION} (macOS arm64) ===`);
run('pnpm --filter @super-agent/protocol run build');
run('pnpm --filter @super-agent/node-runtime run build');
run('pnpm --filter @super-agent/server run build');
run('pnpm --filter @super-agent/web run build');
run('pnpm --filter @super-agent/harness-claude-code run build');
run('pnpm --filter @super-agent/harness-pi run build');
run('pnpm --filter @super-agent/desktop run build');

// ---------------------------------------------------------------------------
// 2. Assemble the backend tree into apps/desktop/resources/backend with the
//    repository's relative layout preserved.
// ---------------------------------------------------------------------------
// Stage inside the repo root so the `pnpm deploy --legacy` targets stay on the
// workspace's drive and are passed to pnpm as relative paths (pnpm 10 mangles
// cross-drive absolute paths on Windows; on macOS this is harmless but keeps
// the three bundle scripts consistent).
const tmpRoot = fs.mkdtempSync(path.join(ROOT, '.sa-bundle-tmp-'));
try {
  const staging = path.join(tmpRoot, 'backend');
  fs.mkdirSync(staging, { recursive: true });
  const work = path.join(tmpRoot, 'work');
  fs.mkdirSync(work, { recursive: true });

  const serverDeploy = path.join(work, 'deploy-server');
  run(
    `pnpm --filter @super-agent/server deploy --legacy --prod --config.node-linker=hoisted "${path.relative(ROOT, serverDeploy)}"`,
  );
  const appsServerDir = path.join(staging, 'apps', 'server');
  fs.mkdirSync(path.dirname(appsServerDir), { recursive: true });
  fs.renameSync(serverDeploy, appsServerDir);
  dereferenceDir(path.join(appsServerDir, 'node_modules'), 'apps/server/node_modules');
  fs.rmSync(path.join(appsServerDir, 'node_modules', '.pnpm'), { recursive: true, force: true });
  if (!fs.existsSync(path.join(appsServerDir, 'dist', 'index.js'))) {
    throw new Error('apps/server/dist/index.js missing after deploy');
  }

  // Bundled platform skills: the server resolves them via
  // `resolveBundledSkillsDir()` = `<dist>/../bundled-skills`, so they sit beside
  // apps/server/dist in the staged tree (repo layout preserved, zero code change).
  // The copy dereferences any link so the .app stays link-free for codesigning.
  copyBundledSkills(BUNDLED_SKILLS_SRC, path.join(appsServerDir, 'bundled-skills'));
  assertBundledSkills(appsServerDir, path.join(appsServerDir, 'node_modules'), 'apps/server');

  const hccDeploy = path.join(work, 'deploy-harness-claude-code');
  run(
    `pnpm --filter @super-agent/harness-claude-code deploy --legacy --prod --config.node-linker=hoisted "${path.relative(ROOT, hccDeploy)}"`,
  );
  const hccDir = path.join(staging, 'harnesses', 'claude-code');
  fs.mkdirSync(path.dirname(hccDir), { recursive: true });
  fs.renameSync(hccDeploy, hccDir);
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
  fs.renameSync(piDeploy, piDir);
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

  // 3. Portable darwin-arm64 Node runtime (official, statically linked).
  const runtimeNode = downloadPortableNode(path.join(RESOURCES_DIR, 'runtime'));

  // 4. Refresh apps/desktop/resources/backend used by electron-builder extraResources.
  fs.rmSync(path.join(RESOURCES_DIR, 'backend'), { recursive: true, force: true });
  fs.cpSync(staging, path.join(RESOURCES_DIR, 'backend'), { recursive: true });
  console.log(`> backend tree assembled: ${path.join(RESOURCES_DIR, 'backend')}`);

  // 5. Produce the .app + .dmg via electron-builder (no codesign identity).
  //    electron-builder's extraResources points at build/icon.png; synthesize a
  //    temporary one from icon-1024.png only if it is genuinely absent.
  ensureBuildIcon();
  run(
    `pnpm --filter @super-agent/desktop exec electron-builder --mac dmg --arm64 --publish never -c.extraMetadata.version=${VERSION}`,
  );

  const dmgPath = path.join(DESKTOP_DIR, 'dist', `SuperAgent-v${VERSION}-mac-arm64.dmg`);
  if (!fs.existsSync(dmgPath)) {
    throw new Error(`electron-builder dmg output missing: ${dmgPath}`);
  }
  const appPath = resolveAppPath();
  if (!fs.existsSync(appPath)) {
    throw new Error(`electron-builder app bundle missing: ${appPath} (tried mac-arm64 and mac)`);
  }
  const packagedNode = path.join(appPath, 'Contents', 'Resources', 'runtime', 'node');
  if (!fs.existsSync(packagedNode)) {
    throw new Error(`bundled runtime missing in packaged app: ${packagedNode}`);
  }
  console.log(`> dmg ready: ${dmgPath}`);

  // 6. Real health smoke against the packaged backend (default on).
  if (SKIP_SMOKE) {
    console.log('> smoke skipped (--skip-smoke)');
  } else {
    await smokeTestBackend();
  }
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  if (createdTempBuildIcon) {
    fs.rmSync(BUILD_ICON_PNG, { force: true });
    console.log('> removed temporary generated build/icon.png');
  }
}

// 7. Mirror the .dmg into the root dist/ next to the Windows artifacts and
//    write SHA256SUMS-mac.txt (drop stale mac dmgs of other versions).
const finalDmg = path.join(DESKTOP_DIR, 'dist', `SuperAgent-v${VERSION}-mac-arm64.dmg`);
if (!fs.existsSync(finalDmg)) {
  throw new Error(`expected dmg missing: ${finalDmg}`);
}
const rootDistDir = path.join(ROOT, 'dist');
fs.mkdirSync(rootDistDir, { recursive: true });
const rootDmg = path.join(rootDistDir, `SuperAgent-v${VERSION}-mac-arm64.dmg`);
fs.copyFileSync(finalDmg, rootDmg);
removeStaleMacArtifacts(rootDistDir, path.basename(rootDmg));

const dmgSha256 = crypto.createHash('sha256').update(fs.readFileSync(rootDmg)).digest('hex');
const sumsPath = path.join(rootDistDir, 'SHA256SUMS-mac.txt');
fs.writeFileSync(sumsPath, `${dmgSha256}  ${path.basename(rootDmg)}\n`, 'utf8');
const sizeMb = (fs.statSync(rootDmg).size / (1024 * 1024)).toFixed(1);
console.log(`\nDone! macOS arm64 dmg ready:\n  ${rootDmg} (${sizeMb} MB)\n  sha256: ${dmgSha256}`);
console.log(`  checksums: ${sumsPath}`);

// 8. Clean the temporary resources dir and restore workspace devDependencies
//    after the --prod deploys.
fs.rmSync(RESOURCES_DIR, { recursive: true, force: true });
execSync('pnpm install --frozen-lockfile', {
  cwd: ROOT,
  stdio: 'inherit',
  env: { ...process.env, CI: 'true', NODE_ENV: 'development' },
});
