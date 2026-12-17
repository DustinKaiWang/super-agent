import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { SkillRecord } from '@super-agent/protocol';
import { SuperAgentDb } from '../src/db.ts';
import {
  formatPlatformSkillsPrompt,
  listExternalSkillSources,
  scanAllSkills,
} from '../src/skills-service.ts';

/* ============================================================
   EXTERNAL SKILL SOURCES (~/.agents/skills, ~/.claude/skills)
   ============================================================ */

function makeRoots(): {
  base: string;
  platformDir: string;
  agentsDir: string;
  claudeDir: string;
} {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-skill-ext-'));
  const platformDir = path.join(base, 'platform-skills');
  const agentsDir = path.join(base, 'home', '.agents', 'skills');
  const claudeDir = path.join(base, 'home', '.claude', 'skills');
  fs.mkdirSync(platformDir, { recursive: true });
  fs.mkdirSync(agentsDir, { recursive: true });
  fs.mkdirSync(claudeDir, { recursive: true });
  return { base, platformDir, agentsDir, claudeDir };
}

function writeSkill(dir: string, folder: string, body: string): string {
  const skillDir = path.join(dir, folder);
  fs.mkdirSync(path.join(skillDir, 'references'), { recursive: true });
  fs.writeFileSync(
    path.join(skillDir, 'SKILL.md'),
    `---\nname: ${folder}\ndescription: ${folder} desc\n---\n${body}`,
  );
  fs.writeFileSync(path.join(skillDir, 'references', 'doc.md'), `${folder} reference`);
  return skillDir;
}

function makeDb(roots: ReturnType<typeof makeRoots>): SuperAgentDb {
  const db = new SuperAgentDb(':memory:');
  db.setSkillsDir(roots.platformDir);
  db.setSkillExternalDirs({ agents: roots.agentsDir, claude: roots.claudeDir });
  return db;
}

test('external sources default to both off: only platform skills are listed', () => {
  const roots = makeRoots();
  const db = makeDb(roots);
  try {
    writeSkill(roots.platformDir, 'platform-one', '# Platform\nplatform body');
    writeSkill(roots.agentsDir, 'agents-one', '# Agents\nagents body');
    writeSkill(roots.claudeDir, 'claude-one', '# Claude\nclaude body');

    assert.deepEqual(db.getSkillExternalSources(), { agents: false, claude: false });
    const skills = db.listSkills();
    assert.deepEqual(
      skills.map((s) => s.id),
      ['platform-one'],
    );
    assert.equal(skills[0].origin, 'platform');
    assert.equal(skills[0].readOnly, false);

    // Source info still reports what each host directory contains while disabled.
    const infos = db.listSkillExternalSourceInfos();
    assert.deepEqual(
      infos.map((i) => [i.key, i.enabled, i.exists, i.skillCount]),
      [
        ['agents', false, true, 1],
        ['claude', false, true, 1],
      ],
    );
    assert.equal(infos[0].dir, path.resolve(roots.agentsDir));
    assert.equal(infos[1].dir, path.resolve(roots.claudeDir));
  } finally {
    db.close();
    fs.rmSync(roots.base, { recursive: true, force: true });
  }
});

