/** Cross-platform resolver for a locally-installed Claude Code CLI.
 *
 * The Claude Agent SDK (0.1.77) decides HOW to spawn `pathToClaudeCodeExecutable`
 * purely from the file extension (`isNativeBinary` in `sdk.mjs`):
 *
 *   - ends with `.js | .mjs | .tsx | .ts | .jsx`  -> `node <script> ...args`
 *   - anything else (e.g. `.exe`)                 -> executed directly as a binary
 *
 * It then calls `child_process.spawn(command, args, { windowsHide: true })`
 * WITHOUT `shell: true`. That has two consequences on Windows:
 *
 *   - a native `claude.exe` is spawned directly (works);
 *   - an npm-generated `claude.cmd` is treated as a "native binary" and passed to
 *     `spawn()` verbatim, which fails with `EINVAL` because `.cmd`/`.bat` require a
 *     shell.
 *
 * Therefore this resolver never hands a `.cmd`/`.bat` shim to the SDK: it parses
 * the shim body and returns the real `.js` cli script (-> SDK runs `node cli.js`)
 * or the real `.exe` (-> SDK spawns it directly).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Extensions the SDK 0.1.77 treats as a JS script (spawns with `node`). Keep
 * this list byte-for-byte aligned with `isNativeBinary()` in sdk.mjs. */
const SDK_SCRIPT_EXTENSIONS = ['.js', '.mjs', '.tsx', '.ts', '.jsx'];

/** Extensions a shim body can point at. `.cjs` is included so we can still
 * extract it, even though the SDK would treat it as native. */
const SHIM_TARGET_EXTENSIONS = ['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.exe'];

/** `settingSources` used in "local CLI" mode. `local` is required so the SDK
 * picks up `settings.local.json` written by tools such as `cc-switch`. */
export const CLI_SETTING_SOURCES = ['user', 'project', 'local'] as const;

/** Pure, testable selector for the SDK `settingSources` option. */
export function settingSourcesForMode(isCliMode: boolean): string[] {
  return isCliMode ? [...CLI_SETTING_SOURCES] : ['project'];
}

export type ResolvedClaudeKind = 'native' | 'script';

export interface ResolvedClaudeCli {
  /** Absolute path handed to `options.pathToClaudeCodeExecutable`. */
  path: string;
  /** `script` => SDK runs `node path`; `native` => SDK executes `path` directly. */
  kind: ResolvedClaudeKind;
  /** How the path was found (diagnostics only). */
  source: 'explicit' | 'cmd-unwrap' | 'path' | 'well-known';
  /** Original `.cmd`/`.bat` shim that was unwrapped, if any. */
  shim?: string;
  /** Non-fatal note (e.g. a shim that could not be parsed). */
  warning?: string;
}

export interface ResolveClaudeCliOptions {
  /** Explicit `provider.cliPath`; may be a full path or a bare command name. */
  cliPath?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  exists?: (p: string) => boolean;
  readFile?: (p: string) => string;
  realpath?: (p: string) => string;
  homedir?: () => string;
}

interface ResolverDeps {
  env: NodeJS.ProcessEnv;
  exists: (p: string) => boolean;
  readFile: (p: string) => string;
  realpath: (p: string) => string;
}

/** True when the path is a JS script the SDK will run through `node`. Matches
 * the SDK's own `isNativeBinary()` decision precisely. */
export function isSdkScriptPath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return SDK_SCRIPT_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

/** Map a concrete path to the kind the SDK will infer from its extension. */
export function kindForPath(filePath: string): ResolvedClaudeKind {
  return isSdkScriptPath(filePath) ? 'script' : 'native';
}

/** True for npm/Windows batch shims that cannot be spawned without a shell. */
export function isWindowsCmdShim(filePath: string): boolean {
  return /\.(cmd|bat)$/i.test(filePath);
}

function uniqueStrings(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function safeRealpath(filePath: string): string {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return filePath;
  }
}

/** Expand the Windows batch variables that npm & native installers use to
 * reference their own directory and the host environment. */
