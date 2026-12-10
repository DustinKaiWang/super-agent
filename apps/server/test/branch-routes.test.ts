import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { Project } from '@super-agent/protocol';
import { createBranchRoutes, type BranchRouteDeps } from '../src/branch-routes.ts';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, windowsHide: true }).toString();
}

function makeProject(id: string, repoPath: string): Project {
  return {
    id,
    name: 'demo',
    repoPath,
    defaultBranch: 'main',
    commanderHarnessId: 'claude-code',
    commanderModelId: 'test-model',
    autoMerge: true,
    memorySnapshot: '',
    protectMainBranch: true,
    createdAt: new Date('2026-01-01T00:00:00.000Z').toISOString(),
    pinned: false,
    runningCount: 0,
    waitingApprovalCount: 0,
  };
}

function makeHarness(projects: Map<string, Project>): {
  app: ReturnType<typeof createBranchRoutes>;
  defaults: Map<string, string>;
} {
  const defaults = new Map<string, string>();
  const deps: BranchRouteDeps = {
    getProject: (id) => projects.get(id) ?? null,
    setDefaultBranch: (id, branch) => {
      defaults.set(id, branch);
    },
  };
  return { app: createBranchRoutes(deps), defaults };
}

function initRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-branch-'));
  git(dir, ['init']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test User']);
  git(dir, ['config', 'commit.gpgsign', 'false']);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'initial commit']);
  return dir;
}

function currentBranch(repo: string): string {
  return git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
}

async function postCheckout(app: ReturnType<typeof createBranchRoutes>, projectId: string, branch: unknown) {
  return app.request(`/api/projects/${projectId}/checkout`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ branch }),
  });
}

test('GET /branches lists local branches and reports the current branch', async () => {
  const repo = initRepo();
  git(repo, ['branch', 'feature']);
  const base = currentBranch(repo);
  const project = makeProject('p1', repo);
  const { app } = makeHarness(new Map([['p1', project]]));

  const res = await app.request('/api/projects/p1/branches');
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    isGitRepo: boolean;
    currentBranch: string | null;
    branches: string[];
    hasChanges: boolean;
  };
  assert.equal(body.isGitRepo, true);
  assert.equal(body.currentBranch, base);
  assert.ok(body.branches.includes(base));
  assert.ok(body.branches.includes('feature'));
  assert.equal(body.hasChanges, false);
});

test('GET /branches reports hasChanges when the worktree is dirty', async () => {
  const repo = initRepo();
  const project = makeProject('p1', repo);
  const { app } = makeHarness(new Map([['p1', project]]));
  fs.writeFileSync(path.join(repo, 'a.txt'), 'changed');

  const body = (await (await app.request('/api/projects/p1/branches')).json()) as {
    hasChanges: boolean;
  };
  assert.equal(body.hasChanges, true);
});

test('POST /checkout switches branch and updates the stored default branch', async () => {
  const repo = initRepo();
  git(repo, ['branch', 'feature']);
  const base = currentBranch(repo);
  const project = makeProject('p1', repo);
  const { app, defaults } = makeHarness(new Map([['p1', project]]));

  const res = await postCheckout(app, 'p1', 'feature');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, currentBranch: 'feature' });
  assert.equal(currentBranch(repo), 'feature');
  assert.equal(defaults.get('p1'), 'feature');

  // Switching back works as well.
  const back = await postCheckout(app, 'p1', base);
  assert.equal(back.status, 200);
  assert.equal(currentBranch(repo), base);
});

test('POST /checkout rejects illegal branch names with 400', async () => {
  const repo = initRepo();
  git(repo, ['branch', 'feature']);
  const project = makeProject('p1', repo);
  const { app } = makeHarness(new Map([['p1', project]]));

  for (const bad of ['-D', '--orphan', '', '   ', 'does-not-exist']) {
    const res = await postCheckout(app, 'p1', bad);
    assert.equal(res.status, 400, `branch ${JSON.stringify(bad)} should be rejected`);
  }
});

test('POST /checkout returns 404 for an unknown project', async () => {
  const { app } = makeHarness(new Map());
  const res = await postCheckout(app, 'missing', 'main');
  assert.equal(res.status, 404);
});

