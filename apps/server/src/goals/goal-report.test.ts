import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type { GoalDetail, GoalEvent } from '@super-agent/protocol';
import { GoalFileStore } from './goal-files.js';
import {
  renderGoalReportMarkdown,
  type GoalReportSessionItem,
} from './goal-report.js';

const cleanupDirs: string[] = [];

after(() => {
  for (const dir of cleanupDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeDetail(overrides: Partial<GoalDetail> = {}): GoalDetail {
  return {
    id: 'goal-42',
    projectId: 'project-1',
    title: '长程任务示例',
    status: 'ready_to_merge',
    objective: '完成图文报告生成器',
    nonGoals: ['不修改生产数据库'],
    assumptions: ['Node 22 可用'],
    planMd: '1. 实现\n2. 验证',
    baseBranch: 'main',
    integrationBranch: 'goal/report-generator',
    runnerSessionId: 'runner-1',
    runnerHarnessId: 'codex',
    runnerModelId: 'gpt-5',
    guardrails: {
      maxConcurrentOperators: 2,
      maxDispatches: 30,
      maxDurationMinutes: 240,
      consecutiveFailureLimit: 3,
      maxCostUsd: 10,
    },
    mergePolicy: 'verify_then_human_merge',
    references: [],
    baseline: {
      capturedAt: '2026-01-01T00:00:00.000Z',
      baseBranch: 'main',
      commitSha: 'abc123',
      checks: [
        {
          criterionId: 'c1',
          title: '构建基线',
          command: 'pnpm build',
          exitCode: 0,
          passed: true,
        },
      ],
    },
    activeElapsedMs: 0,
    activeStartedAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T01:02:03.000Z',
    completedAt: '2026-01-01T01:02:03.000Z',
    phases: [
      {
        id: 'p1',
        goalId: 'goal-42',
        seq: 0,
        title: '搭建 (核心) "报告"',
        objective: '完成基础模块\n包含多行目标',
        status: 'done',
        gateType: 'auto',
        summary: '核心模块已完成',
        startedAt: '2026-01-01T00:00:10.000Z',
        completedAt: '2026-01-01T00:30:00.000Z',
      },
      {
        id: 'p2',
        goalId: 'goal-42',
        seq: 1,
        title: '验证 <b>收口</b>',
        objective: '补齐验证',
        status: 'waiting_gate',
        gateType: 'manual',
        summary: '等待人工确认',
        startedAt: '2026-01-01T00:30:00.000Z',
      },
    ],
    todos: [
      {
        id: 't1',
        goalId: 'goal-42',
        phaseId: 'p1',
        seq: 0,
        title: '实现生成器',
        status: 'done',
        resultSummary: '已实现并自测',
        createdBy: 'runner',
        updatedAt: '2026-01-01T00:20:00.000Z',
      },
      {
        id: 't2',
        goalId: 'goal-42',
        phaseId: 'p2',
        seq: 1,
        title: '补充测试',
        status: 'in_progress',
        resultSummary: '进行中 | 50%',
        createdBy: 'runner',
        updatedAt: '2026-01-01T00:40:00.000Z',
      },
    ],
    criteria: [
      {
        id: 'c1',
        goalId: 'goal-42',
        phaseId: 'p1',
        seq: 0,
        title: '构建通过',
        kind: 'command',
        command: 'pnpm build',
        required: true,
        status: 'passed',
        referenceIds: [],
        evidenceArtifacts: [],
        evidencePath: 'evidence/build.log',
        lastOutputExcerpt: 'build ok\nline2',
        verifiedAt: '2026-01-01T00:25:00.000Z',
      },
      {
        id: 'c2',
        goalId: 'goal-42',
        phaseId: 'p2',
        seq: 1,
        title: '人工验收',
        kind: 'manual',
        required: false,
        status: 'pending',
        referenceIds: [],
        evidenceArtifacts: [],
      },
      {
        id: 'c3',
        goalId: 'goal-42',
        phaseId: null,
        seq: 2,
        title: '整体回归',
        kind: 'artifact',
        required: true,
        status: 'pending',
        referenceIds: [],
        evidenceArtifacts: [],
        evidencePath: 'evidence/regression.json',
        lastOutputExcerpt: 'A'.repeat(800),
      },
    ],
    usageSummary: {
      totalInputTokens: 1200,
      totalOutputTokens: 345,
      totalCacheReadTokens: 67,
      totalCostUsd: 0.42,
      dispatchCount: 4,
      runnerSessionCount: 1,
      operatorSessionCount: 2,
    },
    ...overrides,
  };
}

function makeEvent(
  seq: number,
  kind: GoalEvent['kind'],
  summary: string,
  actor = 'runner',
): GoalEvent {
  return {
    id: `event-${seq}`,
    goalId: 'goal-42',
    seq,
    kind,
    actor,
    summary,
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, seq)).toISOString(),
  };
}
test('renderGoalReportMarkdown renders a complete, traceable Markdown report', () => {
  const detail = makeDetail();
  const sessions: GoalReportSessionItem[] = [
    {
      id: 'runner-1',
      role: 'runner',
      title: '总控 Runner',
      status: 'done',
      nodeId: 'local',
      modelId: 'gpt-5',
      branch: 'goal/report-generator',
      inputTokens: 1200,
      outputTokens: 345,
      cacheReadTokens: 67,
      costUsd: 0.42,
      changedFiles: ['docs/a.md'],
      summary: '统筹执行',
    },
    {
      id: 'op-7',
      role: 'operator',
      title: '文档 Operator',
      status: 'done',
      nodeId: 'node-win',
      modelId: 'gpt-5-mini',
      branch: 'sa/op-7',
      inputTokens: 500,
      outputTokens: 100,
      cacheReadTokens: 0,
      costUsd: null,
      changedFiles: ['a.ts', 'b.ts', 'c.ts'],
      summary: '完成文档 | 测试',
    },
  ];
  const events: GoalEvent[] = [
    makeEvent(1, 'started', '启动目标'),
    makeEvent(2, 'phase_changed', '阶段切换 | 开始\n完成'),
    makeEvent(3, 'criterion_verified', '验收通过'),
    makeEvent(4, 'paused', '暂停等待'),
    makeEvent(5, 'resumed', '恢复执行'),
    makeEvent(6, 'merged', '合并完成'),
  ];

  const markdown = renderGoalReportMarkdown({
    detail,
    events,
    sessions,
    assets: ['assets/step1.png', 'assets/notes.log'],
    generatedAt: '2026-01-01T02:00:00.000Z',
  });

  assert.ok(markdown.startsWith('# 长程任务示例 — 长程执行报告\n'));
  assert.ok(markdown.includes('## 执行概览'));
  assert.ok(markdown.includes('| Goal ID | `goal-42` |'));
  assert.ok(markdown.includes('| 状态 | 待合并（ready_to_merge） |'));
  assert.ok(markdown.includes('| 基线分支 | `main` |'));
  assert.ok(markdown.includes('| 集成分支 | `goal/report-generator` |'));
  assert.ok(markdown.includes('| 创建时间 | 2026-01-01T00:00:00.000Z |'));
  assert.ok(markdown.includes('| 更新时间 | 2026-01-01T01:02:03.000Z |'));
  assert.ok(markdown.includes('| 总耗时 | 1 小时 2 分 |'));
  assert.ok(
    markdown.includes(
      '| Token 与分发汇总 | 输入 1200 tokens · 输出 345 tokens · 缓存命中 67 tokens · 总分发 4 次 · 总成本 $0.42 |',
    ),
  );
  assert.ok(markdown.includes('| 报告生成时间 | 2026-01-01T02:00:00.000Z |'));

  assert.ok(markdown.includes('## 任务目标与红线'));
  assert.ok(markdown.includes('完成图文报告生成器'));
  assert.ok(markdown.includes('- 不修改生产数据库'));
  assert.ok(markdown.includes('- Node 22 可用'));
  assert.ok(markdown.includes('1. 实现\n2. 验证'));

  const mermaidStart = markdown.indexOf('```mermaid');
  assert.ok(mermaidStart >= 0);
  const mermaidEnd = markdown.indexOf('```', mermaidStart + 3);
  assert.ok(mermaidEnd > mermaidStart);
  const mermaidBlock = markdown.slice(mermaidStart, mermaidEnd + 3);
  assert.ok(mermaidBlock.includes('flowchart LR'));
  assert.ok(mermaidBlock.includes('P1["P1. 搭建 (核心) \'报告\' · 已完成"]'));
  assert.ok(mermaidBlock.includes('P2["P2. 验证 收口 · 等待门禁"]'));
  assert.ok(mermaidBlock.includes('P1 --> P2'));
  assert.ok(!mermaidBlock.includes('<b>'));

  assert.ok(markdown.includes('## 基线 vs 当前验收对比'));
  assert.ok(markdown.includes('| 检查项 | 命令 | 基线结果/退出码 | 耗时 | 当前状态 | 当前验收时间 |'));
  assert.ok(markdown.includes('构建基线'));
  assert.ok(markdown.includes('`pnpm build`'));
  assert.ok(markdown.includes('通过（exit 0）'));
  assert.ok(markdown.includes('通过（passed）'));

  assert.ok(markdown.includes('## 分阶段执行与验收证据'));
  assert.ok(markdown.includes('### P1. 搭建 (核心) "报告"（done · 门禁: auto）'));
  assert.ok(markdown.includes('### P2. 验证 <b>收口</b>（waiting_gate · 门禁: manual）'));
  assert.ok(markdown.includes('完成基础模块\n包含多行目标'));
  assert.ok(markdown.includes('核心模块已完成'));
  assert.ok(markdown.includes('- 开始时间：2026-01-01T00:00:10.000Z'));
  assert.ok(markdown.includes('- 完成时间：2026-01-01T00:30:00.000Z'));
  assert.ok(markdown.includes('**T1. 实现生成器** · 状态：`done` · 执行摘要：已实现并自测'));
  assert.ok(markdown.includes('**T2. 补充测试** · 状态：`in_progress`'));
  assert.ok(
    markdown.includes(
      '| C1 | 构建通过 | `command` | 必选 | `passed` | `pnpm build` | `evidence/build.log` |',
    ),
  );
  assert.ok(
    markdown.includes(
      '| C2 | 人工验收 | `manual` | 可选 | `pending` | — | — |',
    ),
  );
  assert.ok(markdown.includes('```text\nbuild ok\nline2\n```'));
  assert.ok(markdown.includes('### 总体验收标准'));
  assert.ok(
    markdown.includes(
      '| C3 | 整体回归 | `artifact` | 必选 | `pending` | — | `evidence/regression.json` |',
    ),
  );
  const longBlockStart = markdown.indexOf('A'.repeat(50));
  const longBlockOpen = markdown.lastIndexOf('```text', longBlockStart);
  const longBlockClose = markdown.indexOf('\n```', longBlockStart);
  const longBlockContent = markdown.slice(longBlockOpen + '```text\n'.length, longBlockClose);
  assert.ok(longBlockContent.length <= 600);
  assert.ok(longBlockContent.includes('已截断，共 800 字符'));
  assert.ok(!markdown.includes('A'.repeat(601)));

  assert.ok(markdown.includes('## 截图与附件'));
  assert.ok(markdown.includes('![step1.png](assets/step1.png)'));
  assert.ok(markdown.includes('- `assets/notes.log`'));

  assert.ok(markdown.includes('## 会话与执行审计'));
  assert.ok(markdown.includes('| Runner | `runner-1` | 总控 Runner | `done` | local / gpt-5 |'));
  assert.ok(markdown.includes('1 个文件（docs/a.md）'));
  assert.ok(markdown.includes('输入 1200 / 输出 345 / 缓存命中 67 / $0.42'));
  assert.ok(markdown.includes('| Operator | `op-7` | 文档 Operator | `done` | node-win / gpt-5-mini |'));
  assert.ok(markdown.includes('3 个文件（a.ts, b.ts, c.ts）'));
  assert.ok(markdown.includes('完成文档 \\| 测试'));
  assert.ok(markdown.includes('输入 500 / 输出 100 / 缓存命中 0'));

  assert.ok(markdown.includes('## 过程事件时间线'));
  assert.ok(markdown.includes('`started` 启动'));
  assert.ok(markdown.includes('`phase_changed` 阶段切换'));
  assert.ok(markdown.includes('`criterion_verified` 验收'));
  assert.ok(markdown.includes('`paused` 停止'));
  assert.ok(markdown.includes('`resumed` 继续'));
  assert.ok(markdown.includes('`merged` 合并'));
  assert.ok(markdown.includes('阶段切换 \\| 开始 完成'));
});

test('renderGoalReportMarkdown degrades cleanly for empty phases, no baseline, no assets and long event lists', () => {
  const events = Array.from({ length: 60 }, (_, index) =>
    makeEvent(
      index + 1,
      index % 2 === 0 ? 'started' : 'criterion_verified',
      `E-${String(index + 1).padStart(3, '0')}-payload`,
    ),
  );
  const detail = makeDetail({
    status: 'running',
    phases: [],
    todos: [],
    criteria: [
      {
        id: 'c9',
        goalId: 'goal-42',
        phaseId: null,
        seq: 0,
        title: '最终验收',
        kind: 'manual',
        required: true,
        status: 'pending',
        referenceIds: [],
        evidenceArtifacts: [],
      },
    ],
    baseline: null,
    usageSummary: {
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalCacheReadTokens: 0,
      totalCostUsd: null,
      dispatchCount: 0,
      runnerSessionCount: 0,
      operatorSessionCount: 0,
    },
  });

  const markdown = renderGoalReportMarkdown({
    detail,
    events,
    generatedAt: '2026-01-01T00:00:00.000Z',
  });

  assert.ok(markdown.includes('## 阶段执行流程图'));
  assert.ok(markdown.includes('暂无阶段规划'));
  assert.equal(markdown.includes('```mermaid'), false);
  assert.ok(markdown.includes('无启动基线记录'));
  assert.ok(markdown.includes('### 总体验收标准'));
  assert.ok(markdown.includes('最终验收'));
  assert.equal(markdown.includes('## 截图与附件'), false);
  assert.equal(markdown.includes('## 会话与执行审计'), false);
  assert.ok(markdown.includes('输入 0 tokens'));
  assert.ok(markdown.includes('输出 0 tokens'));
  assert.ok(markdown.includes('缓存命中 0 tokens'));
  assert.ok(markdown.includes('总分发 0 次'));
  assert.equal(markdown.includes('NaN'), false);
  assert.equal(markdown.includes('undefined'), false);
  assert.ok(markdown.includes('E-001-payload'));
  assert.ok(markdown.includes('E-005-payload'));
  assert.ok(markdown.includes('E-021-payload'));
  assert.ok(markdown.includes('E-060-payload'));
  assert.equal(markdown.includes('E-006-payload'), false);
  assert.equal(markdown.includes('E-020-payload'), false);
  assert.ok(markdown.includes('省略 15 条事件'));

  const emptyBaselineDetail = makeDetail({
    baseline: {
      capturedAt: '2026-01-01T00:00:00.000Z',
      baseBranch: 'main',
      commitSha: 'abc123',
      checks: [],
    },
    phases: [],
    todos: [],
    criteria: [],
  });
  const emptyMarkdown = renderGoalReportMarkdown({ detail: emptyBaselineDetail, events: [] });
  assert.ok(emptyMarkdown.includes('无启动基线记录'));
  assert.ok(emptyMarkdown.includes('（暂无阶段）'));
  assert.ok(emptyMarkdown.includes('（暂无过程事件）'));
  assert.ok(emptyMarkdown.includes('### 任务目标'));
});
test('GoalFileStore writes and reads report markdown and assets with strict path safety', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-goal-report-files-'));
  cleanupDirs.push(root);
  const files = new GoalFileStore(root);
  const projectId = 'project-1';
  const goalId = 'goal-1';
  const expectedReportPath = path.join(root, projectId, goalId, 'reports', 'report.md');

  assert.equal(files.getReportMarkdownPath(projectId, goalId), expectedReportPath);
  assert.equal(files.readReportMarkdown(projectId, goalId), null);

  const writtenPath = files.writeReportMarkdown(projectId, goalId, '# Report\n\nBody');
  assert.equal(writtenPath, expectedReportPath);
  assert.equal(fs.readFileSync(writtenPath, 'utf8'), '# Report\n\nBody');
  const report = files.readReportMarkdown(projectId, goalId);
  assert.ok(report);
  assert.equal(report!.path, expectedReportPath);
  assert.equal(report!.markdown, '# Report\n\nBody');
  assert.ok(Number.isFinite(Date.parse(report!.updatedAt)));
  assert.equal(new Date(report!.updatedAt).toISOString(), report!.updatedAt);

  assert.deepEqual(files.listReportAssets(projectId, goalId), []);
  const traversalAsset = files.writeReportAsset(
    projectId,
    goalId,
    '../../evil.png',
    Buffer.from([1, 2, 3]),
  );
  assert.equal(traversalAsset, 'assets/evil.png');
  assert.ok(fs.existsSync(path.join(root, projectId, goalId, 'reports', 'assets', 'evil.png')));
  assert.equal(fs.existsSync(path.join(root, 'evil.png')), false);

  const assetFixtures: Array<{ filename: string; content: string; mimeType: string }> = [
    { filename: 'step1.png', content: 'png', mimeType: 'image/png' },
    { filename: 'photo.jpg', content: 'jpg', mimeType: 'image/jpeg' },
    { filename: 'photo2.jpeg', content: 'jpeg', mimeType: 'image/jpeg' },
    { filename: 'web.webp', content: 'webp', mimeType: 'image/webp' },
    { filename: 'anim.gif', content: 'gif', mimeType: 'image/gif' },
    { filename: 'vector.svg', content: '<svg/>', mimeType: 'image/svg+xml' },
    { filename: 'notes.txt', content: 'txt', mimeType: 'text/plain; charset=utf-8' },
    { filename: 'run.log', content: 'log', mimeType: 'text/plain; charset=utf-8' },
    { filename: 'data.json', content: '{}', mimeType: 'application/json' },
    { filename: 'summary.md', content: '# md', mimeType: 'text/markdown; charset=utf-8' },
    { filename: 'blob.bin', content: 'bin', mimeType: 'application/octet-stream' },
  ];
  const expectedAssets: string[] = ['assets/evil.png'];
  for (const fixture of assetFixtures) {
    const relPath = files.writeReportAsset(
      projectId,
      goalId,
      fixture.filename,
      Buffer.from(fixture.content),
    );
    assert.equal(relPath, `assets/${fixture.filename}`);
    expectedAssets.push(relPath);
    const asset = files.readReportAsset(projectId, goalId, relPath);
    assert.ok(asset);
    assert.equal(asset!.mimeType, fixture.mimeType);
    assert.equal(asset!.buffer.toString('utf8'), fixture.content);
    assert.ok(path.isAbsolute(asset!.absPath));
    assert.equal(fs.readFileSync(asset!.absPath, 'utf8'), fixture.content);
  }
  assert.deepEqual(files.listReportAssets(projectId, goalId), [...expectedAssets].sort());

  const pngByRel = files.readReportAsset(projectId, goalId, 'assets/step1.png');
  const pngByReportsRel = files.readReportAsset(projectId, goalId, 'reports/assets/step1.png');
  const pngByName = files.readReportAsset(projectId, goalId, 'step1.png');
  assert.ok(pngByRel && pngByReportsRel && pngByName);
  assert.equal(pngByRel!.buffer.toString('utf8'), 'png');
  assert.equal(pngByReportsRel!.absPath, pngByRel!.absPath);
  assert.equal(pngByName!.absPath, pngByRel!.absPath);

  assert.equal(files.readReportAsset(projectId, goalId, '../report.md'), null);
  assert.equal(files.readReportAsset(projectId, goalId, 'assets/../../report.md'), null);
  assert.equal(files.readReportAsset(projectId, goalId, 'reports/assets/../report.md'), null);
  assert.equal(files.readReportAsset(projectId, goalId, 'reports/report.md'), null);
  assert.equal(
    files.readReportAsset(projectId, goalId, path.join(os.tmpdir(), 'secret.png')),
    null,
  );
  assert.equal(files.readReportAsset(projectId, goalId, 'Z:secret.png'), null);
  assert.equal(files.readReportAsset(projectId, goalId, 'Z:/secret.png'), null);
  assert.equal(files.readReportAsset(projectId, goalId, 'step1.png\u0000.txt'), null);
  assert.equal(files.readReportAsset(projectId, goalId, ''), null);
  assert.equal(files.readReportAsset(projectId, goalId, 'assets'), null);
  assert.equal(files.readReportAsset(projectId, goalId, 'reports/assets'), null);
  assert.equal(files.readReportAsset(projectId, goalId, 'assets/sub/step1.png'), null);
  assert.equal(files.readReportAsset(projectId, goalId, 'missing.png'), null);
});