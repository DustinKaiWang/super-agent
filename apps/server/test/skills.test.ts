import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type { SkillRecord } from '@super-agent/protocol';
import { SuperAgentDb } from '../src/db.ts';
import {
  builtinSkillImportRejection,
  builtinSkillMutationRejection,
  resolveBundledSkillsDir,
} from '../src/builtin-skills.ts';
import {
  formatPlatformSkillsPrompt,
  importSkillFromDirectory,
  parseSkillMarkdown,
  readSkillSafeFile,
  scanAllSkills,
  scanBundledSkillsDir,
  scanPlatformSkillsDir,
  type SkillPref,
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
    origin: 'platform',
    readOnly: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

// 本机桌面端进程可能注入 SUPER_AGENT_BUNDLED_SKILLS_DIR 指向旧安装目录；
// 仓库内置技能扫描用例必须读仓库目录，故在用例执行前清空并在退出时还原。
const PRESERVED_BUNDLED_SKILLS_DIR = process.env.SUPER_AGENT_BUNDLED_SKILLS_DIR;
delete process.env.SUPER_AGENT_BUNDLED_SKILLS_DIR;
after(() => {
  if (PRESERVED_BUNDLED_SKILLS_DIR !== undefined) {
    process.env.SUPER_AGENT_BUNDLED_SKILLS_DIR = PRESERVED_BUNDLED_SKILLS_DIR;
  }
});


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

  const scoped = parseSkillMarkdown('---\nname: Scoped\nscope: commander\n---\nbody');
  assert.equal(scoped.scope, 'commander');
  const invalidScope = parseSkillMarkdown('---\nname: Bad\nscope: admin\n---\nbody');
  assert.equal(invalidScope.scope, undefined);
});

test('importSkillFromDirectory parses SKILL.md and lists aux files (skipping .git)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-skill-import-'));
  try {
    fs.writeFileSync(
      path.join(root, 'SKILL.md'),
      '---\nname: Demo Skill\ndescription: A demo\nscope: commander\n---\n# Demo\nBody content',
    );
    fs.mkdirSync(path.join(root, 'references'));
    fs.writeFileSync(path.join(root, 'references', 'a.md'), 'aux');
    fs.mkdirSync(path.join(root, '.git'));
    fs.writeFileSync(path.join(root, '.git', 'ignored'), 'x');

    const imported = importSkillFromDirectory(root);
    assert.equal(imported.id, 'demo-skill');
    assert.equal(imported.name, 'Demo Skill');
    assert.equal(imported.description, 'A demo');
    assert.equal(imported.scope, 'commander');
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
    makeSkill({
      id: 'builtin-skill',
      name: 'builtin-skill',
      description: 'Bundled helper',
      origin: 'builtin',
      readOnly: true,
      scope: 'commander',
    }),
    makeSkill({
      id: 'agents-skill',
      name: 'agents-skill',
      description: 'Host helper',
      origin: 'agents',
      readOnly: true,
    }),
    makeSkill({
      id: 'claude-skill',
      name: 'claude-skill',
      description: 'Claude helper',
      origin: 'claude',
      readOnly: true,
    }),
  ]);
  assert.match(prompt, /<platform_skills>/);
  assert.match(prompt, /read_skill/);
  assert.match(prompt, /- `code-review` \(Code Review\): Reviews code/);
  // name === id omits the parenthetical name.
  assert.match(prompt, /- `deploy`: Deploy helper/);
  // Bundled skills are labelled as platform builtin, never as external host skills.
  assert.match(prompt, /- `builtin-skill`: Bundled helper \[平台内置\]/);
  assert.doesNotMatch(prompt, /- `builtin-skill`:.*\(只读外部技能/);
  assert.match(
    prompt,
    /- `agents-skill`: Host helper \[只读外部技能，来自 ~\/\.agents\/skills\]/,
  );
  assert.match(
    prompt,
    /- `claude-skill`: Claude helper \[只读外部技能，来自 ~\/\.claude\/skills\]/,
  );
});

/* ============================================================
   FOLDER-AS-SOURCE-OF-TRUTH: platform `skills/` directory scans
   ============================================================ */

function makeSkillsRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sa-skills-dir-'));
}

