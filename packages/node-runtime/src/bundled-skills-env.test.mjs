import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';

import {
  BUNDLED_SKILLS_DIR_ENV,
  SKILLS_NODE_MODULES_ENV,
  mergeChildEnv,
  resolveBundledSkillsEnv,
} from './bundled-skills-env.ts';

/**
 * These tests stay hermetic and cross-platform: every candidate path is built
 * with `path.resolve('/...')` (POSIX-shaped fake roots) and existence is always
 * answered by an injected fake `existsSync`, so no real filesystem is touched
 * and no Windows drive path is ever handed to `fs`.
 */

/** Build a fake existence predicate from a set of POSIX-shaped absolute paths. */
function fakeFs(...existing) {
  const set = new Set(existing.map((p) => path.resolve(p)));
  return (target) => set.has(path.resolve(target));
}

const MARKER_FILE_INSPECTOR = 'file-inspector/SKILL.md';
const MARKER_BENCH = 'harness-model-benchmark/SKILL.md';

/** Register a bundled-skills-shaped tree under `root`. */
function skillsTree(root) {
  return [path.join(root, MARKER_FILE_INSPECTOR), path.join(root, MARKER_BENCH)];
}

/* ==================== 1. explicit / env precedence ==================== */

test('explicitSkillsDir wins over env and probe order', () => {
  const entryDir = '/bundle/daemon/dist';
  const explicit = '/custom/bundled-skills';
  const result = resolveBundledSkillsEnv({
    entryDir,
    explicitSkillsDir: explicit,
    env: { [BUNDLED_SKILLS_DIR_ENV]: '/env/bundled-skills' },
    existsSync: fakeFs(
      explicit,
      '/env/bundled-skills',
      ...skillsTree('/bundle/bundled-skills'),
    ),
  });

  assert.equal(result[BUNDLED_SKILLS_DIR_ENV], path.resolve(explicit));
  assert.equal(result[SKILLS_NODE_MODULES_ENV], undefined);
});

test('env SUPER_AGENT_BUNDLED_SKILLS_DIR wins over discovery when it exists', () => {
  const result = resolveBundledSkillsEnv({
    entryDir: '/bundle/daemon/dist',
    env: { [BUNDLED_SKILLS_DIR_ENV]: '  /env/bundled-skills  ' },
    existsSync: fakeFs('/env/bundled-skills', ...skillsTree('/bundle/bundled-skills')),
  });

  assert.equal(result[BUNDLED_SKILLS_DIR_ENV], path.resolve('/env/bundled-skills'));
});

test('missing/blank explicit & env values fall through to discovery', () => {
  const result = resolveBundledSkillsEnv({
    entryDir: '/bundle/daemon/dist',
    explicitSkillsDir: '   ',
    env: { [BUNDLED_SKILLS_DIR_ENV]: '/does/not/exist' },
    existsSync: fakeFs(...skillsTree('/bundle/bundled-skills')),
  });

  assert.equal(result[BUNDLED_SKILLS_DIR_ENV], path.resolve('/bundle/bundled-skills'));
});

/* ==================== 2. desktop / server packaging layout ==================== */

test('desktop layout: apps/server/dist resolves ../bundled-skills', () => {
  const skillsRoot = '/Applications/SuperAgent.app/Contents/Resources/app/bundled-skills';
  const result = resolveBundledSkillsEnv({
    entryDir: '/Applications/SuperAgent.app/Contents/Resources/app/dist',
    env: {},
    existsSync: fakeFs(...skillsTree(skillsRoot)),
  });

  assert.equal(
    result[BUNDLED_SKILLS_DIR_ENV],
    path.resolve('/Applications/SuperAgent.app/Contents/Resources/app/bundled-skills'),
  );
  assert.equal(result[SKILLS_NODE_MODULES_ENV], undefined);
});

test('only one of the two skill markers is required', () => {
  const skillsRoot = '/app/bundled-skills';
  const fromBenchOnly = resolveBundledSkillsEnv({
    entryDir: '/app/dist',
    env: {},
    existsSync: fakeFs(path.join(skillsRoot, MARKER_BENCH)),
  });
  assert.equal(fromBenchOnly[BUNDLED_SKILLS_DIR_ENV], path.resolve(skillsRoot));
});

test('a bundled-skills dir without any SKILL.md marker is rejected', () => {
  const result = resolveBundledSkillsEnv({
    entryDir: '/app/dist',
    env: {},
    existsSync: fakeFs('/app/bundled-skills'),
  });
  assert.equal(result[BUNDLED_SKILLS_DIR_ENV], undefined);
  // Unresolved keys must be omitted, never emitted as empty strings.
  assert.deepEqual(Object.keys(result), []);
});

