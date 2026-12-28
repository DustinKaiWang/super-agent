import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import {
  MAX_UPLOAD_FILE_BYTES,
  PRUNE_TARGET_BYTES,
  UPLOAD_TTL_DAYS,
  buildStoredName,
  deleteProjectUploadedFiles,
  deleteUploadedFile,
  formatBytes,
  isFileTooLargeError,
  pruneUploadedFiles,
  resolveUploadedFilePath,
  sanitizeFileName,
  sanitizeScope,
  saveStreamedUpload,
  uploadScopeDir,
} from '../src/uploads-store.ts';

function tmpUploads(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sa-uploads-'));
}

function makeStream(buf: Buffer): Readable {
  return Readable.from([buf]);
}

function listFilesRecursive(dir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(full));
    else out.push(full);
  }
  return out;
}

test('constants match the documented 200MB / 30d / 5GB / 4GB policy', () => {
  assert.equal(MAX_UPLOAD_FILE_BYTES, 200 * 1024 * 1024);
  assert.equal(UPLOAD_TTL_DAYS, 30);
  assert.equal(PRUNE_TARGET_BYTES, 4 * 1024 * 1024 * 1024);
});

test('sanitizeFileName strips traversal, special chars and over-long names', () => {
  assert.equal(sanitizeFileName('../../etc/passwd'), 'passwd');
  assert.equal(sanitizeFileName('..\\..\\windows\\system32\\cmd.exe'), 'cmd.exe');
  assert.equal(sanitizeFileName('C:\\Users\\me\\report.pdf'), 'report.pdf');
  assert.equal(sanitizeFileName('a<b>c:d"e|f?g*h.txt'), 'abcdefgh.txt');
  assert.equal(sanitizeFileName('nul\u0000byte\u001f.txt'), 'nulbyte.txt');
  assert.equal(sanitizeFileName('....'), 'file');
  assert.equal(sanitizeFileName(''), 'file');
  assert.equal(sanitizeFileName('/'), 'file');

  const longName = `${'x'.repeat(300)}.tar.gz`;
  const safe = sanitizeFileName(longName);
  assert.ok(safe.length <= 80, `expected <=80 chars, got ${safe.length}`);
  // `path.extname` only keeps the last segment, so `.gz` survives — that is the intent.
  assert.ok(safe.endsWith('.gz'), `extension must survive truncation: ${safe}`);
  assert.ok(!/[\\/]/.test(safe), 'no path separators may remain');
});

test('sanitizeScope / uploadScopeDir keep storage inside <uploadsDir>/files', () => {
  // Traversal input may not survive as a usable path segment: single segment only,
  // no `..`, and it must stay one level below `<uploadsDir>/files`.
  for (const raw of ['../../evil', 'a/b/c', '..', '.', '../..', 'proj/../../../etc']) {
    const scope = sanitizeScope(raw);
    assert.ok(scope.length > 0, `scope for ${raw} must not be empty`);
    assert.ok(!scope.includes('/') && !scope.includes('\\'), `scope for ${raw} = ${scope}`);
    assert.ok(!scope.includes('..'), `scope for ${raw} = ${scope} must not keep '..'`);
    assert.equal(
      path.dirname(uploadScopeDir('/tmp/u', raw)),
      path.join(path.resolve('/tmp/u'), 'files'),
    );
  }
  assert.equal(sanitizeScope(''), 'global');
  assert.equal(sanitizeScope('proj_abc-1'), 'proj_abc-1');

  const root = tmpUploads();
  const dir = uploadScopeDir(root, 'proj_abc-1');
  assert.equal(dir, path.join(path.resolve(root), 'files', 'proj_abc-1'));
  assert.ok(dir.startsWith(path.resolve(root) + path.sep));
  assert.equal(uploadScopeDir(root, null), path.join(path.resolve(root), 'files', 'global'));
});

test('buildStoredName produces distinct collision-free physical names', () => {
  const names = new Set<string>();
  for (let i = 0; i < 200; i += 1) names.add(buildStoredName('report.pdf'));
  assert.equal(names.size, 200, 'every stored name must be unique');
  for (const name of names) {
    assert.match(name, /^[0-9a-z]+_[0-9a-f]{6}_report\.pdf$/);
  }
});

