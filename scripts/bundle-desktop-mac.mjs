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
const DESKTOP_DIR = path.join(ROOT, 'apps', 'desktop');
const RESOURCES_DIR = path.join(DESKTOP_DIR, 'resources');
const MAC_UNPACKED_DIR = path.join(DESKTOP_DIR, 'dist', 'mac-arm64');
const APP_PATH = path.join(MAC_UNPACKED_DIR, 'Super Agent.app');
const NODE_DIST_BASE = 'https://nodejs.org/dist';

if (process.platform !== 'darwin') {
  console.error(
    'bundle:desktop-mac only supports macOS (Apple Silicon). ' +
      'Run it on a macos-15 (arm64) machine, e.g. via .github/workflows/release.yml, ' +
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
function containsSymlink(dir) {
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
  if (!containsSymlink(dir)) {
    console.log(`> no symlinks in ${label}: ${dir}`);
    return;
  }
  console.log(`> materializing symlinks in ${label}: ${dir}`);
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
  if (containsSymlink(dir)) {
    throw new Error(`symlinks still present after dereference in ${label}: ${dir}`);
  }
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
  const runtimeNode = path.join(APP_PATH, 'Contents', 'Resources', 'runtime', 'node');
  const backendIndex = path.join(APP_PATH, 'Contents', 'Resources', 'backend', 'apps', 'server', 'dist', 'index.js');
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

  const hccDeploy = path.join(work, 'deploy-harness-claude-code');
  run(
    `pnpm --filter @super-agent/harness-claude-code deploy --legacy --prod --config.node-linker=hoisted "${path.relative(ROOT, hccDeploy)}"`,
  );
  const hccDir = path.join(staging, 'harnesses', 'claude-code');
  fs.mkdirSync(path.dirname(hccDir), { recursive: true });
  fs.renameSync(hccDeploy, hccDir);
  dereferenceDir(path.join(hccDir, 'node_modules'), 'harnesses/claude-code/node_modules');
  fs.rmSync(path.join(hccDir, 'node_modules', '.pnpm'), { recursive: true, force: true });

  // Web UI served by the backend's static middleware (apps/web/dist).
  const webDistDir = path.join(staging, 'apps', 'web', 'dist');
  fs.mkdirSync(path.dirname(webDistDir), { recursive: true });
  fs.cpSync(path.join(ROOT, 'apps', 'web', 'dist'), webDistDir, { recursive: true });

  // Lightweight harness adapters
  // (antigravity/codex are Python adapters; deepseek is a zero-dependency
  // Node 22 ESM adapter run via process.execPath — no Python needed).
  for (const name of ['antigravity', 'codex', 'deepseek']) {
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
  run(
    `pnpm --filter @super-agent/desktop exec electron-builder --mac dmg --arm64 --publish never -c.extraMetadata.version=${VERSION}`,
  );

  const dmgPath = path.join(DESKTOP_DIR, 'dist', `SuperAgent-v${VERSION}-mac-arm64.dmg`);
  if (!fs.existsSync(dmgPath)) {
    throw new Error(`electron-builder dmg output missing: ${dmgPath}`);
  }
  if (!fs.existsSync(APP_PATH)) {
    throw new Error(`electron-builder app bundle missing: ${APP_PATH}`);
  }
  const packagedNode = path.join(APP_PATH, 'Contents', 'Resources', 'runtime', 'node');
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
