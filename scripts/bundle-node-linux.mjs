import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const DEPLOY_DIR = path.join(ROOT, 'deploy', 'super-agent-linux-node');
const APP_DIR = path.join(DEPLOY_DIR, 'app');
const TMP_ROOT = path.join(ROOT, '.sa-bundle-tmp-node-linux');

// Packaging must never fetch Playwright browser kernels.
process.env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD = '1';

function run(cmd) {
  console.log(`> ${cmd}`);
  execSync(cmd, { cwd: ROOT, stdio: 'inherit', env: process.env });
}

// ---------------------------------------------------------------------------
// Symlink/junction materialization.
//
// `pnpm deploy --legacy --prod` can leave node_modules full of symlinks or
// NTFS junctions. Those links are meaningless after the tree is copied from
// Windows to Linux, so rewrite the deployed packages as a plain real-file
// tree and fail the build if any reparse point still remains.
// ---------------------------------------------------------------------------
function isReparsePoint(fullPath) {
  try {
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
    console.log(`> no symlinks/junctions in ${label}: ${dir}`);
    return;
  }
  console.log(`> materializing symlinks/junctions in ${label}: ${dir}`);
  const real = `${dir}.real`;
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
    throw new Error(`symlinks/junctions still present after dereference in ${label}: ${dir}`);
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

function dirSize(dir) {
  let total = 0;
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
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        try {
          total += fs.statSync(full).size;
        } catch {
          // Ignore transient files that disappear while measuring.
        }
      }
    }
  }
  return total;
}

function formatSize(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

console.log('=== Packaging self-contained Linux node bundle ===');

// 1. Build only the packages required by the Linux node and its default harness.
run('pnpm --filter @super-agent/protocol run build');
run('pnpm --filter @super-agent/node-runtime run build');
run('pnpm --filter @super-agent/node-daemon run build');
run('pnpm --filter @super-agent/harness-claude-code run build');

// Keep staging on the same drive as the workspace and pass pnpm a relative
// path: pnpm 10's legacy deploy mangles cross-drive absolute paths on Windows.
fs.rmSync(TMP_ROOT, { recursive: true, force: true });
fs.mkdirSync(TMP_ROOT, { recursive: true });

try {
  const daemonTmp = path.join(TMP_ROOT, 'daemon');
  const claudeTmp = path.join(TMP_ROOT, 'harnesses', 'claude-code');
  fs.mkdirSync(path.dirname(claudeTmp), { recursive: true });

  // 2. Deploy minimal production dependencies only.
  run(
    `pnpm --filter @super-agent/node-daemon deploy --legacy --prod --config.node-linker=hoisted "${path.relative(ROOT, daemonTmp)}"`,
  );
  run(
    `pnpm --filter @super-agent/harness-claude-code deploy --legacy --prod --config.node-linker=hoisted "${path.relative(ROOT, claudeTmp)}"`,
  );

  // 3. Materialize any remaining links and drop the vestigial virtual store.
  for (const [label, dir] of [
    ['daemon', daemonTmp],
    ['harnesses/claude-code', claudeTmp],
  ]) {
    const nodeModules = path.join(dir, 'node_modules');
    dereferenceDir(nodeModules, `${label}/node_modules`);
    fs.rmSync(path.join(nodeModules, '.pnpm'), { recursive: true, force: true });
  }

  if (!fs.existsSync(path.join(daemonTmp, 'node_modules', '@hono', 'node-server'))) {
    throw new Error('daemon/node_modules/@hono/node-server missing after deploy');
  }

  // 4. Replace the old app tree, then copy the materialized packages in place.
  fs.rmSync(APP_DIR, { recursive: true, force: true });
  fs.mkdirSync(APP_DIR, { recursive: true });

  fs.cpSync(daemonTmp, path.join(APP_DIR, 'daemon'), {
    recursive: true,
    dereference: true,
  });
  fs.cpSync(claudeTmp, path.join(APP_DIR, 'harnesses', 'claude-code'), {
    recursive: true,
    dereference: true,
  });

  // 5. Copy the lightweight harness adapters, excluding unit tests.
  for (const name of ['antigravity', 'codex', 'deepseek']) {
    fs.cpSync(
      path.join(ROOT, 'harnesses', name),
      path.join(APP_DIR, 'harnesses', name),
      {
        recursive: true,
        dereference: true,
        filter: (src) => !/\.test\.[^/\\]+$/i.test(path.basename(src)),
      },
    );
  }

  // 5b. Bundled platform skills, mirrored next to daemon/ and harnesses/.
  //     Copied in place — never archived into a tar.gz — so the tree stays
  //     directly readable after the directory is copied to the Linux host.
  copyBundledSkills(BUNDLED_SKILLS_SRC, path.join(APP_DIR, 'bundled-skills'));
  assertBundledSkills(APP_DIR, path.join(APP_DIR, 'daemon', 'node_modules'), 'app');

  // 6. Validate the entry points needed by the Docker image.
  const required = [
    'daemon/dist/index.js',
    'harnesses/claude-code/dist/index.js',
    'harnesses/antigravity/adapter.mjs',
    'harnesses/codex/adapter.mjs',
    'harnesses/deepseek/adapter.mjs',
  ];
  for (const rel of required) {
    const full = path.join(APP_DIR, rel);
    if (!fs.existsSync(full)) {
      throw new Error(`missing required entry point: ${rel}`);
    }
  }
  for (const rel of [
    'bundled-skills/file-inspector/SKILL.md',
    'bundled-skills/goal-planning/SKILL.md',
    'bundled-skills/file-inspector/scripts/inspect-dwg.mjs',
    'bundled-skills/file-inspector/scripts/inspect-pdf.mjs',
  ]) {
    if (!fs.existsSync(path.join(APP_DIR, rel))) {
      throw new Error(`missing bundled skill file in app tree: ${rel}`);
    }
  }
  // The skills must ship as an unpacked directory: an archive (or a stray
  // tarball next to it) would be invisible to the runtime script lookup and
  // silently disable every bundled skill.
  const skillsDir = path.join(APP_DIR, 'bundled-skills');
  if (!fs.existsSync(skillsDir) || !fs.statSync(skillsDir).isDirectory()) {
    throw new Error(`bundled-skills must be an unpacked directory: ${skillsDir}`);
  }
  // Only the app root is inspected: vendor payloads under node_modules may
  // legitimately ship archives of their own.
  const strayArchives = fs
    .readdirSync(APP_DIR)
    .filter((n) => /^bundled-skills\.|\.(tar\.gz|tgz|zip|tar)$/i.test(n));
  if (strayArchives.length > 0) {
    throw new Error(`bundled skills must not be archived: ${strayArchives.join(', ')}`);
  }
  if (containsReparsePoint(APP_DIR)) {
    throw new Error(`symlinks/junctions remain in ${APP_DIR}`);
  }

  console.log(`> bundle size: ${formatSize(dirSize(APP_DIR))}`);
  console.log(`> app tree ready at: ${APP_DIR}`);
} finally {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
}

console.log('\nDone! Self-contained Linux node bundle is ready.');
console.log('Next: copy the entire deploy/super-agent-linux-node directory to the Linux host, then run:');
console.log('  cd super-agent-linux-node && docker-compose up -d');
console.log('After rebuilding, refresh the copied directory and run: docker-compose up -d --build');

// Ensure root workspace devDependencies remain intact after pnpm --prod deploy.
execSync('pnpm install --frozen-lockfile', {
  cwd: ROOT,
  stdio: 'inherit',
  env: { ...process.env, CI: 'true', NODE_ENV: 'development' },
});
