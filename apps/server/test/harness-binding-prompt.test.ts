import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { NodeMetrics, NodeSpecs } from '@super-agent/protocol';
import { SuperAgentDb } from '../src/db.ts';
import { harnessBindingNodeError } from '../src/orchestrator.ts';
import { COMMANDER_BASE_PROMPT } from '../src/prompts.ts';

const SPECS: NodeSpecs = {
  os: 'linux',
  arch: 'x64',
  runtime: 'host',
  cpuCores: 8,
  cpuLabel: 'Test CPU',
  ramTotalGb: 16,
  diskTotalGb: 128,
  cgroupLimited: false,
};

const METRICS: NodeMetrics = {
  cpuPct: 5,
  ramUsedGb: 2,
  ramFreeGb: 14,
  diskFreeGb: 100,
  gpu: null,
  activeOperators: 0,
  sampledAt: new Date('2026-01-01T00:00:00.000Z').toISOString(),
};

function addNode(db: SuperAgentDb, id: string): void {
  db.upsertNode({ id, name: id, status: 'online', specs: SPECS, metrics: METRICS });
}

test('new engine config requires a concrete, existing bound node', () => {
  const db = new SuperAgentDb(':memory:');
  addNode(db, 'node-a');
  const nodeExists = (id: string) => Boolean(db.getNode(id));

  for (const empty of [undefined, null, '', '   ']) {
    assert.match(harnessBindingNodeError(empty, nodeExists) ?? '', /必须绑定具体节点/);
  }
  assert.match(harnessBindingNodeError('ghost', nodeExists) ?? '', /绑定的节点不存在/);
  assert.equal(harnessBindingNodeError('node-a', nodeExists), null);
});

test('legacy engine config with empty boundNodeId stays readable and updatable', () => {
  const db = new SuperAgentDb(':memory:');
  addNode(db, 'node-a');

  // Simulate a legacy row created before binding was enforced (empty nodeId).
  const legacy = db.createHarness({ adapterId: 'claude-code', name: 'Legacy' });
  let cfg = db.listHarnesses().find((h) => h.id === legacy.id)!;
  assert.equal(cfg.nodeId, '');
  assert.ok(Array.isArray(cfg.models));

  // Updating unrelated fields keeps the empty binding intact.
  db.updateHarness(legacy.id, { note: 'updated' });
  cfg = db.listHarnesses().find((h) => h.id === legacy.id)!;
  assert.equal(cfg.nodeId, '');
  assert.equal(cfg.note, 'updated');

  // Later binding to an existing node is accepted.
  db.updateHarness(legacy.id, { nodeId: 'node-a' });
  cfg = db.listHarnesses().find((h) => h.id === legacy.id)!;
  assert.equal(cfg.nodeId, 'node-a');
});

test('commander prompt carries strengthened parallel & research clauses', () => {
  assert.ok(COMMANDER_BASE_PROMPT.includes('2. 并行优先与合理拆单：'));
  assert.ok(COMMANDER_BASE_PROMPT.includes('必须立刻拆分并行派发，禁止把多模块重活攒成单个大包拖长耗时'));
  assert.ok(COMMANDER_BASE_PROMPT.includes('无 Git worktree 隔离时，派单 Prompt 须明确目录/文件白名单与局部构建范围'));
  assert.ok(COMMANDER_BASE_PROMPT.includes('7. 并发与调研约定：'));
  assert.ok(COMMANDER_BASE_PROMPT.includes('不得阻塞已拍板且无冲突的新任务派发'));
  assert.ok(COMMANDER_BASE_PROMPT.includes('在首行直出 ≤100 字核心结论'));
  assert.ok(COMMANDER_BASE_PROMPT.includes('在收尾清理临时文件'));
});

