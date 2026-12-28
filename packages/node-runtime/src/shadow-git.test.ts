import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import {
  DEFAULT_SHADOW_MAX_FILE_BYTES,
  captureShadowSnapshot,
  computeShadowDiff,
  ensureShadowRepo,
  rollbackShadowToSnapshot,
  type ShadowGitOptions,
} from './shadow-git.js';

const tempRoots: string[] = [];

function createTempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-shadow-git-test-'));
  tempRoots.push(dir);
  return dir;
}

function createWorkspace(workspaceName = 'workspace'): {
  root: string;
  workspacePath: string;
  shadowGitDir: string;
  opts: ShadowGitOptions;
} {
  const root = createTempRoot();
  const workspacePath = path.join(root, workspaceName);
  const shadowGitDir = path.join(root, 'shadow git');
  fs.mkdirSync(workspacePath, { recursive: true });
  return { root, workspacePath, shadowGitDir, opts: { shadowGitDir, workspacePath } };
}

after(() => {
  for (const dir of tempRoots) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ensureShadowRepo + captureShadowSnapshot never writes .git or .gitignore into workspace', async () => {
  assert.equal(DEFAULT_SHADOW_MAX_FILE_BYTES, 10 * 1024 * 1024);
  const { workspacePath, shadowGitDir, opts } = createWorkspace('workspace dir');
  fs.writeFileSync(path.join(workspacePath, 'hello.txt'), 'hello\n');

  const first = await ensureShadowRepo(opts);
  assert.deepEqual(first, { initialized: true, headSha: null });

  const snapshot = await captureShadowSnapshot({ ...opts, message: 'baseline' });
  assert.match(snapshot.commitSha, /^[0-9a-f]{40,64}$/);
  assert.deepEqual(snapshot.skippedLargeFiles, []);
  assert.ok(!Number.isNaN(Date.parse(snapshot.createdAt)));

  assert.equal(fs.existsSync(path.join(workspacePath, '.git')), false);
  assert.equal(fs.existsSync(path.join(workspacePath, '.gitignore')), false);

  const exclude = fs.readFileSync(path.join(shadowGitDir, 'info', 'exclude'), 'utf8');
  assert.match(exclude, /^node_modules\/$/m);
  assert.match(exclude, /^\.super-agent\/$/m);
});

test('computeShadowDiff reports modified, added and deleted files without moving shadow HEAD', async () => {
  const { workspacePath, opts } = createWorkspace();
  fs.writeFileSync(path.join(workspacePath, 'a.txt'), 'line1\nline2\n');
  fs.writeFileSync(path.join(workspacePath, 'b.txt'), 'to be deleted\n');
  const snapshot = await captureShadowSnapshot({ ...opts, message: 'baseline' });

  fs.writeFileSync(path.join(workspacePath, 'a.txt'), 'line1\nline2 changed\nline3\n');
  fs.writeFileSync(path.join(workspacePath, 'c.txt'), 'new file\n');
  fs.rmSync(path.join(workspacePath, 'b.txt'));

  const diff = await computeShadowDiff(opts);
  assert.equal(diff.baseSha, snapshot.commitSha);
  assert.deepEqual(diff.skippedLargeFiles, []);
  assert.equal(diff.files.length, 3);

  const byFile = new Map(diff.files.map((entry) => [entry.file, entry]));

  const modified = byFile.get('a.txt');
  assert.ok(modified);
  assert.equal(modified.kind, 'M');
  assert.equal(modified.add, 2);
  assert.equal(modified.del, 1);
  assert.ok(modified.lines.some((line) => line.type === 'add' && line.content === '+line2 changed'));
  assert.ok(modified.lines.some((line) => line.type === 'del' && line.content === '-line2'));

  const deleted = byFile.get('b.txt');
  assert.ok(deleted);
  assert.equal(deleted.kind, 'D');
  assert.equal(deleted.add, 0);
  assert.equal(deleted.del, 1);

  const added = byFile.get('c.txt');
  assert.ok(added);
  assert.equal(added.kind, 'A');
  assert.equal(added.add, 1);
  assert.equal(added.del, 0);
  assert.ok(added.lines.some((line) => line.type === 'add' && line.content === '+new file'));

  const headAfterDiff = await ensureShadowRepo(opts);
  assert.equal(headAfterDiff.initialized, false);
  assert.equal(headAfterDiff.headSha, snapshot.commitSha);
});

