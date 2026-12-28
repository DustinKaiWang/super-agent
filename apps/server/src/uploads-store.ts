import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import type { FileAttachment } from '@super-agent/protocol';

/**
 * Local generic file upload governance (pure Node 22 stdlib, zero dependencies).
 *
 * Layout: `<uploadsDir>/files/<projectScope>/<storedName>`
 * - `storedName` = `<base36 timestamp>_<6 hex>_<sanitized original name>` so two
 *   uploads of the same file name can never overwrite each other.
 * - Streaming writes with live byte accounting; any oversize upload destroys the
 *   write stream and removes the partial file immediately.
 */

export const MAX_UPLOAD_FILE_BYTES = 200 * 1024 * 1024; // 200 MB per file
export const UPLOAD_TTL_DAYS = 30;
export const MAX_TOTAL_UPLOAD_BYTES = 5 * 1024 * 1024 * 1024; // 5 GB
export const PRUNE_TARGET_BYTES = 4 * 1024 * 1024 * 1024; // 4 GB

/** Sub-directory holding generic (non-image) uploads inside the uploads root. */
export const UPLOAD_FILES_SUBDIR = 'files';
const MAX_FILENAME_LENGTH = 80;
const DEFAULT_SCOPE = 'global';
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export class UploadTooLargeError extends Error {
  readonly code = 'FILE_TOO_LARGE' as const;
  constructor(readonly limitBytes: number) {
    super(`文件超过上限（${formatBytes(limitBytes)}），已终止上传并清理半成品`);
    this.name = 'UploadTooLargeError';
  }
}

export function isFileTooLargeError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: unknown }).code === 'FILE_TOO_LARGE'
  );
}

/** Human-readable byte size (1.5 MB / 800 KB ...). */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return idx === 0 ? `${value} B` : `${Number(value.toFixed(1))} ${units[idx]}`;
}

/** Sanitize a project id / scope into a single safe path segment. */
export function sanitizeScope(raw: string): string {
  const cleaned = (raw ?? '')
    .toString()
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/\.{2,}/g, '.')
    .replace(/^\.+/, '')
    .slice(0, 64)
    .replace(/\.+$/, '');
  return cleaned.length > 0 ? cleaned : DEFAULT_SCOPE;
}

/**
 * Sanitize a user-provided file name into a single safe path segment:
 * no directory components, no `..`, no `<>:"/\|?*`, no control characters,
 * extension preserved, total length capped at 80 chars.
 */
export function sanitizeFileName(rawName: string): string {
  let base = (rawName ?? '').toString().replace(/\\/g, '/');
  base = path.posix.basename(base);
  base = base.replace(/\.\.+/g, '.'); // neuter any remaining parent references
  base = base.replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '');
  base = base.replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '');
  if (!base || base === '.' || base === '..') base = 'file';

  if (base.length > MAX_FILENAME_LENGTH) {
    const rawExt = path.extname(base);
    const keepExt = rawExt.length > 0 && rawExt.length <= 20 ? rawExt : '';
    const stem = keepExt ? base.slice(0, base.length - keepExt.length) : base;
    const maxStem = Math.max(1, MAX_FILENAME_LENGTH - keepExt.length);
    base = `${stem.slice(0, maxStem)}${keepExt}`;
  }
  return base;
}

/** Build a collision-free physical name: `<base36ts>_<6 hex>_<safeName>`. */
export function buildStoredName(safeName: string): string {
  const ts = Date.now().toString(36);
  const rand = randomBytes(3).toString('hex'); // 6 hex chars
  return `${ts}_${rand}_${safeName}`;
}

/** `<uploadsDir>/files/<scope>` for a project id (or `global`). */
export function uploadScopeDir(uploadsDir: string, projectId?: string | null): string {
  return path.join(
    path.resolve(uploadsDir),
    UPLOAD_FILES_SUBDIR,
    sanitizeScope(projectId || DEFAULT_SCOPE),
  );
}

