import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import {
  BUILTIN_SKILL_BENCHMARK_ID,
  LEGACY_BENCHMARK_SKILL_MARKDOWN,
  cleanupLegacySeededBuiltinSkills,
  ensureBuiltinSkills,
  resolveBundledSkillsDir,
} from '../src/builtin-skills.ts';
import { parseSkillMarkdown, scanBundledSkillsDir } from '../src/skills-service.ts';
import { SuperAgentDb } from '../src/db.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
}

function makeLegacyBenchmarkMarkdown(): string {
  // Legacy seeded copies are the frozen historical snapshot kept in
  // `src/builtin-skills.ts`; never derive them from the current bundled SKILL.md.
  return LEGACY_BENCHMARK_SKILL_MARKDOWN;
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


test('resolveBundledSkillsDir resolves the repo bundled skills and override/env take precedence', () => {
  const bundledDir = resolveBundledSkillsDir();
  const skillFile = path.join(bundledDir, BUILTIN_SKILL_BENCHMARK_ID, 'SKILL.md');
  assert.equal(fs.existsSync(skillFile), true);

  const raw = fs.readFileSync(skillFile, 'utf8');
  assert.equal(raw.includes('\uFEFF'), false);
  const normalized = raw.replace(/\r\n/g, '\n');
  assert.equal(normalized.startsWith('---\n'), true);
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
  assert.equal(fs.existsSync(path.join(skillDir, 'scripts', 'render-cad.mjs')), true);
  assert.equal(fs.existsSync(path.join(skillDir, 'scripts', 'render-cad.py')), true);
  assert.equal(fs.existsSync(path.join(skillDir, 'scripts', 'render-pdf.mjs')), true);
  assert.equal(fs.existsSync(path.join(skillDir, 'scripts', 'render-pdf.py')), true);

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
  assert.match(parsed.description ?? '', /先出图看图再精算/);

  // 空间/视觉优先文件视觉闭环：先出图看图 → 锁定边界 → 精算 → 高亮核验图，以及盲猜止损红线。
  for (const anchor of [
    '空间/视觉优先文件',
    '禁止在没看图的情况下靠 `(x, y)` 坐标或文本脚本盲摸边界',
    '先出图看图 → 锁定边界 → 精算 → 高亮核验图',
    '止损红线：处理图纸/空间版面时，若连跑 3–5 条探索脚本仍未锁定真实边界',
    '先渲染带坐标网格与标记的高清 PNG 看图',
    '### 3.1 先看图、再精算（视觉闭环 SOP）',
    'Step 1 · 1 个脚本先出图',
    '坐标网格 + 关键标记',
    'Step 2 · 具备视觉能力的角色看图定边界',
    'Step 3 · 1 个脚本精算 + 高亮叠图核验',
    '高亮色叠绘在原图上输出核验 PNG',
  ]) {
    assert.ok(parsed.body.includes(anchor), `file-inspector body missing anchor: ${anchor}`);
  }

  // 图文混排 PDF 双轨读取：页级画像分流纯文页/含图页，含图页高清渲染 + 文本数值校对。
  for (const anchor of [
    '### 2.1 图文混排 PDF 双轨读取策略',
    '`scannedLikely` 只反映前几页是否几乎无文本',
    '页级图文画像',
    '{ page, textChars, imageCount, vectorDrawings }',
    '纯文页走文本轨',
    '含图/复杂版面页双轨并读',
    '150–200 DPI 高清 PNG',
    '数值校对',
    '页码留痕',
    'P.14 图 3-2',
  ]) {
    assert.ok(parsed.body.includes(anchor), `file-inspector body missing PDF dual-track anchor: ${anchor}`);
  }

  // Wave 2：预置 render-cad / render-pdf 渲染脚本接入 SKILL.md 与 sdk.mjs 导出说明。
  for (const anchor of [
    'node "$SCRIPTS/render-pdf.mjs" profile ./manual.pdf --pages 1-50 --query 指标',
    'node "$SCRIPTS/render-pdf.mjs" render ./manual.pdf --pages 2,14 --out-dir ./pdf-pages --dpi 180',
    'node "$SCRIPTS/render-cad.mjs" ./plan.dwg --out ./overview.png --queries "CH-MT-04" --dpi 200',
    '--highlight ./regions.json',
    '`renderCad`',
    '`profilePdf`',
    '`renderPdf`',
    '块嵌套递归展开',
    '`bulge` 弧段',
    '`HATCH`',
    '世界坐标网格与 X/Y 刻度',
  ]) {
    assert.ok(parsed.body.includes(anchor), `file-inspector body missing render script anchor: ${anchor}`);
  }

  const skills = scanBundledSkillsDir(bundledDir);
  assert.deepEqual(
    skills.map((s) => s.id),
    ['file-inspector', 'goal-planning', BUILTIN_SKILL_BENCHMARK_ID],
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
  assert.ok(fileInspector.files.includes('scripts/render-cad.mjs'));
  assert.ok(fileInspector.files.includes('scripts/render-cad.py'));
  assert.ok(fileInspector.files.includes('scripts/render-pdf.mjs'));
  assert.ok(fileInspector.files.includes('scripts/render-pdf.py'));
});

test('scanBundledSkillsDir discovers goal-planning with valid frontmatter and hard constraints', () => {
  const bundledDir = resolveBundledSkillsDir();
  const skillFile = path.join(bundledDir, 'goal-planning', 'SKILL.md');
  assert.equal(fs.existsSync(skillFile), true);

  const raw = fs.readFileSync(skillFile, 'utf8');
  assert.equal(raw.includes('\uFEFF'), false);
  const normalized = raw.replace(/\r\n/g, '\n');
  assert.equal(normalized.startsWith('---\n'), true);
  assert.equal(normalized.includes('\r'), false);

  const parsed = parseSkillMarkdown(raw);
  assert.equal(parsed.name, 'goal-planning');
  assert.equal(parsed.scope, 'all');
  const description = parsed.description ?? '';
  assert.match(description, /制定方案/);
  assert.match(description, /长程任务/);
  assert.match(description, /goal_draft/);
  assert.match(description, /图文验收/);
  assert.match(description, /原型图派单/);

  // 五条硬规范：统一出口 / 原件标注 / 派单带原件 / 找茬三问 / 图文报告附地址。
  for (const anchor of [
    'goal_draft',
    '未经用户明确同意不得擅自调用 `goal_draft`',
    'referenceArtifacts',
    'nonGoals',
    '保留用户原话',
    '派发 Operator 时',
    '找茬三问',
    '漏项',
    '加戏项',
    '交互/数据失败项',
    '双图同帧对照',
    '图文验收报告',
    '报告地址',
  ]) {
    assert.ok(parsed.body.includes(anchor), `goal-planning body missing anchor: ${anchor}`);
  }

  // 双层验收同步：每阶段过程验证 + 可运行代码终局隔离真实环境部署启动端到端实测。
  for (const anchor of [
    '覆盖每阶段过程验证：构建 + 相关单测 + 阶段行为',
    '隔离真实环境部署启动 + 端到端主路径实测',
    '过程轻验（不省略）',
    '终局真环境实测',
    '在隔离真实环境部署并真实启动服务/应用/CLI',
    '单测/编译全绿不等于交付',
    // 复盘红线：Goal 适用与禁区边界 + 冷眼盲审与次级 Tab 覆盖。
    '适用与禁区边界',
    '强主观的演示建模、图谱呈现、无定稿原型新协议交互',
    '冷眼盲审',
    '覆盖次级 Tab/弹窗而非仅截首屏',
    '反常识领域文案、中文页裸露英文 code、图谱糊成蜘蛛网',
    '非阻塞观察项',
  ]) {
    assert.ok(parsed.body.includes(anchor), `goal-planning body missing anchor: ${anchor}`);
  }

  const skill = scanBundledSkillsDir(bundledDir).find((s) => s.id === 'goal-planning');
  assert.ok(skill, 'bundled goal-planning skill should be scannable');
  assert.equal(skill.origin, 'builtin');
  assert.equal(skill.readOnly, true);
  assert.equal(skill.enabled, true);
  assert.equal(skill.scope, 'all');
  assert.equal(skill.sourceDir, path.resolve(path.join(bundledDir, 'goal-planning')));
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
