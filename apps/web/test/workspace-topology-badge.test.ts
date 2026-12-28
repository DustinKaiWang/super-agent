import { strict as assert } from 'node:assert';
import { register } from 'node:module';
import { describe, it } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { GLOBAL_PROJECT_ID, type Project, type WorkspaceRepo } from '@super-agent/protocol';

// WorkspaceTopologyBadge imports its stylesheet for Vite; stub `.css` so Node can load it.
register(
  'data:text/javascript,' +
    encodeURIComponent(`
export async function resolve(specifier, context, nextResolve) {
  if (specifier.endsWith('.css')) {
    return { url: 'data:text/javascript,export default {}', shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
`),
);

const {
  WORKSPACE_REPO_SUMMARY_MAX,
  WorkspaceTopologyBadge,
  canInitWorkspaceGit,
  describeWorkspaceBadge,
  formatWorkspaceRepoSummary,
  workspaceGitInitBlockReason,
} = await import('../src/components/WorkspaceTopologyBadge.tsx');

function repo(overrides: Partial<WorkspaceRepo> = {}): WorkspaceRepo {
  return {
    repoId: 'alpha',
    name: 'Alpha',
    relPath: 'packages/alpha',
    defaultBranch: 'main',
    ...overrides,
  };
}

function project(overrides: Partial<Project> = {}): Project {
  return {
    id: 'proj-1',
    name: 'Demo',
    repoPath: '/tmp/demo',
    defaultBranch: 'main',
    commanderHarnessId: 'claude-code',
    commanderModelId: 'claude-sonnet',
    autoMerge: false,
    memorySnapshot: '',
    protectMainBranch: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    pinned: false,
    runningCount: 0,
    waitingApprovalCount: 0,
    workspaceType: 'single-git',
    repos: [],
    writeLockHolder: null,
    shadowGitDir: null,
    ...overrides,
  };
}

describe('describeWorkspaceBadge', () => {
  it('hides single-git and legacy projects without a topology', () => {
    assert.equal(describeWorkspaceBadge(project({ workspaceType: 'single-git' })), null);
    assert.equal(describeWorkspaceBadge({ workspaceType: null }), null);
    assert.equal(describeWorkspaceBadge({}), null);
  });

  it('describes multi-git count, label and compact summary', () => {
    const badge = describeWorkspaceBadge(
      project({
        workspaceType: 'multi-git',
        repos: [
          repo({ repoId: 'alpha', relPath: 'packages/alpha', defaultBranch: 'main' }),
          repo({ repoId: 'beta', relPath: 'packages/beta', defaultBranch: 'dev' }),
          repo({ repoId: 'gamma', relPath: 'services/gamma', defaultBranch: 'release' }),
        ],
      }),
    );

    assert.ok(badge);
    assert.equal(badge.kind, 'multi-git');
    assert.equal(badge.label, '多仓库 (3)');
    assert.equal(badge.repoCount, 3);
    assert.equal(badge.locked, false);
    assert.equal(badge.truncated, true);
    assert.match(badge.summary, /alpha/);
    assert.match(badge.summary, /beta/);
    assert.match(badge.summary, /\+1/);
    assert.ok(badge.summary.length <= WORKSPACE_REPO_SUMMARY_MAX);
  });

  it('handles an empty multi-git inventory without crashing', () => {
    const badge = describeWorkspaceBadge(project({ workspaceType: 'multi-git', repos: [] }));

    assert.ok(badge);
    assert.equal(badge.label, '多仓库 (0)');
    assert.equal(badge.repoCount, 0);
    assert.equal(badge.summary, '尚未发现子仓库');
    assert.equal(badge.truncated, false);
  });

  it('truncates a long multi-git summary with an ellipsis', () => {
    const badge = describeWorkspaceBadge(
      project({
        workspaceType: 'multi-git',
        repos: [
          repo({
            repoId: 'very-long-repo-name-1',
            relPath: 'packages/very/long/path/one',
            defaultBranch: 'feature/long-branch-one',
          }),
          repo({
            repoId: 'very-long-repo-name-2',
            relPath: 'packages/very/long/path/two',
            defaultBranch: 'feature/long-branch-two',
          }),
        ],
      }),
    );

    assert.ok(badge);
    assert.equal(badge.truncated, true);
    assert.ok(badge.summary.length <= WORKSPACE_REPO_SUMMARY_MAX);
    assert.ok(badge.summary.endsWith('…'));
  });

  it('describes an idle no-git workspace', () => {
    const badge = describeWorkspaceBadge(project({ workspaceType: 'no-git', writeLockHolder: null }));

    assert.ok(badge);
    assert.equal(badge.kind, 'no-git');
    assert.equal(badge.label, '无 Git');
    assert.equal(badge.locked, false);
    assert.equal(badge.writeLockHolder, null);
    assert.equal(badge.summary, '普通文件夹工作区');
    assert.match(badge.title, /外置影子快照/);
  });

  it('marks a locked no-git workspace with the holder id', () => {
    const badge = describeWorkspaceBadge(
      project({ workspaceType: 'no-git', writeLockHolder: 'sess-lock-42' }),
    );

    assert.ok(badge);
    assert.equal(badge.locked, true);
    assert.equal(badge.writeLockHolder, 'sess-lock-42');
    assert.match(badge.summary, /写入中/);
    assert.match(badge.title, /sess-lock-42/);
  });

  it('treats a whitespace-only write lock holder as idle', () => {
    const badge = describeWorkspaceBadge(project({ workspaceType: 'no-git', writeLockHolder: '   ' }));

    assert.ok(badge);
    assert.equal(badge.locked, false);
    assert.equal(badge.writeLockHolder, null);
  });
});

