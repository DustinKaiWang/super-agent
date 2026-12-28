import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ContextBar, type ContextStatsView } from '../src/components/ContextBar.tsx';
import { DiffPanel } from '../src/components/DiffPanel.tsx';

function stats(overrides: Partial<ContextStatsView> = {}): ContextStatsView {
  return {
    contextTokens: 45_000,
    contextLimit: null,
    autoCompactThreshold: null,
    compactCount: 0,
    lastCompactAt: null,
    compactEvidence: 'event',
    ...overrides,
  };
}

describe('ContextBar', () => {
  it('shows a single window value with a meter when an upper limit exists', () => {
    const html = renderToStaticMarkup(
      createElement(ContextBar, {
        contextStats: stats({ autoCompactThreshold: 120_000, contextLimit: 200_000 }),
      }),
    );

    assert.match(html, /45k \/ 120k/);
    assert.match(html, /class="context-meter"/);
    assert.match(html, /role="progressbar"/);
    assert.doesNotMatch(html, /<button/);
    assert.doesNotMatch(html, /context-meta-row/);
  });

  it('omits the meter when no valid upper limit is available', () => {
    const html = renderToStaticMarkup(createElement(ContextBar, { contextStats: stats() }));

    assert.match(html, />45k</);
    assert.doesNotMatch(html, /context-meter/);
    assert.doesNotMatch(html, /<button/);
  });

  it('colors the meter when usage crosses warning and danger thresholds', () => {
    const warnHtml = renderToStaticMarkup(
      createElement(ContextBar, {
        contextStats: stats({ contextTokens: 100_000, autoCompactThreshold: 120_000 }),
      }),
    );
    const dangerHtml = renderToStaticMarkup(
      createElement(ContextBar, {
        contextStats: stats({ contextTokens: 115_000, autoCompactThreshold: 120_000 }),
      }),
    );

    assert.match(warnHtml, /data-level="warn"/);
    assert.match(dangerHtml, /data-level="danger"/);
  });
});

describe('DiffPanel right rail', () => {
  it('stacks Context, Environment, Workspace without tabs or context modal', () => {
    const html = renderToStaticMarkup(
      createElement(DiffPanel, {
        projectId: 'project-1',
        fallbackBranch: 'main',
        diffs: [],
        nodes: [],
        protectMainBranch: true,
        onProtectMainBranchChange: () => {},
        onAfterCheckout: () => {},
        contextStats: stats({ autoCompactThreshold: 120_000 }),
      }),
    );

    const contextIndex = html.indexOf('context-bar');
    const environmentIndex = html.indexOf('environment-section');
    const workspaceIndex = html.indexOf('workspace-section');
    assert.ok(contextIndex >= 0);
    assert.ok(environmentIndex > contextIndex);
    assert.ok(workspaceIndex > environmentIndex);

    const contextHtml = html.slice(0, environmentIndex);
    assert.doesNotMatch(contextHtml, /<button/);

    assert.doesNotMatch(html, /inspector-tabs/);
    assert.doesNotMatch(html, /inspector-tab\b/);
    assert.doesNotMatch(html, /context-modal/);
    assert.doesNotMatch(html, /context-detail-btn/);
  });

  it('keeps only the Environment section when the git section is hidden', () => {
    const html = renderToStaticMarkup(
      createElement(DiffPanel, {
        projectId: null,
        fallbackBranch: 'main',
        diffs: [],
        nodes: [],
        protectMainBranch: true,
        onProtectMainBranchChange: () => {},
        onAfterCheckout: () => {},
        hideGitSection: true,
      }),
    );

    assert.match(html, /environment-section/);
    assert.doesNotMatch(html, /workspace-section/);
  });
});