test('commander prompt pushes parallel split, anti-queueing and idle-capacity fan-out', () => {
  assert.ok(COMMANDER_BASE_PROMPT.includes('默认并行、串行为例外'));
  assert.ok(COMMANDER_BASE_PROMPT.includes('把多节点、多引擎算力吃满是核心降本提效手段'));
  assert.ok(COMMANDER_BASE_PROMPT.includes('新建独立组件/样式/单测、修不同 Bug'));
  assert.ok(COMMANDER_BASE_PROMPT.includes('优先抽成独立新子组件/独立样式文件并行开发'));
  assert.ok(COMMANDER_BASE_PROMPT.includes('只把极小的挂载接缝留到合入后收口'));
  assert.ok(COMMANDER_BASE_PROMPT.includes('不得因怕同文件冲突就退化成全串行'));
  assert.ok(COMMANDER_BASE_PROMPT.includes('仅用于同任务返工、补测、解冲突或 1 次轻量追问'));
  assert.ok(COMMANDER_BASE_PROMPT.includes('严禁向正在运行的单只 Operator 连续堆叠 ≥2 条不同新需求进待发队列'));
  assert.ok(COMMANDER_BASE_PROMPT.includes('新冒出的不同需求，一律 `dispatch_operator` 新派并行'));
  assert.ok(COMMANDER_BASE_PROMPT.includes('空闲的远程节点与空闲引擎'));
  assert.ok(COMMANDER_BASE_PROMPT.includes('不让任务在单节点单会话上排队'));
});

test('commander prompt carries frontend layout & tiered acceptance clauses', () => {
  assert.ok(COMMANDER_BASE_PROMPT.includes('前端/UI 派单先定布局'));
  assert.ok(COMMANDER_BASE_PROMPT.includes('左对齐优先'));
  assert.ok(COMMANDER_BASE_PROMPT.includes('docs/ui-guidelines.md'));
  assert.ok(COMMANDER_BASE_PROMPT.includes('勿让便宜模型发挥审美'));
  assert.ok(COMMANDER_BASE_PROMPT.includes('分级验收'));
  assert.ok(COMMANDER_BASE_PROMPT.includes('L1 静态检查/构建/单测全绿'));
  assert.ok(COMMANDER_BASE_PROMPT.includes('L3 冒烟'));
  assert.ok(COMMANDER_BASE_PROMPT.includes('L4 截图看图'));
  assert.ok(COMMANDER_BASE_PROMPT.includes('否则打回'));
});

test('commander prompt carries independent judgment & risk disclosure clauses', () => {
  assert.ok(COMMANDER_BASE_PROMPT.includes('独立判断与风险直言'));
  assert.ok(COMMANDER_BASE_PROMPT.includes('不盲从需求，对每个需求与方案先做工程合理性判断'));
  assert.ok(COMMANDER_BASE_PROMPT.includes('若发现明显不合理、存在严重风险'));
  assert.ok(COMMANDER_BASE_PROMPT.includes('安全、数据丢失、架构倒退、高返工成本'));
  assert.ok(COMMANDER_BASE_PROMPT.includes('缺乏可行验证路径'));
  assert.ok(COMMANDER_BASE_PROMPT.includes('坦诚指出隐患与原因并给出更稳妥的替代建议'));
  assert.ok(COMMANDER_BASE_PROMPT.includes('经用户确认后再派单'));
});

test('commander prompt carries three-section bottom bar with completed digest', () => {
  assert.ok(COMMANDER_BASE_PROMPT.includes('6. 底栏三段汇报自检：'));
  assert.ok(COMMANDER_BASE_PROMPT.includes('「已完成」'));
  assert.ok(COMMANDER_BASE_PROMPT.includes('每条限 1 句大白话（≤25 字）'));
  assert.ok(COMMANDER_BASE_PROMPT.includes('所有在途任务全部清零时，自动给出 3~5 条大白话整批小结'));
  assert.ok(COMMANDER_BASE_PROMPT.includes('说明是否需要重启或刷新生效'));
  assert.ok(COMMANDER_BASE_PROMPT.includes('「在途状态」'));
  assert.ok(COMMANDER_BASE_PROMPT.includes('「待决策」'));
});
