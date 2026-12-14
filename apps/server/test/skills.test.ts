import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { SkillRecord } from '@super-agent/protocol';
import { SuperAgentDb } from '../src/db.ts';
import {
  formatPlatformSkillsPrompt,
  importSkillFromDirectory,
  parseSkillMarkdown,
  readSkillSafeFile,
} from '../src/skills-service.ts';

function makeSkill(overrides: Partial<SkillRecord> = {}): SkillRecord {
  return {
    id: 'demo',
    name: 'Demo',
    description: 'A demo skill',
    content: '# Demo\nFull body',
    sourceDir: null,
    files: [],
    enabled: true,
    scope: 'all',
    projectIds: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

test('skills DB CRUD and filtering by enabled / scope / projectIds', () => {
  const db = new SuperAgentDb(':memory:');
  try {
    db.upsertSkill({
      id: 'global-skill',
      name: 'Global',
      description: 'global',
      content: 'c',
      scope: 'all',
      projectIds: [],
    });
    db.upsertSkill({
      id: 'cmd-skill',
      name: 'Cmd',
      description: 'commander only',
      content: 'c',
      scope: 'commander',
      projectIds: [],
    });
    db.upsertSkill({
      id: 'op-proj',
      name: 'OpProj',
      description: 'operator on proj-a',
      content: 'c',
      scope: 'operator',
      projectIds: ['proj-a'],
    });
    db.upsertSkill({
      id: 'disabled',
      name: 'Disabled',
      description: 'off',
      content: 'c',
      enabled: false,
      scope: 'all',
      projectIds: [],
    });

    assert.equal(db.listSkills().length, 4);
    assert.equal(db.getSkill('global-skill')!.name, 'Global');
    assert.equal(db.getSkill('missing'), null);

    // Commander on proj-a: global + commander scoped; disabled and operator-only excluded.
    assert.deepEqual(
      db
        .listActiveSkillsForSession('proj-a', 'commander')
        .map((s) => s.id)
        .sort(),
      ['cmd-skill', 'global-skill'],
    );
    // Operator on proj-a: global + operator skill targeting proj-a.
    assert.deepEqual(
      db
        .listActiveSkillsForSession('proj-a', 'operator')
        .map((s) => s.id)
        .sort(),
      ['global-skill', 'op-proj'],
    );
    // Operator on proj-b: project-scoped skill excluded, global still applies.
    assert.deepEqual(
      db
        .listActiveSkillsForSession('proj-b', 'operator')
        .map((s) => s.id)
        .sort(),
      ['global-skill'],
    );

    // Update keeps identity, changes fields.
    const updated = db.updateSkill('global-skill', { description: 'changed', enabled: false })!;
    assert.equal(updated.description, 'changed');
    assert.equal(updated.enabled, false);
    assert.equal(db.listActiveSkillsForSession('proj-a', 'commander').some((s) => s.id === 'global-skill'), false);

    // Upsert on existing id refreshes content but preserves createdAt.
    const before = db.getSkill('cmd-skill')!;
    const after = db.upsertSkill({
      id: 'cmd-skill',
      name: 'Cmd2',
      description: 'c2',
      content: 'c2',
      scope: 'commander',
      projectIds: [],
    });
    assert.equal(after.name, 'Cmd2');
    assert.equal(after.content, 'c2');
    assert.equal(after.createdAt, before.createdAt);

    // Delete is idempotent.
    assert.equal(db.deleteSkill('cmd-skill'), true);
    assert.equal(db.deleteSkill('cmd-skill'), false);
    assert.equal(db.getSkill('cmd-skill'), null);
  } finally {
    db.close();
  }
});

test('parseSkillMarkdown handles quoted, unquoted, folded and missing frontmatter', () => {
  const quoted = parseSkillMarkdown('---\nname: "Code Review"\ndescription: \'Reviews code\'\n---\n# Body\nHello');
  assert.equal(quoted.name, 'Code Review');
  assert.equal(quoted.description, 'Reviews code');
  assert.match(quoted.body, /# Body/);

  const unquoted = parseSkillMarkdown('---\nname: Deploy Helper\ndescription: Helps deploy\n---\nBody text');
  assert.equal(unquoted.name, 'Deploy Helper');
  assert.equal(unquoted.description, 'Helps deploy');
  assert.match(unquoted.body, /Body text/);

  const noFrontmatter = parseSkillMarkdown('# Title\nJust body');
  assert.equal(noFrontmatter.name, undefined);
  assert.equal(noFrontmatter.description, undefined);
  assert.match(noFrontmatter.body, /Just body/);

  const folded = parseSkillMarkdown('---\nname: X\ndescription: >\n  line one\n  line two\n---\nbody');
  assert.equal(folded.description, 'line one line two');
});

test('importSkillFromDirectory parses SKILL.md and lists aux files (skipping .git)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-skill-import-'));
  try {
    fs.writeFileSync(
      path.join(root, 'SKILL.md'),
      '---\nname: Demo Skill\ndescription: A demo\n---\n# Demo\nBody content',
    );
    fs.mkdirSync(path.join(root, 'references'));
    fs.writeFileSync(path.join(root, 'references', 'a.md'), 'aux');
    fs.mkdirSync(path.join(root, '.git'));
    fs.writeFileSync(path.join(root, '.git', 'ignored'), 'x');

    const imported = importSkillFromDirectory(root);
    assert.equal(imported.id, 'demo-skill');
    assert.equal(imported.name, 'Demo Skill');
    assert.equal(imported.description, 'A demo');
    assert.match(imported.content, /Body content/);
    assert.deepEqual(imported.files, ['references/a.md']);
    assert.equal(imported.sourceDir, path.resolve(root));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('importSkillFromDirectory falls back to dir name and first paragraph', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-skill-fallback-'));
  try {
    fs.writeFileSync(path.join(root, 'skill.md'), '# Heading\n\nFirst paragraph line one\nline two\n\nSecond paragraph');
    const imported = importSkillFromDirectory(root);
    assert.equal(imported.name, path.basename(root));
    assert.equal(imported.description, 'First paragraph line one line two');
    assert.deepEqual(imported.files, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('readSkillSafeFile enforces sandbox boundaries and binary rejection', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-skill-read-'));
  try {
    const root = path.join(parent, 'skill');
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'SKILL.md'), '# Guide\nFull body');
    fs.writeFileSync(path.join(root, 'references.md'), 'reference content');
    fs.writeFileSync(path.join(parent, 'secret.txt'), 'top secret');
    fs.writeFileSync(path.join(root, 'binary.bin'), Buffer.from([0x41, 0x00, 0x42]));

    const skill = makeSkill({
      content: '# Guide\nFull body',
      sourceDir: root,
      files: ['references.md'],
    });

    // Full body plus aux manifest.
    const body = readSkillSafeFile(skill);
    assert.equal(body.ok, true);
    if (body.ok) {
      assert.match(body.text, /Full body/);
      assert.match(body.text, /references\.md/);
      assert.match(body.text, /read_skill/);
    }

    // Normal aux read.
    const aux = readSkillSafeFile(skill, 'references.md');
    assert.equal(aux.ok, true);
    if (aux.ok) assert.equal(aux.text, 'reference content');

    // Directory traversal.
    const traversal = readSkillSafeFile(skill, '../secret.txt');
    assert.equal(traversal.ok, false);

    // Absolute path.
    const absolute = readSkillSafeFile(skill, path.join(root, 'references.md'));
    assert.equal(absolute.ok, false);

    // Binary file (NUL byte).
    const binary = readSkillSafeFile(skill, 'binary.bin');
    assert.equal(binary.ok, false);

    // Hand-written skill (no sourceDir) cannot read aux files.
    const noSource = readSkillSafeFile(makeSkill({ sourceDir: null }), 'references.md');
    assert.equal(noSource.ok, false);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('formatPlatformSkillsPrompt is empty when no skills and guides read_skill otherwise', () => {
  assert.equal(formatPlatformSkillsPrompt([]), '');

  const prompt = formatPlatformSkillsPrompt([
    makeSkill({ id: 'code-review', name: 'Code Review', description: 'Reviews code' }),
    makeSkill({ id: 'deploy', name: 'deploy', description: 'Deploy helper' }),
  ]);
  assert.match(prompt, /<platform_skills>/);
  assert.match(prompt, /read_skill/);
  assert.match(prompt, /- `code-review` \(Code Review\): Reviews code/);
  // name === id omits the parenthetical name.
  assert.match(prompt, /- `deploy`: Deploy helper/);
});