test('saveStreamedUpload stores bytes and same-name uploads never overwrite each other', async () => {
  const root = tmpUploads();
  const first = await saveStreamedUpload(root, makeStream(Buffer.from('first-content')), {
    projectId: 'proj_1',
    originalName: '同名 报告.txt',
    mimeType: 'text/plain',
  });
  const second = await saveStreamedUpload(root, makeStream(Buffer.from('second-content-body')), {
    projectId: 'proj_1',
    originalName: '同名 报告.txt',
    mimeType: 'text/plain',
  });

  assert.notEqual(first.storedName, second.storedName);
  assert.notEqual(first.path, second.path);
  assert.equal(first.size, 'first-content'.length);
  assert.equal(second.size, 'second-content-body'.length);
  assert.equal(first.projectScope, 'proj_1');
  assert.equal(fs.readFileSync(first.path, 'utf8'), 'first-content');
  assert.equal(fs.readFileSync(second.path, 'utf8'), 'second-content-body');

  assert.equal(
    first.url,
    `/api/uploads/file/proj_1/${encodeURIComponent(first.storedName as string)}`,
  );
  assert.deepEqual(listFilesRecursive(path.join(root, 'files', 'proj_1')).sort(), [
    first.path,
    second.path,
  ].sort());

  // deleting one must leave the sibling intact
  assert.equal(await deleteUploadedFile(root, 'proj_1', first.storedName as string), true);
  assert.equal(fs.existsSync(first.path), false);
  assert.equal(fs.existsSync(second.path), true);
});

test('saveStreamedUpload rejects oversize streams with FILE_TOO_LARGE and removes the partial file', async () => {
  const root = tmpUploads();
  const big = Buffer.alloc(4096, 0x61);
  await assert.rejects(
    () =>
      saveStreamedUpload(root, makeStream(big), {
        projectId: 'proj_big',
        originalName: 'big.bin',
        maxBytes: 1024,
      }),
    (err: unknown) => {
      assert.equal(isFileTooLargeError(err), true);
      assert.equal((err as { code?: string }).code, 'FILE_TOO_LARGE');
      return true;
    },
  );

  const leftovers = listFilesRecursive(path.join(root, 'files'));
  assert.deepEqual(leftovers, [], 'partial upload must be cleaned up');
});

test('saveStreamedUpload counts bytes across many chunks (streaming, no truncation)', async () => {
  const root = tmpUploads();
  const chunks = Array.from({ length: 64 }, () => Buffer.alloc(1024, 0x62));
  const attachment = await saveStreamedUpload(root, Readable.from(chunks), {
    projectId: 'proj_stream',
    originalName: 'chunks.bin',
    maxBytes: 1024 * 1024,
  });
  assert.equal(attachment.size, 64 * 1024);
  assert.equal(fs.statSync(attachment.path).size, 64 * 1024);
});

test('deleteUploadedFile and resolveUploadedFilePath reject path traversal', async () => {
  const root = tmpUploads();
  assert.equal(resolveUploadedFilePath(root, '..', 'passwd'), null);
  assert.equal(resolveUploadedFilePath(root, 'proj', '../../secret.txt'), null);
  assert.equal(resolveUploadedFilePath(root, 'proj', 'a/b.txt'), null);
  assert.equal(resolveUploadedFilePath(root, '', 'file.txt'), null);
  assert.equal(
    resolveUploadedFilePath(root, 'proj', 'abc_123456_x.txt'),
    path.join(path.resolve(root), 'files', 'proj', 'abc_123456_x.txt'),
  );
  assert.equal(await deleteUploadedFile(root, 'proj', '../../etc/passwd'), false);

  // A file planted outside `files/` must stay untouched.
  const outside = path.join(root, 'outside.txt');
  fs.writeFileSync(outside, 'keep me');
  assert.equal(await deleteUploadedFile(root, '..', 'outside.txt'), false);
  assert.equal(fs.existsSync(outside), true);
});

test('pruneUploadedFiles removes files older than the TTL (default 30 days)', async () => {
  const root = tmpUploads();
  const dir = path.join(root, 'files', 'proj_ttl');
  fs.mkdirSync(dir, { recursive: true });
  const oldFile = path.join(dir, 'old_000000_a.txt');
  const freshFile = path.join(dir, 'new_000000_b.txt');
  fs.writeFileSync(oldFile, 'old');
  fs.writeFileSync(freshFile, 'new');

  const nowMs = Date.now();
  const oldTime = new Date(nowMs - (UPLOAD_TTL_DAYS + 1) * 24 * 60 * 60 * 1000);
  fs.utimesSync(oldFile, oldTime, oldTime);

  const result = await pruneUploadedFiles(root, { nowMs });
  assert.equal(result.removedByTtl, 1);
  assert.equal(result.removedByQuota, 0);
  assert.equal(fs.existsSync(oldFile), false);
  assert.equal(fs.existsSync(freshFile), true);
  assert.equal(result.remainingBytes, 'new'.length);

  // TTL boundary: just under 30 days must survive.
  const justUnder = new Date(nowMs - (UPLOAD_TTL_DAYS * 24 * 60 * 60 * 1000 - 60_000));
  fs.utimesSync(freshFile, justUnder, justUnder);
  const second = await pruneUploadedFiles(root, { nowMs });
  assert.equal(second.removedByTtl, 0);
  assert.equal(fs.existsSync(freshFile), true);
});

