import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { Context, Hono } from 'hono';

/**
 * Safe local-image proxy for work artifacts (screenshots, verification
 * reports, uploaded evidence) referenced by the SPA.
 *
 * `GET /api/local-image?path=<encodedPath>&projectId=<optionalProjectId>`
 *
 * Security posture (this route must never become an arbitrary file read):
 *  - only raster image extensions are servable (svg/html/txt/env are rejected);
 *  - the target is `realpathSync`-resolved, so symlinks are followed *before*
 *    the allow-list check and can never point outside a whitelisted root;
 *  - the allow-list is a fixed set of roots (registered workspaces, app dirs,
 *    `~/Downloads`, the Antigravity brain dir, and `os.tmpdir()/*` dirs whose
 *    name starts with `super-agent` or `sa-`);
 *  - responses always carry `X-Content-Type-Options: nosniff`.
 */

export const MAX_LOCAL_IMAGE_BYTES = 25 * 1024 * 1024;

/** Raster-only extension → Content-Type map (case-insensitive lookup). */
export const LOCAL_IMAGE_CONTENT_TYPES: Readonly<Record<string, string>> = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
});

/** Only these first-level `os.tmpdir()` subdirectory prefixes are whitelisted. */
const TMP_ALLOWED_DIR_PREFIXES = ['super-agent', 'sa-'];

export interface LocalImageProjectLike {
  id: string;
  /** Native workspace root of the project (global-chat workspaces may lack it). */
  repoPath?: string | null;
  /** Some callers surface the workspace root under this name. */
  workspacePath?: string | null;
}

export interface LocalImageRouteDeps {
  db: {
    listProjects(): LocalImageProjectLike[];
    getProject?(id: string): LocalImageProjectLike | null;
  };
  worktreesRoot?: string | null;
  globalWorkspaceDir?: string | null;
  goalsDir?: string | null;
  uploadsDir?: string | null;
  /** Served-file size cap; defaults to 25MB. Overridable for tests. */
  maxBytes?: number;
  /** Overrides for `os.homedir()` / `os.tmpdir()` (tests keep the real FS). */
  homeDir?: string;
  tmpDir?: string;
}

/** True for POSIX-absolute, Windows drive-absolute and UNC path shapes. */
export function isAbsoluteLocalImagePath(value: string): boolean {
  if (!value) return false;
  return (
    value.startsWith('/') ||
    /^[A-Za-z]:[\\/]/.test(value) ||
    value.startsWith('\\\\')
  );
}

/**
 * Normalize a user-supplied image path into a plain filesystem path string.
 *
 * Accepted shapes:
 *  - `file:///D:/foo/bar.png` → `D:/foo/bar.png` (percent-decoded, drive restored);
 *  - `file:///tmp/a%20b.png` → `/tmp/a b.png`;
 *  - `C:\Users\me\shot.png` / `C:/Users/me/shot.png` → `C:/Users/me/shot.png`;
 *  - `/abs/path/shot.png` → unchanged;
 *  - `reports/assets/shot.png` → returned as-is (relative; caller resolves it).
 *
 * Returns `''` for empty input, NUL bytes, malformed percent-encoding, or
 * non-local `file://host/...` (UNC/SMB) URLs — the caller maps that to 400.
 */
