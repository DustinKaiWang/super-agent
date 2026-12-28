import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { SuperAgentDb } from '../db.js';
import { Orchestrator } from '../orchestrator.js';
import { PromptComposer, createMemoryPromptTemplateStorage } from '../prompt-composer.js';
import { GoalFileStore } from './goal-files.js';
import { initGoalSchema } from './goal-schema.js';
import { GoalService } from './goal-service.js';
import { GoalStore } from './goal-store.js';

function setupStore() {
  const db = new SuperAgentDb(':memory:');
  const project = db.createProject({
    name: 'Goal Phase Criteria',
    repoPath: fs.mkdtempSync(path.join(os.tmpdir(), 'sa-goal-phase-repo-')),
    defaultBranch: 'main',
  });
  const store = new GoalStore(db.getRawDb());
  return { db, project, store };
}

/* ==================== 1. schema migration ==================== */

test('initGoalSchema migrates legacy goal_criteria table to add phase_id idempotently', () => {
  const rawDb = new DatabaseSync(':memory:');
  rawDb.exec(`
    CREATE TABLE goal_criteria (
      id TEXT PRIMARY KEY,
      goal_id TEXT NOT NULL,
      seq INTEGER NOT NULL DEFAULT 0,
      title TEXT NOT NULL,
      kind TEXT NOT NULL,
      command TEXT,
      required INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'pending',
      evidence_path TEXT,
      last_output_excerpt TEXT,
      verified_at TEXT
    );
  `);
  const before = rawDb.prepare('PRAGMA table_info(goal_criteria)').all() as Array<{ name: string }>;
  assert.ok(!before.some((col) => col.name === 'phase_id'));

  initGoalSchema(rawDb);
  initGoalSchema(rawDb);

  const after = rawDb.prepare('PRAGMA table_info(goal_criteria)').all() as Array<{ name: string }>;
  assert.ok(after.some((col) => col.name === 'phase_id'));
  rawDb.close();
});

/* ==================== 2. createGoal / replaceUserCriteria phase binding ==================== */

test('createGoal binds criteria via phaseId, 1-based phaseSeq, null, and out-of-range fallback', () => {
  const { project, store } = setupStore();
  const goal = store.createGoal(
    project.id,
    {
      title: '阶段绑定验收',
      objective: '验证 criteria 阶段解析',
      phases: [
        { id: 'p1', title: '阶段一', objective: '', gateType: 'auto' },
        { id: 'p2', title: '阶段二', objective: '', gateType: 'auto' },
        { id: 'p3', title: '阶段三', objective: '', gateType: 'auto' },
      ],
      criteria: [
        { title: '显式 phaseId', kind: 'manual', phaseId: 'p3', required: true },
        { title: 'phaseSeq=1', kind: 'manual', phaseSeq: 1, required: true },
        { title: 'phaseSeq=2', kind: 'manual', phaseSeq: 2, required: true },
        { title: '无阶段', kind: 'manual', required: true },
        { title: '越界 phaseSeq', kind: 'manual', phaseSeq: 99, required: true },
      ],
    },
    { integrationBranch: 'goal/phase-binding', baseBranch: 'main' },
  );

  const detail = store.getGoalDetail(goal.id)!;
  const byTitle = new Map(detail.criteria.map((c) => [c.title, c.phaseId]));
  assert.equal(byTitle.get('显式 phaseId'), 'p3');
  assert.equal(byTitle.get('phaseSeq=1'), 'p1');
  assert.equal(byTitle.get('phaseSeq=2'), 'p2');
  assert.equal(byTitle.get('无阶段'), null);
  assert.equal(byTitle.get('越界 phaseSeq'), null);

  const replaced = store.replaceUserCriteria(goal.id, [
    { title: '替换显式', kind: 'manual', phaseId: 'p2', required: true },
    { title: '替换 seq=1', kind: 'command', command: 'echo ok', phaseSeq: 1, required: true },
    { title: '替换总体', kind: 'manual', required: true },
    { title: '替换越界', kind: 'manual', phaseSeq: 5, required: true },
  ]);
  assert.equal(replaced.find((c) => c.title === '替换显式')?.phaseId, 'p2');
  assert.equal(replaced.find((c) => c.title === '替换 seq=1')?.phaseId, 'p1');
  assert.equal(replaced.find((c) => c.title === '替换总体')?.phaseId, null);
  assert.equal(replaced.find((c) => c.title === '替换越界')?.phaseId, null);

  const afterReplace = store.getGoalDetail(goal.id)!;
  assert.equal(
    afterReplace.criteria.find((c) => c.title === '替换 seq=1')?.phaseId,
    'p1',
  );
});

/* ==================== 3. GoalFileStore ledger grouping ==================== */