export interface SaveStreamedUploadOptions {
  projectId?: string | null;
  originalName: string;
  mimeType?: string;
  /** Hard byte cap, defaults to 200 MB. */
  maxBytes?: number;
}

/**
 * Stream a `Readable` straight to disk while counting bytes. Never buffers the
 * whole file in memory; exceeding `maxBytes` (default 200 MB) destroys the write
 * stream, removes the partial file and throws `UploadTooLargeError`.
 */
export async function saveStreamedUpload(
  uploadsDir: string,
  stream: Readable,
  options: SaveStreamedUploadOptions,
): Promise<FileAttachment> {
  const maxBytes =
    Number.isFinite(options.maxBytes) && (options.maxBytes as number) > 0
      ? Math.floor(options.maxBytes as number)
      : MAX_UPLOAD_FILE_BYTES;

  const projectScope = sanitizeScope(options.projectId || DEFAULT_SCOPE);
  const dir = uploadScopeDir(uploadsDir, projectScope);
  await fsp.mkdir(dir, { recursive: true });

  const safeName = sanitizeFileName(options.originalName || 'file');
  const storedName = buildStoredName(safeName);
  const absPath = path.join(dir, storedName);
  // `wx` guarantees we never clobber an existing physical file.
  const ws = fs.createWriteStream(absPath, { flags: 'wx' });

  let size = 0;
  const discardPartial = async (): Promise<void> => {
    try {
      ws.destroy();
      await ws.closed;
    } catch {
      // ignore
    }
    try {
      await fsp.rm(absPath, { force: true });
    } catch {
      // ignore
    }
  };

  try {
    for await (const rawChunk of stream) {
      const chunk = Buffer.isBuffer(rawChunk)
        ? rawChunk
        : Buffer.from(rawChunk as string | Uint8Array);
      size += chunk.length;
      if (size > maxBytes) {
        try {
          stream.destroy();
        } catch {
          // ignore
        }
        await discardPartial();
        throw new UploadTooLargeError(maxBytes);
      }
      if (!ws.write(chunk)) {
        await once(ws, 'drain');
      }
    }
    await new Promise<void>((resolve, reject) => {
      ws.once('error', reject);
      ws.end(() => resolve());
    });
  } catch (err) {
    await discardPartial();
    throw err;
  }

  const mimeType = (options.mimeType ?? '').trim() || 'application/octet-stream';
  return {
    id: `file_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`,
    name: safeName,
    mimeType,
    size,
    path: absPath,
    storedName,
    projectScope,
    url: `/api/uploads/file/${encodeURIComponent(projectScope)}/${encodeURIComponent(storedName)}`,
  };
}

/** Decode one URL path segment and reject anything that could escape the root. */
function decodeSegment(raw: string): string | null {
  if (!raw) return null;
  let value = raw;
  try {
    const decoded = decodeURIComponent(raw);
    if (decoded) value = decoded;
  } catch {
    // keep the raw segment when it is not valid percent-encoding
  }
  if (value.includes('/') || value.includes('\\') || value.includes('\u0000')) return null;
  if (value === '.' || value === '..' || value.includes('..')) return null;
  return value;
}

/**
 * Resolve an absolute file path for `(projectScope, storedName)`, rejecting any
 * traversal attempt. Returns `null` when the segments are unsafe.
 */
export function resolveUploadedFilePath(
  uploadsDir: string,
  projectScope: string,
  storedName: string,
): string | null {
  const scope = decodeSegment(projectScope);
  const name = decodeSegment(storedName);
  if (!scope || !name) return null;
  const root = path.resolve(uploadsDir, UPLOAD_FILES_SUBDIR);
  const filePath = path.resolve(root, scope, name);
  if (!filePath.startsWith(root + path.sep)) return null;
  return filePath;
}

