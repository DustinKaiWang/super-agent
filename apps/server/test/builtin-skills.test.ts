import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  BUILTIN_SKILL_BENCHMARK_ID,
  cleanupLegacySeededBuiltinSkills,
  ensureBuiltinSkills,
  resolveBundledSkillsDir,
} from '../src/builtin-skills.ts';
import { parseSkillMarkdown, scanBundledSkillsDir } from '../src/skills-service.ts';
import { SuperAgentDb } from '../src/db.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
}

function readBundledBenchmarkMarkdown(): string {
  const bundledDir = resolveBundledSkillsDir();
  return fs.readFileSync(path.join(bundledDir, BUILTIN_SKILL_BENCHMARK_ID, 'SKILL.md'), 'utf8');
}

function makeLegacyBenchmarkMarkdown(): string {
  // Legacy seeded copies had identical content minus the new `scope` key.
  return readBundledBenchmarkMarkdown().replace(/^scope: commander\r?\n/m, '');
}

test('resolveBundledSkillsDir resolves the repo bundled skills and override/env take precedence', () => {
  const bundledDir = resolveBundledSkillsDir();
  const skillFile = path.join(bundledDir, BUILTIN_SKILL_BENCHMARK_ID, 'SKILL.md');
  assert.equal(fs.existsSync(skillFile), true);

  const raw = fs.readFileSync(skillFile, 'utf8');
  assert.equal(raw.includes('\uFEFF'), false);
  const normalized = raw.replace(/\r\n/g, '\n');
  assert.equal(normalized.startsWith('---\n'), true);
  assert.equal(normalized.includes('\r'), false);
  const parsed = parseSkillMarkdown(raw);
  assert.equal(parsed.name, BUILTIN_SKILL_BENCHMARK_ID);
  assert.equal(
    parsed.description,
    '当用户要求评测或对比多个模型、Harness 引擎的效果与 Token 消耗时按此 SOP 执行，并在验收后用 routing_policy 工具沉淀结论',
  );
  assert.equal(parsed.scope, 'commander');
  assert.match(parsed.body, /# 模型与 Harness 对照评测 SOP/);
  assert.match(parsed.body, /## 5\. 收尾与沉淀/);

  const tmp = makeTempDir('builtin-skills-resolve');
  const envDir = path.join(tmp, 'env-bundled');
  const overrideDir = path.join(tmp, 'override-bundled');
  const previous = process.env.SUPER_AGENT_BUNDLED_SKILLS_DIR;
  try {
    fs.mkdirSync(envDir, { recursive: true });
    fs.mkdirSync(overrideDir, { recursive: true });
    process.env.SUPER_AGENT_BUNDLED_SKILLS_DIR = envDir;
    assert.equal(resolveBundledSkillsDir(), path.resolve(envDir));
    assert.equal(resolveBundledSkillsDir(overrideDir), path.resolve(overrideDir));
  } finally {
    if (previous === undefined) delete process.env.SUPER_AGENT_BUNDLED_SKILLS_DIR;
    else process.env.SUPER_AGENT_BUNDLED_SKILLS_DIR = previous;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('scanBundledSkillsDir marks bundled skills builtin, read-only, enabled and scoped', () => {
  const skills = scanBundledSkillsDir(resolveBundledSkillsDir());
  const skill = skills.find((s) => s.id === BUILTIN_SKILL_BENCHMARK_ID);
  assert.ok(skill, 'bundled benchmark skill should be scannable');
  assert.equal(skill.origin, 'builtin');
  assert.equal(skill.readOnly, true);
  assert.equal(skill.enabled, true);
  assert.equal(skill.scope, 'commander');
  assert.equal(skill.name, BUILTIN_SKILL_BENCHMARK_ID);
  assert.match(skill.content, /控制变量/);
  assert.match(skill.content, /CostEq/);
});

test('scanBundledSkillsDir discovers file-inspector with scripts and read-only builtin metadata', () => {
  const bundledDir = resolveBundledSkillsDir();
  const skillDir = path.join(bundledDir, 'file-inspector');
  const skillFile = path.join(skillDir, 'SKILL.md');
  assert.equal(fs.existsSync(skillFile), true);
  assert.equal(fs.existsSync(path.join(skillDir, 'scripts', 'sdk.mjs')), true);

  const raw = fs.readFileSync(skillFile, 'utf8');
  assert.equal(raw.includes('\uFEFF'), false);
  const normalized = raw.replace(/\r\n/g, '\n');
  assert.equal(normalized.startsWith('---\n'), true);
  assert.equal(normalized.includes('\r'), false);
  const parsed = parseSkillMarkdown(raw);
  assert.equal(parsed.name, 'file-inspector');
  assert.equal(parsed.scope, 'all');
  assert.match(parsed.description ?? '', /\.dwg/);
  assert.match(parsed.description ?? '', /\.dxf/);
  // op-52-s18 rewrote the description to say "PDF" without the leading dot.
  assert.match(parsed.description ?? '', /\.?pdf/i);
  assert.match(parsed.description ?? '', /\.docx/);
  assert.match(parsed.description ?? '', /\.xlsx/);
  assert.match(parsed.description ?? '', /\.pptx/);
  assert.match(parsed.body, /SUPER_AGENT_BUNDLED_SKILLS_DIR/);
  assert.match(parsed.body, /inspect-office\.mjs/);
  assert.match(parsed.body, /inspect-pdf\.mjs/);
  assert.match(parsed.body, /inspect-dwg\.mjs/);
  assert.match(parsed.body, /sdk\.mjs/);

  const skills = scanBundledSkillsDir(bundledDir);
  assert.deepEqual(
    skills.map((s) => s.id),
    ['file-inspector', BUILTIN_SKILL_BENCHMARK_ID],
  );
  const fileInspector = skills.find((s) => s.id === 'file-inspector');
  assert.ok(fileInspector, 'bundled file-inspector skill should be scannable');
  assert.equal(fileInspector.origin, 'builtin');
  assert.equal(fileInspector.readOnly, true);
  assert.equal(fileInspector.enabled, true);
  assert.equal(fileInspector.scope, 'all');
  assert.equal(fileInspector.name, 'file-inspector');
  assert.equal(fileInspector.sourceDir, path.resolve(skillDir));
  assert.ok(fileInspector.files.includes('scripts/inspect-office.mjs'));
  assert.ok(fileInspector.files.includes('scripts/inspect-pdf.mjs'));
  assert.ok(fileInspector.files.includes('scripts/inspect-dwg.mjs'));
  assert.ok(fileInspector.files.includes('scripts/sdk.mjs'));
});

test('cleanupLegacySeededBuiltinSkills removes unmodified legacy copies and skips missing dirs', () => {
  const tmp = makeTempDir('builtin-skills-cleanup');
  try {
    const skillsDir = path.join(tmp, 'skills');
    fs.mkdirSync(skillsDir, { recursive: true });

    // Missing legacy directory is a silent no-op.
    assert.deepEqual(cleanupLegacySeededBuiltinSkills(skillsDir), {
      removed: [],
      preserved: [],
    });

    const legacyDir = path.join(skillsDir, BUILTIN_SKILL_BENCHMARK_ID);
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(
      path.join(legacyDir, 'SKILL.md'),
      `${makeLegacyBenchmarkMarkdown().replace(/\n/g, '\r\n')}\r\n\r\n`,
      'utf8',
    );

    const result = cleanupLegacySeededBuiltinSkills(skillsDir);
    assert.deepEqual(result, {
      removed: [BUILTIN_SKILL_BENCHMARK_ID],
      preserved: [],
    });
    assert.equal(fs.existsSync(legacyDir), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('cleanupLegacySeededBuiltinSkills preserves user-modified copies', () => {
  const tmp = makeTempDir('builtin-skills-cleanup-edit');
  try {
    const skillsDir = path.join(tmp, 'skills');
    const legacyDir = path.join(skillsDir, BUILTIN_SKILL_BENCHMARK_ID);
    fs.mkdirSync(legacyDir, { recursive: true });
    const modified = `${makeLegacyBenchmarkMarkdown()}\n## 用户补充\n\n保留这段自定义说明。\n`;
    fs.writeFileSync(path.join(legacyDir, 'SKILL.md'), modified, 'utf8');

    const result = cleanupLegacySeededBuiltinSkills(skillsDir);
    assert.deepEqual(result, {
      removed: [],
      preserved: [BUILTIN_SKILL_BENCHMARK_ID],
    });
    assert.equal(fs.existsSync(path.join(legacyDir, 'SKILL.md')), true);
    assert.equal(fs.readFileSync(path.join(legacyDir, 'SKILL.md'), 'utf8'), modified);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ensureBuiltinSkills compatibility shim cleans legacy copies without writing seed files', () => {
  const tmp = makeTempDir('builtin-skills-shim');
  const db = new SuperAgentDb(':memory:');
  try {
    const skillsDir = path.join(tmp, 'skills');
    const legacyDir = path.join(skillsDir, BUILTIN_SKILL_BENCHMARK_ID);
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, 'SKILL.md'), makeLegacyBenchmarkMarkdown(), 'utf8');

    assert.deepEqual(ensureBuiltinSkills(skillsDir, db), { seeded: [] });
    assert.equal(fs.existsSync(legacyDir), false);

    assert.deepEqual(ensureBuiltinSkills(skillsDir, db), { seeded: [] });
    assert.equal(fs.existsSync(path.join(skillsDir, BUILTIN_SKILL_BENCHMARK_ID)), false);
  } finally {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