/* ==================== 3. Win/Linux node packaging layout ==================== */

test('packaged node layout: <bundleRoot>/daemon/dist resolves ../../bundled-skills', () => {
  const skillsRoot = '/opt/super-agent-node/bundled-skills';
  const result = resolveBundledSkillsEnv({
    entryDir: '/opt/super-agent-node/daemon/dist',
    env: {},
    existsSync: fakeFs(
      ...skillsTree(skillsRoot),
      // The packaged node ships its dependency tree next to the daemon folder.
      '/opt/super-agent-node/node_modules',
      '/opt/super-agent-node/node_modules/pdfjs-dist/package.json',
      '/opt/super-agent-node/daemon/node_modules',
    ),
  });

  assert.equal(result[BUNDLED_SKILLS_DIR_ENV], path.resolve(skillsRoot));
  assert.equal(
    result[SKILLS_NODE_MODULES_ENV],
    path.resolve('/opt/super-agent-node/node_modules'),
  );
});

test('Win-style packaged node layout (forward-slash POSIX roots) resolves ../../bundled-skills', () => {
  const bundleRoot = '/Program Files/SuperAgentNode';
  const result = resolveBundledSkillsEnv({
    entryDir: `${bundleRoot}/daemon/dist`,
    env: {},
    existsSync: fakeFs(...skillsTree(`${bundleRoot}/bundled-skills`)),
  });

  assert.equal(
    result[BUNDLED_SKILLS_DIR_ENV],
    path.resolve(`${bundleRoot}/bundled-skills`),
  );
});

/* ==================== 4. monorepo dev layout ==================== */

test('monorepo dev layout: apps/node-daemon/dist resolves ../../../apps/server/bundled-skills', () => {
  const skillsRoot = '/repo/apps/server/bundled-skills';
  const result = resolveBundledSkillsEnv({
    entryDir: '/repo/apps/node-daemon/dist',
    env: {},
    existsSync: fakeFs(
      ...skillsTree(skillsRoot),
      '/repo/node_modules',
      '/repo/node_modules/pdfjs-dist/package.json',
    ),
  });

  assert.equal(result[BUNDLED_SKILLS_DIR_ENV], path.resolve(skillsRoot));
  assert.equal(result[SKILLS_NODE_MODULES_ENV], path.resolve('/repo/node_modules'));
});

test('repo-root fallback: entryDir at repository root resolves apps/server/bundled-skills', () => {
  const skillsRoot = '/repo/apps/server/bundled-skills';
  const result = resolveBundledSkillsEnv({
    entryDir: '/repo',
    env: {},
    existsSync: fakeFs(...skillsTree(skillsRoot)),
  });

  assert.equal(result[BUNDLED_SKILLS_DIR_ENV], path.resolve(skillsRoot));
});

test('apps/server/dist dev run prefers its own sibling bundled-skills over the monorepo path', () => {
  const result = resolveBundledSkillsEnv({
    entryDir: '/repo/apps/server/dist',
    env: {},
    existsSync: fakeFs(
      ...skillsTree('/repo/apps/server/bundled-skills'),
      ...skillsTree('/repo/bundled-skills'),
    ),
  });

  assert.equal(result[BUNDLED_SKILLS_DIR_ENV], path.resolve('/repo/apps/server/bundled-skills'));
});

/* ==================== 5. node_modules resolution ==================== */

test('node_modules: prefers the nearest tree containing a decoder package', () => {
  const result = resolveBundledSkillsEnv({
    entryDir: '/repo/apps/server/dist',
    env: {},
    existsSync: fakeFs(
      // nearest node_modules exists but has no decoders
      '/repo/apps/server/dist/node_modules',
      '/repo/apps/server/node_modules',
      // repo root node_modules carries @mlightcad/libredwg-web
      '/repo/node_modules',
      '/repo/node_modules/@mlightcad/libredwg-web/package.json',
    ),
  });

  assert.equal(result[SKILLS_NODE_MODULES_ENV], path.resolve('/repo/node_modules'));
});

test('node_modules: falls back to the nearest existing tree when no decoder is present', () => {
  const result = resolveBundledSkillsEnv({
    entryDir: '/opt/super-agent-node/daemon/dist',
    env: {},
    existsSync: fakeFs(
      '/opt/super-agent-node/daemon/node_modules',
      '/opt/super-agent-node/node_modules',
    ),
  });

  assert.equal(
    result[SKILLS_NODE_MODULES_ENV],
    path.resolve('/opt/super-agent-node/daemon/node_modules'),
  );
});