/** Delete a single uploaded file (used when the user cancels before sending). */
export async function deleteUploadedFile(
  uploadsDir: string,
  projectScope: string,
  storedName: string,
): Promise<boolean> {
  const filePath = resolveUploadedFilePath(uploadsDir, projectScope, storedName);
  if (!filePath) return false;
  try {
    const stat = await fsp.stat(filePath);
    if (!stat.isFile()) return false;
  } catch {
    return false;
  }
  try {
    await fsp.rm(filePath, { force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Remove every uploaded file belonging to a project (called when it is deleted).
 *
 * Only ids that survive `sanitizeScope` untouched are accepted: a traversal-ish or
 * empty id must never be able to fall back to the shared `global` scope and wipe
 * unrelated projects' files. Returns `false` when nothing was deleted.
 */
export async function deleteProjectUploadedFiles(
  uploadsDir: string,
  projectId: string,
): Promise<boolean> {
  const raw = (projectId ?? '').trim();
  if (!raw || raw === DEFAULT_SCOPE) return false;
  const scope = sanitizeScope(raw);
  if (scope !== raw) return false;

  const root = path.resolve(uploadsDir, UPLOAD_FILES_SUBDIR);
  const dir = path.resolve(root, scope);
  if (dir === root || !dir.startsWith(root + path.sep)) return false;

  try {
    if (!(await fsp.stat(dir)).isDirectory()) return false;
  } catch {
    return false; // nothing was ever uploaded for this project
  }
  try {
    await fsp.rm(dir, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

export interface PruneUploadsOptions {
  ttlMs?: number;
  maxTotalBytes?: number;
  targetBytes?: number;
  nowMs?: number;
}

export interface PruneUploadsResult {
  removedByTtl: number;
  removedByQuota: number;
  remainingBytes: number;
}

interface StoredFileEntry {
  filePath: string;
  size: number;
  mtimeMs: number;
}

async function collectStoredFiles(dir: string, out: StoredFileEntry[]): Promise<void> {
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return; // missing directory → nothing to scan
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      await collectStoredFiles(full, out);
      continue;
    }
    if (!entry.isFile()) continue;
    try {
      const stat = await fsp.stat(full);
      out.push({ filePath: full, size: stat.size, mtimeMs: stat.mtimeMs });
    } catch {
      // file vanished mid-scan — ignore
    }
  }
}

async function removeStoredFile(entry: StoredFileEntry): Promise<boolean> {
  try {
    await fsp.rm(entry.filePath, { force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * One prune pass over `<uploadsDir>/files`:
 * 1. delete files older than `ttlMs` (default 30 days, by `mtime`);
 * 2. if the remaining total still exceeds `maxTotalBytes` (default 5 GB),
 *    delete the oldest files one by one until at or below `targetBytes` (4 GB).
 */
export async function pruneUploadedFiles(
  uploadsDir: string,
  options: PruneUploadsOptions = {},
): Promise<PruneUploadsResult> {
  const ttlMs = options.ttlMs ?? UPLOAD_TTL_DAYS * MS_PER_DAY;
  const maxTotalBytes = options.maxTotalBytes ?? MAX_TOTAL_UPLOAD_BYTES;
  const targetBytes = options.targetBytes ?? PRUNE_TARGET_BYTES;
  const nowMs = options.nowMs ?? Date.now();

  const root = path.resolve(uploadsDir, UPLOAD_FILES_SUBDIR);
  const entries: StoredFileEntry[] = [];
  await collectStoredFiles(root, entries);
  entries.sort((a, b) => a.mtimeMs - b.mtimeMs);

  let total = entries.reduce((sum, e) => sum + e.size, 0);
  let removedByTtl = 0;
  let removedByQuota = 0;
  const survivors: StoredFileEntry[] = [];

  for (const entry of entries) {
    if (nowMs - entry.mtimeMs > ttlMs && (await removeStoredFile(entry))) {
      removedByTtl += 1;
      total -= entry.size;
      continue;
    }
    survivors.push(entry);
  }

  if (total > maxTotalBytes) {
    for (const entry of survivors) {
      if (total <= targetBytes) break;
      if (await removeStoredFile(entry)) {
        removedByQuota += 1;
        total -= entry.size;
      }
    }
  }

  return { removedByTtl, removedByQuota, remainingBytes: Math.max(0, total) };
}