export function normalizeLocalImageInputPath(rawPath: string): string {
  let raw = typeof rawPath === 'string' ? rawPath.trim() : '';
  if (!raw) return '';

  if (/^file:\/\//i.test(raw)) {
    // Only the triple-slash (empty authority) form is a local path.
    if (!/^file:\/\/\//i.test(raw)) return '';
    let rest = raw.slice('file://'.length);
    const hashIdx = rest.indexOf('#');
    if (hashIdx !== -1) rest = rest.slice(0, hashIdx);
    const queryIdx = rest.indexOf('?');
    if (queryIdx !== -1) rest = rest.slice(0, queryIdx);

    let decoded: string;
    try {
      decoded = decodeURIComponent(rest);
    } catch {
      return '';
    }
    if (!decoded || decoded.includes('\0')) return '';
    if (decoded.startsWith('\\\\') || decoded.startsWith('//')) return ''; // UNC / SMB
    // `file:///D:/foo` → `/D:/foo` → `D:/foo`
    if (/^\/[A-Za-z]:(?:[\\/]|$)/.test(decoded)) decoded = decoded.slice(1);
    raw = decoded;
  }

  if (raw.includes('\0')) return '';
  // Windows-style inputs are normalized to forward slashes for stable compares.
  if (/^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith('\\\\')) raw = raw.replace(/\\/g, '/');
  return raw.trim();
}

function contentTypeForPath(filePath: string): string | null {
  const ext = path.extname(filePath).toLowerCase();
  return LOCAL_IMAGE_CONTENT_TYPES[ext] ?? null;
}

function compareKey(value: string): string {
  let out = value.replace(/\\/g, '/');
  while (out.length > 1 && out.endsWith('/')) out = out.slice(0, -1);
  // Windows filesystems are case-insensitive; drive-letter paths are compared
  // case-insensitively too so `C:/Foo` and `c:/foo` never look like different roots.
  if (process.platform === 'win32' || /^[A-Za-z]:/.test(out)) out = out.toLowerCase();
  return out;
}

/** Prefix-safe containment: a bare string prefix (e.g. `/tmp/sa-x2` vs `/tmp/sa-x`) never matches. */
function isWithinRoot(root: string, target: string): boolean {
  const r = compareKey(root);
  const t = compareKey(target);
  if (!r || !t) return false;
  if (t === r) return true;
  const prefix = r.endsWith('/') ? r : `${r}/`;
  return t.startsWith(prefix);
}

interface AllowedRoot {
  /** Root as configured/resolved (may still contain symlinked segments). */
  raw: string;
  /** `realpathSync` form, or null when the directory does not exist. */
  real: string | null;
}

function realPathOrNull(value: string): string | null {
  try {
    return fs.realpathSync(value);
  } catch {
    return null;
  }
}

function projectWorkspacePath(project: LocalImageProjectLike | null | undefined): string {
  if (!project) return '';
  const candidates = [project.workspacePath, project.repoPath];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return '';
}

function tmpWhitelistedDirs(tmpDir: string): string[] {
  const out: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(tmpDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (!TMP_ALLOWED_DIR_PREFIXES.some((prefix) => entry.name.startsWith(prefix))) continue;
    const full = path.join(tmpDir, entry.name);
    try {
      if (fs.statSync(full).isDirectory()) out.push(full);
    } catch {
      // Vanished between readdir and stat — skip.
    }
  }
  return out;
}

/**
 * Build the allow-list for one request. Recomputed per request so a project
 * registered a second ago (or a fresh `sa-*` tmp dir) is picked up immediately.
 */
function buildAllowedRoots(deps: LocalImageRouteDeps): AllowedRoot[] {
  const rawRoots: string[] = [];
  const push = (value: string | null | undefined): void => {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (!trimmed || trimmed.includes('\0')) return;
    rawRoots.push(path.resolve(trimmed));
  };

  let projects: LocalImageProjectLike[] = [];
  try {
    projects = deps.db.listProjects() ?? [];
  } catch {
    projects = [];
  }
  for (const project of projects) push(projectWorkspacePath(project));

  push(deps.worktreesRoot);
  push(deps.globalWorkspaceDir);
  push(deps.goalsDir);
  push(deps.uploadsDir);

  const homeDir = deps.homeDir ?? os.homedir();
  push(path.join(homeDir, 'Downloads'));
  push(path.join(homeDir, '.gemini', 'antigravity-cli', 'brain'));

  // `os.tmpdir()` itself is NOT whitelisted — only its `super-agent*` / `sa-*`
  // first-level subdirectories (verification screenshots, upload scratch dirs).
  const tmpDir = deps.tmpDir ?? os.tmpdir();
  for (const dir of tmpWhitelistedDirs(tmpDir)) push(dir);

  const seen = new Set<string>();
  const roots: AllowedRoot[] = [];
  for (const raw of rawRoots) {
    const key = compareKey(raw);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    roots.push({ raw, real: realPathOrNull(raw) });
  }
  return roots;
}

function isInsideAnyRoot(roots: AllowedRoot[], target: string, realOnly: boolean): boolean {
  for (const root of roots) {
    if (!realOnly && isWithinRoot(root.raw, target)) return true;
    if (root.real && isWithinRoot(root.real, target)) return true;
  }
  return false;
}

function resolveProjectForRoute(
  deps: LocalImageRouteDeps,
  projectId: string,
): LocalImageProjectLike | null {
  if (!projectId) return null;
  try {
    const direct = deps.db.getProject?.(projectId);
    if (direct) return direct;
  } catch {
    // fall through to the list scan
  }
  try {
    return (deps.db.listProjects() ?? []).find((project) => project.id === projectId) ?? null;
  } catch {
    return null;
  }
}

function streamFileResponse(
  filePath: string,
  size: number,
  contentType: string,
): Response {
  const nodeStream = fs.createReadStream(filePath);
  // Abort the underlying handle if the client disconnects mid-transfer.
  const body = Readable.toWeb(nodeStream) as unknown as ReadableStream<Uint8Array>;
  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Content-Length': String(size),
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=60',
    },
  });
}

