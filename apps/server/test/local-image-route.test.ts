import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Hono } from 'hono';
import {
  MAX_LOCAL_IMAGE_BYTES,
  normalizeLocalImageInputPath,
  registerLocalImageRoute,
  type LocalImageRouteDeps,
} from '../src/local-image-route.ts';

/** 1x1 transparent PNG. */
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

/**
 * Sandbox dir under `os.tmpdir()` whose name is NOT tmp-whitelisted
 * (`op51-*`), so nothing inside it is reachable unless a root explicitly
 * whitelists it. This is what makes the whitelist assertions meaningful.
 */
function makeSandbox(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'op51-sandbox-'));
}

/** `os.tmpdir()` dir with a whitelisted name prefix (`sa-*` / `super-agent*`). */
function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFile(dir: string, name: string, data: Buffer | string): string {
  const full = path.join(dir, name);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, data);
  return full;
}

/** Build a `file:///...` URL for a real local path (works on POSIX & Windows). */
function toFileUrl(filePath: string): string {
  const posix = filePath.replace(/\\/g, '/');
  const encoded = posix
    .split('/')
    .map((segment) => (/^[A-Za-z]:$/.test(segment) ? segment : encodeURIComponent(segment)))
    .join('/');
  return /^[A-Za-z]:/.test(posix) ? `file:///${encoded}` : `file://${encoded}`;
}

interface Fixture {
  sandbox: string;
  workspace: string;
  outside: string;
  png: string;
  req: (query: { path?: string; projectId?: string }) => Promise<Response>;
}

function setup(overrides: Partial<LocalImageRouteDeps> = {}): Fixture {
  const sandbox = makeSandbox();
  const workspace = path.join(sandbox, 'workspace');
  const outside = path.join(sandbox, 'outside');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  const png = writeFile(workspace, 'report/shot.png', PNG_1X1);

  const app = new Hono();
  registerLocalImageRoute(app, {
    db: {
      listProjects: () => [{ id: 'proj-1', name: 'demo', repoPath: workspace }],
      getProject: (id) => (id === 'proj-1' ? { id: 'proj-1', repoPath: workspace } : null),
    },
    worktreesRoot: path.join(sandbox, 'worktrees'),
    globalWorkspaceDir: path.join(sandbox, 'global'),
    goalsDir: path.join(sandbox, 'goals'),
    uploadsDir: path.join(sandbox, 'uploads'),
    homeDir: path.join(sandbox, 'home'),
    ...overrides,
  });

  const req = async (query: { path?: string; projectId?: string }): Promise<Response> => {
    const url = new URL('http://localhost/api/local-image');
    if (query.path !== undefined) url.searchParams.set('path', query.path);
    if (query.projectId !== undefined) url.searchParams.set('projectId', query.projectId);
    return app.request(`/api/local-image${url.search}`);
  };

  return { sandbox, workspace, outside, png, req };
}

test('constants match the documented 25MB / raster-only policy', () => {
  assert.equal(MAX_LOCAL_IMAGE_BYTES, 25 * 1024 * 1024);
});

test('normalizeLocalImageInputPath strips file://, decodes %XX and restores Windows drives', () => {
  assert.equal(normalizeLocalImageInputPath('file:///D:/foo/bar.png'), 'D:/foo/bar.png');
  assert.equal(normalizeLocalImageInputPath('file:///tmp/a%20b.png'), '/tmp/a b.png');
  assert.equal(normalizeLocalImageInputPath('file:///D:/My%20Shots/shot.PNG'), 'D:/My Shots/shot.PNG');
  // Plain Windows paths are normalized to forward slashes.
  assert.equal(normalizeLocalImageInputPath('C:\\Users\\me\\shot.png'), 'C:/Users/me/shot.png');
  assert.equal(normalizeLocalImageInputPath('C:/Users/me/shot.png'), 'C:/Users/me/shot.png');
  // POSIX absolute paths pass through unchanged.
  assert.equal(normalizeLocalImageInputPath('/abs/path/shot.png'), '/abs/path/shot.png');
  assert.equal(normalizeLocalImageInputPath('  /abs/shot.png  '), '/abs/shot.png');
  // Relative paths pass through untouched (resolved by the caller).
  assert.equal(normalizeLocalImageInputPath('reports/assets/shot.png'), 'reports/assets/shot.png');
  // Rejections: empty, NUL bytes, malformed escapes, remote file:// authorities.
  assert.equal(normalizeLocalImageInputPath(''), '');
  assert.equal(normalizeLocalImageInputPath('   '), '');
  assert.equal(normalizeLocalImageInputPath('file://host/share/x.png'), '');
  assert.equal(normalizeLocalImageInputPath('file:////server/share/x.png'), '');
  assert.equal(normalizeLocalImageInputPath('file:///tmp/%E0%A4%A.png'), '');
  assert.equal(normalizeLocalImageInputPath('/tmp/a\u0000b.png'), '');
});