describe('formatWorkspaceRepoSummary', () => {
  it('joins repo id, relative path and default branch', () => {
    assert.equal(
      formatWorkspaceRepoSummary(repo()),
      'alpha · packages/alpha · main',
    );
  });

  it('falls back for a root repo with missing branch metadata', () => {
    assert.equal(
      formatWorkspaceRepoSummary({ repoId: 'root', relPath: '', defaultBranch: '' }),
      'root · . · main',
    );
  });

  it('truncates long summaries to the requested length', () => {
    const summary = formatWorkspaceRepoSummary(
      repo({
        repoId: 'a'.repeat(40),
        relPath: 'b'.repeat(40),
        defaultBranch: 'c'.repeat(40),
      }),
      24,
    );

    assert.equal(summary.length, 24);
    assert.ok(summary.endsWith('…'));
  });
});

describe('canInitWorkspaceGit', () => {
  it('allows git init for an idle no-git workspace', () => {
    const idle = project({ workspaceType: 'no-git', writeLockHolder: null });
    assert.equal(canInitWorkspaceGit(idle), true);
    assert.equal(workspaceGitInitBlockReason(idle), null);
  });

  it('blocks git init while a write lock is held', () => {
    const locked = project({ workspaceType: 'no-git', writeLockHolder: 'sess-lock-42' });
    assert.equal(canInitWorkspaceGit(locked), false);
    const reason = workspaceGitInitBlockReason(locked);
    assert.ok(reason);
    assert.match(reason, /sess-lock-42/);
    assert.match(reason, /写任务/);
  });

  it('ignores a whitespace-only lock holder', () => {
    assert.equal(
      canInitWorkspaceGit(project({ workspaceType: 'no-git', writeLockHolder: '  ' })),
      true,
    );
  });

  it('rejects single-git and multi-git workspaces', () => {
    assert.equal(canInitWorkspaceGit(project({ workspaceType: 'single-git' })), false);
    assert.equal(canInitWorkspaceGit(project({ workspaceType: 'multi-git' })), false);
    assert.match(
      String(workspaceGitInitBlockReason(project({ workspaceType: 'multi-git' }))),
      /仅无 Git/,
    );
  });

  it('rejects the built-in global project', () => {
    const globalProject = project({
      id: GLOBAL_PROJECT_ID,
      workspaceType: 'no-git',
      writeLockHolder: null,
    });
    assert.equal(canInitWorkspaceGit(globalProject), false);
    assert.match(String(workspaceGitInitBlockReason(globalProject)), /全局对话/);
  });
});

describe('WorkspaceTopologyBadge rendering', () => {
  it('renders nothing for single-git projects', () => {
    const html = renderToStaticMarkup(
      createElement(WorkspaceTopologyBadge, { project: project({ workspaceType: 'single-git' }) }),
    );
    assert.equal(html, '');
  });

  it('renders the multi-git capsule with repo count', () => {
    const html = renderToStaticMarkup(
      createElement(WorkspaceTopologyBadge, {
        project: project({
          workspaceType: 'multi-git',
          repos: [repo(), repo({ repoId: 'beta', relPath: 'packages/beta' })],
        }),
      }),
    );

    assert.match(html, /多仓库 \(2\)/);
    assert.match(html, /多仓库工作区 · 2 个子仓库/);
    assert.doesNotMatch(html, /写入中/);
  });

  it('renders the no-git capsule without lock mark when idle', () => {
    const html = renderToStaticMarkup(
      createElement(WorkspaceTopologyBadge, {
        project: project({ workspaceType: 'no-git', writeLockHolder: null }),
      }),
    );

    assert.match(html, />无 Git</);
    assert.doesNotMatch(html, /写入中/);
  });

  it('renders the restrained lock micro-mark and holder title when locked', () => {
    const html = renderToStaticMarkup(
      createElement(WorkspaceTopologyBadge, {
        project: project({ workspaceType: 'no-git', writeLockHolder: 'sess-7' }),
      }),
    );

    assert.match(html, /无 Git/);
    assert.match(html, /· 写入中/);
    assert.match(html, /写锁持有者：sess-7/);
  });
});