function writeSkillFolder(root: string, folder: string, body: string, description = 'desc'): string {
  const dir = path.join(root, folder);
  fs.mkdirSync(path.join(dir, 'references'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'SKILL.md'),
    `---\nname: ${folder}\ndescription: ${description}\n---\n${body}`,
  );
  fs.writeFileSync(path.join(dir, 'references', 'doc.md'), `${folder} reference`);
  return dir;
}

test('scanPlatformSkillsDir discovers folders, applies defaults and skips junk', () => {
  const root = makeSkillsRoot();
  try {
    writeSkillFolder(root, 'alpha', '# Alpha\nAlpha body');
    writeSkillFolder(root, 'beta', '# Beta\nBeta body');
    // Not skills: plain file, dot dir, dir without SKILL.md, nested-only SKILL.md.
    fs.writeFileSync(path.join(root, 'README.md'), 'not a skill');
    fs.mkdirSync(path.join(root, '.git'));
    fs.writeFileSync(path.join(root, '.git', 'SKILL.md'), 'hidden');
    fs.mkdirSync(path.join(root, 'empty-dir'));
    fs.mkdirSync(path.join(root, 'nested', 'inner'), { recursive: true });
    fs.writeFileSync(path.join(root, 'nested', 'inner', 'SKILL.md'), '---\nname: inner\n---\nx');

    const skills = scanPlatformSkillsDir(root);
    assert.deepEqual(
      skills.map((s) => s.id),
      ['alpha', 'beta'],
    );
    for (const skill of skills) {
      assert.equal(skill.enabled, true);
      assert.equal(skill.scope, 'all');
      assert.deepEqual(skill.projectIds, []);
      assert.deepEqual(skill.files, ['references/doc.md']);
      assert.equal(skill.sourceDir, path.join(root, skill.id));
      assert.match(skill.createdAt, /^\d{4}-\d{2}-\d{2}T/);
      assert.match(skill.updatedAt, /^\d{4}-\d{2}-\d{2}T/);
    }
    assert.match(skills[0].content, /Alpha body/);

    // Missing / non-directory roots degrade to an empty list.
    assert.deepEqual(scanPlatformSkillsDir(path.join(root, 'does-not-exist')), []);
    assert.deepEqual(scanPlatformSkillsDir(path.join(root, 'README.md')), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('scanPlatformSkillsDir prefers the lexicographically first folder on id collisions', () => {
  const root = makeSkillsRoot();
  try {
    // Same frontmatter name => same normalized id; both folders collide.
    const first = path.join(root, 'aaa');
    const second = path.join(root, 'bbb');
    fs.mkdirSync(first, { recursive: true });
    fs.mkdirSync(second, { recursive: true });
    fs.writeFileSync(path.join(first, 'SKILL.md'), '---\nname: Shared\n---\nfirst');
    fs.writeFileSync(path.join(second, 'SKILL.md'), '---\nname: Shared\n---\nsecond');

    const skills = scanPlatformSkillsDir(root);
    assert.equal(skills.length, 1);
    assert.equal(skills[0].sourceDir, path.resolve(first));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('scanBundledSkillsDir reads repo bundled benchmark as builtin commander skill', () => {
  const skills = scanBundledSkillsDir(resolveBundledSkillsDir());
  const benchmark = skills.find((s) => s.id === 'harness-model-benchmark');
  assert.ok(benchmark, 'repo bundled benchmark skill should be scanned');
  assert.equal(benchmark.origin, 'builtin');
  assert.equal(benchmark.readOnly, true);
  assert.equal(benchmark.enabled, true);
  assert.equal(benchmark.scope, 'commander');
  assert.match(benchmark.content, /控制变量/);
});

test('scanBundledSkillsDir discovers file-inspector as a readable builtin skill', () => {
  const skills = scanBundledSkillsDir(resolveBundledSkillsDir());
  const fileInspector = skills.find((s) => s.id === 'file-inspector');
  assert.ok(fileInspector, 'repo bundled file-inspector skill should be scanned');
  assert.equal(fileInspector.origin, 'builtin');
  assert.equal(fileInspector.readOnly, true);
  assert.equal(fileInspector.enabled, true);
  assert.equal(fileInspector.scope, 'all');
  assert.match(fileInspector.description, /\.dwg/);
  // op-52-s18 rewrote the description to say "PDF" without the leading dot.
  assert.match(fileInspector.description, /\.?pdf/i);
  assert.match(fileInspector.content, /渐进切片/);
  assert.match(fileInspector.content, /inspect-dwg\.mjs/);
});

test('scanAllSkills prioritizes builtin > platform > agents > claude and ignores builtin prefs', () => {
  const root = makeSkillsRoot();
  try {
    const bundled = path.join(root, 'bundled');
    const platform = path.join(root, 'platform');
    const agents = path.join(root, 'agents');
    const claude = path.join(root, 'claude');
    for (const dir of [bundled, platform, agents, claude]) fs.mkdirSync(dir, { recursive: true });

    // Same id in all four sources.
    const bundledDir = writeSkillFolder(bundled, 'shared', '# Builtin\nbuiltin version', 'builtin desc');
    fs.writeFileSync(
      path.join(bundledDir, 'SKILL.md'),
      '---\nname: shared\ndescription: builtin desc\nscope: commander\n---\n# Builtin\nbuiltin version',
    );
    writeSkillFolder(platform, 'shared', '# Platform\nplatform version');
    writeSkillFolder(agents, 'shared', '# Agents\nagents version');
    writeSkillFolder(claude, 'shared', '# Claude\nclaude version');

    // Each source has a unique skill; agents/claude also collide with each other.
    writeSkillFolder(bundled, 'builtin-only', '# Builtin\nbuiltin only');
    writeSkillFolder(platform, 'platform-only', '# Platform\nplatform only');
    writeSkillFolder(agents, 'agents-only', '# Agents\nagents only');
    writeSkillFolder(claude, 'claude-only', '# Claude\nclaude only');
    writeSkillFolder(agents, 'host-only', '# Agents\nagents host version');
    writeSkillFolder(claude, 'host-only', '# Claude\nclaude host version');

    const prefs: Record<string, SkillPref> = {
      shared: { enabled: false, scope: 'operator' },
      'builtin-only': { enabled: false, scope: 'operator' },
    };
    const scanned = scanAllSkills(platform, prefs, {
      bundledSkillsDir: bundled,
      enabledExternal: { agents: true, claude: true },
      externalDirs: { agents, claude },
    });
    const byId = new Map(scanned.map((s) => [s.id, s]));

    const shared = byId.get('shared')!;
    assert.equal(shared.origin, 'builtin');
    assert.equal(shared.readOnly, true);
    assert.equal(shared.enabled, true);
    assert.equal(shared.scope, 'commander');
    assert.match(shared.content, /builtin version/);

    const builtinOnly = byId.get('builtin-only')!;
    assert.equal(builtinOnly.origin, 'builtin');
    assert.equal(builtinOnly.enabled, true);
    assert.equal(builtinOnly.scope, 'all');

    assert.equal(byId.get('platform-only')!.origin, 'platform');
    assert.equal(byId.get('agents-only')!.origin, 'agents');
    assert.equal(byId.get('claude-only')!.origin, 'claude');
    // Same id in agents + claude only: agents wins.
    assert.equal(byId.get('host-only')!.origin, 'agents');
    assert.match(byId.get('host-only')!.content, /agents host version/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('db.setSkillsDir makes listSkills live-scan the folder (defaults enabled/all)', () => {
  const root = makeSkillsRoot();
  const db = new SuperAgentDb(':memory:');
  try {
    writeSkillFolder(root, 'alpha', '# Alpha\nAlpha body', 'first');
    writeSkillFolder(root, 'beta', '# Beta\nBeta body', 'second');
    assert.equal(db.getSkillsDir(), null);

    db.setSkillsDir(root);
    assert.equal(db.getSkillsDir(), path.resolve(root));

    const skills = db.listSkills();
    assert.deepEqual(
      skills.map((s) => s.id),
      ['alpha', 'beta'],
    );
    for (const skill of skills) {
      assert.equal(skill.enabled, true);
      assert.equal(skill.scope, 'all');
      assert.deepEqual(skill.projectIds, []);
      assert.deepEqual(skill.files, ['references/doc.md']);
    }
    assert.equal(db.getSkill('alpha')!.description, 'first');
    assert.equal(db.getSkill('missing'), null);
    // Both are active for every role since scope defaults to 'all'.
    assert.deepEqual(
      db.listActiveSkillsForSession('proj-x', 'commander').map((s) => s.id),
      ['alpha', 'beta'],
    );
    assert.deepEqual(
      db.listActiveSkillsForSession('proj-x', 'operator').map((s) => s.id),
      ['alpha', 'beta'],
    );
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('editing SKILL.md on disk is visible without any rescan', () => {
  const root = makeSkillsRoot();
  const db = new SuperAgentDb(':memory:');
  try {
    const dir = writeSkillFolder(root, 'alpha', '# Alpha\nOriginal body');
    db.setSkillsDir(root);
    assert.match(db.getSkill('alpha')!.content, /Original body/);

    fs.writeFileSync(
      path.join(dir, 'SKILL.md'),
      '---\nname: alpha\ndescription: updated\n---\n# Alpha\nRewritten body',
    );

    const skill = db.getSkill('alpha')!;
    assert.match(skill.content, /Rewritten body/);
    assert.equal(skill.description, 'updated');

    const read = readSkillSafeFile(skill);
    assert.equal(read.ok, true);
    if (read.ok) {
      assert.match(read.text, /Rewritten body/);
      assert.doesNotMatch(read.text, /Original body/);
    }

    // Deleting SKILL.md removes the skill from the live listing entirely.
    fs.rmSync(path.join(dir, 'SKILL.md'));
    assert.deepEqual(db.listSkills(), []);
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('db.updateSkillPref persists enabled/scope and filters active skills', () => {
  const root = makeSkillsRoot();
  const db = new SuperAgentDb(':memory:');
  try {
    writeSkillFolder(root, 'alpha', '# Alpha\nAlpha body');
    writeSkillFolder(root, 'beta', '# Beta\nBeta body');
    db.setSkillsDir(root);

    const updated = db.updateSkillPref('alpha', { enabled: false, scope: 'commander' })!;
    assert.equal(updated.id, 'alpha');
    assert.equal(updated.enabled, false);
    assert.equal(updated.scope, 'commander');

    // Prefs survive a fresh scan (still keyed by the same disk folder).
    const rescanned = db.listSkills();
    const alpha = rescanned.find((s) => s.id === 'alpha')!;
    assert.equal(alpha.enabled, false);
    assert.equal(alpha.scope, 'commander');
    assert.match(alpha.content, /Alpha body/);

    assert.deepEqual(db.listActiveSkillsForSession('proj-x', 'commander').map((s) => s.id), ['beta']);
    assert.deepEqual(db.listActiveSkillsForSession('proj-x', 'operator').map((s) => s.id), ['beta']);

    // Re-enabling restores it, and updateSkill on prefs-only fields agrees.
    db.updateSkill('alpha', { enabled: true, scope: 'operator' });
    assert.deepEqual(db.listActiveSkillsForSession('proj-x', 'operator').map((s) => s.id), ['alpha', 'beta']);
    assert.deepEqual(db.listActiveSkillsForSession('proj-x', 'commander').map((s) => s.id), ['beta']);

    // updateSkill on unknown id is null in directory mode.
    assert.equal(db.updateSkill('nope', { enabled: false }), null);
    assert.equal(db.updateSkillPref('nope', { enabled: false }), null);
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('deleting a skill folder makes it disappear from listSkills', () => {
  const root = makeSkillsRoot();
  const db = new SuperAgentDb(':memory:');
  try {
    writeSkillFolder(root, 'alpha', '# Alpha\nAlpha body');
    const beta = writeSkillFolder(root, 'beta', '# Beta\nBeta body');
    db.setSkillsDir(root);
    assert.deepEqual(
      db.listSkills().map((s) => s.id),
      ['alpha', 'beta'],
    );

    fs.rmSync(beta, { recursive: true, force: true });
    assert.deepEqual(
      db.listSkills().map((s) => s.id),
      ['alpha'],
    );
    assert.equal(db.getSkill('beta'), null);
    assert.deepEqual(db.listActiveSkillsForSession('proj-x', 'operator').map((s) => s.id), ['alpha']);

    // deleteSkill removes the on-disk folder for directory-backed skills.
    assert.equal(db.deleteSkill('alpha'), true);
    assert.equal(fs.existsSync(path.join(root, 'alpha')), false);
    assert.deepEqual(db.listSkills(), []);
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('scanPlatformSkillsDir follows symlinked skill folders (skipped if unsupported)', () => {
  const root = makeSkillsRoot();
  const external = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-skills-ext-'));
  try {
    const target = writeSkillFolder(external, 'linked', '# Linked\nLinked body');
    const link = path.join(root, 'linked');
    try {
      fs.symlinkSync(target, link, 'dir');
    } catch {
      return; // Windows without developer mode / privileges.
    }

    const skills = scanPlatformSkillsDir(root);
    assert.deepEqual(
      skills.map((s) => s.id),
      ['linked'],
    );
    assert.match(skills[0].content, /Linked body/);

    // deleteSkill only drops the link, never the external folder.
    const db = new SuperAgentDb(':memory:');
    try {
      db.setSkillsDir(root);
      assert.equal(db.deleteSkill('linked'), true);
      assert.equal(fs.existsSync(link), false);
      assert.equal(fs.existsSync(target), true);
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(external, { recursive: true, force: true });
  }
});

test('hand-written skills in directory mode are materialized on disk and editable', () => {
  const root = makeSkillsRoot();
  const db = new SuperAgentDb(':memory:');
  try {
    db.setSkillsDir(root);
    // Mirrors POST /api/skills: an id that has no folder yet.
    const created = db.upsertSkill({
      id: 'handwritten',
      name: 'Handwritten',
      description: 'typed in the UI',
      content: '# Handwritten\nOriginal body',
      scope: 'all',
    });
    assert.equal(created.id, 'handwritten');
    assert.equal(fs.existsSync(path.join(root, 'handwritten', 'SKILL.md')), true);
    assert.deepEqual(
      db.listSkills().map((s) => s.id),
      ['handwritten'],
    );
    assert.match(db.getSkill('handwritten')!.content, /Original body/);

    // Mirrors PATCH /api/skills/:id with new content: the disk file is rewritten.
    db.updateSkill('handwritten', { content: '# Handwritten\nEdited body' });
    const raw = fs.readFileSync(path.join(root, 'handwritten', 'SKILL.md'), 'utf8');
    assert.match(raw, /Edited body/);
    assert.match(db.getSkill('handwritten')!.content, /Edited body/);

    // Non-slug ids never escape the skills root (path traversal guard).
    assert.equal(db.upsertSkill({ id: '../escape', name: 'x', description: '', content: 'x' }).id, '../escape');
    assert.equal(fs.existsSync(path.join(root, '..', 'escape')), false);
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('scanAllSkills with resolveBundledSkillsDir includes the repo builtin skills everywhere', () => {
  const root = makeSkillsRoot();
  const db = new SuperAgentDb(':memory:');
  try {
    const bundledDir = resolveBundledSkillsDir();
    writeSkillFolder(root, 'alpha', '# Alpha\nAlpha body');

    const scanned = scanAllSkills(root, {}, { bundledSkillsDir: bundledDir });
    const benchmark = scanned.find((s) => s.id === 'harness-model-benchmark');
    assert.ok(benchmark, 'repo bundled benchmark skill should be scanned via scanAllSkills');
    assert.equal(benchmark.origin, 'builtin');
    assert.equal(benchmark.enabled, true);
    assert.equal(benchmark.readOnly, true);
    assert.equal(benchmark.scope, 'commander');

    const fileInspector = scanned.find((s) => s.id === 'file-inspector');
    assert.ok(fileInspector, 'repo bundled file-inspector skill should be scanned via scanAllSkills');
    assert.equal(fileInspector.origin, 'builtin');
    assert.equal(fileInspector.enabled, true);
    assert.equal(fileInspector.readOnly, true);
    assert.equal(fileInspector.scope, 'all');

    const goalPlanning = scanned.find((s) => s.id === 'goal-planning');
    assert.ok(goalPlanning, 'repo bundled goal-planning skill should be scanned via scanAllSkills');
    assert.equal(goalPlanning.origin, 'builtin');
    assert.equal(goalPlanning.enabled, true);
    assert.equal(goalPlanning.readOnly, true);
    assert.equal(goalPlanning.scope, 'all');
    assert.match(goalPlanning.description, /goal_draft/);

    db.setSkillsDir(root);
    db.setBundledSkillsDir(bundledDir);
    assert.equal(db.getBundledSkillsDir(), path.resolve(bundledDir));
    assert.deepEqual(
      db.listSkills().map((s) => s.id),
      ['alpha', 'file-inspector', 'goal-planning', 'harness-model-benchmark'],
    );
    // Commander injection sees every builtin; Operator injection excludes commander-scoped skills.
    assert.deepEqual(
      db.listActiveSkillsForSession('proj-x', 'commander').map((s) => s.id),
      ['alpha', 'file-inspector', 'goal-planning', 'harness-model-benchmark'],
    );
    assert.deepEqual(
      db.listActiveSkillsForSession('proj-x', 'operator').map((s) => s.id),
      ['alpha', 'file-inspector', 'goal-planning'],
    );
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('builtin skills reject PATCH/DELETE mutations with 403 and ignore DB prefs', () => {
  const root = makeSkillsRoot();
  const db = new SuperAgentDb(':memory:');
  try {
    db.setSkillsDir(root);
    db.setBundledSkillsDir(resolveBundledSkillsDir());
    writeSkillFolder(root, 'alpha', '# Alpha\nAlpha body');

    const builtin = db.getSkill('harness-model-benchmark');
    assert.ok(builtin);
    const fileInspector = db.getSkill('file-inspector');
    assert.ok(fileInspector);
    assert.equal(fileInspector.origin, 'builtin');
    assert.match(fileInspector.content, /inspect-office\.mjs/);

    // Pure guard shared by PATCH /api/skills/:id and DELETE /api/skills/:id.
    assert.deepEqual(builtinSkillMutationRejection(builtin), {
      status: 403,
      error: '平台内置技能随版本自动更新，不支持修改、停用或删除',
    });
    assert.deepEqual(builtinSkillMutationRejection(fileInspector), {
      status: 403,
      error: '平台内置技能随版本自动更新，不支持修改、停用或删除',
    });
    assert.equal(builtinSkillMutationRejection(db.getSkill('alpha')), null);
    assert.equal(builtinSkillMutationRejection(null), null);

    // Creating/importing a builtin id is rejected with 409 instead of silently shadowed.
    assert.equal(builtinSkillImportRejection(builtin, builtin.id)?.status, 409);
    assert.equal(builtinSkillImportRejection(fileInspector, fileInspector.id)?.status, 409);
    assert.equal(builtinSkillImportRejection(null, 'fresh'), null);

    // Low-level DB defense: prefs/edits/deletes never touch builtin records or files.
    const afterPref = db.updateSkillPref(builtin.id, { enabled: false, scope: 'operator' })!;
    assert.equal(afterPref.enabled, true);
    assert.equal(afterPref.scope, 'commander');
    assert.equal(db.updateSkill(builtin.id, { content: '# tampered' }), null);
    assert.equal(db.deleteSkill(builtin.id), false);
    assert.equal(fs.existsSync(path.join(builtin.sourceDir!, 'SKILL.md')), true);

    // file-inspector follows the same immutable contract across every write path.
    const afterFileInspectorPref = db.updateSkillPref(fileInspector.id, { enabled: false, scope: 'operator' })!;
    assert.equal(afterFileInspectorPref.enabled, true);
    assert.equal(afterFileInspectorPref.scope, 'all');
    const afterFileInspectorUpsert = db.upsertSkill({
      id: fileInspector.id,
      name: 'Tampered',
      description: 'tampered',
      content: '# tampered',
    });
    assert.equal(afterFileInspectorUpsert.origin, 'builtin');
    assert.match(afterFileInspectorUpsert.content, /inspect-dwg\.mjs/);
    assert.equal(fs.existsSync(path.join(root, fileInspector.id)), false);
    assert.equal(db.updateSkill(fileInspector.id, { content: '# tampered' }), null);
    assert.equal(db.deleteSkill(fileInspector.id), false);
    assert.equal(fs.existsSync(path.join(fileInspector.sourceDir!, 'SKILL.md')), true);

    assert.deepEqual(db.getSkillPrefs(), {});
    assert.equal(db.getSkill(builtin.id)!.enabled, true);
    assert.equal(db.getSkill(builtin.id)!.scope, 'commander');
    assert.equal(db.getSkill(fileInspector.id)!.enabled, true);
    assert.equal(db.getSkill(fileInspector.id)!.scope, 'all');
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
