import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { GLOBAL_PROJECT_ID, type Project } from '@super-agent/protocol';
import {
  filterProjectsForSettings,
  resolveFallbackVisibleProjectId,
  sortProjectsForSettings,
  splitProjectsByVisibility,
} from '../src/lib/project-visibility.ts';
import { ProjectsSettingsSection } from '../src/components/settings/ProjectsSettingsSection.tsx';

function makeProject(overrides: Partial<Project> & { id: string; name: string }): Project {
  return {
    repoPath: `/workspace/${overrides.name}`,
    defaultBranch: 'main',
    commanderHarnessId: 'claude-code',
    commanderModelId: 'claude-opus-4-6',
    autoMerge: true,
    memorySnapshot: '',
    protectMainBranch: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    pinned: false,
    hidden: false,
    runningCount: 0,
    waitingApprovalCount: 0,
    workspaceType: 'single-git',
    repos: [],
    ...overrides,
  };
}

describe('project visibility helpers', () => {
  it('filters out the global workspace and splits visible vs hidden projects', () => {
    const p1 = makeProject({ id: 'p1', name: 'alpha' });
    const p2 = makeProject({ id: 'p2', name: 'beta', hidden: true });
    const globalProj = makeProject({ id: GLOBAL_PROJECT_ID, name: 'global', isGlobal: true });

    const result = splitProjectsByVisibility([p1, p2, globalProj, p1]);
    assert.deepEqual(result.boundProjects.map((p) => p.id), ['p1', 'p2']);
    assert.deepEqual(result.visibleProjects.map((p) => p.id), ['p1']);
    assert.deepEqual(result.hiddenProjects.map((p) => p.id), ['p2']);
  });

  it('keeps stable ordering (pinned first, original order preserved) regardless of hidden flag', () => {
    const p1 = makeProject({ id: 'p1', name: 'alpha', hidden: true });
    const p2 = makeProject({ id: 'p2', name: 'beta', pinned: true, hidden: true });
    const p3 = makeProject({ id: 'p3', name: 'gamma' });

    const ordered = sortProjectsForSettings([p1, p2, p3]);
    assert.deepEqual(ordered.map((p) => p.id), ['p2', 'p1', 'p3']);
  });

  it('filters by name or path case-insensitively', () => {
    const projects = [
      makeProject({ id: 'p1', name: 'Alpha', repoPath: '/repos/core-api' }),
      makeProject({ id: 'p2', name: 'Beta', repoPath: '/repos/web-ui' }),
    ];
    assert.deepEqual(filterProjectsForSettings(projects, 'alp').map((p) => p.id), ['p1']);
    assert.deepEqual(filterProjectsForSettings(projects, 'WEB-UI').map((p) => p.id), ['p2']);
    assert.deepEqual(filterProjectsForSettings(projects, '').map((p) => p.id), ['p1', 'p2']);
  });

  it('resolves fallback active project only when active project becomes hidden', () => {
    const p1 = makeProject({ id: 'p1', name: 'alpha', hidden: true });
    const p2 = makeProject({ id: 'p2', name: 'beta', hidden: false });

    assert.equal(resolveFallbackVisibleProjectId([p1, p2], 'p1'), 'p2');
    assert.equal(resolveFallbackVisibleProjectId([p1, p2], 'p2'), null);
    assert.equal(resolveFallbackVisibleProjectId([p1, p2], GLOBAL_PROJECT_ID), null);
    assert.equal(
      resolveFallbackVisibleProjectId([p1, { ...p2, hidden: true }], 'p1'),
      null,
    );
  });
});

describe('ProjectsSettingsSection rendering', () => {
  it('renders summary, status badges, ellipsis paths, and visibility switches', () => {
    const projects = [
      makeProject({ id: 'p1', name: 'Alpha', repoPath: '/repos/alpha', pinned: true }),
      makeProject({ id: 'p2', name: 'Beta', repoPath: '/repos/beta', hidden: true }),
      makeProject({ id: GLOBAL_PROJECT_ID, name: 'Global', isGlobal: true }),
    ];

    const html = renderToStaticMarkup(
      createElement(ProjectsSettingsSection, {
        projects,
        activeProjectId: 'p1',
        onToggleHidden: async () => {},
        onShowAll: async () => {},
        onToast: () => {},
      }),
    );

    assert.match(html, /Showing 1 \/ 2 projects/);
    assert.match(html, /Pin/);
    assert.match(html, /Active/);
    assert.match(html, /Hidden/);
    assert.match(html, /title="\/repos\/alpha"/);
    assert.match(html, /title="\/repos\/beta"/);
    assert.match(html, /Show all/);
    assert.ok(!html.includes('Global'));
    // Show all button is enabled when at least one project is hidden.
    assert.ok(!/disabled=""[^>]*>Show all/.test(html));
  });

  it('disables show-all button when no projects are hidden', () => {
    const html = renderToStaticMarkup(
      createElement(ProjectsSettingsSection, {
        projects: [makeProject({ id: 'p1', name: 'Alpha' })],
        activeProjectId: 'p1',
        onToggleHidden: async () => {},
        onShowAll: async () => {},
        onToast: () => {},
      }),
    );

    assert.match(html, /Showing 1 \/ 1 projects/);
    assert.match(html, /disabled=""[^>]*>Show all/);
  });
});