function expandCmdVariables(text: string, shimDir: string, env: NodeJS.ProcessEnv): string {
  const dirWithSep = shimDir.endsWith('\\') ? shimDir : `${shimDir}\\`;
  let out = text;
  // `%~dp0` expands to the batch's directory WITH a trailing backslash.
  out = out.replace(/%~dp0/gi, dirWithSep);
  // Some generators SET dp0=%~dp0 and then use %dp0%; expand both equally.
  out = out.replace(/%dp0%/gi, dirWithSep);
  // Best-effort expansion of remaining %VAR% references from the environment.
  out = out.replace(/%([A-Za-z0-9_#@$'~()]+)%/g, (match, name: string) => {
    const value = env[name] ?? env[name.toUpperCase()] ?? env[name.toLowerCase()];
    return value === undefined ? match : value;
  });
  return out;
}

/** Extract the real executable a `.cmd`/`.bat` shim launches. Returns null when
 * no usable target can be found. Purely text-driven so it is unit-testable. */
export function parseCmdShimTarget(
  shimPath: string,
  content: string,
  deps: Pick<ResolverDeps, 'env' | 'exists'>,
): string | null {
  const shimDir = path.win32.dirname(shimPath);
  const expanded = expandCmdVariables(content, shimDir, deps.env);

  // The npm shim always quotes its target; native wrappers usually do too.
  const quoted = Array.from(expanded.matchAll(/"([^"\r\n]+)"/g), (m) => m[1].trim());
  // Fallback for unquoted absolute/relative path tokens.
  const bare = expanded
    .split(/[\s&|]+/)
    .map((token) => token.replace(/^["']|["']$/g, '').trim())
    .filter((token) => (token.includes('\\') || token.includes('/')) && /\.[A-Za-z0-9]+$/.test(token));

  const candidates = uniqueStrings([...quoted, ...bare])
    .map((candidate) => path.win32.normalize(candidate))
    .filter((candidate) => {
      const lower = candidate.toLowerCase();
      if (!SHIM_TARGET_EXTENSIONS.some((ext) => lower.endsWith(ext))) return false;
      // Never return the shim itself or an interpreter binary.
      if (path.win32.normalize(shimPath).toLowerCase() === lower) return false;
      const base = path.win32.basename(lower);
      if (/^(node|bun|nodejs)(\.exe)?$/.test(base)) return false;
      return true;
    });

  // Prefer a native `.exe` (direct spawn) then a `.js` script (node), then the
  // rest. Ties keep source order (stable).
  const rank = (candidate: string): number => {
    const lower = candidate.toLowerCase();
    if (lower.endsWith('.exe')) return 0;
    if (lower.endsWith('.js') || lower.endsWith('.mjs')) return 1;
    return 2;
  };
  const ranked = [...candidates].sort((a, b) => rank(a) - rank(b));

  for (const candidate of ranked) {
    if (deps.exists(candidate)) return candidate;
  }
  return null;
}

/** Turn a concrete path into a spawnable resolution, unwrapping `.cmd`/`.bat`
 * shims and resolving symlinks to a `.js` target on POSIX. */
function toResolved(
  candidate: string,
  source: ResolvedClaudeCli['source'],
  deps: ResolverDeps,
  depth = 0,
): ResolvedClaudeCli | null {
  if (isWindowsCmdShim(candidate)) {
    if (depth > 3) return null;
    let content: string;
    try {
      content = deps.readFile(candidate);
    } catch {
      return source === 'explicit'
        ? {
            path: candidate,
            kind: 'native',
            source,
            shim: candidate,
            warning: `无法读取 Claude Code 包装脚本：${candidate}`,
          }
        : null;
    }
    const target = parseCmdShimTarget(candidate, content, deps);
    if (!target) {
      return source === 'explicit'
        ? {
            path: candidate,
            kind: 'native',
            source,
            shim: candidate,
            warning: `无法从 ${candidate} 解析出真实的 claude 可执行文件（.js 或 .exe）。`,
          }
        : null;
    }
    const inner = toResolved(target, 'cmd-unwrap', deps, depth + 1);
    if (!inner) return null;
    return { ...inner, source: 'cmd-unwrap', shim: candidate };
  }

  // On POSIX an npm global install is often a symlink named `claude` pointing at
  // `.../cli.js`. Resolving it lets the SDK run `node cli.js` instead of trying
  // to exec a possibly extension-less symlink directly.
  const real = deps.realpath(candidate);
  if (real && real !== candidate && isSdkScriptPath(real)) {
    return { path: real, kind: 'script', source };
  }
  return { path: candidate, kind: kindForPath(candidate), source };
}

/** Candidate file names for a command inside one PATH entry, in spawn-preference
 * order (native `.exe` first, then npm `.cmd`, then `.bat`). */
function nameCandidatesForPlatform(platform: NodeJS.Platform, name: string, env: NodeJS.ProcessEnv): string[] {
  if (platform !== 'win32') return [name];
  const pathext = (env.PATHEXT || '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .map((ext) => ext.trim().toLowerCase())
    .filter(Boolean);
  const preferred = ['.exe', '.cmd', '.bat', '.com'];
  const extensions = uniqueStrings([...preferred, ...pathext.map((ext) => (ext.startsWith('.') ? ext : `.${ext}`))]);
  return uniqueStrings([...extensions.map((ext) => `${name}${ext}`), name]);
}

/** Scan a PATH-style string (target-platform aware) for a command name. */
function findOnPath(
  name: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  deps: ResolverDeps,
): ResolvedClaudeCli | null {
  const isWin = platform === 'win32';
  const pathImpl = isWin ? path.win32 : path.posix;
  const rawPath = env.PATH ?? env.Path ?? env.path ?? '';
  const dirs = rawPath
    .split(isWin ? ';' : ':')
    .map((dir) => dir.replace(/^"(.*)"$/, '$1').trim())
    .filter(Boolean);

  const fileNames = nameCandidatesForPlatform(platform, name, env);

  for (const dir of dirs) {
    for (const fileName of fileNames) {
      const candidate = pathImpl.normalize(pathImpl.join(dir, fileName));
      if (!deps.exists(candidate)) continue;
      const resolved = toResolved(candidate, 'path', deps);
      if (resolved) return resolved;
    }
  }
  return null;
}

function windowsWellKnownPaths(env: NodeJS.ProcessEnv, home: string): string[] {
  const localAppData = env.LOCALAPPDATA || path.win32.join(home, 'AppData', 'Local');
  const appData = env.APPDATA || path.win32.join(home, 'AppData', 'Roaming');
  return [
    // Claude Code native installer (recommended, real .exe).
    path.win32.join(home, '.local', 'bin', 'claude.exe'),
    // Per-user installer location.
    path.win32.join(localAppData, 'Programs', 'claude', 'claude.exe'),
    // npm global prefix shims.
    path.win32.join(appData, 'npm', 'claude.cmd'),
    path.win32.join(appData, 'npm', 'claude.exe'),
  ];
}

function posixWellKnownPaths(home: string): string[] {
  return [
    path.posix.join(home, '.local', 'bin', 'claude'),
    '/usr/local/bin/claude',
    '/opt/homebrew/bin/claude',
    '/usr/bin/claude',
  ];
}

/** Resolve the local Claude Code executable to hand to the SDK.
 *
 * Priority:
 *   1. Explicit `cliPath` (may be a `.exe`, a `.js`, a `.cmd` shim, or a bare
 *      command name resolved through PATH).
 *   2. Auto-detection on PATH (`where`/`which` equivalent).
 *   3. Well-known install locations.
 *
 * Returns `null` only when nothing was found and no explicit path was given,
 * so the caller can decide to fall back to the bundled SDK.
 */
export function resolveClaudeExecutable(options: ResolveClaudeCliOptions = {}): ResolvedClaudeCli | null {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const deps: ResolverDeps = {
    env,
    exists: options.exists ?? fs.existsSync,
    readFile: options.readFile ?? ((p) => fs.readFileSync(p, 'utf8')),
    realpath: options.realpath ?? safeRealpath,
  };
  const home = options.homedir ? options.homedir() : os.homedir();

  const explicit = options.cliPath?.trim();
  if (explicit) {
    const isBareName = !/[\\/]/.test(explicit) && !path.win32.isAbsolute(explicit) && !path.posix.isAbsolute(explicit);
    if (isBareName) {
      // Treat a bare name (e.g. `claude`) as a PATH lookup, matching shell semantics.
      const fromPath = findOnPath(explicit, platform, env, deps);
      if (fromPath) return fromPath;
      // Not found: surface the explicit name unchanged so the SDK reports a
      // clear "not found" error instead of us silently falling back.
      return { path: explicit, kind: kindForPath(explicit), source: 'explicit' };
    }
    return toResolved(explicit, 'explicit', deps);
  }

  const fromPath = findOnPath('claude', platform, env, deps);
  if (fromPath) return fromPath;

  const wellKnown = platform === 'win32' ? windowsWellKnownPaths(env, home) : posixWellKnownPaths(home);
  for (const candidate of wellKnown) {
    if (!deps.exists(candidate)) continue;
    const resolved = toResolved(candidate, 'well-known', deps);
    if (resolved) return resolved;
  }

  return null;
}