test('GoalFileStore ledger groups criteria by phase and overall', () => {
  const { project, store } = setupStore();
  const files = new GoalFileStore(fs.mkdtempSync(path.join(os.tmpdir(), 'sa-goal-files-')));
  const goal = store.createGoal(
    project.id,
    {
      title: 'Ledger 分组',
      objective: '验证 ledger.md 分组输出',
      phases: [
        { id: 'p1', title: '搭建', objective: '', gateType: 'auto' },
        { id: 'p2', title: '收口', objective: '', gateType: 'auto' },
      ],
      criteria: [
        { title: '阶段一构建', kind: 'command', command: 'pnpm build', phaseSeq: 1, required: true },
        { title: '阶段二测试', kind: 'command', command: 'pnpm test', phaseSeq: 2, required: true },
        { title: '整体人工确认', kind: 'manual', required: true },
      ],
    },
    { integrationBranch: 'goal/ledger-group', baseBranch: 'main' },
  );
  const detail = store.getGoalDetail(goal.id)!;
  const ledgerPath = files.syncLedgerMarkdown(detail, store.listGoalEvents(goal.id));
  const markdown = fs.readFileSync(ledgerPath, 'utf8');

  assert.match(markdown, /### P1\. 搭建 验收标准/);
  assert.match(markdown, /### P2\. 收口 验收标准/);
  assert.match(markdown, /### 总体验收标准/);
  const p1Idx = markdown.indexOf('### P1. 搭建 验收标准');
  const p2Idx = markdown.indexOf('### P2. 收口 验收标准');
  const overallIdx = markdown.indexOf('### 总体验收标准');
  assert.ok(p1Idx < p2Idx && p2Idx < overallIdx);
  assert.ok(markdown.slice(p1Idx, p2Idx).includes('阶段一构建'));
  assert.ok(markdown.slice(p2Idx, overallIdx).includes('阶段二测试'));
  assert.ok(markdown.slice(overallIdx).includes('整体人工确认'));
});

/* ==================== 4. GoalService.draftGoalBlueprint ==================== */

test('draftGoalBlueprint preserves structured Commander fields and phaseSeq', async () => {
  const db = new SuperAgentDb(':memory:');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-goal-draft-'));
  const repoPath = path.join(root, 'repo');
  fs.mkdirSync(repoPath, { recursive: true });
  fs.writeFileSync(path.join(repoPath, 'package.json'), JSON.stringify({ scripts: { build: 'tsc' } }));
  const project = db.createProject({ name: 'Draft', repoPath, defaultBranch: 'main' });
  const goalStore = new GoalStore(db.getRawDb());
  const goalFiles = new GoalFileStore(path.join(root, 'goals'));
  const composer = new PromptComposer(createMemoryPromptTemplateStorage());
  const orchestrator = new Orchestrator({
    db,
    harnessesRoot: path.join(root, 'harnesses'),
    uploadsDir: path.join(root, 'uploads'),
    worktreesRoot: path.join(root, 'worktrees'),
    apiBaseUrl: 'http://127.0.0.1:1',
    broadcast: () => {},
    promptComposer: composer,
    goalStore,
  });
  const service = new GoalService({
    db,
    goalStore,
    goalFiles,
    promptComposer: composer,
    orchestrator,
    worktreesRoot: path.join(root, 'worktrees'),
    broadcast: () => {},
  });

  const draft = await service.draftGoalBlueprint(project.id, {
    prompt: '推进一下',
    title: '结构化草稿',
    objective: '验证结构化字段保留',
    nonGoals: ['不改 UI'],
    phases: [
      { title: '调研', objective: '梳理现状', gateType: 'auto' },
      { title: '实现', objective: '完成改动', gateType: 'auto' },
    ],
    criteria: [
      { title: '构建', kind: 'command', command: 'pnpm build', phaseSeq: 1, required: true },
      { title: '验收', kind: 'manual', phaseSeq: 2, required: true },
    ],
  });
  assert.equal(draft.title, '结构化草稿');
  assert.equal(draft.objective, '验证结构化字段保留');
  assert.deepEqual(draft.nonGoals, ['不改 UI']);
  assert.equal(draft.phases.length, 2);
  assert.equal(draft.criteria.length, 2);
  assert.equal(draft.criteria[0].phaseSeq, 1);
  assert.equal(draft.criteria[1].phaseSeq, 2);

  const fallback = await service.draftGoalBlueprint(project.id, { prompt: '给项目加一个健康检查端点' });
  assert.match(fallback.title, /健康检查/);
  assert.ok(fallback.phases.length >= 3);
  assert.ok(fallback.criteria.some((c) => c.command?.includes('build')));
  assert.ok(fallback.criteria.some((c) => c.kind === 'manual'));
});