test('files larger than maxFileBytes are skipped and reported', async () => {
  const { workspacePath, opts } = createWorkspace();
  const limitedOpts: ShadowGitOptions = { ...opts, maxFileBytes: 1024 };
  fs.writeFileSync(path.join(workspacePath, 'small.txt'), 'small\n');
  const baseline = await captureShadowSnapshot(limitedOpts);

  fs.writeFileSync(path.join(workspacePath, 'large.txt'), 'x'.repeat(2048));
  fs.writeFileSync(path.join(workspacePath, 'small2.txt'), 'small2\n');

  const diff = await computeShadowDiff(limitedOpts);
  assert.equal(diff.baseSha, baseline.commitSha);
  assert.deepEqual(diff.skippedLargeFiles, ['large.txt']);
  assert.deepEqual(diff.files.map((entry) => entry.file), ['small2.txt']);

  const snapshot = await captureShadowSnapshot({ ...limitedOpts, message: 'after large file' });
  assert.deepEqual(snapshot.skippedLargeFiles, ['large.txt']);
  assert.notEqual(snapshot.commitSha, baseline.commitSha);

  const cleanDiff = await computeShadowDiff(limitedOpts);
  assert.equal(cleanDiff.baseSha, snapshot.commitSha);
  assert.deepEqual(cleanDiff.files, []);
});