test('node_modules: env override wins when it exists, ignored when missing', () => {
  const hit = resolveBundledSkillsEnv({
    entryDir: '/repo/apps/server/dist',
    env: { [SKILLS_NODE_MODULES_ENV]: '/custom/node_modules' },
    existsSync: fakeFs('/custom/node_modules', '/repo/node_modules'),
  });
  assert.equal(hit[SKILLS_NODE_MODULES_ENV], path.resolve('/custom/node_modules'));

  const miss = resolveBundledSkillsEnv({
    entryDir: '/repo/apps/server/dist',
    env: { [SKILLS_NODE_MODULES_ENV]: '/nope/node_modules' },
    existsSync: fakeFs('/repo/node_modules'),
  });
  assert.equal(miss[SKILLS_NODE_MODULES_ENV], path.resolve('/repo/node_modules'));
});

test('node_modules: scan is bounded to 6 levels and returns nothing when absent', () => {
  const deep = '/a/b/c/d/e/f/g/h';
  const tooFar = resolveBundledSkillsEnv({
    entryDir: deep,
    env: {},
    // 7 levels up from entryDir — outside the 6-level budget.
    existsSync: fakeFs('/a/node_modules'),
  });
  assert.equal(tooFar[SKILLS_NODE_MODULES_ENV], undefined);

  const withinBudget = resolveBundledSkillsEnv({
    entryDir: deep,
    env: {},
    existsSync: fakeFs('/a/b/c/node_modules'),
  });
  assert.equal(
    withinBudget[SKILLS_NODE_MODULES_ENV],
    path.resolve('/a/b/c/node_modules'),
  );
});

/* ==================== 6. resolution stops at the fs root ==================== */

test('upward scan terminates at the filesystem root without looping', () => {
  const result = resolveBundledSkillsEnv({
    entryDir: path.resolve('/'),
    env: {},
    existsSync: () => false,
  });
  assert.deepEqual(result, {});
});

/* ==================== 7. child env merge order (extraEnv wins) ==================== */

test('mergeChildEnv keeps ambient env but lets non-empty extraEnv override it', () => {
  const merged = mergeChildEnv(
    { SUPER_AGENT_BUNDLED_SKILLS_DIR: '/stale/from/parent', PATH: '/usr/bin', KEEP: '1' },
    {
      [BUNDLED_SKILLS_DIR_ENV]: '/node/own/bundled-skills',
      [SKILLS_NODE_MODULES_ENV]: '/node/own/node_modules',
    },
  );
  assert.equal(merged[BUNDLED_SKILLS_DIR_ENV], '/node/own/bundled-skills');
  assert.equal(merged[SKILLS_NODE_MODULES_ENV], '/node/own/node_modules');
  assert.equal(merged.PATH, '/usr/bin');
  assert.equal(merged.KEEP, '1');
});

test('mergeChildEnv never lets an empty ambient value blank out the resolved path', () => {
  // The regression: parent exported SUPER_AGENT_BUNDLED_SKILLS_DIR='' and the
  // old `{ ...extraEnv, ...process.env }` spread erased the discovered path.
  const merged = mergeChildEnv(
    { [BUNDLED_SKILLS_DIR_ENV]: '', [SKILLS_NODE_MODULES_ENV]: '   ' },
    { [BUNDLED_SKILLS_DIR_ENV]: '/node/own/bundled-skills' },
  );
  assert.equal(merged[BUNDLED_SKILLS_DIR_ENV], '/node/own/bundled-skills');
  assert.equal(merged[SKILLS_NODE_MODULES_ENV].trim(), '');
});

test('mergeChildEnv skips empty extraEnv values so they cannot erase ambient ones', () => {
  const merged = mergeChildEnv(
    { [BUNDLED_SKILLS_DIR_ENV]: '/parent/bundled-skills' },
    { [BUNDLED_SKILLS_DIR_ENV]: '', [SKILLS_NODE_MODULES_ENV]: '  ' },
  );
  assert.equal(merged[BUNDLED_SKILLS_DIR_ENV], '/parent/bundled-skills');
  assert.equal(merged[SKILLS_NODE_MODULES_ENV], undefined);
});

test('merged env resolves a bundled-skills dir even when parent env was empty', () => {
  const entryDir = '/bundle/daemon/dist';
  const skillsRoot = '/bundle/bundled-skills';
  const extraEnv = resolveBundledSkillsEnv({
    entryDir,
    env: {},
    existsSync: fakeFs(...skillsTree(skillsRoot)),
  });
  const merged = mergeChildEnv({ [BUNDLED_SKILLS_DIR_ENV]: '' }, extraEnv);
  assert.equal(merged[BUNDLED_SKILLS_DIR_ENV], path.resolve(skillsRoot));
});
