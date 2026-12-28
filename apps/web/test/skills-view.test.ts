import { strict as assert } from 'node:assert';
import { register } from 'node:module';
import { describe, it } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { SkillRecord } from '@super-agent/protocol';

// SkillsView imports its stylesheet for Vite; stub `.css` so Node can load the component.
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

const { SkillsView, builtinScopeLabel, isExternalReadOnlySkill, splitSkillsByOrigin } =
  await import('../src/components/SkillsView.tsx');

function skill(overrides: Partial<SkillRecord> = {}): SkillRecord {
  return {
    id: 'skill-id',
    name: 'Skill',
    description: 'Skill description',
    content: '# Skill\n\nBody',
    sourceDir: null,
    files: [],
    enabled: true,
    scope: 'all',
    projectIds: [],
    origin: 'platform',
    readOnly: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function renderSkills(skills: SkillRecord[]): string {
  return renderToStaticMarkup(
    createElement(SkillsView, {
      skills,
      skillsDir: '/tmp/skills',
      onUpdateSkill: async () => skill(),
      onRefreshSkills: () => {},
      onToast: () => {},
    }),
  );
}

describe('SkillsView grouping helpers', () => {
  it('splits builtin skills from platform and external skills', () => {
    const builtin = skill({ id: 'builtin-a', origin: 'builtin', readOnly: true });
    const platform = skill({ id: 'platform-a', origin: 'platform' });
    const agents = skill({ id: 'agents-a', origin: 'agents', readOnly: true });

    const { builtinSkills, customSkills } = splitSkillsByOrigin([builtin, platform, agents]);

    assert.deepEqual(
      builtinSkills.map((s) => s.id),
      ['builtin-a'],
    );
    assert.deepEqual(
      customSkills.map((s) => s.id),
      ['platform-a', 'agents-a'],
    );
  });

  it('only treats read-only non-builtin skills as external read-only', () => {
    assert.equal(isExternalReadOnlySkill(skill({ origin: 'builtin', readOnly: true })), false);
    assert.equal(isExternalReadOnlySkill(skill({ origin: 'platform', readOnly: false })), false);
    assert.equal(isExternalReadOnlySkill(skill({ origin: 'agents', readOnly: true })), true);
    assert.equal(isExternalReadOnlySkill(skill({ origin: 'claude', readOnly: true })), true);
  });

  it('formats static builtin scope labels', () => {
    assert.equal(builtinScopeLabel('all'), '适用：全部');
    assert.equal(builtinScopeLabel('commander'), '适用：Commander');
    assert.equal(builtinScopeLabel('operator'), '适用：Operator');
  });
});

describe('SkillsView rendering', () => {
  it('renders builtin skills read-only and keeps the custom empty state visible', () => {
    const html = renderSkills([
      skill({
        id: 'builtin-code-review',
        name: 'Code Review',
        origin: 'builtin',
        readOnly: true,
        scope: 'commander',
        files: ['references/guide.md'],
      }),
    ]);

    const builtinSection = html.slice(
      html.indexOf('skills-builtin-section'),
      html.indexOf('skills-custom-section'),
    );
    assert.ok(builtinSection.length > 0);
    assert.match(builtinSection, /skills-builtin-badge/);
    assert.match(builtinSection, /skills-scope-pill/);
    assert.match(builtinSection, /skills-builtin-view/);
    assert.match(builtinSection, /1 files?/);
    assert.doesNotMatch(builtinSection, /class="switch"/);
    assert.doesNotMatch(builtinSection, /skills-scopes/);
    assert.doesNotMatch(builtinSection, /skills-card-readonly/);

    assert.match(html, /skills-custom-section/);
    assert.match(html, /skills-empty/);
    assert.match(html, /skills-empty-actions/);
    assert.doesNotMatch(html, /skills-preview-modal/);
  });

  it('renders configurable cards for custom skills and marks only external ones read-only', () => {
    const html = renderSkills([
      skill({ id: 'platform-skill', name: 'Platform Skill', origin: 'platform' }),
      skill({
        id: 'agents-skill',
        name: 'Agents Skill',
        origin: 'agents',
        readOnly: true,
      }),
    ]);

    assert.doesNotMatch(html, /skills-builtin-section/);
    assert.match(html, /skills-custom-section/);
    assert.doesNotMatch(html, /skills-empty/);
    assert.match(html, /skills-card-readonly/);
    assert.equal((html.match(/class="switch"/g) ?? []).length, 2);
    assert.equal((html.match(/skills-scopes/g) ?? []).length, 2);
  });
});
