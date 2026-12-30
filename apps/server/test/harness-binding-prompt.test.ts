import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { NodeMetrics, NodeSpecs, Project } from '@super-agent/protocol';
import { SuperAgentDb } from '../src/db.ts';
import { harnessBindingNodeError } from '../src/orchestrator.ts';
import {
  COMMANDER_BASE_PROMPT,
  GLOBAL_CHAT_BASE_PROMPT,
  OPERATOR_BASE_PROMPT,
  composeCommanderSystemAppend,
  composeGlobalChatSystemAppend,
  composeOperatorSystemAppend,
} from '../src/prompts.ts';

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

test('commander prompt keeps role red lines, risk escalation, and main-branch protection', () => {
  assert.match(COMMANDER_BASE_PROMPT, /项目 Commander（首席架构师与总调度）/);
  assert.match(COMMANDER_BASE_PROMPT, /只把昂贵的上下文花在需求对齐、架构决策、拆单调度、验收与合入上/);
  assert.match(COMMANDER_BASE_PROMPT, /写代码、改文件、跑命令、操作浏览器、跨文件翻源码与大范围摸底，全部交给对应节点的 Operator/);
  assert.match(COMMANDER_BASE_PROMPT, /先直言风险和替代方案/);
  assert.match(COMMANDER_BASE_PROMPT, /经确认再派单/);
  assert.match(COMMANDER_BASE_PROMPT, /主分支受保护时，先切\/建 `sa\/` 目标分支再合并/);
});

test('commander prompt anchors parallel/serial analysis, capacity spreading, and dispatch tools', () => {
  const anchors = [
    '能并就并',
    '判断是否需要串行只看两件事',
    '会不会改同一份文件、后面是否必须等前面定好接口或结论',
    '同轮并排派出',
    '`list_nodes_and_capabilities`',
    '`pinnedOperators`',
    '按实时健康度与余量跨节点、多引擎摊平',
    '`send_to_operator`',
    '`dispatch_operator`',
    '`inspect_operator`',
    '`merge_operator_branch`',
    '`docs/ui-guidelines.md`',
  ];

  for (const anchor of anchors) {
    assert.ok(COMMANDER_BASE_PROMPT.includes(anchor), `missing commander contract: ${anchor}`);
  }
});

test('commander prompt keeps research, status, decision, and file-return contracts', () => {
  const anchors = [
    '长调研先落临时报告、收尾清理',
    '`---`',
    '**已完成**',
    '**在途状态**',
    '**待决策**',
    '`A/B/C`',
    '`[推荐]`',
    '`[[send-file:/绝对路径/文件名]]`',
  ];

  for (const anchor of anchors) {
    assert.ok(COMMANDER_BASE_PROMPT.includes(anchor), `missing reporting contract: ${anchor}`);
  }
});

test('global assistant prompt keeps confirmation, callback, file-return, and tool boundaries', () => {
  const anchors = [
    '「鹈鹕助理」（Pelican Assistant）',
    '私人总管',
    '`userConfirmed: true`',
    '明确同意',
    '`dispatch_to_project_commander`',
    '`list_projects_metadata`',
    '`inspect_project_commander`',
    '[系统事件 · 来自项目「…」Commander 的进展回执]',
    '`list_nodes_and_capabilities`',
    '`dispatch_operator`',
    '`send_to_operator`',
    '`inspect_operator`',
    '`stop_operator`',
    '`[[send-file:/绝对路径/文件名]]`',
  ];

  for (const anchor of anchors) {
    assert.ok(GLOBAL_CHAT_BASE_PROMPT.includes(anchor), `missing Pelican contract: ${anchor}`);
  }
});

test('compose helpers preserve their public signatures and append assembly behavior', () => {
  const project: Project = {
    id: 'project-1',
    name: 'Demo Project',
    repoPath: '/workspace/demo',
    defaultBranch: 'dev',
    commanderHarnessId: 'claude-code',
    commanderModelId: 'sonnet',
    autoMerge: true,
    memorySnapshot: '保留既有约束',
    protectMainBranch: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    pinned: false,
    runningCount: 0,
    waitingApprovalCount: 0,
  };

  const commander = composeCommanderSystemAppend({
    project,
    customAppend: '  只做最小改动  ',
  });
  assert.ok(commander.startsWith(COMMANDER_BASE_PROMPT));
  assert.ok(commander.includes('- 项目名称：Demo Project'));
  assert.ok(commander.includes('- 仓库路径：/workspace/demo'));
  assert.ok(commander.includes('- 默认分支：dev'));
  assert.ok(commander.includes('- 自动合并：开启'));
  assert.ok(commander.includes('## 项目近期记忆快照\n保留既有约束'));
  assert.ok(commander.includes('## 用户自定义追加指令\n只做最小改动'));
  assert.ok(commander.endsWith('## 项目近期记忆快照\n保留既有约束'));
  assert.ok(
    !composeCommanderSystemAppend({ project, customAppend: '   ' }).includes('## 用户自定义追加指令'),
  );

  const global = composeGlobalChatSystemAppend({
    workspaceDir: '/workspace/pelican',
    customAppend: '  回复更简短  ',
  });
  assert.ok(global.startsWith(GLOBAL_CHAT_BASE_PROMPT));
  assert.ok(global.includes('内部文件读写参考目录：/workspace/pelican'));
  assert.ok(global.endsWith('## 鹈鹕助理个性与偏好指令\n回复更简短'));

  const operator = composeOperatorSystemAppend({
    branch: 'sa/task-1',
    customAppend: '  改动保持聚焦  ',
  });
  assert.ok(operator.startsWith(OPERATOR_BASE_PROMPT));
  assert.ok(operator.includes('当前执行分支：sa/task-1'));
  assert.ok(operator.endsWith('## 用户自定义追加指令\n改动保持聚焦'));
});