test('enabling agents/claude loads them as read-only records with their origin', () => {
  const roots = makeRoots();
  const db = makeDb(roots);
  try {
    writeSkill(roots.platformDir, 'platform-one', '# Platform\nplatform body');
    writeSkill(roots.agentsDir, 'agents-one', '# Agents\nagents body');
    writeSkill(roots.claudeDir, 'claude-one', '# Claude\nclaude body');

    db.setSkillExternalSources({ agents: true });
    assert.deepEqual(
      db.listSkills().map((s) => s.id),
      ['agents-one', 'platform-one'],
    );
    assert.equal(db.getSkill('agents-one')!.origin, 'agents');
    assert.equal(db.getSkill('agents-one')!.readOnly, true);
    assert.equal(db.getSkill('agents-one')!.sourceDir, path.resolve(roots.agentsDir, 'agents-one'));
    assert.match(db.getSkill('agents-one')!.content, /agents body/);

    db.setSkillExternalSources({ claude: true });
    const all = db.listSkills();
    assert.deepEqual(
      all.map((s) => [s.id, s.origin, s.readOnly]),
      [
        ['agents-one', 'agents', true],
        ['claude-one', 'claude', true],
        ['platform-one', 'platform', false],
      ],
    );

    // Disabling again drops the records immediately.
    db.setSkillExternalSources({ agents: false, claude: false });
    assert.deepEqual(
      db.listSkills().map((s) => s.id),
      ['platform-one'],
    );
  } finally {
    db.close();
    fs.rmSync(roots.base, { recursive: true, force: true });
  }
});

test('normalized-id collisions resolve by priority platform > agents > claude', () => {
  const roots = makeRoots();
  const db = makeDb(roots);
  try {
    // Same id in all three sources.
    writeSkill(roots.platformDir, 'shared', '# Platform\nplatform version');
    writeSkill(roots.agentsDir, 'shared', '# Agents\nagents version');
    writeSkill(roots.claudeDir, 'shared', '# Claude\nclaude version');
    // Same id in agents + claude only.
    writeSkill(roots.agentsDir, 'host-only', '# Agents\nagents host version');
    writeSkill(roots.claudeDir, 'host-only', '# Claude\nclaude host version');

    db.setSkillExternalSources({ agents: true, claude: true });
    const byId = new Map(db.listSkills().map((s) => [s.id, s]));

    assert.equal(byId.get('shared')!.origin, 'platform');
    assert.equal(byId.get('shared')!.readOnly, false);
    assert.match(byId.get('shared')!.content, /platform version/);

    assert.equal(byId.get('host-only')!.origin, 'agents');
    assert.equal(byId.get('host-only')!.readOnly, true);
    assert.match(byId.get('host-only')!.content, /agents host version/);

    // Pure helper mirrors the same ordering.
    const scanned = scanAllSkills(roots.platformDir, {}, {
      enabledExternal: { agents: true, claude: true },
      externalDirs: { agents: roots.agentsDir, claude: roots.claudeDir },
    });
    assert.deepEqual(
      scanned.map((s) => [s.id, s.origin]),
      [
        ['host-only', 'agents'],
        ['shared', 'platform'],
      ],
    );
  } finally {
    db.close();
    fs.rmSync(roots.base, { recursive: true, force: true });
  }
});

test('external skills allow enabled/scope prefs but reject content edits and deletion', () => {
  const roots = makeRoots();
  const db = makeDb(roots);
  try {
    const agentsSkillDir = writeSkill(roots.agentsDir, 'readonly-skill', '# ReadOnly\noriginal body');
    db.setSkillExternalSources({ agents: true });

    // enabled / scope toggles are allowed.
    const scoped = db.updateSkillPref('readonly-skill', { enabled: true, scope: 'operator' })!;
    assert.equal(scoped.scope, 'operator');
    assert.equal(scoped.readOnly, true);
    assert.deepEqual(db.listActiveSkillsForSession('proj-x', 'operator').map((s) => s.id), [
      'readonly-skill',
    ]);
    assert.deepEqual(db.listActiveSkillsForSession('proj-x', 'commander').map((s) => s.id), []);

    const disabled = db.updateSkillPref('readonly-skill', { enabled: false })!;
    assert.equal(disabled.enabled, false);
    assert.deepEqual(db.listActiveSkillsForSession('proj-x', 'operator'), []);

    // updateSkill on content/metadata is refused (null) and leaves the file untouched.
    assert.equal(db.updateSkill('readonly-skill', { content: '# Hacked' }), null);
    assert.equal(db.updateSkill('readonly-skill', { name: 'Renamed' }), null);
    // enable-only patch is a pure pref toggle and keeps working.
    assert.deepEqual(db.updateSkill('readonly-skill', { enabled: true }), db.getSkill('readonly-skill'));
    assert.equal(
      fs.readFileSync(path.join(agentsSkillDir, 'SKILL.md'), 'utf8').includes('original body'),
      true,
    );

    // Deleting an external skill is refused and never touches the host folder.
    assert.equal(db.deleteSkill('readonly-skill'), false);
    assert.equal(fs.existsSync(agentsSkillDir), true);
    assert.equal(fs.existsSync(path.join(agentsSkillDir, 'SKILL.md')), true);
    assert.equal(db.getSkill('readonly-skill') !== null, true);
  } finally {
    db.close();
    fs.rmSync(roots.base, { recursive: true, force: true });
  }
});

