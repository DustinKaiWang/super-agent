import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ensureBuiltinSkills, BUILTIN_SKILL_BENCHMARK_ID, BUILTIN_SKILLS_SEED_KEY } from '../src/builtin-skills.ts';
import { scanPlatformSkillsDir } from '../src/skills-service.ts';
import { SuperAgentDb } from '../src/db.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
}

test('ensureBuiltinSkills seeds benchmark SKILL.md and parses via scanPlatformSkillsDir', () => {
  const tmp = makeTempDir('builtin-skills-seed');
  try {
    const skillsDir = path.join(tmp, 'skills');
    const db = new SuperAgentDb(':memory:');

    const { seeded } = ensureBuiltinSkills(skillsDir, db);
    assert.deepEqual(seeded, [BUILTIN_SKILL_BENCHMARK_ID]);

    const skillFile = path.join(skillsDir, BUILTIN_SKILL_BENCHMARK_ID, 'SKILL.md');
    assert.equal(fs.existsSync(skillFile), true);
    const raw = fs.readFileSync(skillFile, 'utf8');
    // UTF-8 without BOM, standard frontmatter delimiters.
    assert.equal(raw.startsWith('---\n'), true);
    assert.equal(raw.includes('\uFEFF'), false);

    const skills = scanPlatformSkillsDir(skillsDir, db.getSkillPrefs());
    // The scanner derives ids from the frontmatter name slug, which the
    // seed keeps identical to the folder name / builtin id.
    const skill = skills.find((s) => s.name === 'harness-model-benchmark');
    assert.ok(skill, 'seeded skill should be scannable');
    assert.equal(skill.id, BUILTIN_SKILL_BENCHMARK_ID);
    assert.equal(
      skill.description,
      '当用户要求评测或对比多个模型、Harness 引擎的效果与 Token 消耗时按此 SOP 执行，并在验收后用 routing_policy 工具沉淀结论',
    );
    assert.equal(skill.content.includes('控制变量'), true);
    assert.equal(skill.content.includes('CostEq'), true);
    // Initial pref comes from the seeder, not the scanner defaults.
    assert.equal(skill.enabled, true);
    assert.equal(skill.scope, 'commander');

    // Marker recorded and idempotent: second call is a no-op.
    const marker = JSON.parse(db.getSetting(BUILTIN_SKILLS_SEED_KEY));
    assert.deepEqual(marker, [BUILTIN_SKILL_BENCHMARK_ID]);
    const second = ensureBuiltinSkills(skillsDir, db);
    assert.deepEqual(second.seeded, []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ensureBuiltinSkills never overwrites user edits on subsequent runs', () => {
  const tmp = makeTempDir('builtin-skills-edit');
  try {
    const skillsDir = path.join(tmp, 'skills');
    const db = new SuperAgentDb(':memory:');
    ensureBuiltinSkills(skillsDir, db);

    const skillFile = path.join(skillsDir, BUILTIN_SKILL_BENCHMARK_ID, 'SKILL.md');
    fs.writeFileSync(
      skillFile,
      fs.readFileSync(skillFile, 'utf8').replace('# 模型与 Harness 对照评测 SOP', '# 我的定制评测 SOP\n\n用户自己的补充说明。'),
      'utf8',
    );

    const { seeded } = ensureBuiltinSkills(skillsDir, db);
    assert.deepEqual(seeded, []);
    const raw = fs.readFileSync(skillFile, 'utf8');
    assert.equal(raw.includes('# 我的定制评测 SOP'), true);
    assert.equal(raw.includes('用户自己的补充说明。'), true);
    assert.equal(raw.includes('name: "harness-model-benchmark"'), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ensureBuiltinSkills does not resurrect a deleted seeded skill', () => {
  const tmp = makeTempDir('builtin-skills-delete');
  try {
    const skillsDir = path.join(tmp, 'skills');
    const db = new SuperAgentDb(':memory:');
    ensureBuiltinSkills(skillsDir, db);

    fs.rmSync(path.join(skillsDir, BUILTIN_SKILL_BENCHMARK_ID), { recursive: true, force: true });

    const { seeded } = ensureBuiltinSkills(skillsDir, db);
    assert.deepEqual(seeded, []);
    assert.equal(
      fs.existsSync(path.join(skillsDir, BUILTIN_SKILL_BENCHMARK_ID)),
      false,
      'deleted skill must not be re-created once seeded',
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ensureBuiltinSkills leaves pre-existing same-name custom skill untouched', () => {
  const tmp = makeTempDir('builtin-skills-collision');
  try {
    const skillsDir = path.join(tmp, 'skills');
    const db = new SuperAgentDb(':memory:');
    const customDir = path.join(skillsDir, BUILTIN_SKILL_BENCHMARK_ID);
    fs.mkdirSync(customDir, { recursive: true });
    const customBody = '---\nname: "我的评测"\ndescription: "用户自建"\n---\n\n自定义正文。\n';
    fs.writeFileSync(path.join(customDir, 'SKILL.md'), customBody, 'utf8');

    const { seeded } = ensureBuiltinSkills(skillsDir, db);
    // Pre-existing folder: nothing actually written, so `seeded` is empty
    // even though the marker records the id to prevent later overwrites.
    assert.deepEqual(seeded, []);

    // User's file and pref stay untouched; only the seeded marker is recorded.
    assert.equal(fs.readFileSync(path.join(customDir, 'SKILL.md'), 'utf8'), customBody);
    assert.equal(db.getSkillPrefs()[BUILTIN_SKILL_BENCHMARK_ID], undefined);
    assert.deepEqual(JSON.parse(db.getSetting(BUILTIN_SKILLS_SEED_KEY)), [
      BUILTIN_SKILL_BENCHMARK_ID,
    ]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