test('serves a whitelisted project-workspace PNG with image/png + nosniff', async () => {
  const { png, req } = setup();
  const res = await req({ path: png });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('cache-control'), 'private, max-age=60');
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), PNG_1X1);
});

test('serves every whitelisted raster extension with the matching content type', async () => {
  const { workspace, req } = setup();
  const cases: Array<[string, string]> = [
    ['a.jpg', 'image/jpeg'],
    ['a.jpeg', 'image/jpeg'],
    ['a.webp', 'image/webp'],
    ['a.gif', 'image/gif'],
    ['a.bmp', 'image/bmp'],
    ['a.PNG', 'image/png'],
  ];
  for (const [name, expected] of cases) {
    const file = writeFile(workspace, `assets/${name}`, PNG_1X1);
    const res = await req({ path: file });
    assert.equal(res.status, 200, `${name} should be served`);
    assert.equal(res.headers.get('content-type'), expected);
  }
});

test('resolves a relative path against the projectId workspace', async () => {
  const { req } = setup();
  const res = await req({ path: 'report/shot.png', projectId: 'proj-1' });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');

  // The same relative path without a projectId is a 400 (never resolved against cwd).
  assert.equal((await req({ path: 'report/shot.png' })).status, 400);
  // An unknown projectId is a 400 as well.
  assert.equal((await req({ path: 'report/shot.png', projectId: 'nope' })).status, 400);
});

test('accepts a file:/// URL, including percent-encoded spaces', async () => {
  const { workspace, req } = setup();
  const spaced = writeFile(workspace, 'my shots/a b.png', PNG_1X1);
  const url = toFileUrl(spaced);
  assert.ok(url.includes('%20'));

  const res = await req({ path: url });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), PNG_1X1);
});

test('rejects non-raster types with 400 (svg / txt / html / env)', async () => {
  const { workspace, req } = setup();
  for (const name of ['x.svg', 'x.txt', 'x.html', '.env', 'x.mjs', 'noext']) {
    const file = writeFile(workspace, name, '<svg onload="alert(1)"></svg>');
    const res = await req({ path: file });
    assert.equal(res.status, 400, `${name} must be rejected`);
  }
  // A missing `path` query is a 400 too.
  assert.equal((await req({})).status, 400);
});

test('rejects files outside every whitelisted root with 403', async () => {
  const { outside, req } = setup();
  const leaked = writeFile(outside, 'secret.png', PNG_1X1);
  assert.equal((await req({ path: leaked })).status, 403);
});

test('rejects `..` traversal escaping the workspace with 403', async () => {
  const { workspace, outside, req } = setup();
  const leaked = writeFile(outside, 'escape.png', PNG_1X1);

  const absoluteTraversal = path.join(workspace, 'report', '..', '..', 'outside', 'escape.png');
  assert.equal((await req({ path: absoluteTraversal })).status, 403);

  const relativeTraversal = '../outside/escape.png';
  assert.equal((await req({ path: relativeTraversal, projectId: 'proj-1' })).status, 403);

  // The file really exists — it was denied by policy, not by 404.
  assert.ok(fs.existsSync(leaked));
});

test('rejects a symlink inside the workspace that points outside with 403', async () => {
  const { workspace, outside, req } = setup();
  const leaked = writeFile(outside, 'target.png', PNG_1X1);
  const link = path.join(workspace, 'link.png');
  try {
    fs.symlinkSync(leaked, link);
  } catch (err) {
    // Windows CI without symlink privileges: skip instead of failing.
    if ((err as NodeJS.ErrnoException).code === 'EPERM') return;
    throw err;
  }

  assert.equal((await req({ path: link })).status, 403);
});

test('rejects a symlink that smuggles a non-image behind an image extension', async () => {
  const { workspace, req } = setup();
  const secret = writeFile(workspace, 'inner/notes.txt', 'top-secret');
  const link = path.join(workspace, 'inner', 'looks-like.png');
  try {
    fs.symlinkSync(secret, link);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EPERM') return;
    throw err;
  }

  // Real path inside the allow-list, but its extension is `.txt` → 400.
  assert.equal((await req({ path: link })).status, 400);
});