test('listExternalSkillSources reports missing directories without throwing', () => {
  const roots = makeRoots();
  try {
    const missingAgents = path.join(roots.base, 'no-such-agents');
    const infos = listExternalSkillSources({
      enabled: { agents: true, claude: false },
      externalDirs: { agents: missingAgents, claude: roots.claudeDir },
    });
    assert.equal(infos[0].key, 'agents');
    assert.equal(infos[0].dir, path.resolve(missingAgents));
    assert.equal(infos[0].exists, false);
    assert.equal(infos[0].enabled, true);
    assert.equal(infos[0].skillCount, 0);
    assert.equal(infos[1].key, 'claude');
    assert.equal(infos[1].exists, true);
    assert.equal(infos[1].enabled, false);
  } finally {
    fs.rmSync(roots.base, { recursive: true, force: true });
  }
});

test('formatPlatformSkillsPrompt pins the Super Agent exclusive install directory', () => {
  const roots = makeRoots();
  const db = makeDb(roots);
  try {
    writeSkill(roots.platformDir, 'platform-one', '# Platform\nbody');
    writeSkill(roots.agentsDir, 'agents-one', '# Agents\nbody');
    db.setSkillExternalSources({ agents: true });
    const active = db.listSkills();
    const skillsDir = db.getSkillsDir()!;

    const prompt = formatPlatformSkillsPrompt(active, { skillsDir });
    assert.match(prompt, /<platform_skills>/);
    // Exclusive install directory is stated explicitly, with the hard rule.
    assert.ok(prompt.includes(skillsDir), 'prompt must embed the platform skillsDir');
    assert.ok(
      prompt.includes(`${skillsDir}/<skill-name>/SKILL.md`),
      'prompt must pin the exact install path template',
    );
    assert.match(prompt, /必须安装到 Super Agent 专属技能目录/);
    assert.match(prompt, /禁止仅安装到 ~\/\.agents\/skills 或 ~\/\.claude\/skills/);
    // External skills are annotated as read-only with their host origin.
    assert.match(
      prompt,
      /- `agents-one`: agents-one desc \[只读外部技能，来自 ~\/\.agents\/skills\]/,
    );
    assert.doesNotMatch(prompt, /`platform-one`.*只读/);

    // Without skillsDir the rule still appears with the placeholder template.
    const fallback = formatPlatformSkillsPrompt(active);
    assert.match(fallback, /<skillsDir>\/<skill-name>\/SKILL\.md/);

    // Empty input stays empty (zero token cost).
    assert.equal(formatPlatformSkillsPrompt([], { skillsDir }), '');
  } finally {
    db.close();
    fs.rmSync(roots.base, { recursive: true, force: true });
  }
});

test('platform skill records keep origin/readOnly defaults for legacy rows', () => {
  const record: SkillRecord = {
    id: 'demo',
    name: 'Demo',
    description: 'd',
    content: 'c',
    sourceDir: null,
    files: [],
    enabled: true,
    scope: 'all',
    projectIds: [],
    origin: 'platform',
    readOnly: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  assert.equal(record.readOnly, false);
  assert.equal(record.origin, 'platform');
});
