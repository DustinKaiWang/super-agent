import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractDecisionOptions } from '../src/channels/feishu-adapter.ts';

function optionKeys(markdown: string): string[] {
  return extractDecisionOptions(markdown).map((option) => option.key);
}

test('extractDecisionOptions ignores ordinary ordered lists in plain reports', () => {
  const report = ['已完成本轮修复：', '1. 修复卡片按钮', '2. 补充单测', '3. 运行验证'].join('\n');
  assert.deepEqual(extractDecisionOptions(report), []);

  const letterReport = ['已转交以下事项：', '- A. 第一项', '- B. 第二项', '- C. 第三项'].join('\n');
  assert.deepEqual(extractDecisionOptions(letterReport), []);
});

test('extractDecisionOptions ignores prose sentences mentioning 待决策', () => {
  const progress = [
    '出现执行异常 / 需用户待决策时再推送。',
    '1. 检查通道健康状态',
    '2. 汇总本轮进展',
    '3. 等待下一轮消息',
  ].join('\n');
  assert.deepEqual(extractDecisionOptions(progress), []);

  const numberedMention = ['1. 修复待决策按钮误触', '2. 补充回归测试'].join('\n');
  assert.deepEqual(extractDecisionOptions(numberedMention), []);

  const explanation = ['关于待决策的说明：', '1. 保留标题', '2. 收紧解析'].join('\n');
  assert.deepEqual(extractDecisionOptions(explanation), []);
});

test('extractDecisionOptions ignores 待决策 prefix followed by ordinary prose', () => {
  const report = ['待决策按钮已修复，改动如下：', '1. 收紧标题识别', '2. 增加单测'].join('\n');
  assert.deepEqual(extractDecisionOptions(report), []);

  const boldReport = ['**待决策按钮已修复**', '1. 收紧标题识别', '2. 增加单测'].join('\n');
  assert.deepEqual(extractDecisionOptions(boldReport), []);
});

test('extractDecisionOptions treats negative placeholders as no decision block', () => {
  const placeholders = [
    '**待决策**：暂无',
    '- **待决策**：无',
    '待决策：没有',
    '待决策: None',
    '待决策: N/A',
    '待决策：暂无待决策事项',
  ];
  for (const heading of placeholders) {
    const markdown = [heading, '1. 普通汇报一', '2. 普通汇报二'].join('\n');
    assert.deepEqual(extractDecisionOptions(markdown), [], `placeholder should not open a block: ${heading}`);
  }
});

test('extractDecisionOptions skips decision-looking content inside fenced code blocks', () => {
  const backtickFence = ['```md', '**待决策**', '1. 方案一', '2. 方案二', '```'].join('\n');
  assert.deepEqual(extractDecisionOptions(backtickFence), []);

  const tildeFence = ['~~~', '### 待决策', '1. 方案一', '2. 方案二', '~~~'].join('\n');
  assert.deepEqual(extractDecisionOptions(tildeFence), []);

  const unclosedFence = ['```', '**待决策**', '1. 方案一', '2. 方案二'].join('\n');
  assert.deepEqual(extractDecisionOptions(unclosedFence), []);
});

test('extractDecisionOptions extracts only the decision block after an ordinary numbered list', () => {
  const markdown = [
    '已转交 3 件事：',
    '1. 整理需求',
    '2. 修改代码',
    '3. 运行测试',
    '',
    '**待决策**',
    '1. 先发卡片 [推荐]',
    '2. 一次性发完整卡片',
  ].join('\n');
  assert.deepEqual(extractDecisionOptions(markdown), [
    { key: '1', label: '选 1（推荐）', replyText: '1', primary: true },
    { key: '2', label: '选 2', replyText: '2', primary: false },
  ]);

  const letterMarkdown = [
    '- A. 已转交：整理需求',
    '- B. 已转交：修改代码',
    '',
    '- **待决策**：请选择',
    'A. 方案甲',
    'B. 方案乙',
  ].join('\n');
  assert.deepEqual(optionKeys(letterMarkdown), ['A', 'B']);
});

test('extractDecisionOptions accepts every supported standalone heading format', () => {
  const headings = [
    '**待决策**',
    '## **待决策**',
    '- **待决策**：请选择',
    '- **待决策**：是否立即重启？',
    '### 待决策',
    '### 待决策（二选一）：',
    '待决策',
    '待决策：',
    '待决策：请选择方案',
  ];
  for (const heading of headings) {
    const markdown = [heading, '1. 方案一', '2. 方案二'].join('\n');
    assert.deepEqual(optionKeys(markdown), ['1', '2'], `heading should open a block: ${heading}`);
  }
});

test('extractDecisionOptions skips a question line between heading and options', () => {
  const markdown = ['### 待决策', '', '是否立即重启？', '', '1. 是 [推荐]', '2. 否'].join('\n');
  assert.deepEqual(extractDecisionOptions(markdown), [
    { key: '1', label: '选 1（推荐）', replyText: '1', primary: true },
    { key: '2', label: '选 2', replyText: '2', primary: false },
  ]);

  const boldQuestion = ['**待决策**', '', '**是否立即重启？**', '', 'A. 是', 'B. 否'].join('\n');
  assert.deepEqual(optionKeys(boldQuestion), ['A', 'B']);
});

test('extractDecisionOptions ends the block at headers, dividers, fences, and bold labels', () => {
  const cases: Array<{ name: string; markdown: string }> = [
    { name: 'markdown heading', markdown: ['**待决策**', '1. 选项一', '### 下一步', '2. 普通任务'].join('\n') },
    { name: 'divider', markdown: ['**待决策**', '1. 选项一', '---', '2. 普通任务'].join('\n') },
    { name: 'fence', markdown: ['**待决策**', '1. 选项一', '```', '2. 普通任务', '```'].join('\n') },
    { name: 'bold footer', markdown: ['**待决策**', '1. 选项一', '**已完成**', '2. 普通任务'].join('\n') },
    { name: 'bullet bold label', markdown: ['**待决策**', '1. 选项一', '- **在途状态**', '2. 普通任务'].join('\n') },
  ];
  for (const item of cases) {
    assert.deepEqual(optionKeys(item.markdown), ['1'], `${item.name} should end the block`);
  }
});

test('extractDecisionOptions parses a real block after a fenced code sample', () => {
  const markdown = [
    '```md',
    '**待决策**',
    '1. 示例一',
    '2. 示例二',
    '```',
    '',
    '**待决策**',
    '1. 真实选项一',
    '2. 真实选项二',
  ].join('\n');
  assert.deepEqual(optionKeys(markdown), ['1', '2']);
});
