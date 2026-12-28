import fs from 'node:fs';
import path from 'node:path';

/**
 * Shared resolution of the two "bundled skill runtime" environment variables that
 * every Operator child process needs, regardless of which node it runs on:
 *
 *   SUPER_AGENT_BUNDLED_SKILLS_DIR   root of the shipped `bundled-skills/` tree
 *   SUPER_AGENT_SKILLS_NODE_MODULES  a `node_modules` that can resolve the
 *                                    optional doc/cad decoders (pdfjs-dist,
 *                                    @mlightcad/libredwg-web)
 *
 * Every node resolves these against ITS OWN filesystem. A path discovered on the
 * control plane must never be forwarded to a remote node — the remote daemon
 * computes its own values on startup instead.
 */

export const BUNDLED_SKILLS_DIR_ENV = 'SUPER_AGENT_BUNDLED_SKILLS_DIR';
export const SKILLS_NODE_MODULES_ENV = 'SUPER_AGENT_SKILLS_NODE_MODULES';

/** Path segments (relative to a candidate root) proving it is `bundled-skills`. */
const BUNDLED_SKILL_MARKERS: readonly (readonly string[])[] = [
  ['file-inspector', 'SKILL.md'],
  ['goal-planning', 'SKILL.md'],
  ['harness-model-benchmark', 'SKILL.md'],
];

/** Marker packages identifying a `node_modules` that carries the doc decoders. */
const SKILL_DECODER_MARKERS: readonly (readonly string[])[] = [
  ['pdfjs-dist', 'package.json'],
  ['@mlightcad', 'libredwg-web', 'package.json'],
];

/** How many directory levels (entryDir included) are scanned for `node_modules`. */
const MAX_NODE_MODULES_LEVELS = 6;

export interface ResolveBundledSkillsEnvOptions {
  /** Directory of the running entry script (`__dirname` of callers). */
  entryDir?: string;
  /** Explicit bundled-skills root (wins over every other source). */
  explicitSkillsDir?: string;
  /** Environment to read overrides from; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Injectable existence check (tests pass a hermetic fake). */
  existsSync?: (target: string) => boolean;
}

/**
 * Merge the child harness environment: ambient `process.env` first, then every
 * non-empty `extraEnv` entry wins.
 *
 * The bundled-skill paths in `extraEnv` were resolved against THIS node's
 * filesystem; letting `process.env` win (the previous spread order) meant a
 * stale or empty ambient value for `SUPER_AGENT_BUNDLED_SKILLS_DIR` blanked out
 * the freshly discovered path. Empty/whitespace entries are skipped so they can
 * never erase an ambient value either.
 */
export function mergeChildEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  extraEnv: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...baseEnv };
  for (const [key, value] of Object.entries(extraEnv)) {
    if (value === undefined || value === null) continue;
    const text = String(value).trim();
    if (!text) continue;
    merged[key] = text;
  }
  return merged;
}

function hasAnyMarker(
  dir: string,
  markers: readonly (readonly string[])[],
  existsSync: (target: string) => boolean,
): boolean {
  return markers.some((segments) => existsSync(path.join(dir, ...segments)));
}

/** Candidate `bundled-skills` roots for the three shipping layouts. */
function bundledSkillsCandidates(entryDir: string): string[] {
  return [
    // apps/server/dist (dev run of built server) + desktop bundle: <app>/bundled-skills
    path.resolve(entryDir, '../bundled-skills'),
    // Win/Linux node bundle: <bundleRoot>/daemon/dist -> <bundleRoot>/bundled-skills
    path.resolve(entryDir, '../../bundled-skills'),
    // Monorepo dev run of apps/node-daemon/dist|src -> apps/server/bundled-skills
    path.resolve(entryDir, '../../../apps/server/bundled-skills'),
    // Repository-root fallback
    path.resolve(entryDir, 'apps/server/bundled-skills'),
  ];
}

function resolveBundledSkillsDir(
  entryDir: string,
  env: NodeJS.ProcessEnv,
  explicitSkillsDir: string | undefined,
  existsSync: (target: string) => boolean,
): string | null {
  for (const raw of [explicitSkillsDir, env[BUNDLED_SKILLS_DIR_ENV]]) {
    const trimmed = raw?.trim();
    if (!trimmed) continue;
    const resolved = path.resolve(trimmed);
    if (existsSync(resolved)) return resolved;
  }

  for (const candidate of bundledSkillsCandidates(entryDir)) {
    if (hasAnyMarker(candidate, BUNDLED_SKILL_MARKERS, existsSync)) return candidate;
  }
  return null;
}

function resolveSkillsNodeModules(
  entryDir: string,
  env: NodeJS.ProcessEnv,
  existsSync: (target: string) => boolean,
): string | null {
  const fromEnv = env[SKILLS_NODE_MODULES_ENV]?.trim();
  if (fromEnv) {
    const resolved = path.resolve(fromEnv);
    if (existsSync(resolved)) return resolved;
  }

  const candidates: string[] = [];
  let dir = entryDir;
  for (let level = 0; level < MAX_NODE_MODULES_LEVELS; level += 1) {
    candidates.push(path.join(dir, 'node_modules'));
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  const existing = candidates.filter((candidate) => existsSync(candidate));
  // Prefer a node_modules that actually carries a decoder; otherwise fall back to
  // the nearest existing one (e.g. packaged `<entryDir>/../node_modules`).
  const preferred = existing.find((candidate) =>
    hasAnyMarker(candidate, SKILL_DECODER_MARKERS, existsSync),
  );
  return preferred ?? existing[0] ?? null;
}

/**
 * Resolve the bundled-skill environment for THIS node's filesystem.
 *
 * Unresolved keys are omitted entirely — never emitted as empty strings, so a
 * child process can keep whatever value its own environment already provides.
 */
export function resolveBundledSkillsEnv(
  options: ResolveBundledSkillsEnvOptions = {},
): Record<string, string> {
  const existsSync = options.existsSync ?? ((target: string) => fs.existsSync(target));
  const env = options.env ?? process.env;
  const entryDir = path.resolve(options.entryDir ?? process.cwd());

  const result: Record<string, string> = {};

  const skillsDir = resolveBundledSkillsDir(
    entryDir,
    env,
    options.explicitSkillsDir,
    existsSync,
  );
  if (skillsDir) result[BUNDLED_SKILLS_DIR_ENV] = skillsDir;

  const nodeModules = resolveSkillsNodeModules(entryDir, env, existsSync);
  if (nodeModules) result[SKILLS_NODE_MODULES_ENV] = nodeModules;

  return result;
}