test('returns 404 for a missing file and 400 for a non-regular file', async () => {
  const { workspace, req } = setup();
  assert.equal((await req({ path: path.join(workspace, 'report', 'nope.png') })).status, 404);

  // A directory named *.png is not a regular file.
  const dirNamedPng = path.join(workspace, 'dir.png');
  fs.mkdirSync(dirNamedPng, { recursive: true });
  assert.equal((await req({ path: dirNamedPng })).status, 400);
});

test('returns 413 when the file exceeds maxBytes', async () => {
  const { workspace, png, req } = setup({ maxBytes: 8 });
  const tooBig = await req({ path: png });
  assert.equal(tooBig.status, 413);
  assert.equal(((await tooBig.json()) as { code?: string }).code, 'FILE_TOO_LARGE');

  // A file exactly at the cap is still served.
  const exact = writeFile(workspace, 'exact.png', Buffer.alloc(8, 1));
  assert.equal((await req({ path: exact })).status, 200);

  // Default cap allows a normal image.
  const defaultCap = setup();
  assert.equal((await defaultCap.req({ path: defaultCap.png })).status, 200);
});

test('whitelists app dirs, ~/Downloads, the antigravity brain dir and sa-*/super-agent* tmp dirs', async () => {
  const { sandbox, req } = setup();

  // uploads / goals / global / worktrees roots.
  const uploaded = writeFile(path.join(sandbox, 'uploads'), 'up.png', PNG_1X1);
  assert.equal((await req({ path: uploaded })).status, 200);
  const goalShot = writeFile(path.join(sandbox, 'goals'), 'goal.png', PNG_1X1);
  assert.equal((await req({ path: goalShot })).status, 200);
  const globalShot = writeFile(path.join(sandbox, 'global'), 'g.png', PNG_1X1);
  assert.equal((await req({ path: globalShot })).status, 200);
  const worktreeShot = writeFile(path.join(sandbox, 'worktrees', 'wt1'), 'wt.png', PNG_1X1);
  assert.equal((await req({ path: worktreeShot })).status, 200);

  // ~/Downloads and ~/.gemini/antigravity-cli/brain (homeDir is NOT tmp-whitelisted).
  const downloaded = writeFile(path.join(sandbox, 'home', 'Downloads'), 'dl.png', PNG_1X1);
  assert.equal((await req({ path: downloaded })).status, 200);
  const antigravity = writeFile(
    path.join(sandbox, 'home', '.gemini', 'antigravity-cli', 'brain', 'sess-1'),
    'shot.png',
    PNG_1X1,
  );
  assert.equal((await req({ path: antigravity })).status, 200);

  // A non-whitelisted neighbour inside the same home stays blocked.
  const notWhitelisted = writeFile(path.join(sandbox, 'home', 'Documents'), 'doc.png', PNG_1X1);
  assert.equal((await req({ path: notWhitelisted })).status, 403);

  // First-level `sa-*` / `super-agent*` tmp dirs are allowed…
  const saTmp = makeTmpDir('sa-op51-verify-');
  assert.equal((await req({ path: writeFile(saTmp, 'verify.png', PNG_1X1) })).status, 200);
  const superAgentTmp = makeTmpDir('super-agent-op51-');
  assert.equal((await req({ path: writeFile(superAgentTmp, 'x.png', PNG_1X1) })).status, 200);

  // …but `os.tmpdir()` itself (and non-prefixed dirs in it) are not open.
  const directInTmp = writeFile(os.tmpdir(), `op51-direct-${process.pid}.png`, PNG_1X1);
  try {
    assert.equal((await req({ path: directInTmp })).status, 403);
  } finally {
    fs.rmSync(directInTmp, { force: true });
  }
  const plainTmpDir = makeTmpDir('op51-plain-');
  assert.equal((await req({ path: writeFile(plainTmpDir, 'p.png', PNG_1X1) })).status, 403);
});

test('root containment is separator-aware (shared textual prefix is not enough)', async () => {
  const sandbox = makeSandbox();
  const root = path.join(sandbox, 'root');
  const prefixSibling = path.join(sandbox, 'root-sibling');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(prefixSibling, { recursive: true });
  const inside = writeFile(root, 'ok.png', PNG_1X1);
  const sneaky = writeFile(prefixSibling, 'sn.png', PNG_1X1);

  const app = new Hono();
  registerLocalImageRoute(app, {
    db: { listProjects: () => [{ id: 'proj-1', name: 'demo', repoPath: root }] },
    uploadsDir: root,
    homeDir: path.join(sandbox, 'home'),
  });
  const req = (p: string): Promise<Response> =>
    app.request(`/api/local-image?path=${encodeURIComponent(p)}`);

  assert.equal((await req(inside)).status, 200);
  assert.equal((await req(sneaky)).status, 403);
});