test('pruneUploadedFiles trims the oldest files first when the total quota is exceeded', async () => {
  const root = tmpUploads();
  const dirA = path.join(root, 'files', 'proj_a');
  const dirB = path.join(root, 'files', 'proj_b');
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });

  const nowMs = Date.now();
  const specs: Array<{ file: string; size: number; ageMs: number }> = [
    { file: path.join(dirA, 'oldest.txt'), size: 400, ageMs: 5_000 },
    { file: path.join(dirA, 'middle.txt'), size: 400, ageMs: 4_000 },
    { file: path.join(dirB, 'newest.txt'), size: 400, ageMs: 1_000 },
  ];
  for (const spec of specs) {
    fs.writeFileSync(spec.file, 'x'.repeat(spec.size));
    const t = new Date(nowMs - spec.ageMs);
    fs.utimesSync(spec.file, t, t);
  }

  // Deep nested scope dir must also be scanned.
  const nested = path.join(dirB, 'nested');
  fs.mkdirSync(nested, { recursive: true });
  const nestedFile = path.join(nested, 'deep.txt');
  fs.writeFileSync(nestedFile, 'y'.repeat(200));
  const nestedTime = new Date(nowMs - 2_000);
  fs.utimesSync(nestedFile, nestedTime, nestedTime);

  const result = await pruneUploadedFiles(root, {
    nowMs,
    maxTotalBytes: 1000,
    targetBytes: 600,
  });

  // Total is 1400 > 1000 → LRU delete until <= 600.
  assert.equal(result.removedByTtl, 0);
  assert.equal(fs.existsSync(specs[0].file), false, 'oldest file goes first');
  assert.equal(fs.existsSync(specs[1].file), false, 'second oldest goes next');
  assert.equal(fs.existsSync(nestedFile), true);
  assert.equal(fs.existsSync(specs[2].file), true);
  assert.ok(result.remainingBytes <= 600, `remaining ${result.remainingBytes} must be <= target`);
  assert.equal(result.removedByQuota, 2);
});

test('deleteProjectUploadedFiles removes the whole project scope directory only', async () => {
  const root = tmpUploads();
  await saveStreamedUpload(root, makeStream(Buffer.from('a')), {
    projectId: 'proj_x',
    originalName: 'a.txt',
  });
  await saveStreamedUpload(root, makeStream(Buffer.from('b')), {
    projectId: 'proj_x',
    originalName: 'b.txt',
  });
  const kept = await saveStreamedUpload(root, makeStream(Buffer.from('c')), {
    projectId: 'proj_y',
    originalName: 'c.txt',
  });

  assert.equal(fs.existsSync(path.join(root, 'files', 'proj_x')), true);
  assert.equal(await deleteProjectUploadedFiles(root, 'proj_x'), true);
  assert.equal(fs.existsSync(path.join(root, 'files', 'proj_x')), false);
  assert.equal(fs.existsSync(kept.path), true, 'other projects must be untouched');

  // Traversal-ish / empty project ids must never resolve to the shared `global`
  // scope nor to the files root itself.
  const inGlobal = await saveStreamedUpload(root, makeStream(Buffer.from('g')), {
    originalName: 'global.txt',
  });
  for (const bad of ['..', '.', '', 'proj/../../x', 'proj_x/../proj_y']) {
    assert.equal(await deleteProjectUploadedFiles(root, bad), false, `must reject '${bad}'`);
  }
  assert.equal(fs.existsSync(inGlobal.path), true, 'global scope files must survive');
  assert.equal(fs.existsSync(path.join(root, 'files')), true);
  // A project that never uploaded anything reports false instead of pretending success.
  assert.equal(await deleteProjectUploadedFiles(root, 'proj_never_used'), false);
});

test('formatBytes renders human-readable sizes', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(200 * 1024 * 1024), '200 MB');
});