test('rollbackShadowToSnapshot restores tracked files and removes added files while preserving skipped and ignored content', async () => {
  const { workspacePath, opts } = createWorkspace();
  const limitedOpts: ShadowGitOptions = { ...opts, maxFileBytes: 1024 };
  fs.writeFileSync(path.join(workspacePath, 'modify.txt'), 'original\n');
  fs.writeFileSync(path.join(workspacePath, 'delete.txt'), 'keep me\n');
  fs.mkdirSync(path.join(workspacePath, 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(workspacePath, 'node_modules', 'keep.txt'), 'dependency\n');
  const baseline = await captureShadowSnapshot({ ...limitedOpts, message: 'baseline' });

  fs.writeFileSync(path.join(workspacePath, 'modify.txt'), 'changed\n');
  fs.writeFileSync(path.join(workspacePath, 'added.txt'), 'new\n');
  fs.rmSync(path.join(workspacePath, 'delete.txt'));
  fs.writeFileSync(path.join(workspacePath, 'large.txt'), 'y'.repeat(2048));

  const rollback = await rollbackShadowToSnapshot({
    ...limitedOpts,
    targetSha: baseline.commitSha,
  });
  assert.equal(rollback.restoredSha, baseline.commitSha);
  assert.deepEqual(rollback.removedUntracked, ['added.txt']);

  assert.equal(fs.readFileSync(path.join(workspacePath, 'modify.txt'), 'utf8'), 'original\n');
  assert.equal(fs.readFileSync(path.join(workspacePath, 'delete.txt'), 'utf8'), 'keep me\n');
  assert.equal(fs.existsSync(path.join(workspacePath, 'added.txt')), false);
  assert.equal(fs.readFileSync(path.join(workspacePath, 'large.txt'), 'utf8'), 'y'.repeat(2048));
  assert.equal(
    fs.readFileSync(path.join(workspacePath, 'node_modules', 'keep.txt'), 'utf8'),
    'dependency\n',
  );

  const head = await ensureShadowRepo(limitedOpts);
  assert.equal(head.headSha, baseline.commitSha);

  const diff = await computeShadowDiff(limitedOpts);
  assert.equal(diff.baseSha, baseline.commitSha);
  assert.deepEqual(diff.files, []);
  assert.deepEqual(diff.skippedLargeFiles, ['large.txt']);
});

test('ensureShadowRepo and unchanged captureShadowSnapshot are idempotent', async () => {
  const { workspacePath, opts } = createWorkspace();
  fs.writeFileSync(path.join(workspacePath, 'one.txt'), 'one\n');

  const firstEnsure = await ensureShadowRepo(opts);
  assert.deepEqual(firstEnsure, { initialized: true, headSha: null });
  const secondEnsure = await ensureShadowRepo(opts);
  assert.deepEqual(secondEnsure, { initialized: false, headSha: null });

  const firstSnapshot = await captureShadowSnapshot(opts);
  assert.match(firstSnapshot.commitSha, /^[0-9a-f]{40,64}$/);

  const secondSnapshot = await captureShadowSnapshot(opts);
  assert.equal(secondSnapshot.commitSha, firstSnapshot.commitSha);
  assert.equal(secondSnapshot.createdAt, firstSnapshot.createdAt);

  const head = await ensureShadowRepo(opts);
  assert.deepEqual(head, { initialized: false, headSha: firstSnapshot.commitSha });
});

test('captureShadowSnapshot creates an empty baseline commit when no eligible files exist', async () => {
  const { workspacePath, opts } = createWorkspace();
  fs.mkdirSync(path.join(workspacePath, 'node_modules', 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(workspacePath, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n');

  const snapshot = await captureShadowSnapshot({ ...opts, message: 'empty baseline' });
  assert.match(snapshot.commitSha, /^[0-9a-f]{40,64}$/);
  assert.deepEqual(snapshot.skippedLargeFiles, []);

  const head = await ensureShadowRepo(opts);
  assert.equal(head.headSha, snapshot.commitSha);

  const diff = await computeShadowDiff(opts);
  assert.equal(diff.baseSha, snapshot.commitSha);
  assert.deepEqual(diff.files, []);
});

test('rollbackShadowToSnapshot preserves a previously tracked file that later exceeds maxFileBytes', async () => {
  const { workspacePath, opts } = createWorkspace();
  const limitedOpts: ShadowGitOptions = { ...opts, maxFileBytes: 1024 };
  fs.writeFileSync(path.join(workspacePath, 'grow.txt'), 'small\n');
  fs.writeFileSync(path.join(workspacePath, 'note.txt'), 'original\n');
  const baseline = await captureShadowSnapshot(limitedOpts);

  fs.writeFileSync(path.join(workspacePath, 'grow.txt'), 'g'.repeat(2048));
  fs.writeFileSync(path.join(workspacePath, 'note.txt'), 'changed\n');

  const diff = await computeShadowDiff(limitedOpts);
  assert.deepEqual(diff.skippedLargeFiles, ['grow.txt']);
  assert.deepEqual(diff.files.map((entry) => entry.file), ['note.txt']);
  assert.equal(diff.files[0]?.kind, 'M');

  const rollback = await rollbackShadowToSnapshot({
    ...limitedOpts,
    targetSha: baseline.commitSha,
  });
  assert.deepEqual(rollback.removedUntracked, []);
  assert.equal(fs.readFileSync(path.join(workspacePath, 'grow.txt'), 'utf8'), 'g'.repeat(2048));
  assert.equal(fs.readFileSync(path.join(workspacePath, 'note.txt'), 'utf8'), 'original\n');
});

test('computeShadowDiff before any snapshot treats all eligible files as added', async () => {
  const { workspacePath, opts } = createWorkspace();
  fs.writeFileSync(path.join(workspacePath, 'first.txt'), 'first\n');

  const diff = await computeShadowDiff(opts);
  assert.equal(diff.baseSha, null);
  assert.equal(diff.files.length, 1);
  assert.equal(diff.files[0]?.file, 'first.txt');
  assert.equal(diff.files[0]?.kind, 'A');
  assert.equal(diff.files[0]?.add, 1);

  const head = await ensureShadowRepo(opts);
  assert.equal(head.headSha, null);
});