test('POST /checkout returns 409 when uncommitted changes conflict', async () => {
  const repo = initRepo();
  const base = currentBranch(repo);

  // Build a divergent branch that touches the same file.
  git(repo, ['checkout', '-b', 'other']);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'on-other');
  git(repo, ['commit', '-am', 'change on other']);

  // Back on base with an uncommitted conflicting modification.
  git(repo, ['checkout', base]);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'dirty-on-base');

  const project = makeProject('p1', repo);
  const { app } = makeHarness(new Map([['p1', project]]));

  const res = await postCheckout(app, 'p1', 'other');
  assert.equal(res.status, 409);
  const body = (await res.json()) as { error: string };
  assert.match(body.error, /冲突修改/);
});

test('non-git directory gracefully reports isGitRepo false', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-not-git-'));
  const project = makeProject('p2', dir);
  const { app } = makeHarness(new Map([['p2', project]]));

  const res = await app.request('/api/projects/p2/branches');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    isGitRepo: false,
    currentBranch: null,
    branches: [],
    hasChanges: false,
  });
});

test('freshly initialized repo without commits still exposes its branch', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-fresh-git-'));
  git(dir, ['init']);
  const project = makeProject('p3', dir);
  const { app } = makeHarness(new Map([['p3', project]]));

  const body = (await (await app.request('/api/projects/p3/branches')).json()) as {
    isGitRepo: boolean;
    currentBranch: string | null;
    branches: string[];
  };
  assert.equal(body.isGitRepo, true);
  assert.ok(body.currentBranch);
  assert.ok(body.branches.includes(body.currentBranch as string));
});

test('GET /branches hides ephemeral sa/op-* and wt/op-* operator branches', async () => {
  const repo = initRepo();
  git(repo, ['branch', 'feature']);
  git(repo, ['branch', 'sa/op-01-abcd']);
  git(repo, ['branch', 'wt/op-02-wxyz']);
  const project = makeProject('p1', repo);
  const { app } = makeHarness(new Map([['p1', project]]));

  const body = (await (await app.request('/api/projects/p1/branches')).json()) as { branches: string[] };
  assert.ok(body.branches.includes('feature'));
  assert.ok(!body.branches.some((b) => b.startsWith('sa/op-')));
  assert.ok(!body.branches.some((b) => b.startsWith('wt/op-')));
});

async function postCreateBranch(app: ReturnType<typeof createBranchRoutes>, projectId: string, name: unknown) {
  return app.request(`/api/projects/${projectId}/branches`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name }),
  });
}

test('POST /branches auto-prefixes sa/ and checks out the new branch', async () => {
  const repo = initRepo();
  const project = makeProject('p1', repo);
  const { app, defaults } = makeHarness(new Map([['p1', project]]));

  const res = await postCreateBranch(app, 'p1', 'feature-x');
  assert.equal(res.status, 201);
  assert.deepEqual(await res.json(), { ok: true, branch: 'sa/feature-x', currentBranch: 'sa/feature-x' });
  assert.equal(currentBranch(repo), 'sa/feature-x');
  assert.equal(defaults.get('p1'), 'sa/feature-x');
});

test('POST /branches keeps an explicit sa/ prefix', async () => {
  const repo = initRepo();
  const project = makeProject('p1', repo);
  const { app } = makeHarness(new Map([['p1', project]]));

  const res = await postCreateBranch(app, 'p1', 'sa/already-prefixed');
  assert.equal(res.status, 201);
  const body = (await res.json()) as { branch: string; currentBranch: string };
  assert.equal(body.branch, 'sa/already-prefixed');
  assert.equal(currentBranch(repo), 'sa/already-prefixed');
});

test('POST /branches rejects illegal names with 400', async () => {
  const repo = initRepo();
  const project = makeProject('p1', repo);
  const { app } = makeHarness(new Map([['p1', project]]));

  for (const bad of ['', '   ', '-bad', 'a b', 'a..b', 'a//b', 'x.lock']) {
    const res = await postCreateBranch(app, 'p1', bad);
    assert.equal(res.status, 400, `name ${JSON.stringify(bad)} should be rejected`);
  }
});

test('POST /branches returns 409 for an existing branch', async () => {
  const repo = initRepo();
  const project = makeProject('p1', repo);
  const { app } = makeHarness(new Map([['p1', project]]));

  const first = await postCreateBranch(app, 'p1', 'dup');
  assert.equal(first.status, 201);
  const second = await postCreateBranch(app, 'p1', 'dup');
  assert.equal(second.status, 409);
  const body = (await second.json()) as { error: string };
  assert.match(body.error, /已存在/);
});

test('POST /branches returns 400 for a non-git directory', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-branch-nongit-'));
  const project = makeProject('p2', dir);
  const { app } = makeHarness(new Map([['p2', project]]));

  const res = await postCreateBranch(app, 'p2', 'feature');
  assert.equal(res.status, 400);
});