/**
 * Mount `GET /api/local-image` on the given Hono app.
 */
export function registerLocalImageRoute(app: Hono, deps: LocalImageRouteDeps): void {
  const maxBytes =
    typeof deps.maxBytes === 'number' && Number.isFinite(deps.maxBytes) && deps.maxBytes >= 0
      ? Math.floor(deps.maxBytes)
      : MAX_LOCAL_IMAGE_BYTES;

  app.get('/api/local-image', async (c: Context): Promise<Response> => {
    const rawPath = c.req.query('path') ?? '';
    const projectId = (c.req.query('projectId') ?? '').trim();

    const normalized = normalizeLocalImageInputPath(rawPath);
    if (!normalized) {
      return c.json({ error: '缺少或非法的 path 参数' }, 400);
    }

    let candidate: string;
    if (isAbsoluteLocalImagePath(normalized)) {
      // Keep the leading slash: `file:///D:/x` → `/D:/x` → `D:/x`; POSIX keeps `/`.
      candidate = path.resolve(normalized);
    } else {
      // Relative paths only resolve against a real project workspace.
      const project = resolveProjectForRoute(deps, projectId);
      const workspace = projectWorkspacePath(project);
      if (!workspace) {
        return c.json({ error: '相对路径需要有效的 projectId 与其工作区路径' }, 400);
      }
      candidate = path.resolve(workspace, normalized);
    }

    if (!contentTypeForPath(normalized)) {
      return c.json(
        { error: '不支持的图片类型（仅允许 png/jpg/jpeg/webp/gif/bmp）' },
        400,
      );
    }

    const roots = buildAllowedRoots(deps);

    // Cheap textual pre-check: catches `..` traversal even when the target does
    // not exist (otherwise a missing outside file would leak 404 vs 403).
    if (!isInsideAnyRoot(roots, candidate, false)) {
      return c.json({ error: '路径不在允许的目录范围内' }, 403);
    }

    // Symlink-safe resolution: the allow-list check runs on the real path.
    let realTarget: string;
    try {
      realTarget = fs.realpathSync(candidate);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return c.json({ error: '文件不存在' }, 404);
      }
      return c.json({ error: '文件路径无法访问' }, 403);
    }

    if (!isInsideAnyRoot(roots, realTarget, true)) {
      return c.json({ error: '路径不在允许的目录范围内' }, 403);
    }

    let stat: fs.Stats;
    try {
      stat = fs.statSync(realTarget);
    } catch {
      return c.json({ error: '文件不存在' }, 404);
    }
    if (!stat.isFile()) {
      return c.json({ error: '目标不是普通文件' }, 400);
    }

    // Defence in depth: a symlink must not smuggle a non-image through an
    // image-looking name.
    const contentType = contentTypeForPath(realTarget);
    if (!contentType) {
      return c.json(
        { error: '不支持的图片类型（仅允许 png/jpg/jpeg/webp/gif/bmp）' },
        400,
      );
    }

    if (stat.size > maxBytes) {
      return c.json(
        {
          error: `图片超过上限（${Math.floor(maxBytes / (1024 * 1024))}MB）`,
          code: 'FILE_TOO_LARGE',
        },
        413,
      );
    }

    return streamFileResponse(realTarget, stat.size, contentType);
  });
}
